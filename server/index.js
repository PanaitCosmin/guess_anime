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
    currentSelectorId: room.currentSelectorId,
    timestampPlayerId: room.timestampPlayerId,
    selectedVideo: room.selectedVideo ? { title: room.selectedVideo.title } : null,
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
  return db.prepare("SELECT * FROM playlist_videos ORDER BY title").all();
}

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.get("/api/videos", (_req, res) => {
  res.json(getVideos().map(v => ({
    videoId: v.video_id, title: v.title, animeTitle: v.anime_title,
    durationSeconds: v.duration_seconds, videoUrl: v.video_url
  })));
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
  
  const playableVideos = videos.filter(v => v.duration_seconds > 0);

  const fuse = new Fuse(playableVideos, {
    keys: ["title", "anime_title"],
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
      INSERT INTO playlist_videos(video_id,title,duration_seconds,video_url)
      VALUES(@videoId,@title,@durationSeconds,@videoUrl)
      ON CONFLICT(video_id) DO UPDATE SET title=excluded.title,
      duration_seconds=excluded.duration_seconds, video_url=excluded.video_url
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
    roundNumber: 0, currentSelectorId: null, timestampPlayerId: null,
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

  socket.on("game:start", (_payload, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (socket.id !== room.hostId) throw new Error("Only the host can start the game.");
      if (room.players.size < 2) throw new Error("At least two players are required.");
      startNextTurn(room);
      callback({ ok: true });
    } catch (error) { callback({ ok: false, error: error.message }); }
  });

  socket.on("turn:select-video", async ({ videoId }, callback = () => {}) => {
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
  
      const timestampPlayerId = chooseOtherPlayer(
        room,
        room.currentSelectorId
      );
  
      if (!timestampPlayerId) {
        throw new Error("Another connected player is required.");
      }
  
      room.processing = true;
  
      room.selectedVideo = {
        videoId: video.video_id,
        title: video.title,
        animeTitle: video.anime_title,
        durationSeconds: video.duration_seconds,
        videoUrl: video.video_url
      };
  
      room.answerTitle = video.anime_title || video.title;
      room.phase = "validating";
  
      emitRoom(room);
  
      try {
        const prepared = await prepareVideo(video.video_url);
  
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
      if (!room || room.phase !== "timestamp" || socket.id !== room.timestampPlayerId) throw new Error("You are not the selected timestamp player.");
      if (room.processing) throw new Error("Timestamp processing is already underway.");
      const seconds = parseTimestamp(timestamp);
      if (seconds === null) throw new Error("Use a timestamp such as 01:24 or 01:24.500.");
      if (seconds < 0 || seconds >= room.selectedVideo.durationSeconds) throw new Error("Timestamp must be within the video duration.");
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

  socket.on("game:next", (_payload, callback = () => {}) => {
    try {
      const room = requireRoom(socket);
      if (socket.id !== room.hostId) throw new Error("Only the host can continue.");
      if (room.phase !== "reveal") throw new Error("The round is not finished.");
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

  room.phase = "reveal";
  emitRoom(room);
}
server.on("error", err => console.error(err));
const port = Number(process.env.PORT || 3001);
server.listen(port, () => console.log(`Game server listening on http://localhost:${port}`));
