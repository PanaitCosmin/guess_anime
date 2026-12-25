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

function cleanAnimeTitle(originalTitle) {
  let title = String(originalTitle || "").trim();
  if (!title) return "";

  // A leading season marker is special: remove it and its number,
  // then keep the anime title that follows.
  title = title.replace(/^seasons?\s*\d+\s+/i, "");

  // If an opening/ending marker starts the title, remove that marker
  // and its optional number, keeping the anime name after it.
  title = title.replace(
    /^(?:openings?|endings?|outros?|op|ed|end|ncop|nced)\s*\d*\s*[:#.]?\s+/i,
    ""
  );

  // Cut at the first slash, vertical bar, or dash separator.
  const separatorIndex = title.search(/[\/|–—-]/);
  if (separatorIndex !== -1) {
    title = title.slice(0, separatorIndex);
  }

  // Season/Seasons after the anime name removes itself and everything after.
  title = title.replace(/\bseasons?\b[\s\S]*$/i, "");

  // Opening/ending markers after the anime name remove themselves and
  // everything after. Case-insensitive and matched as complete words.
  title = title.replace(
    /\b(?:openings?|endings?|outros?|op|ed|end|ncop|nced)(?:\s*\d+)?\b[\s\S]*$/i,
    ""
  );

  title = title
    .replace(/[\s([{:;,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return title || String(originalTitle || "").trim();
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
    .map(entry => {
      const title = String(entry.title || "Untitled video").trim();

      return {
        videoId: String(entry.id),
        title,
        animeTitle: cleanAnimeTitle(title),
        durationSeconds: Number.isFinite(Number(entry.duration))
          ? Math.round(Number(entry.duration))
          : 0,
        videoUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(entry.id)}`
      };
    });

  if (!videos.length) {
    throw new Error(
      "No videos were found. Check whether the playlist is accessible."
    );
  }

  return videos;
}

module.exports = {
  importPlaylist,
  cleanAnimeTitle
};
