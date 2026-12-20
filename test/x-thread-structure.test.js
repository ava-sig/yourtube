import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/x-thread-structure.js';

const { assignParents } = globalThis.yourtubeXThreadStructure;

test('preserves replies inside an X conversation cell', () => {
  const posts = [
    { id: '1', authorId: 'original', groupKey: 'a' },
    { id: '2', authorId: 'reader', groupKey: 'b' },
    { id: '3', authorId: 'original', groupKey: 'b' },
    { id: '4', authorId: 'another', groupKey: 'c' },
    { id: '5', authorId: 'original', groupKey: 'c' }
  ];
  assert.deepEqual(assignParents(posts, '1').map(post => post.parent), ['', '1', '2', '1', '4']);
});

test('prefers explicit status links and respects reply context', () => {
  const posts = [
    { id: '1', authorId: 'original' },
    { id: '2', authorId: 'reader', groupKey: 'a' },
    { id: '3', authorId: 'other', groupKey: 'a', replyToId: '1' },
    { id: '4', authorId: 'original', groupKey: 'a', replyToHandle: 'reader' }
  ];
  const result = assignParents(posts, '1');
  assert.deepEqual(result.map(post => post.parent), ['', '1', '1', '2']);
  assert.equal(result[2].parentEvidence, 'status-link');
  assert.equal(result[3].parentEvidence, 'reply-context');
});

test('does not guess between multiple posts by the same author', () => {
  const result = assignParents([
    { id: '1', authorId: 'original' },
    { id: '2', authorId: 'reader' },
    { id: '3', authorId: 'reader' },
    { id: '4', authorId: 'other', replyToHandle: 'reader' }
  ], '1');
  assert.equal(result[3].parent, '1');
  assert.equal(result[3].parentEvidence, 'thread-root');
});
