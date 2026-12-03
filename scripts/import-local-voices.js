import { backup, DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { MAX_SAMPLES } from '../src/samples.js';
import { openStore } from '../src/store.js';
import { voicebox } from '../src/voicebox.js';

const [sourceFile, destinationFile] = process.argv.slice(2);
if (!sourceFile || !destinationFile) {
  console.error('Usage: npm run import-voices -- <local-voices.sqlite> <new-coordinator.sqlite>');
  process.exit(1);
}
const target = resolve(destinationFile);
const source = new DatabaseSync(resolve(sourceFile), { readOnly: true });
const api = voicebox(process.env.VOICEBOX_URL ?? 'http://127.0.0.1:17601');
let created = false;
let store;
try {
  closeSync(openSync(target, 'wx'));
  created = true;
  await backup(source, target);
  store = openStore(target);
  const imported = [];
  for (const { voiceId } of store.allProfiles()) {
    const existing = await api.listSamples(voiceId);
    if (!existing.length || existing.length > MAX_SAMPLES) {
      throw new Error('An existing Voicebox profile has no samples or exceeds the three-sample limit.');
    }
    const samples = [];
    for (const sample of existing) {
      if (typeof sample.reference_text !== 'string' || !sample.reference_text.trim()) {
        throw new Error('An existing Voicebox sample is missing its transcript.');
      }
      samples.push({
        filename: 'sample.wav',
        transcript: sample.reference_text,
        bytes: await api.downloadSample(sample.id),
      });
    }
    imported.push({ voiceId, samples });
  }
  store.importRecordings(imported);
  console.log(`Imported ${imported.length} voice profiles without changing the original database.`);
} catch (error) {
  store?.close();
  store = undefined;
  if (created) unlinkSync(target);
  throw error;
} finally {
  store?.close();
  source.close();
}
