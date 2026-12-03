import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readBytes, UserError } from './samples.js';

const LEASE_MS = 18_000;
const MAX_WAV_BYTES = 16 * 1024 * 1024;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const key = () => randomBytes(32).toString('hex');

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createCoordinator(store, { isMember, now = () => performance.now() }) {
  let active;
  let inFlight;
  const queue = [];

  function settle(job, error, wav) {
    job.signal.removeEventListener('abort', job.cancel);
    if (error) job.reject(error);
    else job.resolve(wav);
  }

  function release() {
    active = undefined;
    const error = new Error('The synthesis PC disconnected.');
    if (inFlight) settle(inFlight, error);
    inFlight = undefined;
    queue.splice(0).forEach((job) => settle(job, error));
  }

  function expire() {
    if (active && now() >= active.expires) release();
  }

  function authorize(token) {
    expire();
    if (!active || active.token !== token) throw new RequestError(401, 'The worker lease has expired.');
    return active;
  }

  function assigned(jobId) {
    if (!inFlight || inFlight.id !== jobId) throw new RequestError(404, 'The job is no longer active.');
    return inFlight;
  }

  const expiryTimer = setInterval(expire, 1000);
  expiryTimer.unref();

  function issueCredential(userId) {
    const credential = key();
    store.setWorkerCredential(userId, digest(credential));
    if (active?.userId === userId) release();
    return credential;
  }

  function generate(voiceId, { text, language }, signal) {
    expire();
    if (!active?.ready) return Promise.reject(new UserError('음성 합성을 시작할 준비가 된 PC가 없습니다.'));
    if (queue.length >= 8) return Promise.reject(new UserError('음성 합성 대기열이 가득 찼습니다.'));
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const job = { id: randomUUID(), voiceId, text, language, signal, resolve, reject };
      job.cancel = () => {
        const index = queue.indexOf(job);
        if (index >= 0) queue.splice(index, 1);
        if (inFlight === job) inFlight = undefined;
        settle(job, signal.reason);
      };
      signal.addEventListener('abort', job.cancel, { once: true });
      queue.push(job);
    });
  }

  async function handle(request, response) {
    const method = request.method;
    const route = request.url;
    const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization ?? '')?.[1];
    if (method === 'GET' && route === '/health') {
      expire();
      return send(response, 200, { ready: true, workerConnected: Boolean(active), workerReady: Boolean(active?.ready) });
    }
    if (method === 'POST' && route === '/v1/claim') {
      const userId = token && store.workerUser(digest(token));
      if (!userId || !await isMember(userId)) throw new RequestError(403, 'Worker access was denied.');
      if (store.workerUser(digest(token)) !== userId) throw new RequestError(403, 'Worker access was revoked.');
      expire();
      if (active) throw new RequestError(409, 'Another PC is already generating speech.');
      active = { userId, token: key(), expires: now() + LEASE_MS, memberCheck: now() + 60_000, ready: false };
      return send(response, 200, { token: active.token });
    }
    const lease = authorize(token);
    if (method === 'POST' && route === '/v1/heartbeat') {
      if (now() >= lease.memberCheck) {
        const allowed = await isMember(lease.userId);
        authorize(token);
        if (!allowed) {
          release();
          throw new RequestError(403, 'Worker access was revoked.');
        }
        lease.memberCheck = now() + 60_000;
      }
      lease.expires = now() + LEASE_MS;
      return send(response, 204);
    }
    if (method === 'POST' && route === '/v1/release') {
      release();
      return send(response, 204);
    }
    if (method === 'POST' && route === '/v1/ready') {
      lease.ready = true;
      return send(response, 204);
    }
    if (method === 'GET' && route === '/v1/jobs') {
      if (!lease.ready || inFlight || queue.length === 0) return send(response, 204);
      inFlight = queue.shift();
      const { id, text, language, voiceId } = inFlight;
      return send(response, 200, { id, text, language, voiceId, revision: store.sampleCount(voiceId) });
    }
    const match = /^\/v1\/jobs\/([a-f0-9-]+)\/(samples|result|failure)$/.exec(route);
    if (!match) throw new RequestError(404, 'Unknown worker route.');
    const [, jobId, action] = match;
    const job = assigned(jobId);
    if (method === 'GET' && action === 'samples') {
      const samples = store.recordings(job.voiceId).map(({ filename, transcript, bytes }) => ({
        filename, transcript, bytes: Buffer.from(bytes).toString('base64'),
      }));
      return send(response, 200, samples);
    }
    if (method === 'POST' && action === 'result') {
      const wav = await readBytes(request, MAX_WAV_BYTES);
      authorize(token);
      assigned(jobId);
      if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
          wav.toString('ascii', 8, 12) !== 'WAVE') throw new RequestError(400, 'Expected WAV audio.');
      inFlight = undefined;
      settle(job, null, wav);
      return send(response, 204);
    }
    if (method === 'POST' && action === 'failure') {
      inFlight = undefined;
      settle(job, new Error('The synthesis PC could not generate audio.'));
      return send(response, 204);
    }
    throw new RequestError(404, 'Unknown worker route.');
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      const status = error.status ?? (error instanceof UserError ? 413 : 500);
      if (status === 500) console.error('Worker coordinator request failed:', error.message);
      if (!response.headersSent && !response.destroyed) {
        send(response, status, status === 500 ? { error: 'Coordinator request failed.' } : { error: error.message });
      }
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.once('close', () => {
    clearInterval(expiryTimer);
    release();
  });
  return { server, generate, issueCredential };
}

function send(response, status, body) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}
