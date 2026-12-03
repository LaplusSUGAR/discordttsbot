import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_SAMPLE_BYTES, MAX_SAMPLES, readBytes } from './samples.js';
import { voicebox } from './voicebox.js';

const workerKey = process.env.TTS_WORKER_KEY;
if (!process.env.TTS_COORDINATOR_URL || !/^[0-9a-f]{64}$/.test(workerKey ?? '')) {
  throw new Error('Set TTS_COORDINATOR_URL and TTS_WORKER_KEY in .env.worker.');
}
const coordinator = new URL(process.env.TTS_COORDINATOR_URL);
if (coordinator.protocol !== 'https:' &&
    !(coordinator.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(coordinator.hostname))) {
  throw new Error('Use HTTPS for a remote synthesis coordinator.');
}
const backendUrl = new URL(process.env.TTS_WORKER_VOICEBOX_URL ?? 'http://127.0.0.1:17602');
if (backendUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(backendUrl.hostname)) {
  throw new Error('The synthesis worker requires a loopback Voicebox server.');
}
const runtime = resolve(process.env.TTS_WORKER_DATA_DIR ?? 'data/voice-worker');
const api = voicebox(backendUrl);
const stop = new AbortController();
const cache = new Map();
const maxBundleBytes = Math.ceil(MAX_SAMPLE_BYTES * 4 / 3) * MAX_SAMPLES + 65_536;
let backend;
let token;
let heartbeat;
let stoppingBySignal = false;

class HttpError extends Error {
  constructor(status) {
    super(`Coordinator request returned HTTP ${status}`);
    this.status = status;
  }
}

async function request(path, credential, { method = 'GET', body, signal = stop.signal } = {}) {
  const response = await fetch(new URL(path, coordinator), {
    method,
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    redirect: 'error',
    headers: {
      authorization: `Bearer ${credential}`,
      ...(body ? { 'content-type': 'audio/wav' } : {}),
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(response.status);
  }
  return response;
}

async function backendReady() {
  try {
    const response = await fetch(new URL('/health', backendUrl), {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok && (await response.json()).status === 'healthy';
  } catch {
    return false;
  }
}

async function startBackend() {
  if (await backendReady()) return;
  if (process.platform !== 'win32' && !process.env.TTS_WORKER_VOICEBOX_EXECUTABLE) {
    throw new Error('Start the local Voicebox API before starting the worker.');
  }
  const executable = process.env.TTS_WORKER_VOICEBOX_EXECUTABLE ??
    join(process.env.APPDATA, 'sh.voicebox.app', 'backends', 'cuda', 'voicebox-server-cuda.exe');
  mkdirSync(runtime, { recursive: true });
  const stdout = openSync(join(runtime, 'voicebox.log'), 'w');
  const stderr = openSync(join(runtime, 'voicebox-error.log'), 'w');
  try {
    backend = spawn(executable, [
      '--host', '127.0.0.1', '--port', backendUrl.port,
      '--data-dir', join(runtime, 'voicebox-data'),
    ], {
      cwd: runtime,
      windowsHide: true,
      stdio: ['ignore', stdout, stderr],
      env: { ...process.env, TMP: runtime, TEMP: runtime, PYINSTALLER_RESET_ENVIRONMENT: '1' },
    });
    backend.once('error', () => stop.abort(new Error('Voicebox could not start. Confirm the CUDA backend is installed.')));
    backend.once('exit', () => stop.abort(new Error('The local Voicebox process stopped.')));
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const deadline = performance.now() + 90_000;
  while (!(await backendReady())) {
    if (performance.now() >= deadline) throw new Error('Voicebox startup timed out. Check the worker log.');
    await sleep(1000, undefined, { signal: stop.signal });
  }
}

async function keepLease() {
  while (!stop.signal.aborted) {
    await sleep(4000, undefined, { signal: stop.signal });
    await request('/v1/heartbeat', token, { method: 'POST' });
  }
}

async function workerProfile(job) {
  const previous = cache.get(job.voiceId);
  if (previous?.revision === job.revision) return previous.id;
  const response = await request(`/v1/jobs/${job.id}/samples`, token);
  const bundle = JSON.parse((await readBytes(response, maxBundleBytes)).toString());
  if (!bundle.length || bundle.length > MAX_SAMPLES) throw new Error('The coordinator returned invalid samples.');
  const samples = bundle.map((sample) => ({ ...sample, bytes: Buffer.from(sample.bytes, 'base64') }));
  const id = await api.createProfile(`Discord TTS worker ${randomUUID()}`, samples);
  cache.set(job.voiceId, { id, revision: job.revision });
  if (previous) await api.deleteProfile(previous.id).catch(() => {});
  return id;
}

async function run() {
  const claimed = await request('/v1/claim', workerKey, { method: 'POST' });
  token = (await claimed.json()).token;
  heartbeat = keepLease().catch((error) => stop.abort(error));
  console.log('This PC is assigned. Starting the local Voicebox model...');
  await startBackend();
  await api.preload(stop.signal);
  await request('/v1/ready', token, { method: 'POST' });
  console.log('Ready to synthesize. Close this window or press Ctrl+C to release this PC.');

  while (!stop.signal.aborted) {
    const response = await request('/v1/jobs', token);
    if (response.status === 204) {
      await sleep(350, undefined, { signal: stop.signal });
      continue;
    }
    const job = await response.json();
    try {
      const profileId = await workerProfile(job);
      const wav = await api.generate(profileId, job, stop.signal);
      await request(`/v1/jobs/${job.id}/result`, token, { method: 'POST', body: wav });
    } catch (error) {
      stop.signal.throwIfAborted();
      if (error instanceof HttpError && [401, 403].includes(error.status)) throw error;
      if (error instanceof HttpError && error.status === 404) continue;
      console.error('Synthesis failed:', error.message);
      await request(`/v1/jobs/${job.id}/failure`, token, { method: 'POST' }).catch((failure) => {
        if (failure.status !== 404) throw failure;
      });
    }
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    stoppingBySignal = true;
    stop.abort();
  });
}

try {
  await run();
} catch (error) {
  if (!stoppingBySignal) {
    const reason = stop.signal.reason ?? error;
    if (reason instanceof HttpError && reason.status === 409) {
      console.log('Another PC is already assigned. This PC did not start Voicebox.');
    } else {
      console.error(reason.message);
      process.exitCode = 1;
    }
  }
} finally {
  stop.abort();
  await heartbeat;
  await Promise.allSettled([...cache.values()].map(({ id }) => api.deleteProfile(id, AbortSignal.timeout(2500))));
  if (backend?.pid && backend.exitCode === null) backend.kill();
  if (token) {
    await request('/v1/release', token, { method: 'POST', signal: AbortSignal.timeout(2000) }).catch(() => {});
  }
}
