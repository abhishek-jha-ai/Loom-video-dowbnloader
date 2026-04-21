import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
  downloadLoomVideo,
  getDefaultOutputDir,
  validateShareUrl,
} from './src/downloader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');

const bindHost = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? 4318);
const storageMode = normalizeStorageMode(process.env.STORAGE_MODE ?? (process.env.RENDER ? 'ephemeral' : 'local'));
const localOutputDir = getDefaultOutputDir();
const ephemeralOutputDir = path.join(os.tmpdir(), 'loom-video-output');
const ephemeralRetentionMs = parseDurationMs(process.env.DOWNLOAD_RETENTION_MS, 30 * 60 * 1000);
const jobMetadataRetentionMs = parseDurationMs(process.env.JOB_METADATA_RETENTION_MS, 12 * 60 * 60 * 1000);

const jobs = new Map();
const cleanupTimers = new Map();

const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(chunk);
  }

  const body = Buffer.concat(chunks).toString('utf8').trim();

  if (!body) {
    return {};
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Request body must be valid JSON.');
  }
}

function summarizeJob(job) {
  return {
    id: job.id,
    status: job.status,
    shareUrl: job.shareUrl,
    storageMode: job.storageMode,
    outputDir: job.storageMode === 'local' ? job.outputDir : null,
    fileName: job.fileName,
    outputPath: getVisibleOutputPath(job),
    fileSizeBytes: job.fileSizeBytes ?? null,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    completedAt: job.completedAt ?? null,
    expiresAt: job.expiresAt ?? null,
    error: job.error ?? null,
    logs: job.logs,
  };
}

function getVisibleOutputPath(job) {
  if (!job.outputPath) {
    return null;
  }

  if (job.storageMode === 'local') {
    return job.outputPath;
  }

  return 'Temporary browser download on the server';
}

function addJobLog(job, message) {
  job.logs.push({
    at: new Date().toISOString(),
    message,
  });

  if (job.logs.length > 250) {
    job.logs.splice(0, job.logs.length - 250);
  }
}

async function executeJob(job) {
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  addJobLog(job, 'Job started.');

  try {
    const result = await downloadLoomVideo({
      shareUrl: job.shareUrl,
      outputDir: job.outputDir,
      fileName: job.fileName,
      log: (message) => addJobLog(job, message),
    });

    job.status = 'completed';
    job.outputPath = result.outputPath;
    job.fileSizeBytes = result.fileSizeBytes;
    job.fileName = result.fileName;
    job.completedAt = new Date().toISOString();

    if (job.storageMode === 'ephemeral') {
      job.expiresAt = new Date(Date.now() + ephemeralRetentionMs).toISOString();
      addJobLog(job, `Temporary browser download ready until ${job.expiresAt}.`);
      scheduleCleanup(job.id, ephemeralRetentionMs, true);
    } else {
      addJobLog(job, `Saved MP4 to ${result.outputPath}`);
      scheduleCleanup(job.id, jobMetadataRetentionMs, false);
    }
  } catch (error) {
    job.status = 'failed';
    job.completedAt = new Date().toISOString();
    job.error = error instanceof Error ? error.message : 'Unknown error';
    addJobLog(job, `Job failed: ${job.error}`);
    scheduleCleanup(job.id, Math.min(jobMetadataRetentionMs, 60 * 60 * 1000), false);
  }
}

function scheduleCleanup(jobId, delayMs, removeOutputFile) {
  clearCleanup(jobId);

  const timer = setTimeout(() => {
    void cleanupJob(jobId, { removeOutputFile });
  }, delayMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  cleanupTimers.set(jobId, timer);
}

function clearCleanup(jobId) {
  const timer = cleanupTimers.get(jobId);

  if (timer) {
    clearTimeout(timer);
    cleanupTimers.delete(jobId);
  }
}

async function cleanupJob(jobId, { removeOutputFile }) {
  clearCleanup(jobId);

  const job = jobs.get(jobId);

  if (!job) {
    return;
  }

  jobs.delete(jobId);

  if (removeOutputFile && job.outputPath) {
    await fsp.rm(job.outputPath, { force: true });
  }
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      bindHost,
      port,
      storageMode,
      defaultOutputDir: storageMode === 'local' ? localOutputDir : null,
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/config') {
    sendJson(res, 200, {
      storageMode,
      outputDirEditable: storageMode === 'local',
      defaultOutputDir: storageMode === 'local' ? localOutputDir : null,
      downloadRetentionMs: storageMode === 'ephemeral' ? ephemeralRetentionMs : null,
    });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/jobs') {
    let body;

    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, {
        error: error instanceof Error ? error.message : 'Invalid request body.',
      });
      return true;
    }

    const shareUrl = String(body.shareUrl ?? '').trim();
    const requestedOutputDir = String(body.outputDir ?? '').trim();
    const fileName = String(body.fileName ?? '').trim();

    try {
      validateShareUrl(shareUrl);
    } catch (error) {
      sendJson(res, 400, {
        error: error instanceof Error ? error.message : 'Invalid Loom URL.',
      });
      return true;
    }

    const outputDir =
      storageMode === 'local'
        ? requestedOutputDir || localOutputDir
        : ephemeralOutputDir;

    const job = {
      id: randomUUID(),
      status: 'queued',
      shareUrl,
      storageMode,
      outputDir,
      fileName,
      createdAt: new Date().toISOString(),
      logs: [],
      outputPath: null,
      fileSizeBytes: null,
      expiresAt: null,
      error: null,
    };

    jobs.set(job.id, job);
    queueMicrotask(() => {
      void executeJob(job);
    });

    sendJson(res, 202, { job: summarizeJob(job) });
    return true;
  }

  const jobStatusMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);

  if (req.method === 'GET' && jobStatusMatch) {
    const job = jobs.get(jobStatusMatch[1]);

    if (!job) {
      sendJson(res, 404, { error: 'Job not found or the temporary file has expired.' });
      return true;
    }

    sendJson(res, 200, { job: summarizeJob(job) });
    return true;
  }

  const jobFileMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/file$/);

  if (req.method === 'GET' && jobFileMatch) {
    const job = jobs.get(jobFileMatch[1]);

    if (!job) {
      sendJson(res, 404, { error: 'Job not found or the temporary file has expired.' });
      return true;
    }

    if (job.status !== 'completed' || !job.outputPath) {
      sendJson(res, 409, { error: 'Job is not completed yet.' });
      return true;
    }

    try {
      const stats = await fsp.stat(job.outputPath);
      addJobLog(job, 'Browser download requested.');

      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': `attachment; filename="${path.basename(job.outputPath)}"`,
        'Content-Length': stats.size,
      });

      fs.createReadStream(job.outputPath).pipe(res);
    } catch {
      sendJson(res, 404, { error: 'Output file is no longer available.' });
    }

    return true;
  }

  return false;
}

async function serveStatic(res, url) {
  const requestPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const decodedPath = decodeURIComponent(requestPath);
  const absolutePath = path.join(publicDir, decodedPath);

  if (!absolutePath.startsWith(publicDir)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  try {
    const stats = await fsp.stat(absolutePath);

    if (!stats.isFile()) {
      sendText(res, 404, 'Not found');
      return;
    }

    const contentType = mimeTypes[path.extname(absolutePath)] ?? 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
    });
    fs.createReadStream(absolutePath).pipe(res);
  } catch {
    sendText(res, 404, 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${port}`}`);

  try {
    const handled = await handleApi(req, res, url);

    if (!handled) {
      await serveStatic(res, url);
    }
  } catch (error) {
    sendJson(res, 500, {
      error: error instanceof Error ? error.message : 'Internal server error.',
    });
  }
});

server.on('error', (error) => {
  console.error(error instanceof Error ? error.message : 'Server failed to start.');
  process.exit(1);
});

server.listen(port, bindHost, () => {
  const previewHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost;
  console.log(`Loom downloader running at http://${previewHost}:${port}`);
});

function normalizeStorageMode(value) {
  return String(value).trim().toLowerCase() === 'ephemeral' ? 'ephemeral' : 'local';
}

function parseDurationMs(value, fallback) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}
