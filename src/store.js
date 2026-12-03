import { DatabaseSync } from 'node:sqlite';
import { MAX_SAMPLES } from './samples.js';

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      user_id TEXT PRIMARY KEY,
      voice_id TEXT NOT NULL,
      shared INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS preferences (
      user_id TEXT PRIMARY KEY,
      speaker_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recordings (
      voice_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 3),
      filename TEXT NOT NULL,
      transcript TEXT NOT NULL,
      audio BLOB NOT NULL,
      PRIMARY KEY (voice_id, position)
    );
    CREATE TABLE IF NOT EXISTS worker_credentials (
      user_id TEXT PRIMARY KEY,
      digest TEXT NOT NULL UNIQUE
    );
  `);
  const profile = db.prepare('SELECT voice_id AS voiceId, shared FROM profiles WHERE user_id = ?');
  const preference = db.prepare('SELECT speaker_id AS speakerId FROM preferences WHERE user_id = ?');
  const save = db.prepare(`
    INSERT INTO profiles (user_id, voice_id) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET voice_id = excluded.voice_id
  `);
  const share = db.prepare('UPDATE profiles SET shared = ? WHERE user_id = ?');
  const select = db.prepare(`
    INSERT INTO preferences VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET speaker_id = excluded.speaker_id
  `);
  const listProfiles = db.prepare('SELECT user_id AS userId, voice_id AS voiceId FROM profiles ORDER BY user_id');
  const recordings = db.prepare(`
    SELECT filename, transcript, audio AS bytes FROM recordings WHERE voice_id = ? ORDER BY position
  `);
  const count = db.prepare('SELECT count(*) AS total FROM recordings WHERE voice_id = ?');
  const forget = db.prepare('DELETE FROM recordings WHERE voice_id = ?');
  const insert = db.prepare('INSERT INTO recordings VALUES (?, ?, ?, ?, ?)');
  const append = db.prepare(`
    INSERT INTO recordings
    SELECT ?, coalesce(max(position), 0) + 1, ?, ?, ? FROM recordings
    WHERE voice_id = ? HAVING count(*) < ?
  `);
  const getWorker = db.prepare('SELECT user_id AS userId FROM worker_credentials WHERE digest = ?');
  const saveWorker = db.prepare(`
    INSERT INTO worker_credentials VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET digest = excluded.digest
  `);

  function transaction(perform) {
    db.exec('BEGIN IMMEDIATE');
    try {
      perform();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function putRecordings(voiceId, samples) {
    if (!samples.length || samples.length > MAX_SAMPLES) throw new Error('Invalid sample count');
    samples.forEach(({ filename, transcript, bytes }, index) => {
      insert.run(voiceId, index + 1, filename, transcript, bytes);
    });
  }

  function accessibleVoice(userId, speakerId, admin) {
    const voice = profile.get(speakerId);
    if (voice && (userId === speakerId || admin || voice.shared)) return voice.voiceId;
  }

  return {
    getProfile: (userId) => profile.get(userId),
    setProfile: (userId, voiceId) => save.run(userId, voiceId),
    allProfiles: () => listProfiles.all(),
    recordings: (voiceId) => recordings.all(voiceId),
    sampleCount: (voiceId) => count.get(voiceId).total,
    appendRecording(voiceId, { filename, transcript, bytes }) {
      return append.run(voiceId, filename, transcript, bytes, voiceId, MAX_SAMPLES).changes > 0;
    },
    replaceRecordings(userId, voiceId, samples) {
      transaction(() => {
        const previous = profile.get(userId);
        putRecordings(voiceId, samples);
        save.run(userId, voiceId);
        if (previous) forget.run(previous.voiceId);
      });
    },
    importRecordings(profileSamples) {
      transaction(() => {
        for (const { voiceId, samples } of profileSamples) {
          if (count.get(voiceId).total === 0) putRecordings(voiceId, samples);
        }
      });
    },
    workerUser: (digest) => getWorker.get(digest)?.userId,
    setWorkerCredential: (userId, digest) => saveWorker.run(userId, digest),
    setShare: (userId, shared) => share.run(Number(shared), userId).changes > 0,
    chooseVoice(userId, speakerId, admin) {
      if (!accessibleVoice(userId, speakerId, admin)) return false;
      select.run(userId, speakerId);
      return true;
    },
    voiceFor(userId, admin) {
      const chosen = preference.get(userId)?.speakerId ?? userId;
      return accessibleVoice(userId, chosen, admin) ?? profile.get(userId)?.voiceId;
    },
    close: () => db.close(),
  };
}
