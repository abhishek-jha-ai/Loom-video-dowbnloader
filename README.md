# Loom Video Downloader

Local web app for downloading a public Loom recording to MP4 on your machine.

## Requirements

- Node.js 20+
- `ffmpeg` installed and available on `PATH`
- Network access to `loom.com` and the signed Loom CDN URLs
- A public Loom share URL with downloads enabled

## Start

```bash
cd /Users/abhishekkumarjha/Documents/sudo-programmer-official/loom-video-downloader
npm start
```

Open `http://127.0.0.1:4318`.

## What It Does

1. Fetches the public Loom share page.
2. Extracts the signed HLS URL from the page source.
3. Rewrites the HLS manifests locally so nested playlists and media URLs keep the same signed query string.
4. Uses `ffmpeg` to mux the result into an MP4.
5. Saves the file under `~/Downloads/loom-videos` by default.

## Notes

- This is built for public Loom pages where downloading is allowed.
- If the signed HLS token expires, just submit the Loom URL again.
- The app also exposes a browser download link for the finished MP4 after the local file is created.
