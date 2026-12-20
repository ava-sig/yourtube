// Resolve legacy X snapshots for display without changing their saved history.
(() => {
  function handle(comment) {
    const id = String(comment?.authorId || '').replace(/^@/, '').toLowerCase();
    if (id) return id;
    const url = String(comment?.authorUrl || '').match(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/?#]+)/i);
    return (url?.[1] || String(comment?.author || '').match(/^@([\w.]+)/)?.[1] || '').toLowerCase();
  }

  function inferParents(comments, rootId) {
    const parents = new Map();
    const root = comments.find(comment => String(comment.id) === rootId);
    if (!root) return parents;
    const rootAuthor = handle(root);
    const seen = new Map();
    let previous = null;
    for (const comment of comments) {
      const id = String(comment.id || '');
      const author = handle(comment);
      const parent = String(comment.parent || '');
      const evidence = String(comment.parentEvidence || '');
      if (id && id !== rootId && (!parent || parent === rootId) && !['status-link', 'reply-context', 'conversation-group'].includes(evidence)) {
        const mentions = [...String(comment.text || '').matchAll(/(?:^|[^\w@])@([a-z0-9_]{1,15})(?![\w])/gi)]
          .map(match => match[1].toLowerCase());
        const candidates = [...new Set(mentions.filter(name => name !== rootAuthor && name !== author))]
          .flatMap(name => seen.get(name) || []);
        const previousId = String(previous?.id || '');
        if (candidates.includes(previousId)) parents.set(id, previousId);
        else if (candidates.length === 1) parents.set(id, candidates[0]);
        else if (!mentions.length && rootAuthor && author === rootAuthor && previous && handle(previous) !== rootAuthor
          && String(previous.parent || '') === rootId) {
          // X often renders the OP's response immediately after its parent
          // without including the replying-to handle in the displayed text.
          parents.set(id, previousId);
        }
      }
      if (id && author) seen.set(author, [...(seen.get(author) || []), id]);
      previous = comment;
    }
    return parents;
  }
  globalThis.yourtubeXCommentParents = { inferParents };
})();
