
const { spawn } = require("child_process");

function normalizePlaylistInput(input) {
  const value = String(input || "").trim();
  if (!value) {
    throw new Error("Enter a YouTube playlist URL or playlist ID.");
  }

  if (/^[A-Za-z0-9_-]{10,}$/.test(value)) {
    return `https://www.youtube.com/playlist?list=${value}`;
  }

  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error("Enter a valid YouTube playlist URL or playlist ID.");
  }

  const allowedHosts = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com"
  ]);

  if (!allowedHosts.has(url.hostname) || url.pathname !== "/playlist") {
    throw new Error("Use a YouTube playlist URL.");
  }

  const playlistId = url.searchParams.get("list");

  if (!playlistId || !/^[A-Za-z0-9_-]{10,}$/.test(playlistId)) {
    throw new Error("Invalid playlist ID.");
  }

  return `https://www.youtube.com/playlist?list=${playlistId}`;
}

function runYtDlpJson(playlistUrl) {
  return new Promise((resolve, reject) => {
    const command = process.env.YTDLP_PATH || "yt-dlp";

    const args = [
      "--flat-playlist",
      "--dump-json",
      "--skip-download",
      "--no-warnings",
      "--no-progress",
      "--ignore-errors",
      "--js-runtimes", 
      "deno",
      playlistUrl
    ];

    const child = spawn(command, args, {
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });

    child.on("error", error => {
      if (error.code === "ENOENT") {
        reject(new Error(
          "yt-dlp was not found. Check YTDLP_PATH in .env."
        ));
      } else {
        reject(error);
      }
    });

    child.on("close", code => {
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(
          stderr.trim() || `yt-dlp exited with code ${code}.`
        ));
        return;
      }

      try {
        const entries = stdout
          .split(/\r?\n/)
          .filter(line => line.trim())
          .map(line => JSON.parse(line));

        resolve(entries);
      } catch (error) {
        reject(new Error(
          "Could not parse yt-dlp playlist output: " + error.message
        ));
      }
    });
  });
}

async function importPlaylist(playlistInput) {
  const playlistUrl = normalizePlaylistInput(playlistInput);

  const entries = await runYtDlpJson(playlistUrl);

  const videos = entries
    .filter(entry => entry && entry.id && entry.title)
    .map(entry => ({
      videoId: String(entry.id),
      title: entry.title || "Untitled video",
      durationSeconds: Number.isFinite(Number(entry.duration))
        ? Math.round(Number(entry.duration))
        : 0,
      videoUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(entry.id)}`
    }));

  if (!videos.length) {
    throw new Error(
      "No videos were found. Check whether the playlist is accessible."
    );
  }

  return videos;
}

module.exports = { importPlaylist };
