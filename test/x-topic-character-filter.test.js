import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { observeTopicCharacters, topicIsBlocked, setTopicCharacterRule, listTopicCharacterRules } from '../lib/x-topic-character-filter.js';

test('English and German are allowed, other observed characters are editable', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    assert.equal(topicIsBlocked(db, '#DobrindtRücktritt', 'News 2026'), false);
    assert.equal(topicIsBlocked(db, '#東京'), true);
    observeTopicCharacters(db, ['#東京', 'café', 'Deutsch äöüß']);
    assert.deepEqual(listTopicCharacterRules(db).map(r => r.character).sort(), ['京', '東', 'é'].sort());
    setTopicCharacterRule(db, '東', false);
    setTopicCharacterRule(db, '京', false);
    observeTopicCharacters(db, ['東京']);
    assert.equal(topicIsBlocked(db, '東京'), false);
    setTopicCharacterRule(db, '#', true);
    assert.equal(topicIsBlocked(db, '#News'), true);
    assert.throws(() => setTopicCharacterRule(db, 'two', true));
  } finally { db.close(); }
});
