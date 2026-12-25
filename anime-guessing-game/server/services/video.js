const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { nanoid } = require("nanoid");

const tempDir = path.join(__dirname, "..", "temp");
const frameDir = path.join(__dirname, "..", "public", "frames");

fs.mkdirSync(tempDir, { recursive: true });
fs.mkdirSync(frameDir, { recursive: true });

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });

    let stderr = "";

    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });

    child.on("error", reject);

    child.on("close", code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(
          stderr.trim() || `${command} exited with code ${code}.`
        ));
      }
    });
  });
}

function checkDownloadsEnabled() {
  if (process.env.ALLOW_VIDEO_DOWNLOADS !== "true") {
    throw new Error(
      "Video processing is disabled. Set ALLOW_VIDEO_DOWNLOADS=true only for sources you are authorized to download and process."
    );
  }
}

async function prepareVideo(videoUrl) {
  checkDownloadsEnabled();

  const id = nanoid(12);
  const outputPath = path.join(tempDir, `${id}.%(ext)s`);

  try {
    await run(process.env.YTDLP_PATH || "yt-dlp", [
      "--no-playlist",
      "--js-runtimes", "deno",
      "-f", "bv*",
      "-o", outputPath,
      videoUrl
    ]);

    const downloaded = fs.readdirSync(tempDir).find(name =>
      name.startsWith(`${id}.`)
    );

    if (!downloaded) {
      throw new Error("yt-dlp completed but no video file was found.");
    }

    return {
      videoPath: path.join(tempDir, downloaded)
    };
  } catch (error) {
    deletePreparedVideoById(id);
    throw error;
  }
}

async function extractFrame(videoPath, timestampSeconds) {
  checkDownloadsEnabled();

  if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0) {
    throw new Error("Invalid timestamp.");
  }

  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error("The prepared video file could not be found.");
  }

  const frameName = `${nanoid(12)}.jpg`;
  const framePath = path.join(frameDir, frameName);

  try {
    await run(process.env.FFMPEG_PATH || "ffmpeg", [
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-ss", String(timestampSeconds),
      "-i", videoPath,
      "-frames:v", "1",
      "-q:v", "2",
      framePath
    ]);

    if (!fs.existsSync(framePath)) {
      throw new Error("FFmpeg did not create an image.");
    }

    return {
      imageUrl: `/frames/${frameName}`,
      framePath
    };
  } catch (error) {
    deleteFrame(`/frames/${frameName}`);
    throw error;
  }
}

function deletePreparedVideoById(id) {
  if (!id) return;

  for (const name of fs.readdirSync(tempDir)) {
    if (name.startsWith(`${id}.`)) {
      try {
        fs.unlinkSync(path.join(tempDir, name));
      } catch {}
    }
  }
}

function deletePreparedVideo(videoPath) {
  if (!videoPath) return;

  try {
    if (fs.existsSync(videoPath)) {
      fs.unlinkSync(videoPath);
    }
  } catch {}
}

function deleteFrame(imageUrl) {
  if (!imageUrl) return;

  const filename = path.basename(imageUrl);
  const target = path.join(frameDir, filename);

  try {
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  } catch {}
}

module.exports = {
  prepareVideo,
  extractFrame,
  deletePreparedVideo,
  deleteFrame
};