// Shared by the X content script and the thread-structure tests.
(() => {
  function assignParents(posts, rootId) {
    const seenByAuthor = new Map();
    const lastInGroup = new Map();
    const result = [];
    for (const post of posts) {
      let parent = '';
      let parentEvidence = 'original';
      if (post.id !== rootId) {
        const explicit = String(post.replyToId || '');
        const previous = post.groupKey ? lastInGroup.get(post.groupKey) : null;
        const mentioned = post.replyToHandle
          ? seenByAuthor.get(String(post.replyToHandle).toLowerCase()) || [] : [];
        if (explicit && explicit !== post.id) {
          parent = explicit;
          parentEvidence = 'status-link';
        } else if (previous && previous.id !== rootId && (!post.replyToHandle
          || String(previous.authorId || '').toLowerCase() === String(post.replyToHandle).toLowerCase())) {
          parent = previous.id;
          parentEvidence = 'conversation-group';
        } else if (mentioned.length === 1) {
          parent = mentioned[0];
          parentEvidence = 'reply-context';
        } else {
          parent = rootId;
          parentEvidence = 'thread-root';
        }
      }
      result.push({ ...post, parent, parentEvidence });
      if (post.groupKey) lastInGroup.set(post.groupKey, post);
      const author = String(post.authorId || '').toLowerCase();
      if (author) {
        const ids = seenByAuthor.get(author) || [];
        if (!ids.includes(post.id)) ids.push(post.id);
        seenByAuthor.set(author, ids);
      }
    }
    return result;
  }
  globalThis.yourtubeXThreadStructure = { assignParents };
})();
