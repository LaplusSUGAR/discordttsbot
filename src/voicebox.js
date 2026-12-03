import { MAX_SAMPLE_BYTES, readBytes } from './samples.js';

const modelSize = '1.7B';
export const qwenLanguages = new Set(['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it']);

export function voicebox(baseUrl, fetchRequest = fetch) {
  async function request(path, options = {}) {
    const response = await fetchRequest(new URL(path, baseUrl), {
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
      ...options,
    });
    if (!response.ok) throw new Error(`Voicebox ${path} returned HTTP ${response.status}`);
    return response;
  }

  function postJson(path, body, signal) {
    const options = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    };
    if (signal) options.signal = signal;
    return request(path, options);
  }

  return {
    async preload(signal = new AbortController().signal) {
      await postJson('/models/load', { model_name: 'qwen-tts-1.7B' },
        AbortSignal.any([signal, AbortSignal.timeout(300_000)]));
    },
    async createProfile(label, samples) {
      const profile = await (await postJson('/profiles', {
        name: label, language: 'ko', default_engine: 'qwen',
      })).json();
      if (typeof profile.id !== 'string' || !profile.id) throw new Error('Voicebox did not return a profile ID');
      try {
        for (const sample of samples) await this.addSample(profile.id, sample);
      } catch (error) {
        await this.deleteProfile(profile.id).catch(() => {});
        throw error;
      }
      return profile.id;
    },
    async addSample(profileId, sample) {
      const body = new FormData();
      body.set('reference_text', sample.transcript);
      body.set('file', new Blob([sample.bytes]), sample.filename);
      await request(`/profiles/${encodeURIComponent(profileId)}/samples`, { method: 'POST', body });
    },
    async listSamples(profileId) {
      return (await request(`/profiles/${encodeURIComponent(profileId)}/samples`)).json();
    },
    async downloadSample(sampleId) {
      const response = await request(`/samples/${encodeURIComponent(sampleId)}`);
      return readBytes(response, MAX_SAMPLE_BYTES);
    },
    async deleteProfile(profileId, signal) {
      await request(`/profiles/${encodeURIComponent(profileId)}`, {
        method: 'DELETE',
        ...(signal && { signal }),
      });
    },
    async generate(profileId, { text, language }, sessionSignal) {
      const signal = AbortSignal.any([sessionSignal, AbortSignal.timeout(90_000)]);
      const response = await postJson('/generate/stream', {
        profile_id: profileId,
        language,
        engine: 'qwen',
        model_size: modelSize,
        text,
      }, signal);
      if (!response.headers.get('content-type')?.startsWith('audio/wav')) {
        throw new Error('Voicebox did not return WAV audio');
      }
      return Buffer.from(await response.arrayBuffer());
    },
  };
}
