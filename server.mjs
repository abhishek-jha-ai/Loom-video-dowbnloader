import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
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

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 4318);

const jobs = new Map();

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
    outputDir: job.outputDir,
    fileName: job.fileName,
    outputPath: job.outputPath ?? null,
    fileSizeBytes: job.fileSizeBytes ?? null,
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    completedAt: job.completedAt ?? null,
    error: job.error ?? null,
    logs: job.logs,
  };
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
    addJobLog(job, `Saved MP4 to ${result.outputPath}`);
  } catch (error) {
    job.status = 'failed';
    job.completedAt = new Date().toISOString();
    job.error = error instanceof Error ? error.message : 'Unknown error';
    addJobLog(job, `Job failed: ${job.error}`);
  }
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      host,
      port,
      defaultOutputDir: getDefaultOutputDir(),
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/config') {
    sendJson(res, 200, {
      defaultOutputDir: getDefaultOutputDir(),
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
    const outputDir = String(body.outputDir ?? '').trim() || getDefaultOutputDir();
    const fileName = String(body.fileName ?? '').trim();

    try {
      validateShareUrl(shareUrl);
    } catch (error) {
      sendJson(res, 400, {
        error: error instanceof Error ? error.message : 'Invalid Loom URL.',
      });
      return true;
    }

    const job = {
      id: randomUUID(),
      status: 'queued',
      shareUrl,
      outputDir,
      fileName,
      createdAt: new Date().toISOString(),
      logs: [],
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
      sendJson(res, 404, { error: 'Job not found.' });
      return true;
    }

    sendJson(res, 200, { job: summarizeJob(job) });
    return true;
  }

  const jobFileMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/file$/);

  if (req.method === 'GET' && jobFileMatch) {
    const job = jobs.get(jobFileMatch[1]);

    if (!job) {
      sendJson(res, 404, { error: 'Job not found.' });
      return true;
    }

    if (job.status !== 'completed' || !job.outputPath) {
      sendJson(res, 409, { error: 'Job is not completed yet.' });
      return true;
    }

    try {
      const stats = await fsp.stat(job.outputPath);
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
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);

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

server.listen(port, host, () => {
  console.log(`Loom downloader running at http://${host}:${port}`);
});
