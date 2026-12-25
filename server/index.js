require("dotenv").config();
const express = require("express");
const http = require("http");
const cors = require("cors");
const path = require("path");
const { Server } = require("socket.io");
const { nanoid } = require("nanoid");
const Fuse = require("fuse.js");
const db = require("./db");
const { importPlaylist } = require("./services/youtube");
const {
  prepareVideo,
  extractFrame,
  deletePreparedVideo,
  deleteFrame
} = require("./services/video");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CLIENT_ORIGIN?.split(",") || "*", methods: ["GET", "POST"] },
  maxHttpBufferSize: 1e6
});

app.use(cors({ origin: process.env.CLIENT_ORIGIN?.split(",") || "*" }));
app.use(express.json());
app.use("/frames", express.static(path.join(__dirname, "public", "frames")));

const rooms = new Map();
const browseSessions = new Map();
const maxPlayers = Number(process.env.MAX_PLAYERS || 8);
const game = require("./round");

function publicRoom(room, id) {
  const selector = id === room.currentSelectorId;
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, score: p.score, connected: p.connected
    })),
    roundNumber: room.roundNumber,
    maxRounds: room.maxRounds,
    rematchReadyIds: [...room.rematchReadyIds],
    finalRevealSkipIds: [...room.finalRevealSkipIds],
    currentSelectorId: room.currentSelectorId,
    timestampPlayerId: room.timestampPlayerId,
    duration: room.duration,
    durations: game.durations,
    round: room.round ? game.view(room, id) : null,
    selectedVideo: room.selectedVideo ? {
      ...(selector && room.phase === "confirming" ? {
        videoId: room.selectedVideo.videoId,
        title: room.selectedVideo.title,
        animeTitle: room.selectedVideo.animeTitle
      } : {}),
      durationSeconds: room.selectedVideo.durationSeconds
    } : null,
    imageUrl: room.imageUrl || null,
    deadline: room.deadline || null,
    lastResult: room.lastResult || null
  };
}

function emitRoom(room) {
  for (const p of room.players.values()) {
    if (p.connected) io.to(p.id).emit("room:update", publicRoom(room, p.id));
  }
}

function getVideos() {
  return db.prepare("SELECT * FROM playlist_videos ORDER BY anime_title, title").all();
}

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.get("/api/videos", (_req, res) => {
  res.json(getVideos().map(v => ({
    videoId: v.video_id, title: v.title, animeTitle: v.anime_title,
    durationSeconds: v.duration_seconds, videoUrl: v.video_url
  })));
});
function createBrowseSession() {
  const now = Date.now();

  // Remove expired snapshots so old browsing sessions do not accumulate in memory.
  for (const [id, session] of browseSessions) {
    if (session.expiresAt <= now) browseSessions.delete(id);
  }

  const items = db.prepare(`
    SELECT video_id, title, anime_title, duration_seconds, video_url
    FROM playlist_videos
    WHERE duration_seconds > 0 AND TRIM(anime_title) <> ''
  `).all().map(v => ({
    videoId: v.video_id,
    title: v.title,
    animeTitle: v.anime_title,
    durationSeconds: v.duration_seconds,
    videoUrl: v.video_url
  }));

  // Fisher-Yates shuffle: each eligible video appears exactly once in this snapshot.
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }

  const sessionId = nanoid(18);
  browseSessions.set(sessionId, {
    items,
    expiresAt: now + 30 * 60 * 1000
  });

  return { sessionId, session: browseSessions.get(sessionId) };
}

app.get("/api/videos/browse", (req, res) => {
  const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));

  let sessionId = String(req.query.sessionId || "");
  let session;

  if (req.query.newSession === "1") {
    ({ sessionId, session } = createBrowseSession());
  } else {
    session = browseSessions.get(sessionId);
    if (!session || session.expiresAt <= Date.now()) {
      if (sessionId) browseSessions.delete(sessionId);
      return res.status(410).json({
        error: "Your catalogue browsing session expired. Please reopen anime selection."
      });
    }
    session.expiresAt = Date.now() + 30 * 60 * 1000;
  }

  const items = session.items.slice(offset, offset + limit);
  const total = session.items.length;

  res.json({
    sessionId,
    items,
    total,
    hasMore: offset + items.length < total
  });
});
app.patch("/api/videos/:videoId", (req, res) => {
  const animeTitle = String(req.body.animeTitle || "").trim().slice(0, 120);
  if (!animeTitle) return res.status(400).json({ error: "Anime title is required." });
  const result = db.prepare("UPDATE playlist_videos SET anime_title=? WHERE video_id=?").run(animeTitle, req.params.videoId);
  if (!result.changes) return res.status(404).json({ error: "Video not found." });
  res.json({ ok: true });
});
app.get("/api/videos/search", (req, res) => {
  const query = String(req.query.q || "").trim();
  if (!query) return res.json([]);
  const videos = getVideos();
  
  const playableVideos = videos.filter(
    v => v.duration_seconds > 0 && String(v.anime_title || "").trim()
  );

  const fuse = new Fuse(playableVideos, {
    keys: ["anime_title"],
    threshold: 0.45,
    ignoreLocation: true
  });

  res.json(fuse.search(query).slice(0, 20).map(r => ({
    videoId: r.item.video_id, title: r.item.title,
    durationSeconds: r.item.duration_seconds, videoUrl: r.item.video_url, animeTitle: r.item.anime_title
  })));
});
app.post("/api/playlist/import", async (req, res) => {
  try {
    const playlistInput = req.body.playlistId || process.env.YOUTUBE_PLAYLIST_URL || process.env.YOUTUBE_PLAYLIST_ID;
    const videos = await importPlaylist(playlistInput);
    const insert = db.prepare(`
      INSERT INTO playlist_videos(video_id,title,anime_title,duration_seconds,video_url)
      VALUES(@videoId,@title,@animeTitle,@durationSeconds,@videoUrl)
      ON CONFLICT(video_id) DO UPDATE SET
      title=excluded.title,
      anime_title=excluded.anime_title,
      duration_seconds=excluded.duration_seconds,
      video_url=excluded.video_url
    `);
    const transaction = db.transaction(rows => rows.forEach(row => insert.run(row)));
    transaction(videos);
    res.json({ imported: videos.length });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

function createRoom(name) {
  const code = nanoid(5).toUpperCase();
  const room = {
    code, hostId: null, players: new Map(), phase: "lobby",
    roundNumber: 0, maxRounds: 5, rematchReadyIds: new Set(), rematchRoomCode: null,
    finalRevealSkipIds: new Set(),
    currentSelectorId: null, timestampPlayerId: null,
    selectedVideo: null,
    preparedVideoPath: null,
    imageUrl: null,
    deadline: null,
    duration: 120, round: null,
    lastResult: null, answerTitle: null, timer: null, processing: false
  };
  rooms.set(code, room);
  return room;
}
function chooseOtherPlayer(room, excludedId) {
  const candidates = [...room.players.values()].filter(p => p.connected && p.id !== excludedId);
  if (!candidates.length) return null;
  return candidates[Math.floor(Math.random() * candidates.length)].id;
}
function requireRoom(socket) {
  const code = socket.data.roomCode;
  const room = rooms.get(code);
  if (!room) throw new Error("Room not found.");
  return room;
}
function tick(room, now = Date.now()) {
  if (room.phase !== "guessing") return;
  clearTimeout(room.timer);
  game.advance(room, now);
  const r = room.round;
  const players = game.guessers(room);
  if (!r.remaining || players.every(p => r.entries.get(p.id).points)) return reveal(room);
  if (!r.changed && players.every(p => r.votes.has(p.id))) {
    r.changed = true;
    room.phase = "timestamp";
    room.deadline = null;
    if (!room.players.get(room.timestampPlayerId)?.connected) {
      room.timestampPlayerId = chooseOtherPlayer(room, room.currentSelectorId);
    }
  } else {
    room.timer = setTimeout(() => tick(room), game.nextDelay(r));
  }
  emitRoom(room);
}

io.on("connection", socket => {
  socket.on("room:create", ({ name }, callback = () => {}) => {
    const room = createRoom(name);
    const player = { id: socket.id, name: cleanName(name), score: 0, connected: true };
    room.hostId = socket.id;
    room.players.set(socket.id, player);
    socket.data.roomCode = room.code;
    socket.join(room.code);
    callback({ ok: true, room: publicRoom(room), playerId: socket.id });
    emitRoom(room);
  });

  socket.on("room:join", ({ code, name }, callback = () => {}) => {
    const room = rooms.get(String(code || "").toUpperCase());
    if (!room) return callback({ ok: false, error: "Room not found." });
    if (room.players.size >= maxPlayers) return callback({ ok: false, error: "Room is full." });
    if (room.phase !== "lobby") return callback({ ok: false, error: "This game has already started." });
    const player = { id: socket.id, name: cleanName(name), score: 0, connected: true };
    room.players.set(socket.id, player);
    socket.data.roomCode = room.code;
    socket.join(room.code);
    callback({ ok: true, room: publicRoom(room), playerId: socket.id });
    emitRoom(room);
  });

  socket.on("game:set-duration", ({ duration }, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (socket.id !== room.hostId || room.phase !== "lobby") throw new Error("Only the lobby host can change duration.");
      if (!game.durations.includes(duration)) throw new Error("Invalid round duration.");
      room.duration = duration;
      callback({ ok: true });
      emitRoom(room);
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("game:set-rounds", ({ rounds }, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (socket.id !== room.hostId) throw new Error("Only the host can change the number of rounds.");
      if (room.phase !== "lobby") throw new Error("Round settings can only be changed in the lobby.");
      const value = Number(rounds);
      if (!Number.isInteger(value) || value < 1 || value > 100) {
        throw new Error("Rounds must be a whole number between 1 and 100.");
      }
      room.maxRounds = value;
      callback({ ok: true });
      emitRoom(room);
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("game:play-again", (_payload, callback = () => {}) => {
    try {
      const oldRoom = requireRoom(socket);
      if (oldRoom.phase !== "results") throw new Error("Play Again is only available after the game ends.");
      const player = oldRoom.players.get(socket.id);
      if (!player?.connected) throw new Error("Player is not connected to this room.");

      // If the host and another player already created the rematch room,
      // let players who respond later join that same room instead of getting
      // stranded in the old results room by themselves.
      if (oldRoom.rematchRoomCode) {
        const newRoom = rooms.get(oldRoom.rematchRoomCode);
        if (!newRoom || newRoom.phase !== "lobby") {
          throw new Error("The new game has already started or is no longer available.");
        }
        if (newRoom.players.size >= maxPlayers) {
          throw new Error("The new room is full.");
        }

        const movedPlayer = { ...player, score: 0, connected: true };
        newRoom.players.set(socket.id, movedPlayer);
        oldRoom.players.delete(socket.id);
        oldRoom.rematchReadyIds.delete(socket.id);
        socket.leave(oldRoom.code);
        socket.join(newRoom.code);
        socket.data.roomCode = newRoom.code;

        callback({ ok: true, transferred: true, roomCode: newRoom.code });

        if (oldRoom.players.size === 0) {
          if (oldRoom.imageUrl) deleteFrame(oldRoom.imageUrl);
          deletePreparedVideo(oldRoom.preparedVideoPath);
          clearTimeout(oldRoom.timer);
          rooms.delete(oldRoom.code);
        } else {
          emitRoom(oldRoom);
        }
        emitRoom(newRoom);
        return;
      }

      if (oldRoom.rematchReadyIds.has(socket.id)) {
        oldRoom.rematchReadyIds.delete(socket.id);
        callback({ ok: true, waiting: true, ready: false });
        emitRoom(oldRoom);
        return;
      }

      oldRoom.rematchReadyIds.add(socket.id);
      callback({ ok: true, waiting: true, ready: true });
      emitRoom(oldRoom);

      // The original host must opt in, and at least one other player must be ready.
      if (!oldRoom.rematchReadyIds.has(oldRoom.hostId) || oldRoom.rematchReadyIds.size < 2) return;

      const readyPlayers = [...oldRoom.rematchReadyIds]
        .map(id => oldRoom.players.get(id))
        .filter(p => p?.connected);
      if (readyPlayers.length < 2) return;

      const previousHostId = oldRoom.hostId;
      const newRoom = createRoom("");
      newRoom.hostId = previousHostId;
      oldRoom.rematchRoomCode = newRoom.code;
      newRoom.maxRounds = oldRoom.maxRounds;
      newRoom.duration = oldRoom.duration;

      for (const readyPlayer of readyPlayers) {
        const movedPlayer = { ...readyPlayer, score: 0, connected: true };
        newRoom.players.set(movedPlayer.id, movedPlayer);
        const playerSocket = io.sockets.sockets.get(movedPlayer.id);
        if (playerSocket) {
          playerSocket.leave(oldRoom.code);
          playerSocket.join(newRoom.code);
          playerSocket.data.roomCode = newRoom.code;
        }
        oldRoom.players.delete(movedPlayer.id);
      }

      oldRoom.rematchReadyIds.clear();
      if (!oldRoom.players.has(oldRoom.hostId)) {
        oldRoom.hostId = [...oldRoom.players.values()].find(p => p.connected)?.id || null;
      }

      // The old room remains available to players who chose not to rematch.
      if (oldRoom.players.size === 0) {
        if (oldRoom.imageUrl) deleteFrame(oldRoom.imageUrl);
        deletePreparedVideo(oldRoom.preparedVideoPath);
        clearTimeout(oldRoom.timer);
        rooms.delete(oldRoom.code);
      } else {
        emitRoom(oldRoom);
      }
      emitRoom(newRoom);
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("game:start", (_payload, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (socket.id !== room.hostId) throw new Error("Only the host can start the game.");
      if (room.phase !== "lobby") throw new Error("Already started.");
      if (room.players.size < 2) throw new Error("At least two players are required.");
      startNextTurn(room);
      callback({ ok: true });
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("turn:select-video", ({ videoId }, callback = () => {}) => {
    try {
      const room = requireRoom(socket);

      if (room.phase !== "selecting" || socket.id !== room.currentSelectorId) {
        throw new Error("It is not your selection turn.");
      }

      if (room.processing) {
        throw new Error("A video is already being checked.");
      }

      const video = db.prepare(
        "SELECT * FROM playlist_videos WHERE video_id=?"
      ).get(videoId);

      if (!video) {
        throw new Error("That video is not in the imported playlist.");
      }

      if (!video.duration_seconds) {
        throw new Error("The video duration is unavailable.");
      }

      if (!String(video.anime_title || "").trim()) {
        throw new Error("This video has no cleaned anime title. Reimport the playlist.");
      }

      room.selectedVideo = {
        videoId: video.video_id,
        title: video.title,
        animeTitle: video.anime_title,
        durationSeconds: video.duration_seconds,
        videoUrl: video.video_url
      };
      room.answerTitle = video.anime_title;
      room.phase = "confirming";

      callback({ ok: true });
      emitRoom(room);
    } catch (error) {
      callback({ ok: false, error: error.message });
    }
  });

  socket.on("turn:confirm-video", async ({ videoId, animeTitle }, callback = () => {}) => {
    try {
      const room = requireRoom(socket);

      if (room.phase !== "confirming" || socket.id !== room.currentSelectorId) {
        throw new Error("You cannot confirm this selection right now.");
      }

      if (room.processing) {
        throw new Error("The selected video is already being prepared.");
      }

      if (!room.selectedVideo || room.selectedVideo.videoId !== videoId) {
        throw new Error("The selected video could not be found. Please select it again.");
      }

      const cleanedTitle = String(animeTitle || "").trim().slice(0, 120);
      if (!game.normalize(cleanedTitle)) {
        throw new Error("Anime title is required.");
      }

      const timestampPlayerId = chooseOtherPlayer(room, room.currentSelectorId);
      if (!timestampPlayerId) {
        throw new Error("Another connected player is required.");
      }

      db.prepare(
        "UPDATE playlist_videos SET anime_title=? WHERE video_id=?"
      ).run(cleanedTitle, videoId);

      room.selectedVideo.animeTitle = cleanedTitle;
      room.answerTitle = cleanedTitle;
      room.processing = true;
      room.phase = "validating";
      emitRoom(room);

      try {
        const prepared = await prepareVideo(room.selectedVideo.videoUrl);

        room.preparedVideoPath = prepared.videoPath;
        room.timestampPlayerId = room.players.get(timestampPlayerId)?.connected
          ? timestampPlayerId : chooseOtherPlayer(room, room.currentSelectorId);
        room.processing = false;
        room.phase = "timestamp";

        callback({ ok: true });
        emitRoom(room);
      } catch (error) {
        room.processing = false;
        room.selectedVideo = null;
        room.answerTitle = null;
        room.timestampPlayerId = null;
        room.phase = "selecting";

        const message =
          `The selected video could not be downloaded. Please choose another video. Details: ${error.message}`;

        callback({ ok: false, error: message });
        emitRoom(room);
        io.to(room.code).emit("game:error", message);
      }
    } catch (error) {
      callback({ ok: false, error: error.message });
    }
  });

  socket.on("timestamp:submit", async ({ timestamp }, callback = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    try {
      if (!room || room.phase !== "timestamp" || socket.id !== room.timestampPlayerId) {
        throw new Error("You are not the selected timestamp player.");
      }
  
      if (room.processing) {
        throw new Error("Timestamp processing is already underway.");
      }
  
      const seconds = parseTimestamp(timestamp);
  
      if (seconds === null) {
        throw new Error("Use a timestamp in MM:SS format, such as 01:24.");
      }
  
      const maximumTimestamp = Math.max(0, room.selectedVideo.durationSeconds - 15);
  
      if (seconds < 0 || seconds > maximumTimestamp) {
        throw new Error(
          `Timestamp must be between 00:00 and ${formatTimestamp(maximumTimestamp)}.`
        );
      }
      if (room.round && seconds === room.lastTimestamp) throw new Error("Choose a different timestamp.");
      room.processing = true;
      room.phase = "processing";
      emitRoom(room);
      callback({ ok: true });
      try {
        const result = await extractFrame(room.preparedVideoPath, seconds);
        if (!rooms.has(room.code)) return deleteFrame(result.imageUrl);
        if (room.imageUrl) deleteFrame(room.imageUrl);
        room.imageUrl = result.imageUrl;
        room.lastTimestamp = seconds;
        room.round ??= game.createRound(room);
        room.phase = "guessing";
        room.processing = false;
        const now = Date.now();
        room.deadline = now + room.round.remaining;
        tick(room, now);
      } catch (error) {
        room.processing = false;
        room.phase = "timestamp";
        if (!room.players.get(room.timestampPlayerId)?.connected) {
          room.timestampPlayerId = chooseOtherPlayer(room, room.currentSelectorId);
        }
        emitRoom(room);
        io.to(room.timestampPlayerId).emit("game:error", error.message);
      }
    } catch (error) {
      callback({ ok: false, error: error.message });
    }
  });

  for (const event of ["guess:draft", "guess:submit", "timestamp:vote"]) {
    socket.on(event, ({ answer, roundNumber }, callback = () => {}) => {
      try {
        const room = requireRoom(socket);
        const now = Date.now();
        const r = room.round;
        const e = r?.entries.get(socket.id);
        if (!e || room.phase !== "guessing" || room.roundNumber !== roundNumber ||
            !room.players.get(socket.id)?.connected) throw new Error("Guessing is not available.");
        if (now >= room.deadline) {
          tick(room, now);
          return callback({ ok: false, error: "Time is up." });
        }
        game.advance(room, now);
        if (event === "timestamp:vote") {
          if (r.changed || r.votes.has(socket.id)) throw new Error("Vote already used.");
          r.votes.add(socket.id);
        } else {
          if (e.points || game.waiting(r, e)) throw new Error("Your input is locked.");
          const text = String(answer || "").slice(0, 120);
          if (event === "guess:draft") {
            e.draft = text;
            if (e.typing || !text) return;
            e.typing = true;
          } else {
            if (!text.trim()) throw new Error("Enter an anime title.");
            game.submit(room, socket.id, text);
          }
        }
        callback({ ok: true });
        tick(room, now);
      } catch (error) { callback({ ok: false, error: error.message }); }
    });
  }

  socket.on("game:skip-final-results", (_payload, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (room.phase !== "finalReveal") throw new Error("The final-round results are not waiting to be skipped.");
      const player = room.players.get(socket.id);
      if (!player?.connected) throw new Error("Player is not connected.");
      if (room.finalRevealSkipIds.has(socket.id)) throw new Error("You have already skipped.");

      room.finalRevealSkipIds.add(socket.id);
      callback({ ok: true });

      const connectedPlayers = [...room.players.values()].filter(p => p.connected);
      const everyoneSkipped = connectedPlayers.length > 0 && connectedPlayers.every(
        p => room.finalRevealSkipIds.has(p.id)
      );

      if (everyoneSkipped) finishFinalReveal(room);
      else emitRoom(room);
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("game:next", (_payload, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (socket.id !== room.hostId) throw new Error("Only the host can continue.");
      if (room.phase !== "reveal") throw new Error("The round is not finished.");
      if (room.roundNumber >= room.maxRounds) throw new Error("The game has reached its final round.");
      if (room.imageUrl) deleteFrame(room.imageUrl);
      room.imageUrl = null;
      startNextTurn(room);
      callback({ ok: true });
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("disconnect", () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (player) player.connected = false;
    if (room.phase === "finalReveal") {
      const connectedPlayers = [...room.players.values()].filter(p => p.connected);
      if (connectedPlayers.length > 0 && connectedPlayers.every(p => room.finalRevealSkipIds.has(p.id))) {
        finishFinalReveal(room);
      }
    }
    if (room.hostId === socket.id) {
      const nextHost = [...room.players.values()].find(p => p.connected);
      room.hostId = nextHost?.id || null;
    }
    if ([...room.players.values()].every(p => !p.connected)) {
      clearTimeout(room.timer);
      if (room.imageUrl) deleteFrame(room.imageUrl);
      deletePreparedVideo(room.preparedVideoPath);
      room.preparedVideoPath = null;
      rooms.delete(room.code);
    } else if (room.phase === "guessing") {
      tick(room);
    } else {
      if (room.phase === "timestamp" && room.timestampPlayerId === socket.id) {
        room.timestampPlayerId = chooseOtherPlayer(room, room.currentSelectorId);
        if (!room.timestampPlayerId && room.round) {
          room.phase = "guessing";
          return reveal(room);
        }
      }
      emitRoom(room);
    }
  });
});

function cleanName(value) {
  const name = String(value || "").trim().slice(0, 24);
  return name || "Player";
}
function parseTimestamp(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = Number(`0.${match[4] || 0}`);
  if (minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds + fraction;
}
function formatTimestamp(seconds) {
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const remainder = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}
function startNextTurn(room) {
  clearTimeout(room.timer);
  deletePreparedVideo(room.preparedVideoPath);
  room.preparedVideoPath = null;

  room.roundNumber += 1;

  const active = [...room.players.values()].filter(p => p.connected);

  if (active.length < 2) {
    room.phase = "lobby";
    emitRoom(room);
  
    return;
  }

  const previous = room.currentSelectorId;
  const candidates = active.filter(p => p.id !== previous);
  const selector = candidates[
    Math.floor(Math.random() * candidates.length)
  ] || active[0];

  room.currentSelectorId = selector.id;
  room.timestampPlayerId = null;
  room.selectedVideo = null;
  room.round = null;
  room.lastResult = null;
  room.answerTitle = null;
  room.imageUrl = null;
  room.deadline = null;
  room.processing = false;
  room.phase = "selecting";

  emitRoom(room);

}
function finishFinalReveal(room) {
  if (room.phase !== "finalReveal") return;
  clearTimeout(room.timer);
  room.timer = null;
  room.deadline = null;
  room.phase = "results";
  emitRoom(room);
}

function startFinalReveal(room) {
  clearTimeout(room.timer);
  room.finalRevealSkipIds.clear();
  room.phase = "finalReveal";
  room.deadline = Date.now() + 5000;
  room.timer = setTimeout(() => finishFinalReveal(room), 5000);
  emitRoom(room);
}

function reveal(room) {
  if (room.phase !== "guessing") return;

  clearTimeout(room.timer);

  room.deadline = null;
  deletePreparedVideo(room.preparedVideoPath);
  room.preparedVideoPath = null;
  const r = room.round;
  room.lastResult = {
    correctTitle: room.answerTitle,
    selectorPlayerName: room.players.get(room.currentSelectorId).name,
    selectorPoints: r.selectorPoints,
    answers: [...r.entries].map(([id, e]) => ({
      playerId: id, playerName: room.players.get(id).name,
      guess: e.guess || "—", similarity: e.similarity,
      correct: e.points > 0, points: e.points, automatic: !!e.automatic
    }))
  };
  room.round = null;

  if (room.roundNumber >= room.maxRounds) startFinalReveal(room);
  else {
    room.phase = "reveal";
    emitRoom(room);
  }
}
server.on("error", err => console.error(err));
const port = Number(process.env.PORT || 3001);
if (require.main === module) server.listen(port, () => console.log(`Game server listening on http://localhost:${port}`));
module.exports = { server, io };
