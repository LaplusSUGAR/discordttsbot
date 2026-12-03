export class UserError extends Error {}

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
    async preload() {
      await postJson('/models/load', { model_name: 'qwen-tts-1.7B' }, AbortSignal.timeout(300_000));
    },
    async createProfile(label, attachment, transcript) {
      const suffix = attachment.name.match(/\.(wav|mp3|m4a|ogg|flac|aac|webm|opus)$/i)?.[0];
      const maxBytes = 10 * 1024 * 1024;
      if (!suffix || attachment.size > maxBytes) {
        throw new UserError('10MB 이하의 WAV, MP3, M4A, OGG, FLAC, AAC, WebM 또는 Opus 파일을 올려 주세요.');
      }
      const url = new URL(attachment.url);
      if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) {
        throw new UserError('Discord에 직접 첨부한 음성 파일을 사용해 주세요.');
      }
      const source = await fetchRequest(url, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
      if (!source.ok) throw new UserError('첨부 파일을 가져오지 못했습니다. 다시 올려 주세요.');
      const sample = await source.blob();
      if (!sample.size || sample.size > maxBytes) throw new UserError('음성 파일의 크기를 확인해 주세요.');
      const profile = await (await postJson('/profiles', {
        name: label, language: 'ko', default_engine: 'qwen',
      })).json();
      if (typeof profile.id !== 'string' || !profile.id) throw new Error('Voicebox did not return a profile ID');
      const body = new FormData();
      body.set('reference_text', transcript);
      body.set('file', sample, `sample${suffix}`);
      try {
        await request(`/profiles/${encodeURIComponent(profile.id)}/samples`, { method: 'POST', body });
      } catch (error) {
        await this.deleteProfile(profile.id).catch(() => {});
        throw error;
      }
      return profile.id;
    },
    async deleteProfile(profileId) {
      await request(`/profiles/${encodeURIComponent(profileId)}`, { method: 'DELETE' });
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
