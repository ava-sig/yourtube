import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/js/x-comment-parents.js';

const { inferParents } = globalThis.yourtubeXCommentParents;

test('nests an OP response after a reader in a legacy X snapshot', () => {
  const comments = [
    { id: '1', authorId: 'ScottyBeamIO' },
    { id: '2', parent: '1', authorId: 'byMirum', text: 'A reader comment' },
    { id: '3', parent: '1', authorId: 'ScottyBeamIO', text: 'A response' },
    { id: '4', parent: '1', authorId: 'CryptoTT83', text: 'Another comment' },
    { id: '5', parent: '1', authorId: 'ScottyBeamIO', text: 'Another response' }
  ];
  assert.deepEqual([...inferParents(comments, '1')], [['3', '2'], ['5', '4']]);
});

test('uses mentioned handles and preserves explicit parent evidence', () => {
  const comments = [
    { id: '1', authorId: 'root' },
    { id: '2', parent: '1', authorId: 'reader' },
    { id: '3', parent: '1', authorId: 'other' },
    { id: '4', parent: '1', authorId: 'root', text: 'Thanks @reader for this' },
    { id: '5', parent: '1', parentEvidence: 'status-link', authorId: 'root', text: '@reader reply' }
  ];
  assert.deepEqual([...inferParents(comments, '1')], [['4', '2']]);
});

test('leaves ambiguous mentions unassigned', () => {
  const comments = [
    { id: '1', authorId: 'root' },
    { id: '2', parent: '1', authorId: 'reader' },
    { id: '3', parent: '1', authorId: 'reader' },
    { id: '4', parent: '1', authorId: 'other' },
    { id: '5', parent: '1', authorId: 'third', text: '@reader hello' }
  ];
  assert.equal(inferParents(comments, '1').has('5'), false);
});
