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
const roundSeconds = Number(process.env.ROUND_SECONDS || 45);
const guessSeconds = Number(process.env.GUESS_SECONDS || 25);

function publicRoom(room) {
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
    selectedVideo: room.selectedVideo ? {
      videoId: room.selectedVideo.videoId,
      title: room.selectedVideo.title,
      animeTitle: room.selectedVideo.animeTitle,
      durationSeconds: room.selectedVideo.durationSeconds
    } : null,
    imageUrl: room.imageUrl || null,
    deadline: room.deadline || null,
    lastResult: room.lastResult || null
  };
}

function emitRoom(room) {
  io.to(room.code).emit("room:update", publicRoom(room));
}

function emitGuessProgress(room) {
  const eligiblePlayers = [...room.players.values()].filter(
    p => p.connected && p.id !== room.currentSelectorId
  );

  io.to(room.code).emit("guess:progress", {
    submitted: room.guesses.size,
    total: eligiblePlayers.length
  });
}

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function similarity(a, b) {
  a = normalize(a); b = normalize(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  // Dice coefficient over character bigrams; tolerant of small typos.
  const bigrams = s => {
    const out = [];
    for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  };
  const aa = bigrams(a), bb = bigrams(b);
  if (!aa.length || !bb.length) return a === b ? 1 : 0;
  const counts = new Map();
  for (const x of aa) counts.set(x, (counts.get(x) || 0) + 1);
  let overlap = 0;
  for (const x of bb) {
    const n = counts.get(x) || 0;
    if (n > 0) { overlap++; counts.set(x, n - 1); }
  }
  return (2 * overlap) / (aa.length + bb.length);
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
    guesses: new Map(),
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
function schedule(room, seconds, callback) {
  clearTimeout(room.timer);
  room.deadline = Date.now() + seconds * 1000;
  room.timer = setTimeout(callback, seconds * 1000);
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
      if (!cleanedTitle) {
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
        room.timestampPlayerId = timestampPlayerId;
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
      room.processing = true;
      room.phase = "processing";
      emitRoom(room);
      callback({ ok: true });
      const result = await extractFrame(room.preparedVideoPath, seconds);
      room.imageUrl = result.imageUrl;

      deletePreparedVideo(room.preparedVideoPath);
      room.preparedVideoPath = null;

      room.phase = "guessing";
      room.processing = false;
      room.guesses.clear();

      emitGuessProgress(room);

      // io.to(room.code).emit("guess:progress", {
      //   submitted: 0,
      //   total: [...room.players.values()].filter(p => p.connected).length
      // });
      
      schedule(room, guessSeconds, () => reveal(room));
    } catch (error) {
      if (room) {
        room.processing = false;
        room.phase = "timestamp";
        emitRoom(room);
      }
      socket.emit("game:error", error.message);
    }
  });

  socket.on("guess:submit", ({ answer }, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
  
      if (room.phase !== "guessing") {
        throw new Error("Guessing is not open.");
      }
  
      if (socket.id === room.currentSelectorId) {
        throw new Error("The player who selected the anime cannot submit a guess.");
      }
  
      const player = room.players.get(socket.id);
  
      if (!player?.connected) {
        throw new Error("Player not available.");
      }
  
      if (room.guesses.has(socket.id)) {
        throw new Error("You already submitted an answer.");
      }
  
      const guess = String(answer || "").trim().slice(0, 100);
  
      if (!guess) {
        throw new Error("Enter an anime title.");
      }
  
      room.guesses.set(socket.id, guess);
  
      callback({ ok: true });
  
      const eligiblePlayers = [...room.players.values()].filter(
        p => p.connected && p.id !== room.currentSelectorId
      );
  
      io.to(room.code).emit("guess:progress", {
        submitted: room.guesses.size,
        total: eligiblePlayers.length
      });
  
      if (room.guesses.size >= eligiblePlayers.length) {
        reveal(room);
      }
  
    } catch (error) {
      callback({ ok: false, error: error.message });
    }
  });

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
    } else emitRoom(room);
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
    emitGuessProgress(room);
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
  room.guesses.clear();
  room.lastResult = null;
  room.answerTitle = null;
  room.imageUrl = null;
  room.deadline = null;
  room.processing = false;
  room.phase = "selecting";

  emitRoom(room);
  emitGuessProgress(room);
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

  // The player who selected the anime automatically receives one point.
  const selector = room.players.get(room.currentSelectorId);

  if (selector) {
    selector.score += 1;
  }

  const answers = [...room.guesses.entries()].map(([id, guess]) => {
    const score = similarity(guess, room.answerTitle);

    return {
      playerId: id,
      playerName: room.players.get(id)?.name || "Player",
      guess,
      similarity: Math.round(score * 100),
      correct: false
    };
  });

  const highestScore = answers.length
    ? Math.max(...answers.map(a => a.similarity))
    : 0;

  answers.forEach(answer => {
    if (highestScore > 0 && answer.similarity === highestScore) {
      answer.correct = true;

      const player = room.players.get(answer.playerId);

      if (player) {
        player.score += 1;
      }
    }
  });

  room.lastResult = {
    correctTitle: room.answerTitle,
    answers,
    highestScore,
    selectorPlayerId: room.currentSelectorId,
    selectorPlayerName: selector?.name || "Player"
  };

  if (room.roundNumber >= room.maxRounds) startFinalReveal(room);
  else {
    room.phase = "reveal";
    emitRoom(room);
  }
}
server.on("error", err => console.error(err));
const port = Number(process.env.PORT || 3001);
server.listen(port, () => console.log(`Game server listening on http://localhost:${port}`));
