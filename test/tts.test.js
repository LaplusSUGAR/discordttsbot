import assert from 'node:assert/strict';
import { test } from 'node:test';
import { speechSegments } from '../src/language.js';
import { openStore } from '../src/store.js';
import { qwenLanguages, voicebox } from '../src/voicebox.js';

test('voice choice enforces sharing and follows profile updates', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setProfile('reader', 'my-voice');
  store.setProfile('friend', 'friend-voice');

  assert.equal(store.voiceFor('reader', false), 'my-voice');
  assert.equal(store.chooseVoice('reader', 'friend', false), false);
  assert.equal(store.chooseVoice('reader', 'friend', true), true);
  assert.equal(store.voiceFor('reader', true), 'friend-voice');
  assert.equal(store.voiceFor('reader', false), 'my-voice');

  store.setShare('friend', true);
  assert.equal(store.chooseVoice('reader', 'friend', false), true);
  store.setProfile('friend', 'updated-voice');
  assert.equal(store.voiceFor('reader', false), 'updated-voice');

  store.setShare('friend', false);
  assert.equal(store.voiceFor('reader', false), 'my-voice');
  assert.equal(store.voiceFor('friend', false), 'updated-voice');
});

test('Voicebox v0.7.1 accepts a profile sample and returns WAV from its streaming route', async () => {
  const seen = [];
  const recording = 'https://cdn.discordapp.com/attachments/test/clip.wav';
  const api = voicebox('http://voicebox.internal', async (url, options) => {
    seen.push([new URL(url), options]);
    switch (new URL(url).pathname) {
      case '/attachments/test/clip.wav':
        return new Response('a sample');
      case '/profiles':
        return Response.json({ id: 'test-id' });
      case '/profiles/test-id/samples':
        return Response.json({ id: 'sample-id' });
      case '/generate/stream':
        return new Response('fake WAV', { headers: { 'content-type': 'audio/wav' } });
      case '/models/load':
        return Response.json({});
      default:
        throw new Error(`Unexpected URL: ${url}`);
    }
  });

  const profile = await api.createProfile('Friend', { name: 'clip.wav', size: 8, url: recording }, '안녕하세요');
  const audio = await api.generate(profile, { text: 'Good evening', language: 'en' }, new AbortController().signal);
  await api.preload();
  assert.equal(audio.toString(), 'fake WAV');
  assert.deepEqual(JSON.parse(seen[1][1].body), {
    name: 'Friend', language: 'ko', default_engine: 'qwen',
  });
  assert.equal(seen[2][1].body.get('reference_text'), '안녕하세요');
  assert.equal(seen[2][1].body.get('file').name, 'sample.wav');
  assert.deepEqual(JSON.parse(seen[3][1].body), {
    profile_id: 'test-id', language: 'en', engine: 'qwen', model_size: '1.7B', text: 'Good evening',
  });
  assert.deepEqual(JSON.parse(seen[4][1].body), { model_name: 'qwen-tts-1.7B' });
});

test('a failed upload removes the incomplete Voicebox profile', async () => {
  const calls = [];
  const api = voicebox('http://voicebox.internal', async (url, options) => {
    const path = new URL(url).pathname;
    calls.push([options.method, path]);
    if (path === '/sample.wav') return new Response('sample');
    if (path === '/profiles') return Response.json({ id: 'incomplete' });
    if (options.method === 'DELETE') return Response.json({});
    return new Response(null, { status: 400 });
  });

  await assert.rejects(api.createProfile('Friend', {
    name: 'sample.wav', size: 6, url: 'https://cdn.discordapp.com/sample.wav',
  }, '안녕하세요'), /HTTP 400/);
  assert.deepEqual(calls.at(-1), ['DELETE', '/profiles/incomplete']);
});

test('language detection switches between Korean, English, and Japanese sentences', () => {
  const segments = speechSegments('안녕하세요! How are you today? 今日はいい天気ですね。');
  assert.deepEqual(segments.map((segment) => segment.language), ['ko', 'en', 'ja']);
});

test('a long sentence is split into ordered segments that keep the detected language', () => {
  const text = '오늘 같이 플레이할 사람을 기다리고 있습니다 '.repeat(9).trim();
  const segments = speechSegments(text);
  assert.ok(segments.length > 1);
  assert.ok(segments.every((segment) => segment.language === 'ko' && segment.text.length <= 100));
  assert.equal(segments.map((segment) => segment.text).join(' '), text);
});

test('Qwen only receives speech segments in its supported languages', () => {
  const segments = speechSegments('안녕하세요! مرحبا!');
  assert.deepEqual(segments.map(({ language }) => language), ['ko', 'ar']);
  assert.deepEqual(segments.filter(({ language }) => qwenLanguages.has(language)), [
    { text: '안녕하세요!', language: 'ko' },
  ]);
});
