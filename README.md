# Loom Video Downloader

Web app for downloading a public Loom recording to MP4.

## Hosted App

Live URL: https://loom-video-downloader-llgw.onrender.com/

## Requirements

- Node.js 20+
- `ffmpeg` installed and available on `PATH`
- Network access to `loom.com` and the signed Loom CDN URLs
- A public Loom share URL with downloads enabled

## Local Start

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
5. Either saves the file under `~/Downloads/loom-videos` or exposes it as a temporary browser download, depending on the active mode.

## Storage Modes

- `local`:
  Saves the MP4 to the chosen output directory on the machine running the app. This is the default when you run it locally.
- `ephemeral`:
  Writes the MP4 to temporary server storage and serves it back through `/api/jobs/:id/file`. This is the right mode for Render or other container hosts with non-persistent disks.

Set the mode with `STORAGE_MODE=local` or `STORAGE_MODE=ephemeral`.

## Render Deployment

This project includes:

- `Dockerfile`
- `render.yaml`

Recommended Render setup:

1. Push this folder to its own Git repository.
2. Create a new Render Web Service from that repo.
3. Use the Docker runtime.
4. Keep `STORAGE_MODE=ephemeral`.
5. Set the health check path to `/api/health`.

The hosted app will not keep videos permanently on disk. Users should download the generated MP4 as soon as the job finishes.

## Docker Run

```bash
docker build -t loom-video-downloader .
docker run --rm -p 4318:10000 \
  -e PORT=10000 \
  -e HOST=0.0.0.0 \
  -e STORAGE_MODE=ephemeral \
  loom-video-downloader
```

## Notes

- This is built for public Loom pages where downloading is allowed.
- If the signed HLS token expires, just submit the Loom URL again.
- Hosted mode keeps finished MP4s only temporarily. The retention window defaults to 30 minutes and is controlled by `DOWNLOAD_RETENTION_MS`.
