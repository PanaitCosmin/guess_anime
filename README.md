# Anime Guessing Game (MVP)

A host-run multiplayer anime OP/ED guessing game. The host runs the Node server and performs video processing; friends connect in a browser.

## Important content/permission note

This project uses yt-dlp to read playlist metadata and, when enabled, download a selected video. Use downloading and frame extraction only for video sources you own or are authorized to download and process. Personal/non-commercial use does not automatically grant those rights. This project is a technical starter, not legal advice.

## Requirements

- Node.js 20+
- yt-dlp installed and available on PATH
- FFmpeg installed and available on PATH

## Setup (Windows PowerShell)

1. Extract the project.
2. Open a terminal in the project folder.
3. Install dependencies:

   ```powershell
   npm install
   ```

4. Copy `.env.example` to `.env`.
5. **No YouTube API key is required.** You can leave `YOUTUBE_PLAYLIST_URL` empty and enter the playlist in the app, or set a default playlist URL/ID in `.env`.
6. Start the app:

   ```powershell
   npm run dev
   ```

7. Open `http://localhost:5173`.

## Import playlist

In the app, enter a YouTube playlist URL or playlist ID in Host setup and click **Import playlist**. yt-dlp reads the playlist entries and imports their video titles, IDs and available durations into the local SQLite catalogue.

The import runs on the host computer. Friends joining the room do not need yt-dlp or FFmpeg installed.

## Video processing

By default, downloading/processing is disabled. To enable it for authorized downloadable sources, set:

```env
ALLOW_VIDEO_DOWNLOADS=true
```

Make sure `yt-dlp` and `ffmpeg` are installed and accessible. The current downloader passes the selected video URL to yt-dlp, extracts one JPEG with FFmpeg, then deletes the temporary video. The JPEG remains available for the round and is deleted when the host advances.

**Important:** using yt-dlp instead of the YouTube API does not change the permissions or terms that apply to downloading a video. Only enable processing when you have the necessary rights and the download is permitted by the source's terms.

## Multiplayer / remote friends

For testing on one computer, open multiple browser windows and join using the room code.

For friends on other networks, the host must expose the Node server to the internet using a secure deployment/reverse proxy or a private network tunnel. Do not expose an unprotected development server directly to the public internet. Configure `CLIENT_ORIGIN` for your deployed frontend origin.

## Current MVP limitations

- Rooms are held in memory; restarting the server ends active games.
- The room host is the first player. The backend runs on the computer where the server is started.
- Playlist title search is fuzzy, but anime-name extraction from arbitrary video titles is not automatic. Search by anime name or relevant keywords and select the correct video.
- The host must associate each OP/ED entry with its canonical anime title in the Video-to-anime mapping section before playing, so answer validation can work correctly.
- Answer matching uses an 80% bigram similarity threshold. This is a basic heuristic and can occasionally produce false positives/negatives.
- The app currently has no authentication, anti-cheat, rate limiting, or persistent room recovery.
- Timestamp syntax: `MM:SS`, `MM:SS.mmm`, or `HH:MM:SS`.

# guess_anime
