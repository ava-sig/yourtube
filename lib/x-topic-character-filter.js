// English/German letters plus ordinary ASCII punctuation, digits and spaces.
// User overrides take precedence, including for newly observed characters.
const allowed = /^[A-Za-z0-9ÄÖÜäöüßẞ\x20-\x7e\s]$/u;
export const topicCharacters = text => [...new Set(String(text || '').normalize('NFC'))];
export function observeTopicCharacters(db, texts, now = new Date().toISOString()) {
  const insert = db.prepare(`INSERT OR IGNORE INTO x_topic_character_rules
    (character, blocked, source, first_seen) VALUES (?, 1, 'observed', ?)`);
  for (const char of new Set(texts.flatMap(topicCharacters))) {
    if (!allowed.test(char)) insert.run(char, now);
  }
}
export function topicIsBlocked(db, ...texts) {
  const rules = new Map(db.prepare('SELECT character, blocked FROM x_topic_character_rules').all().map(row => [row.character, Boolean(row.blocked)]));
  return texts.flatMap(topicCharacters).some(char => {
    return rules.has(char) ? rules.get(char) : !allowed.test(char);
  });
}
export function setTopicCharacterRule(db, character, blocked, now = new Date().toISOString()) {
  const chars = [...String(character || '').normalize('NFC')];
  if (chars.length !== 1 || typeof blocked !== 'boolean') throw new Error('Provide one character and a blocked setting.');
  db.prepare(`INSERT INTO x_topic_character_rules (character, blocked, source, first_seen)
    VALUES (?, ?, 'user', ?) ON CONFLICT(character) DO UPDATE SET blocked = excluded.blocked, source = 'user'`)
    .run(chars[0], Number(blocked), now);
}
export function listTopicCharacterRules(db) {
  return db.prepare('SELECT character, blocked, source, first_seen AS firstSeen FROM x_topic_character_rules ORDER BY blocked DESC, first_seen DESC, character').all();
}
