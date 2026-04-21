const form = document.querySelector('#download-form');
const shareUrlInput = document.querySelector('#share-url');
const fileNameInput = document.querySelector('#file-name');
const outputDirInput = document.querySelector('#output-dir');
const submitButton = document.querySelector('#submit-button');
const statusPill = document.querySelector('#status-pill');
const outputPath = document.querySelector('#output-path');
const fileSize = document.querySelector('#file-size');
const downloadLink = document.querySelector('#download-link');
const downloadPlaceholder = document.querySelector('#download-placeholder');
const errorMessage = document.querySelector('#error-message');
const logOutput = document.querySelector('#log-output');

let activeJobId = null;
let pollHandle = null;

boot();

async function boot() {
  await loadConfig();
  form.addEventListener('submit', onSubmit);
}

async function loadConfig() {
  try {
    const response = await fetch('/api/config');
    const data = await response.json();
    outputDirInput.value = data.defaultOutputDir;
  } catch {
    outputDirInput.value = '~/Downloads/loom-videos';
  }
}

async function onSubmit(event) {
  event.preventDefault();

  clearPolling();
  setBusy(true);
  clearError();
  renderIdleRun();

  try {
    const response = await fetch('/api/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        shareUrl: shareUrlInput.value.trim(),
        fileName: fileNameInput.value.trim(),
        outputDir: outputDirInput.value.trim(),
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || 'Unable to start the download job.');
    }

    activeJobId = data.job.id;
    renderJob(data.job);
    pollHandle = window.setInterval(pollJob, 1500);
    await pollJob();
  } catch (error) {
    setBusy(false);
    showError(error instanceof Error ? error.message : 'Unable to start the job.');
  }
}

async function pollJob() {
  if (!activeJobId) {
    return;
  }

  try {
    const response = await fetch(`/api/jobs/${activeJobId}`);
    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || 'Unable to fetch job status.');
    }

    renderJob(data.job);

    if (data.job.status === 'completed' || data.job.status === 'failed') {
      clearPolling();
      setBusy(false);
    }
  } catch (error) {
    clearPolling();
    setBusy(false);
    showError(error instanceof Error ? error.message : 'Polling failed.');
  }
}

function renderJob(job) {
  statusPill.textContent = capitalize(job.status);
  statusPill.className = `status-pill ${job.status}`;
  submitButton.textContent = job.status === 'running' ? 'Downloading...' : 'Download video';

  outputPath.textContent = job.outputPath || 'Preparing output path...';
  fileSize.textContent = job.fileSizeBytes ? formatBytes(job.fileSizeBytes) : '-';

  const lines = job.logs?.map((entry) => `[${formatTime(entry.at)}] ${entry.message}`) || [];
  logOutput.textContent = lines.length > 0 ? lines.join('\n') : 'Waiting for log output...';
  logOutput.scrollTop = logOutput.scrollHeight;

  if (job.status === 'completed') {
    downloadLink.hidden = false;
    downloadPlaceholder.hidden = true;
    downloadLink.href = `/api/jobs/${job.id}/file`;
    downloadLink.download = job.fileName || '';
  } else {
    downloadLink.hidden = true;
    downloadLink.removeAttribute('href');
    downloadPlaceholder.hidden = false;
  }

  if (job.error) {
    showError(job.error);
  } else {
    clearError();
  }
}

function renderIdleRun() {
  statusPill.textContent = 'Queued';
  statusPill.className = 'status-pill queued';
  outputPath.textContent = 'Preparing job...';
  fileSize.textContent = '-';
  downloadLink.hidden = true;
  downloadPlaceholder.hidden = false;
  logOutput.textContent = 'Waiting for the server to start the job...';
}

function showError(message) {
  errorMessage.hidden = false;
  errorMessage.textContent = message;
}

function clearError() {
  errorMessage.hidden = true;
  errorMessage.textContent = '';
}

function setBusy(isBusy) {
  submitButton.disabled = isBusy;
  submitButton.textContent = isBusy ? 'Starting...' : 'Download video';
}

function clearPolling() {
  if (pollHandle) {
    window.clearInterval(pollHandle);
    pollHandle = null;
  }
}

function formatBytes(value) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = value;
  let unitIndex = 0;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }

  return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function capitalize(value) {
  if (!value) {
    return '';
  }

  return value.charAt(0).toUpperCase() + value.slice(1);
}
