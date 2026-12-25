const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, "game.sqlite"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS playlist_videos (
    video_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    anime_title TEXT NOT NULL DEFAULT '',
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    video_url TEXT NOT NULL,
    imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    canonical_title TEXT NOT NULL,
    alias TEXT NOT NULL
  );
`);
module.exports = db;

// Backward-compatible migration for an existing local database.
try { db.exec("ALTER TABLE playlist_videos ADD COLUMN anime_title TEXT NOT NULL DEFAULT ''"); } catch {}
