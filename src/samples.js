export class UserError extends Error {}

export const MAX_SAMPLES = 3;
export const MAX_SAMPLE_BYTES = 10 * 1024 * 1024;
export const AUDIO_EXTENSIONS = /\.(wav|mp3|m4a|ogg|flac|aac|webm|opus)$/i;

export async function discordSample(attachment, transcript, fetchRequest = fetch) {
  const suffix = attachment.name.match(AUDIO_EXTENSIONS)?.[0];
  if (!suffix || attachment.size > MAX_SAMPLE_BYTES) {
    throw new UserError('10MB 이하의 WAV, MP3, M4A, OGG, FLAC, AAC, WebM 또는 Opus 파일을 올려 주세요.');
  }
  const url = new URL(attachment.url);
  if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) {
    throw new UserError('Discord에 직접 첨부한 음성 파일을 사용해 주세요.');
  }
  const response = await fetchRequest(url, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
  if (!response.ok) throw new UserError('첨부 파일을 가져오지 못했습니다. 다시 올려 주세요.');
  const bytes = await readBytes(response, MAX_SAMPLE_BYTES);
  if (!bytes.length) throw new UserError('음성 파일의 크기를 확인해 주세요.');
  return { filename: `sample${suffix}`, transcript, bytes };
}

export async function readBytes(message, limit) {
  const parts = [];
  let size = 0;
  for await (const part of message.body ?? message) {
    size += part.length;
    if (size > limit) throw new UserError('첨부 파일 또는 응답 크기가 제한을 초과했습니다.');
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}
