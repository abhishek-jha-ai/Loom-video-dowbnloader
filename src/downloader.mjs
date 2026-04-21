import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { spawn } from 'node:child_process';

const defaultOutputDir = path.join(os.homedir(), 'Downloads', 'loom-videos');

const fetchHeaders = {
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

const hlsPatterns = [
  /nullableRawCdnUrl\(\{\\\"acceptableMimes\\\":\[\\\"M3U8\\\"],\\\"password\\\":null\}\)\":\{\"__typename\":\"CloudfrontSignedUrlPayload\",\"url\":\"([^\"]+)\"/,
  /acceptableMimes\\\":\[\\\"M3U8\\\"][\s\S]+?\"url\":\"([^\"]+playlist\.m3u8[^\"]*)\"/,
];

export function getDefaultOutputDir() {
  return defaultOutputDir;
}

export function validateShareUrl(shareUrl) {
  let parsed;

  try {
    parsed = new URL(shareUrl);
  } catch {
    throw new Error('Enter a valid Loom share URL.');
  }

  const isLoomHost =
    parsed.hostname === 'loom.com' ||
    parsed.hostname === 'www.loom.com' ||
    parsed.hostname.endsWith('.loom.com');

  if (!isLoomHost || !parsed.pathname.startsWith('/share/')) {
    throw new Error('Use a public Loom share URL like https://www.loom.com/share/<id>.');
  }
}

export async function downloadLoomVideo({ shareUrl, outputDir, fileName, log }) {
  validateShareUrl(shareUrl);
  await ensureBinaryAvailable('ffmpeg');

  const expandedOutputDir = expandHomeDirectory(outputDir || defaultOutputDir);
  await fs.mkdir(expandedOutputDir, { recursive: true });

  log(`Fetching Loom page: ${shareUrl}`);
  const pageHtml = await fetchText(shareUrl);

  const downloadEnabled = detectFlag(pageHtml, 'download_enabled');
  const downloadable = detectFlag(pageHtml, 'downloadable');

  if (downloadEnabled === false || downloadable === false) {
    throw new Error('This Loom page does not appear to allow public downloads.');
  }

  if (downloadEnabled === true || downloadable === true) {
    log('Confirmed Loom indicates downloads are enabled.');
  } else {
    log('Could not positively confirm Loom download flags from page source; continuing.');
  }

  const masterUrl = extractSignedHlsUrl(pageHtml);
  log('Extracted signed HLS master playlist.');

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-video-download-'));

  try {
    const manifestInfo = await prepareManifestSet({
      masterUrl,
      tempDir,
      log,
    });

    const resolvedFileName = buildOutputFileName({
      shareUrl,
      pageHtml,
      requestedFileName: fileName,
    });
    const uniqueOutputPath = await findAvailablePath(path.join(expandedOutputDir, resolvedFileName));

    log('Running ffmpeg to mux the final MP4.');
    await runFfmpeg(manifestInfo.localMasterPath, uniqueOutputPath, log);

    const stats = await fs.stat(uniqueOutputPath);

    return {
      outputPath: uniqueOutputPath,
      fileName: path.basename(uniqueOutputPath),
      fileSizeBytes: stats.size,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function detectFlag(pageHtml, flagName) {
  const escapedPattern = new RegExp(`${escapeRegExp(flagName)}\\\\?":\\s*(true|false)`, 'i');
  const directPattern = new RegExp(`${escapeRegExp(flagName)}":\\s*(true|false)`, 'i');

  const match = pageHtml.match(escapedPattern) ?? pageHtml.match(directPattern);

  if (!match) {
    return null;
  }

  return match[1].toLowerCase() === 'true';
}

function extractSignedHlsUrl(pageHtml) {
  for (const pattern of hlsPatterns) {
    const match = pageHtml.match(pattern);

    if (match?.[1]) {
      return decodeJsonStringFragment(match[1]);
    }
  }

  throw new Error('Failed to extract the signed HLS URL from the Loom page.');
}

async function prepareManifestSet({ masterUrl, tempDir, log }) {
  log('Downloading master playlist.');
  const masterPlaylist = await fetchText(masterUrl);

  const childPlaylistUrls = collectChildPlaylistUrls(masterPlaylist, masterUrl);

  if (childPlaylistUrls.length === 0) {
    const localMasterPath = path.join(tempDir, 'master.m3u8');
    const rewritten = rewriteLeafPlaylist(masterPlaylist, masterUrl);
    await fs.writeFile(localMasterPath, rewritten, 'utf8');
    log('Master playlist already points directly to media segments.');
    return { localMasterPath };
  }

  log(`Rewriting ${childPlaylistUrls.length} child playlists locally.`);

  const localNameByRemoteUrl = new Map();

  for (const [index, playlistUrl] of childPlaylistUrls.entries()) {
    const childPlaylist = await fetchText(playlistUrl);
    const localFileName = `child-${String(index + 1).padStart(2, '0')}.m3u8`;
    const localPath = path.join(tempDir, localFileName);
    const rewritten = rewriteLeafPlaylist(childPlaylist, playlistUrl);
    await fs.writeFile(localPath, rewritten, 'utf8');
    localNameByRemoteUrl.set(playlistUrl, localFileName);
  }

  const rewrittenMaster = rewriteMasterPlaylist(masterPlaylist, masterUrl, localNameByRemoteUrl);
  const localMasterPath = path.join(tempDir, 'master.m3u8');
  await fs.writeFile(localMasterPath, rewrittenMaster, 'utf8');

  return { localMasterPath };
}

function collectChildPlaylistUrls(masterPlaylist, masterUrl) {
  const urls = new Set();

  for (const line of splitLines(masterPlaylist)) {
    const trimmedLine = line.trim();

    if (!trimmedLine) {
      continue;
    }

    if (!trimmedLine.startsWith('#')) {
      if (looksLikePlaylistReference(trimmedLine)) {
        urls.add(resolveSignedUrl(trimmedLine, masterUrl));
      }
      continue;
    }

    for (const uri of extractUriAttributes(trimmedLine)) {
      if (looksLikePlaylistReference(uri)) {
        urls.add(resolveSignedUrl(uri, masterUrl));
      }
    }
  }

  return [...urls];
}

function rewriteMasterPlaylist(masterPlaylist, masterUrl, localNameByRemoteUrl) {
  return splitLines(masterPlaylist)
    .map((line) => {
      const trimmedLine = line.trim();

      if (!trimmedLine) {
        return '';
      }

      if (trimmedLine.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_fullMatch, uri) => {
          const resolved = resolveSignedUrl(uri, masterUrl);
          return `URI="${localNameByRemoteUrl.get(resolved) ?? resolved}"`;
        });
      }

      const resolved = resolveSignedUrl(trimmedLine, masterUrl);
      return localNameByRemoteUrl.get(resolved) ?? resolved;
    })
    .join('\n');
}

function rewriteLeafPlaylist(playlistText, playlistUrl) {
  return splitLines(playlistText)
    .map((line) => {
      const trimmedLine = line.trim();

      if (!trimmedLine) {
        return '';
      }

      if (trimmedLine.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_fullMatch, uri) => `URI="${resolveSignedUrl(uri, playlistUrl)}"`);
      }

      return resolveSignedUrl(trimmedLine, playlistUrl);
    })
    .join('\n');
}

function resolveSignedUrl(resource, baseUrl) {
  const base = new URL(baseUrl);
  const resolved = new URL(resource, base);

  if (!resolved.search && base.search) {
    resolved.search = base.search;
  }

  return resolved.toString();
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: fetchHeaders,
    redirect: 'follow',
  });

  if (!response.ok) {
    throw new Error(`Request failed for ${url} with HTTP ${response.status}.`);
  }

  return response.text();
}

function buildOutputFileName({ shareUrl, pageHtml, requestedFileName }) {
  const requested = sanitizeFileName(requestedFileName || '');

  if (requested) {
    return requested.toLowerCase().endsWith('.mp4') ? requested : `${requested}.mp4`;
  }

  const title = sanitizeFileName(extractPageTitle(pageHtml) || '');
  const shareId = sanitizeFileName(new URL(shareUrl).pathname.split('/').filter(Boolean).at(-1) || 'video');

  if (title) {
    const collapsedTitle = title.replace(/\s+/g, ' ').trim();
    return `${collapsedTitle.slice(0, 80)}-${shareId}.mp4`;
  }

  return `loom-${shareId}.mp4`;
}

function extractPageTitle(pageHtml) {
  const ogTitleMatch = pageHtml.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);

  if (ogTitleMatch?.[1]) {
    return decodeHtmlEntities(ogTitleMatch[1]);
  }

  const titleMatch = pageHtml.match(/<title>([^<]+)<\/title>/i);

  if (!titleMatch?.[1]) {
    return null;
  }

  return decodeHtmlEntities(titleMatch[1].replace(/\s*\|\s*Loom\s*$/i, '').trim());
}

async function runFfmpeg(inputPath, outputPath, log) {
  await new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-y',
      '-loglevel',
      'warning',
      '-protocol_whitelist',
      'file,http,https,tcp,tls',
      '-allowed_extensions',
      'ALL',
      '-i',
      inputPath,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      outputPath,
    ]);

    child.stderr.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) {
          log(`[ffmpeg] ${line.trim()}`);
        }
      }
    });

    child.on('error', (error) => {
      reject(error);
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`ffmpeg exited with code ${code}.`));
    });
  });
}

async function ensureBinaryAvailable(binaryName) {
  await new Promise((resolve, reject) => {
    const child = spawn(binaryName, ['-version']);

    child.once('error', () => {
      reject(new Error(`${binaryName} is required but was not found on PATH.`));
    });

    child.once('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${binaryName} is installed but did not respond correctly.`));
    });
  });
}

async function findAvailablePath(targetPath) {
  const parsed = path.parse(targetPath);
  let candidatePath = targetPath;
  let counter = 2;

  while (true) {
    try {
      await fs.access(candidatePath, fsConstants.F_OK);
      candidatePath = path.join(parsed.dir, `${parsed.name}-${counter}${parsed.ext}`);
      counter += 1;
    } catch {
      return candidatePath;
    }
  }
}

function splitLines(value) {
  return value.replace(/\r\n/g, '\n').split('\n');
}

function extractUriAttributes(line) {
  return [...line.matchAll(/URI="([^"]+)"/g)].map((match) => match[1]);
}

function looksLikePlaylistReference(value) {
  return value.toLowerCase().includes('.m3u8');
}

function decodeJsonStringFragment(value) {
  return JSON.parse(`"${value.replace(/"/g, '\\"')}"`);
}

function expandHomeDirectory(directoryPath) {
  if (!directoryPath) {
    return directoryPath;
  }

  if (directoryPath === '~') {
    return os.homedir();
  }

  if (directoryPath.startsWith('~/')) {
    return path.join(os.homedir(), directoryPath.slice(2));
  }

  return directoryPath;
}

function sanitizeFileName(value) {
  return value
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}
