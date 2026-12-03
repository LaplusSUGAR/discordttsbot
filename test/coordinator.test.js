import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createCoordinator } from '../src/coordinator.js';
import { openStore } from '../src/store.js';

const sample = (transcript) => ({ transcript, filename: 'sample.wav', bytes: Buffer.from('test') });

test('adding two samples retains the first and rejects a fourth', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setProfile('owner', 'voice');
  store.importRecordings([{ voiceId: 'voice', samples: [sample('first')] }]);
  assert.equal(store.appendRecording('voice', sample('second')), true);
  assert.equal(store.appendRecording('voice', sample('third')), true);
  assert.equal(store.appendRecording('voice', sample('fourth')), false);
  assert.deepEqual(store.recordings('voice').map(({ transcript }) => transcript), ['first', 'second', 'third']);
});

test('coordinator admits one worker and hands off saved profile and settings after lease expiry', async (t) => {
  const store = openStore(':memory:');
  let time = 0;
  const coordinator = createCoordinator(store, {
    now: () => time,
    isMember: async (userId) => userId === 'a' || userId === 'b',
  });
  coordinator.server.listen(0, '127.0.0.1');
  await once(coordinator.server, 'listening');
  t.after(async () => {
    coordinator.server.close();
    coordinator.server.closeAllConnections();
    await once(coordinator.server, 'close');
    store.close();
  });
  const base = `http://127.0.0.1:${coordinator.server.address().port}`;
  const call = (path, token, method = 'GET', body) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}` }, body,
  });
  const keyA = coordinator.issueCredential('a');
  const keyB = coordinator.issueCredential('b');
  const outsider = coordinator.issueCredential('outsider');
  assert.equal((await call('/v1/claim', outsider, 'POST')).status, 403);

  const claims = await Promise.all([
    call('/v1/claim', keyA, 'POST'),
    call('/v1/claim', keyB, 'POST'),
  ]);
  assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 409]);
  const winner = claims.findIndex(({ status }) => status === 200);
  const oldLease = (await claims[winner].json()).token;
  const otherKey = [keyA, keyB][1 - winner];

  store.replaceRecordings('speaker', 'profile-1', [sample('reference one')]);
  store.setShare('speaker', true);
  assert.equal(store.chooseVoice('listener', 'speaker', false), true);
  const signal = new AbortController().signal;
  await assert.rejects(coordinator.generate('profile-1', { text: 'wait', language: 'en' }, signal), /준비/);
  assert.equal((await call('/v1/ready', oldLease, 'POST')).status, 204);
  const oldJobResult = coordinator.generate(store.voiceFor('listener', false), { text: 'first', language: 'en' }, signal);
  const rejected = assert.rejects(oldJobResult, /disconnected/);
  const oldJob = await (await call('/v1/jobs', oldLease)).json();
  assert.equal((await call('/v1/jobs', oldLease)).status, 204);

  time += 20_000;
  const nextClaim = await call('/v1/claim', otherKey, 'POST');
  assert.equal(nextClaim.status, 200);
  await rejected;
  const nextLease = (await nextClaim.json()).token;
  assert.equal((await call(`/v1/jobs/${oldJob.id}/failure`, oldLease, 'POST')).status, 401);
  assert.equal((await call('/v1/heartbeat', nextLease, 'POST')).status, 204);
  assert.equal((await call('/v1/ready', nextLease, 'POST')).status, 204);
  assert.equal((await call('/v1/claim', [keyA, keyB][winner], 'POST')).status, 409);

  const expected = Buffer.alloc(64);
  expected.write('RIFF');
  expected.write('WAVE', 8);
  const nextAudio = coordinator.generate(store.voiceFor('listener', false), { text: 'next', language: 'en' }, signal);
  const job = await (await call('/v1/jobs', nextLease)).json();
  assert.equal(job.voiceId, 'profile-1');
  const receivedSamples = await (await call(`/v1/jobs/${job.id}/samples`, nextLease)).json();
  assert.equal(receivedSamples[0].transcript, 'reference one');
  assert.equal((await call(`/v1/jobs/${job.id}/result`, nextLease, 'POST', expected)).status, 204);
  assert.deepEqual(await nextAudio, expected);
  assert.equal((await call('/v1/release', nextLease, 'POST')).status, 204);
  assert.equal((await call('/v1/claim', [keyA, keyB][winner], 'POST')).status, 200);
});
