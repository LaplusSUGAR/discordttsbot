import { DatabaseSync } from 'node:sqlite';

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

  function accessibleVoice(userId, speakerId, admin) {
    const voice = profile.get(speakerId);
    if (voice && (userId === speakerId || admin || voice.shared)) return voice.voiceId;
  }

  return {
    getProfile: (userId) => profile.get(userId),
    setProfile: (userId, voiceId) => save.run(userId, voiceId),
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
