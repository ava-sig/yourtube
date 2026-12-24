(() => {
  if (window.__yourtubeExternalMediaControls) return;
  window.__yourtubeExternalMediaControls = true;

  const postStates = new Map();
  const automaticXAcquisitionTasks = new Map();
  const articleControls = new WeakMap();
  const liveControls = new Set();
  const statusPath = /\/(?:@?[\p{L}\p{N}._-]{1,100}\/status\/|i\/(?:web\/)?status\/)(\d+)(?:\/video\/\d+)?\/?/u;
  const postContainerSelector = '[data-testid="tweet"], article[role="article"], article';
  const playerSelector = '[data-testid="videoPlayer"], [data-testid="videoComponent"], video';
  const videoThumbnailPattern = /(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|video_thumb)/i;
  let scanTimer = 0;
  let contextInvalidated = false;
  let replyCaptureTimer = 0;
  let replyCaptureInFlight = false;
  let lastReplyCaptureSignature = '';
  let metadataCaptureId = /^[a-f0-9-]{36}$/i.test(new URLSearchParams(location.search).get('yourtube_metadata_capture') || '')
    ? new URLSearchParams(location.search).get('yourtube_metadata_capture') : '';
  let metadataCaptureJobArmed = false;
  const fcacPreview = new URLSearchParams(location.search).get('yourtube_fcac_preview') === '1';

  const postContainers = () => {
    const tweets = [...document.querySelectorAll('[data-testid="tweet"]')];
    if (tweets.length) return tweets;
    const roleArticles = [...document.querySelectorAll('article[role="article"]')];
    return roleArticles.length ? roleArticles : [...document.querySelectorAll('article')];
  };
  // X can mix article and tweet wrappers in the same conversation.
  const threadPostContainers = () => [...document.querySelectorAll(postContainerSelector)]
    .filter(element => !element.parentElement?.closest(postContainerSelector)
      && !element.closest('[data-testid="quoteTweet"], blockquote'));
  function threadPostOwner(element) {
    let owner = element.closest(postContainerSelector);
    while (owner?.parentElement?.closest(postContainerSelector)) owner = owner.parentElement.closest(postContainerSelector);
    return owner;
  }
  const cleanText = (value, max = 5000) => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const safeImage = value => {
    try {
      const url = new URL(value || '', location.href);
      return url.protocol === 'https:' && /(^|\.)(pbs\.twimg\.com|abs\.twimg\.com)$/i.test(url.hostname) ? url.href : '';
    } catch { return ''; }
  };
  const postUrlFrom = article => {
    const links = [...article.querySelectorAll('a[href*="/status/"]')];
    const candidates = links.map(link => {
      let url;
      try { url = new URL(link.href, location.href); } catch { return null; }
      const match = url.pathname.match(statusPath);
      if (!match || !/^https:$/.test(url.protocol) || !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) return null;
      return { sourceId: match[1], url, link, hasTime: Boolean(link.querySelector('time')) };
    }).filter(Boolean);
    // X has used both a tweet div containing an article and an article
    // containing the tweet div. Prefer links owned by this exact post when
    // that relationship is available; if the wrapper changed, retain a
    // timestamped status link instead of dropping the media card entirely.
    const ownedCandidates = candidates.filter(item => {
      const tweet = item.link.closest('[data-testid="tweet"]');
      if (tweet) return tweet === article;
      const owner = item.link.closest('article[role="article"], article');
      return owner === article;
    });
    const usableCandidates = (ownedCandidates.length ? ownedCandidates : candidates)
      .sort((left, right) => Number(right.hasTime) - Number(left.hasTime));
    const routeMatch = location.pathname.match(/^\/(?:@?([\p{L}\p{N}._-]{1,100})\/status\/|i\/(?:web\/)?status\/)(\d+)(?:\/video\/\d+)?\/?$/u);
    const primaryVideoPost = routeMatch && postContainers()
      .find(post => post.querySelector(playerSelector));
    const currentStatus = routeMatch && primaryVideoPost === article
      ? { sourceId: routeMatch[2], url: new URL(location.href) }
      : null;
    const selected = usableCandidates.find(item => item.sourceId === routeMatch?.[2]) || currentStatus || usableCandidates[0] || null;
    if (!selected) return null;
    const statusUrl = new URL(`https://x.com/i/web/status/${selected.sourceId}`);
    const handle = selected.url.pathname.match(/^\/@?([\p{L}\p{N}._-]{1,100})\/status\//u)?.[1]?.replace(/^@/, '');
    if (handle && handle.toLowerCase() !== 'i') statusUrl.pathname = `/${encodeURIComponent(handle)}/status/${selected.sourceId}`;
    return { sourceId: selected.sourceId, sourceUrl: statusUrl.href };
  };

  function isPromotedPost(article) {
    if (article.closest('[data-testid="placementTracking"], [data-promoted="true"]')
      || article.querySelector('[data-testid*="promoted" i], [data-testid="placementTracking"], [data-promoted="true"]')) return true;
    const socialContext = cleanText(article.querySelector('[data-testid="socialContext"]')?.textContent || '', 120);
    return /^(?:promoted|sponsored|advertisement|paid partnership|ad)(?:\b|\s|$)/i.test(socialContext);
  }

  function readPostMetadata(article, identity) {
    const handle = identity.sourceUrl.match(/x\.com\/([^/]+)\/status\//)?.[1] || '';
    const userName = article.querySelector('[data-testid="User-Name"]');
    const headerLines = String(userName?.innerText || '').split(/\n+/).map(line => cleanText(line, 200)).filter(Boolean);
    const renderedLines = String(article.innerText || '').split(/\n+/).map(line => cleanText(line, 5000)).filter(Boolean);
    const handleLine = renderedLines.findIndex(line => /^@[\p{L}\p{N}._-]+(?:\s*·.*)?$/u.test(line));
    const displayName = headerLines.map(line => line.split(/@/)[0].trim()).find(Boolean)
      || (handleLine > 0 && !/^[\d\s·]+$/.test(renderedLines[handleLine - 1]) ? renderedLines[handleLine - 1] : '');
    const excluded = '[data-testid="User-Name"], [data-testid="quoteTweet"], blockquote, button, [role="button"]';
    const candidates = [...article.querySelectorAll('[data-testid="tweetText"], [data-testid="tweetTextContent"]'),
      ...article.querySelectorAll('[lang][dir], [dir="auto"], [dir="rtl"], [dir="ltr"]')];
    let title = '';
    for (const element of candidates) {
      if (element.closest(excluded) || element.querySelector(excluded)) continue;
      if (element.closest('a[href]')) continue;
      const text = cleanText(element.innerText || '', 5000);
      if (text && !text.startsWith('@') && !headerLines.includes(text)) { title = text; break; }
    }
    if (!title) {
      // Some X layouts omit tweetText. Use rendered lines after the
      // author's handle, excluding timestamps and action controls.
      const lines = renderedLines;
      const headerIndex = lines.findIndex(line => /^@[\p{L}\p{N}._-]+(?:\s*·.*)?$/u.test(line));
      if (headerIndex >= 0) {
        title = cleanText(lines.slice(headerIndex + 1).filter(line =>
          !headerLines.includes(line) && !/^@\S+/.test(line)
          && !/^(?:\d+[smhdw]|show original|show translation|reply|repost|like|share|views?|more)$/i.test(line)
          && !/^\d[\d,.]*\s*[kmb]?\s*(?:views?|likes?|replies|reposts)?$/i.test(line)
        ).join(' '), 5000);
      }
    }
    return { title, authorName: displayName || (handle && handle !== 'i' ? `@${handle}` : '') };
  }

  function capturePost(article, player) {
    if (!article || isPromotedPost(article)) return null;
    const identity = postUrlFrom(article);
    if (!identity) return null;
    const video = player.matches?.('video') ? player : player.querySelector('video');
    const { title: text, authorName } = readPostMetadata(article, identity);
    const title = text.split(/\s+/).slice(0, 10).join(' ');
    const avatar = safeImage(article.querySelector('[data-testid^="UserAvatar"] img[src]')?.src || '');
    const playerImage = player.matches?.('img[src]') ? player.src : player.querySelector('img[src]')?.src;
    const videoThumbnail = [...article.querySelectorAll('img[src]')]
      .find(image => videoThumbnailPattern.test(image.currentSrc || image.src || ''))?.src;
    const poster = safeImage(video?.poster || playerImage || videoThumbnail || '');
    const durationSeconds = Number(video?.duration);
    const time = article.querySelector('time[datetime]')?.getAttribute('datetime') || '';
    const metric = selector => {
      const element = article.querySelector(selector);
      if (!element) return null;
      const text = cleanText(`${element.getAttribute('aria-label') || ''} ${element.innerText || ''}`, 160);
      const match = text.match(/(?:^|\s)(\d[\d,.]*\s*[KMB]?)(?=\s|$)/i);
      if (!match) return null;
      const value = match[1].replace(/\s|,/g, '');
      const scale = /k$/i.test(value) ? 1000 : /m$/i.test(value) ? 1000000 : /b$/i.test(value) ? 1000000000 : 1;
      const number = Number.parseFloat(value);
      return Number.isFinite(number) ? Math.floor(number * scale) : null;
    };
    return {
      ...identity,
      title,
      description: text,
      authorName,
      avatar,
      thumbnail: poster,
      publishedAt: Number.isFinite(Date.parse(time)) ? new Date(time).toISOString() : '',
      publishedAtPrecision: time ? 'exact' : '',
      viewCount: metric('a[href*="/analytics"], [data-testid="viewCount"]'),
      likeCount: metric('[data-testid="like"], [data-testid="unlike"]'),
      commentCount: metric('[data-testid="reply"]'),
      durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.floor(durationSeconds) : 0
    };
  }

  function videoSurfaceFrom(article) {
    const explicit = article.querySelector(playerSelector);
    if (explicit) return explicit;

    // X has changed the player wrapper several times. Some feed cards expose
    // a play control or a video poster before they attach a <video> element.
    const labeledControl = [...article.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
      .find(element => /\b(?:play|watch)\s+(?:this\s+)?video\b|\bvideo player\b/i.test(element.getAttribute('aria-label') || ''));
    if (labeledControl) return labeledControl;

    const accessibleSurface = [...article.querySelectorAll('[aria-label]')]
      .find(element => /\bembedded video\b|\bvideo player\b/i.test(element.getAttribute('aria-label') || ''));
    if (accessibleSurface) return accessibleSurface;

    const markedSurface = [...article.querySelectorAll('[data-testid]')]
      .find(element => /video|amplify/i.test(element.getAttribute('data-testid') || ''));
    if (markedSurface) return markedSurface;

    const poster = [...article.querySelectorAll('img[src]')]
      .find(image => videoThumbnailPattern.test(image.currentSrc || image.src || ''));
    return poster || null;
  }

  function xPostScanSignals(article) {
    const statusLinkPaths = [...article.querySelectorAll('a[href*="/status/"]')]
      .map(link => {
        try { return new URL(link.href, location.href).pathname; } catch { return ''; }
      })
      .filter(value => statusPath.test(value))
      .slice(0, 6);
    const testIds = [...article.querySelectorAll('[data-testid]')]
      .map(element => element.getAttribute('data-testid') || '')
      .filter(value => /video|amplify/i.test(value))
      .slice(0, 6);
    const playControls = [...article.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
      .map(element => cleanText(element.getAttribute('aria-label'), 80))
      .filter(value => /\b(?:play|watch)\s+(?:this\s+)?video\b|\bvideo player\b/i.test(value))
      .slice(0, 3);
    const videoThumbnails = [...article.querySelectorAll('img[src]')]
      .filter(image => videoThumbnailPattern.test(image.currentSrc || image.src || '')).length;
    const videoRelatedLabels = [...article.querySelectorAll('[aria-label]')]
      .map(element => cleanText(element.getAttribute('aria-label'), 80))
      .filter(value => /video|play|player/i.test(value))
      .slice(0, 5);
    const mediaTestIds = [...article.querySelectorAll('[data-testid]')]
      .map(element => element.getAttribute('data-testid') || '')
      .filter(value => /media|photo|player|video/i.test(value))
      .slice(0, 8);
    return {
      videoElements: article.querySelectorAll('video').length,
      statusLinkPaths,
      videoTestIds: testIds,
      playControls,
      videoThumbnails,
      videoRelatedLabels,
      mediaTestIds
    };
  }

  function currentStatusIdentity() {
    const match = location.pathname.match(/^\/(?:@?[\p{L}\p{N}._-]{1,100}\/status\/|i\/(?:web\/)?status\/)(\d+)(?:\/video\/\d+)?\/?$/u);
    if (!match) return null;
    const sourceId = match[1];
    const handle = location.pathname.match(/^\/@?([\p{L}\p{N}._-]{1,100})\/status\//u)?.[1] || '';
    return {
      sourceId,
      sourceUrl: handle && handle.toLowerCase() !== 'i'
        ? `https://x.com/${encodeURIComponent(handle)}/status/${sourceId}`
        : `https://x.com/i/web/status/${sourceId}`
    };
  }

  function parsedActionCount(article, selectors) {
    const button = article.querySelector(selectors);
    const value = cleanText(`${button?.getAttribute('aria-label') || ''} ${button?.innerText || ''}`, 120);
    const match = value.match(/([\d,.]+\s*[KMB]?)\s*\b(?:likes?|repl(?:y|ies))\b/i)
      || value.match(/\b(?:likes?|repl(?:y|ies))\s*([\d,.]+\s*[KMB]?)/i);
    if (!match) {
      const visibleCount = String(button?.innerText || '').trim().match(/^([\d,.]+)\s*([KMB])?$/i);
      if (!visibleCount) return 0;
      const scale = ({ k: 1000, m: 1000000, b: 1000000000 })[String(visibleCount[2] || '').toLowerCase()] || 1;
      return Math.max(0, Math.floor(Number(visibleCount[1].replace(/,/g, '')) * scale) || 0);
    }
    const text = String(match[1] || match[2] || '').replace(/\s/g, '').replace(/,/g, '');
    const count = Number.parseFloat(text);
    if (!Number.isFinite(count)) return 0;
    const multiplier = /m$/i.test(text) ? 1_000_000 : /k$/i.test(text) ? 1_000 : /b$/i.test(text) ? 1_000_000_000 : 1;
    return Math.max(0, Math.floor(count * multiplier));
  }

  function replyCountIsExplicitlyZero(article) {
    const button = article.querySelector('[data-testid="reply"]');
    const value = cleanText(`${button?.getAttribute('aria-label') || ''} ${button?.innerText || ''}`, 120);
    return /\b(?:0|no)\s+repl(?:y|ies)\b|\brepl(?:y|ies)\s*(?:0|none)\b/i.test(value);
  }

  function threadPostIdentity(article) {
    const links = [...article.querySelectorAll('a[href*="/status/"]')]
      .filter(link => {
        return threadPostOwner(link) === article && !link.closest('[data-testid="replyingTo"], [data-testid="tweetText"], [data-testid="quoteTweet"], blockquote');
      });
    const candidates = links.flatMap(link => {
      let url;
      try { url = new URL(link.href, location.href); } catch { return []; }
      const match = url.pathname.match(statusPath);
      if (!match || url.protocol !== 'https:' || !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) return [];
      return [{ sourceId: match[1], url, hasTime: Boolean(link.querySelector('time')) }];
    });
    // A reply can contain a link to the original post. Its own timestamp
    // identifies the reply, even when that original link is also present.
    const userName = article.querySelector('[data-testid="User-Name"]')?.innerText || '';
    const handle = userName.match(/@([\p{L}\p{N}._-]{1,100})/u)?.[1]?.toLowerCase();
    const selected = candidates.find(candidate => candidate.hasTime)
      || candidates.find(candidate => handle && candidate.url.pathname.match(/^\/@?([\p{L}\p{N}._-]{1,100})\/status\//u)?.[1]?.toLowerCase() === handle)
      || candidates[0];
    if (!selected) return null;
    const selectedHandle = selected.url.pathname.match(/^\/@?([\p{L}\p{N}._-]{1,100})\/status\//u)?.[1] || '';
    return {
      sourceId: selected.sourceId,
      sourceUrl: selectedHandle && selectedHandle.toLowerCase() !== 'i'
        ? `https://x.com/${encodeURIComponent(selectedHandle)}/status/${selected.sourceId}`
        : `https://x.com/i/web/status/${selected.sourceId}`
    };
  }

  function threadPostText(article) {
    const excluded = '[data-testid="User-Name"], [data-testid="replyingTo"], [data-testid="quoteTweet"], blockquote, button, [role="button"]';
    const author = article.querySelector('[data-testid="User-Name"]')?.innerText || '';
    const authorLines = new Set(author.split(/\n/).map(line => cleanText(line, 4000)).filter(Boolean));
    const candidates = [...article.querySelectorAll('[data-testid="tweetText"], [data-testid="tweetTextContent"]'),
      ...article.querySelectorAll('[lang][dir], [dir="auto"], [dir="rtl"], [dir="ltr"]')];
    for (const element of candidates) {
      if (threadPostOwner(element) !== article || element.closest(excluded)
        || element.querySelector(excluded)) continue;
      const text = cleanText(element.innerText || '', 4000);
      if (text && !authorLines.has(text) && !/^@\S*$/.test(text)) return { element, text };
    }
    // Some translated layouts omit tweetText. Recover rendered text from
    // separate lines while leaving author names and interface controls out.
    const lines = String(article.innerText || '').split(/\n/).map(line => cleanText(line, 4000)).filter(line =>
      line && !authorLines.has(line) && !/^@\S*$/.test(line)
      && !/^(?:translated from .+|show original|show translation|rate this translation|relevant|most recent|reply|repost|like|share|views?|more|\d+[smhdw]|\d+\s*(?:am|pm))$/i.test(line)
      && !/^\d[\d.,]*\s*[kmb]?\s*(?:views?|likes?|replies|reposts)?$/i.test(line)
      && !/^\d{1,2}:\d{2}.*(?:·|\b(?:am|pm)\b)/i.test(line));
    return { element: null, text: cleanText(lines.join(' '), 4000) };
  }

  function readXThreadReplies({ allowRootAbsent = false } = {}) {
    const rootIdentity = currentStatusIdentity();
    if (!rootIdentity) return null;
    const articles = threadPostContainers();
    const posts = [];
    const groups = new Map();
    for (const article of articles) {
      if (article.parentElement?.closest('[data-testid="tweet"]')) continue;
      if (isPromotedPost(article)) continue;
      const identity = threadPostIdentity(article);
      if (!identity?.sourceId) continue;
      const { element: tweetText, text: renderedText } = threadPostText(article);
      const metadata = readPostMetadata(article, identity);
      const text = metadata.title || renderedText || (article.querySelector(playerSelector) ? 'Media post' : '');
      if (!text) continue;
      const userName = cleanText(article.querySelector('[data-testid="User-Name"]')?.innerText || '', 400);
      const handle = userName.match(/@([\p{L}\p{N}._-]{1,100})/u)?.[1]
        || identity.sourceUrl.match(/x\.com\/([^/]+)\/status\//)?.[1] || '';
      const displayName = metadata.authorName || cleanText(userName.split(/\n|@/)[0], 200);
      const profileLink = [...(article.querySelector('[data-testid="User-Name"]')?.querySelectorAll('a[href]') || [])]
        .find(link => {
          try {
            const url = new URL(link.href, location.href);
            return ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)
              && !/\/status\/|^\/(?:home|explore|search|i)(?:\/|$)/i.test(url.pathname);
          } catch { return false; }
        });
      const authorUrl = handle
        ? `https://x.com/${encodeURIComponent(handle)}`
        : profileLink ? new URL(profileLink.href, location.href).href : '';
      const publishedElement = article.querySelector('time[datetime]');
      const published = cleanText(publishedElement?.innerText || '', 100);
      const parsedTime = Date.parse(publishedElement?.getAttribute('datetime') || '');
      const fullText = cleanText(article.innerText || '', 1800);
      const tweetPosition = tweetText ? String(article.innerText || '').indexOf(tweetText.innerText || '') : -1;
      const replyContext = article.querySelector('[data-testid="replyingTo"]');
      const contextText = cleanText(replyContext?.innerText || (tweetPosition >= 0 ? String(article.innerText || '').slice(0, tweetPosition) : fullText), 500);
      const replyToHandle = contextText.match(/replying\s+to\s+@([\p{L}\p{N}._-]{1,100})/iu)?.[1] || '';
      const replyContextLinks = [...(replyContext?.querySelectorAll('a[href*="/status/"]') || [])];
      const replyToId = replyContextLinks
        .flatMap(link => {
          try { return new URL(link.href, location.href).pathname.match(statusPath)?.[1] || []; }
          catch { return []; }
        }).find(id => id !== identity.sourceId) || '';
      const avatar = safeImage(article.querySelector('[data-testid^="UserAvatar"] img[src]')?.src || '');
      // X can render a parent and its replies in one timeline cell without
      // exposing "Replying to" on each card. Keep that cell boundary.
      const cell = article.closest('[data-testid="cellInnerDiv"]');
      if (cell && !groups.has(cell)) groups.set(cell, String(groups.size + 1));
      posts.push({
        id: identity.sourceId,
        sourceUrl: identity.sourceUrl,
        author: displayName || (handle ? `@${handle}` : 'X user'),
        authorId: handle,
        authorUrl,
        authorThumbnail: avatar,
        text,
        likes: parsedActionCount(article, '[data-testid="like"], [data-testid="unlike"]'),
        replyCount: parsedActionCount(article, '[data-testid="reply"]'),
        replyCountKnownZero: replyCountIsExplicitlyZero(article),
        published,
        timestamp: Number.isFinite(parsedTime) ? Math.floor(parsedTime / 1000) : null,
        replyToHandle,
        replyToId,
        groupKey: cell ? groups.get(cell) : ''
      });
    }

    const root = posts.find(post => post.id === rootIdentity.sourceId);
    if (!root && !allowRootAbsent) return null;
    const threadPosts = (root ? posts.slice(posts.indexOf(root)) : posts)
      .filter((post, index, list) => list.findIndex(item => item.id === post.id) === index);
    if (!threadPosts.length) return null;
    const comments = globalThis.yourtubeXThreadStructure.assignParents(threadPosts, rootIdentity.sourceId).map(post => {
      const comment = {
        id: post.id,
        parent: post.parent,
        parentEvidence: post.parentEvidence,
        author: post.author,
        authorId: post.authorId,
        authorUrl: post.authorUrl,
        authorThumbnail: post.authorThumbnail,
        text: post.text,
        likes: post.likes,
        replyCount: post.replyCount,
        replyCountKnownZero: post.replyCountKnownZero,
        published: post.published,
        timestamp: post.timestamp
      };
      return comment;
    });
    const signature = JSON.stringify(comments.map(comment => [comment.id, comment.parent, comment.text, comment.likes, comment.replyCount, comment.authorThumbnail]));
    return { ...rootIdentity, comments, signature };
  }

  async function captureXThreadReplies(force = false, assignedCaptureId = '', suppliedSnapshot = null, complete = false, metrics = null) {
    const snapshot = suppliedSnapshot || readXThreadReplies();
    if (!snapshot || replyCaptureInFlight || (!force && snapshot.signature === lastReplyCaptureSignature)) return;
    replyCaptureInFlight = true;
    let accepted = false;
    try {
      const result = await sendRuntimeMessage({
        type: 'yourtube:capture-x-replies',
        sourceUrl: snapshot.sourceUrl,
        comments: snapshot.comments,
        readerVersion: 'x-dom-replies-v6',
        completedBranches: suppliedSnapshot?.completedBranches || [],
        complete: complete || snapshot.comments[0]?.replyCountKnownZero === true,
        preview: Boolean(assignedCaptureId && fcacPreview),
        ...(metrics ? { metrics } : {}),
        ...(assignedCaptureId ? { captureId: assignedCaptureId } : {})
      });
      if (result?.ok) {
        lastReplyCaptureSignature = snapshot.signature;
        accepted = true;
        if (result.captured) console.info('[YourTube acquisition][X replies] Snapshot saved.', {
          sourceId: snapshot.sourceId, captured: result.capturedCount, stored: result.count, version: result.version
        });
        else if (result.retry) console.info('[YourTube acquisition][X replies] Page had not rendered replies; queued for retry.', {
          sourceId: snapshot.sourceId, message: result.message || ''
        });
      } else if (result?.error) {
        console.warn('[YourTube acquisition][X replies] Capture failed.', { sourceId: snapshot.sourceId, error: result.error });
      }
    } catch (error) {
      console.warn('[YourTube acquisition][X replies] Capture failed.', { sourceId: snapshot.sourceId, error: error?.message || String(error) });
    } finally {
      replyCaptureInFlight = false;
      const latest = accepted && !assignedCaptureId ? readXThreadReplies() : null;
      if (latest && latest.signature !== lastReplyCaptureSignature) scheduleXReplyCapture();
    }
  }

  function scheduleXReplyCapture() {
    if (!currentStatusIdentity()) return;
    if (metadataCaptureId) return;
    clearTimeout(replyCaptureTimer);
    replyCaptureTimer = setTimeout(() => { void captureXThreadReplies(false, metadataCaptureJobArmed ? metadataCaptureId : ''); }, 900);
  }

  function expandVisibleReplies() {
    const candidates = [...document.querySelectorAll('button, [role="button"], a[role="link"]')];
    let expanded = 0;
    for (const button of candidates) {
      if (expanded >= 4) break;
      const text = cleanText(`${button.innerText || ''} ${button.getAttribute('aria-label') || ''}`, 200);
      if (!/\b(?:show|view|load|see)\b.*\brepl(?:y|ies)\b|\brepl(?:y|ies)\b.*\b(?:show|view|load|see)\b/i.test(text)) continue;
      const href = button.getAttribute('href');
      if (href && href !== '#' && href !== location.href) continue;
      const rect = button.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || rect.bottom < 0 || rect.top > innerHeight) continue;
      button.click();
      expanded += 1;
    }
    return expanded;
  }

  function visibleXReplyBranches() {
    const branches = new Map();
    for (const control of document.querySelectorAll('a, button, [role="button"], [role="link"]')) {
      const label = cleanText(`${control.innerText || ''} ${control.getAttribute('aria-label') || ''}`, 160);
      if (!/\b(?:show|view|see|load|read)\s+(?:(?:more|all|\d[\d,.kmb]*)\s+)?repl(?:y|ies)\b/i.test(label)) continue;
      const owner = threadPostOwner(control);
      const identity = owner && threadPostIdentity(owner);
      const href = control.getAttribute('href');
      let url;
      try { url = href && href !== '#' ? new URL(href, location.href) : identity && new URL(identity.sourceUrl); } catch { continue; }
      const id = url?.pathname.match(statusPath)?.[1];
      if (!id || !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) continue;
      branches.set(id, url.href);
    }
    return [...branches].map(([id, url]) => ({ id, url }));
  }

  async function readXReplyBranchPage(sourceId) {
    const posts = new Map();
    const branches = new Map();
    let stable = 0;
    for (let round = 0; round < 12; round += 1) {
      if (currentStatusIdentity()?.sourceId !== sourceId) break;
      for (const branch of visibleXReplyBranches()) branches.set(branch.id, branch);
      expandVisibleReplies();
      const snapshot = readXThreadReplies({ allowRootAbsent: posts.has(sourceId) });
      for (const comment of snapshot?.comments || []) {
        const previous = posts.get(comment.id);
        posts.set(comment.id, previous && comment.parentEvidence === 'thread-root' && previous.parent !== sourceId
          ? { ...comment, parent: previous.parent, parentEvidence: previous.parentEvidence } : comment);
      }
      const target = xFeedScrollTarget();
      const documentScroll = target === document.scrollingElement || target === document.documentElement || target === document.body;
      const top = documentScroll ? Math.max(window.scrollY || 0, target.scrollTop || 0) : target.scrollTop;
      const height = documentScroll ? innerHeight : target.clientHeight;
      const bottom = Math.max(0, target.scrollHeight - height);
      stable = top >= bottom - 48 ? stable + 1 : 0;
      if (stable >= 4) break;
      const next = Math.min(bottom, top + Math.max(450, height * .75));
      if (documentScroll) window.scrollTo({ top: next, behavior: 'instant' });
      else target.scrollTo({ top: next, behavior: 'instant' });
      await wait(700);
    }
    return { ok: posts.has(sourceId), complete: stable >= 4, comments: [...posts.values()], branches: [...branches.values()] };
  }

  async function runQueuedXReplyCapture(captureId, sourceId, progress = {}) {
    const startedAt = Date.now();
    const validIds = values => (Array.isArray(values) ? values : []).map(String).filter(id => /^\d{1,40}$/.test(id)).slice(0, 1000);
    const priorIds = new Set(fcacPreview ? [] : validIds(progress.knownReplyIds || progress.priorCommentIds));
    const completedBranches = new Set(fcacPreview ? [] : validIds(progress.completedBranches));
    let snapshot = null;
    const commentsById = new Map();
    const checkpointSupported = progress.checkpointSupported === true;
    const knownIds = new Set(fcacPreview ? [] : validIds(progress.knownReplyIds || progress.priorCommentIds));
    const settledIds = new Set(fcacPreview ? [] : validIds(progress.settledBranchIds));
    const acknowledgedIds = new Set(knownIds);
    let lastBranchId = /^\d+$/.test(String(progress.lastBranchId || '')) ? String(progress.lastBranchId) : '';
    let lastNovelAt = startedAt;
    let rootSeen = false;
    let lastCheckpointAt = 0;
    let scrollSteps = 0;
    let idleRounds = 0;
    let stopReason = '';
    const captureMetrics = () => {
      const root = commentsById.get(sourceId);
      return {
        observedReplies: Math.max(0, commentsById.size - (root ? 1 : 0)),
        knownRepliesObserved: [...commentsById.keys()].filter(id => knownIds.has(id)).length,
        lastBranchId,
        expectedReplies: root?.replyCountKnownZero ? 0 : Number(root?.replyCount) || null,
        elapsedMs: Date.now() - startedAt, scrollSteps, idleRounds, stopReason
      };
    };
    const checkpoint = async () => {
      if (!checkpointSupported) return;
      if (!commentsById.has(sourceId) || Date.now() - lastCheckpointAt < 10_000) return;
      const fresh = [...commentsById.values()].filter(comment => !acknowledgedIds.has(comment.id));
      if (!fresh.length && Date.now() - lastCheckpointAt < 30_000) return;
      const root = commentsById.get(sourceId);
      const batch = [root, ...fresh.filter(comment => comment.id !== sourceId)];
      lastCheckpointAt = Date.now();
      try {
        const result = await sendRuntimeMessage({
          type: 'yourtube:capture-x-replies', sourceUrl: snapshot.sourceUrl, comments: batch,
          readerVersion: 'x-dom-replies-v6', captureId, checkpoint: true,
          batchId: crypto.randomUUID(), metrics: captureMetrics()
        });
        if (result?.ok && result.captured && result.checkpoint) {
          for (const comment of batch) acknowledgedIds.add(comment.id);
        } else console.warn('[YourTube acquisition][X replies] Checkpoint not acknowledged.', { captureId, error: result?.error });
      } catch (error) {
        console.warn('[YourTube acquisition][X replies] Checkpoint failed.', { captureId, error: error?.message });
      }
    };
    const absorbSnapshot = value => {
      if (!value?.comments?.length) return;
      const rootId = sourceId;
      for (const comment of value.comments) {
        if (!comment?.id) continue;
        const id = String(comment.id);
        if (!commentsById.has(id) && commentsById.size >= 1001) continue;
        if (!commentsById.has(id)) {
          if (id === rootId && !rootSeen) { rootSeen = true; lastNovelAt = Date.now(); }
          else if (id !== rootId && !knownIds.has(id)) lastNovelAt = Date.now();
        }
        const previous = commentsById.get(id) || {};
        const incomingParent = String(comment.parent || '');
        const priorParent = String(previous.parent || '');
        const parent = id === rootId ? '' : !incomingParent && previous.id ? priorParent || rootId
          : incomingParent && incomingParent !== rootId ? incomingParent
            : priorParent && priorParent !== rootId ? priorParent : rootId;
        const keepPriorParent = Boolean(previous.id && ((!incomingParent && id !== rootId)
          || (incomingParent === rootId && priorParent && priorParent !== rootId)));
        commentsById.set(id, {
          ...previous,
          ...comment,
          parent,
          parentEvidence: keepPriorParent ? previous.parentEvidence : comment.parentEvidence || previous.parentEvidence || '',
          author: comment.author || previous.author || 'X user',
          authorId: comment.authorId || previous.authorId || '',
          authorUrl: comment.authorUrl || previous.authorUrl || '',
          authorThumbnail: comment.authorThumbnail || previous.authorThumbnail || '',
          text: comment.text || previous.text || '',
          likes: Math.max(Number(previous.likes) || 0, Number(comment.likes) || 0),
          replyCount: Math.max(Number(previous.replyCount) || 0, Number(comment.replyCount) || 0),
          replyCountKnownZero: comment.replyCountKnownZero === true || previous.replyCountKnownZero === true
        });
      }
    };
    const collectedSnapshot = () => {
      if (!snapshot || !commentsById.has(sourceId)) return null;
      const root = commentsById.get(sourceId);
      const allComments = [root, ...[...commentsById.entries()]
        .filter(([id]) => id !== sourceId)
        .map(([, comment]) => comment)];
      const comments = fcacPreview ? allComments.slice(0, 30) : allComments;
      const signature = JSON.stringify(comments.map(comment => [comment.id, comment.parent, comment.text, comment.likes, comment.replyCount, comment.authorThumbnail]));
      return { ...snapshot, comments, signature, completedBranches: [...completedBranches] };
    };
    const totalPosts = () => new Set([...priorIds, ...commentsById.keys()]).size;
    let previousSignature = '';
    let stableAtBottom = 0;
    let previousReplyCount = 0;
    const branches = new Map();
    let mainComplete = false;
    for (let round = 0; round < 260 && Date.now() - startedAt < (fcacPreview ? 60_000 : 180_000); round += 1) {
      const identity = currentStatusIdentity();
      if (!identity || identity.sourceId !== sourceId || metadataCaptureId !== captureId) return;
      for (const branch of visibleXReplyBranches()) if (branch.id !== sourceId) branches.set(branch.id, branch);
      expandVisibleReplies();
      const currentSnapshot = readXThreadReplies({ allowRootAbsent: commentsById.has(sourceId) });
      if (currentSnapshot) {
        snapshot = currentSnapshot;
        absorbSnapshot(currentSnapshot);
      }
      await checkpoint();
      const root = commentsById.get(sourceId);
      if (!root && Date.now() - startedAt >= 30_000) {
        stopReason = 'root-not-rendered';
        break;
      }
      if (root?.replyCountKnownZero === true || totalPosts() >= (fcacPreview ? 30 : 1001)) {
        mainComplete = true;
        stopReason = root?.replyCountKnownZero ? 'explicit-zero' : 'reply-limit';
        break;
      }
      const scrollTarget = xFeedScrollTarget();
      const isDocumentScroller = scrollTarget === document.scrollingElement || scrollTarget === document.documentElement || scrollTarget === document.body;
      const currentY = isDocumentScroller ? Math.max(window.scrollY || 0, scrollTarget.scrollTop || 0) : scrollTarget.scrollTop;
      const viewportHeight = isDocumentScroller ? window.innerHeight : scrollTarget.clientHeight;
      const maximumY = Math.max(0, scrollTarget.scrollHeight - viewportHeight);
      const atBottom = currentY >= maximumY - 48;
      if (root && Date.now() - lastNovelAt >= (atBottom ? 25_000 : 60_000)) {
        stopReason = 'stalled-no-new-replies';
        break;
      }
      const replyCount = Math.max(0, commentsById.size - 1);
      const aggregate = collectedSnapshot();
      if (aggregate?.signature && aggregate.signature === previousSignature && replyCount === previousReplyCount && atBottom) stableAtBottom += 1;
      else stableAtBottom = 0;
      if (replyCount === previousReplyCount) idleRounds += 1;
      if (aggregate?.signature) previousSignature = aggregate.signature;
      previousReplyCount = replyCount;
      // An absent count is unknown. Wait for the timeline to settle at its
      // bottom even when the displayed count has already been reached.
      if (aggregate && replyCount > 0 && atBottom && round >= 20 && stableAtBottom >= 12) {
        mainComplete = true;
        stopReason = 'timeline-settled';
        break;
      }
      const nextY = Math.min(maximumY, currentY + Math.max(450, Math.floor(viewportHeight * 0.75)));
      if (nextY > currentY + 2) {
        scrollSteps += 1;
        if (isDocumentScroller) window.scrollTo({ top: nextY, behavior: 'instant' });
        else scrollTarget.scrollTo({ top: nextY, behavior: 'instant' });
      }
      await wait(700);
    }
    if (!mainComplete && commentsById.has(sourceId) && commentsById.size > 1) mainComplete = true;
    if (fcacPreview) {
      if (commentsById.has(sourceId)) await captureXThreadReplies(true, captureId, collectedSnapshot(), false);
      else await sendRuntimeMessage({ type: 'yourtube:metadata-capture-failed', provider: 'x', videoId: '', captureId,
        message: 'X did not render the original post during the preview capture. YourTube will retry.' });
      return;
    }
    const visited = new Set([sourceId, ...completedBranches]);
    let branchIncomplete = false;
    const replyTargetReached = () => {
      const expected = Number(commentsById.get(sourceId)?.replyCount) || 0;
      const ids = new Set([...knownIds, ...[...commentsById.keys()].filter(id => id !== sourceId)]);
      return ids.size >= 1000 || (expected > 0 && ids.size >= Math.min(1000, expected));
    };
    const branchDeadline = Date.now() + 45_000;
    let branchAttempts = 0;
    while (mainComplete && !replyTargetReached() && branches.size && commentsById.size < 1001 && Date.now() < branchDeadline && branchAttempts < 3) {
      const candidates = [...branches.values()];
      const cursor = candidates.findIndex(item => item.id === lastBranchId);
      const ordered = cursor < 0 ? candidates : [...candidates.slice(cursor + 1), ...candidates.slice(0, cursor + 1)];
      const branch = ordered.find(item => !visited.has(item.id));
      if (!branch) break;
      visited.add(branch.id);
      lastBranchId = branch.id;
      const observed = commentsById.get(branch.id);
      if (settledIds.has(branch.id) && observed?.replyCountKnownZero === true) continue;
      branchAttempts += 1;
      const result = await sendRuntimeMessage({ type: 'yourtube:read-x-reply-branch', captureId, sourceUrl: branch.url }).catch(() => null);
      if (!result?.ok) { branchIncomplete = true; continue; }
      if (!result.complete) branchIncomplete = true;
      else if ((result.branches || []).every(child => completedBranches.has(child.id))) completedBranches.add(branch.id);
      absorbSnapshot({ comments: result.comments });
      await checkpoint();
      for (const child of result.branches || []) if (!visited.has(child.id)) branches.set(child.id, child);
    }
    const branchBudgetReached = [...branches.keys()].some(id => !visited.has(id));
    const root = commentsById.get(sourceId);
    const expected = Number(root?.replyCount) || 0;
    const allReplyIds = new Set([...knownIds, ...[...commentsById.keys()].filter(id => id !== sourceId)]);
    const enoughReplies = allReplyIds.size >= 1000 || (expected > 0 && allReplyIds.size >= Math.min(1000, expected));
    if (root && enoughReplies) mainComplete = true;
    if (!enoughReplies && !root?.replyCountKnownZero && (branchIncomplete || branchBudgetReached)) mainComplete = false;
    if (!root?.replyCountKnownZero && commentsById.size < 1001
      && !enoughReplies) mainComplete = false;
    stopReason ||= 'time-or-round-limit';
    if (mainComplete) {
      await captureXThreadReplies(true, captureId, collectedSnapshot(), true, captureMetrics());
      return;
    }
    const finalSnapshot = readXThreadReplies({ allowRootAbsent: commentsById.has(sourceId) });
    if (finalSnapshot) {
      snapshot = finalSnapshot;
      absorbSnapshot(finalSnapshot);
    }
    const partial = collectedSnapshot();
    console.info('[YourTube acquisition][X replies] Capture scan finished.', {
      sourceId, posts: commentsById.size, expectedReplies: Number(commentsById.get(sourceId)?.replyCount) || 0,
      rootFound: commentsById.has(sourceId)
    });
    if (partial) await captureXThreadReplies(true, captureId, partial, false, {
      ...captureMetrics(), stopReason: branchBudgetReached ? 'branch-budget' : branchIncomplete ? 'branch-incomplete' : stopReason === 'timeline-settled' ? 'expected-replies-missing' : stopReason
    });
    else {
      await sendRuntimeMessage({ type: 'yourtube:metadata-capture-failed', provider: 'x', videoId: '', captureId,
        metrics: { ...captureMetrics(), stopReason: 'root-not-rendered' },
        message: 'X did not render the original post in the assigned status thread within 30 seconds. YourTube will retry the reply capture.' });
    }
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve, reject) => {
      try {
        if (contextInvalidated || !chrome.runtime?.id) {
          contextInvalidated = true;
          reject(new Error('YourTube extension was reloaded. Refresh this X tab to reconnect.'));
          return;
        }
        chrome.runtime.sendMessage(message, response => {
          const runtimeError = chrome.runtime.lastError;
          if (runtimeError) {
            if (/extension context invalidated/i.test(runtimeError.message || '')) contextInvalidated = true;
            reject(new Error(runtimeError.message || 'YourTube extension could not respond.'));
            return;
          }
          resolve(response || { ok: false, error: 'The YourTube extension returned no response.' });
        });
      } catch (error) {
        if (/extension context invalidated/i.test(String(error?.message || error))) contextInvalidated = true;
        reject(error);
      }
    });
  }

  function compactIssues(issues = []) {
    const labels = { 'title-missing': 'title missing', 'author-missing': 'author missing', 'thumbnail-missing': 'thumbnail missing', 'avatar-missing': 'avatar missing', 'duration-pending': 'duration pending', 'extractor-id-differs': 'source ID mapped' };
    return issues.map(issue => labels[issue?.code] || issue?.message).filter(Boolean).slice(0, 3);
  }

  function stateLabel(state) {
    if (state.status === 'submitting') return 'Sending to YourTube';
    if (state.status === 'downloading') return `Downloading · ${Math.floor(state.progress || 0)}%`;
    if (state.status === 'queued') return 'Queued';
    if (state.status === 'ready') return 'Play locally';
    if (state.status === 'error') return 'Retry download';
    return 'Download to YourTube';
  }

  function paint(state) {
    for (const control of liveControls) {
      if (control.sourceId !== state.sourceId || !control.host.isConnected) continue;
      control.host.dataset.state = state.status;
      const button = control.button;
      button.style.setProperty('--progress', `${Math.max(0, Math.min(100, Number(state.progress) || 0))}%`);
      button.innerHTML = state.status === 'ready'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
        : state.status === 'error'
          ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v7m0 3v.1M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z"/></svg>'
          : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0 4-4m-4 4-4-4M5 18h14"/></svg>';
      button.setAttribute('aria-label', stateLabel(state));
      button.title = [stateLabel(state), state.message, ...compactIssues(state.issues).map(label => `Capture note: ${label}`), ...(state.issues || []).map(issue => issue?.mitigation)].filter(Boolean).join('\n');
      control.caption.textContent = state.status === 'idle' || state.status === 'ready' ? '' : state.status === 'error' ? 'Retry' : stateLabel(state);
      control.caption.title = button.title;
      if (control.issues) {
        const notes = compactIssues(state.issues);
        control.issues.textContent = notes.length ? notes.join(' · ') : '';
        control.issues.hidden = notes.length === 0;
      }
    }
  }

  function setState(sourceId, changes) {
    const previous = postStates.get(sourceId) || { sourceId, status: 'idle', progress: 0, issues: [] };
    const state = { ...previous, ...changes, sourceId };
    postStates.set(sourceId, state);
    paint(state);
    return state;
  }

  function syncHydratedPostMetadata(state) {
    if (!state?.localId || !state.capture?.title || !state.capture?.authorName) return;
    const signature = JSON.stringify([state.capture.title, state.capture.description, state.capture.authorName, state.capture.thumbnail, state.capture.avatar]);
    if (signature === state.metadataSignature || state.metadataSyncPending) return;
    state.metadataSyncPending = true;
    sendRuntimeMessage({ type: 'yourtube:queue-external-media', capture: { ...state.capture, metadataOnly: true } })
      .then(result => { if (result?.ok) state.metadataSignature = signature; })
      .catch(() => {})
      .finally(() => { state.metadataSyncPending = false; });
  }

  function schedulePoll(sourceId, delay = 1200) {
    const state = postStates.get(sourceId);
    if (!state?.localId || !liveControls.size) return;
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(async () => {
      if (![...liveControls].some(control => control.sourceId === sourceId && control.host.isConnected)) return;
      try {
        const result = await sendRuntimeMessage({ type: 'yourtube:get-external-download-progress', videoId: state.localId });
        if (!result?.ok) throw new Error(result?.error || 'Could not read download progress.');
        applyDownload(sourceId, result.download || {});
      } catch (error) {
        setState(sourceId, { status: 'error', message: error?.message || 'Could not read download progress.' });
      }
    }, delay);
  }

  function applyDownload(sourceId, download = {}) {
    const state = postStates.get(sourceId) || { sourceId, issues: [] };
    const progress = Number(download.progress) || 0;
    if (download.status === 'ready') {
      setState(sourceId, { status: 'ready', progress: 100, message: '', localId: state.localId || download.id });
      clearTimeout(state.pollTimer);
      return;
    }
    const retryPending = ['pending', 'running', 'waiting-live', 'paused-offline'].includes(download.retryStatus);
    if (download.status === 'error' && !retryPending) {
      setState(sourceId, { status: 'error', progress, message: download.message || download.retryError || 'The download failed.' });
      return;
    }
    setState(sourceId, {
      status: download.status === 'downloading' ? 'downloading' : 'queued',
      progress,
      message: download.stage || download.message || 'Waiting for the YourTube download queue.'
    });
    schedulePoll(sourceId, download.status === 'downloading' ? 1200 : 3000);
  }

  async function activate(sourceId) {
    const state = postStates.get(sourceId);
    if (!state || state.status === 'submitting' || state.status === 'downloading' || state.status === 'queued') return;
    if (state.status === 'ready' && state.localId) {
      try {
        const result = await sendRuntimeMessage({ type: 'yourtube:open-external-local-media', videoId: state.localId });
        if (!result?.ok) throw new Error(result?.error || 'Could not open the local copy.');
      } catch (error) { setState(sourceId, { status: 'error', message: error?.message || 'Could not open local playback.' }); }
      return;
    }
    if (!state.capture?.sourceUrl) {
      setState(sourceId, { status: 'error', message: 'The post URL could not be read. Open the post and try again.' });
      return;
    }
    setState(sourceId, { status: 'submitting', progress: 0, message: 'Sending the captured post details to YourTube…' });
    try {
      const submittedCapture = { ...state.capture };
      const result = await sendRuntimeMessage({ type: 'yourtube:queue-external-media', capture: submittedCapture });
      if (!result?.ok) throw new Error(result?.error || 'Could not queue this X post.');
      if (currentStatusIdentity()?.sourceId === sourceId) await captureXThreadReplies(true);
      if (result.download?.status === 'ready') {
        setState(sourceId, {
          status: 'ready', localId: result.id, progress: 100,
          issues: Array.isArray(result.issues) ? result.issues : [], message: ''
        });
        const opened = await sendRuntimeMessage({ type: 'yourtube:open-external-local-media', videoId: result.id });
        if (!opened?.ok) throw new Error(opened?.error || 'Could not open the local copy.');
        return;
      }
      setState(sourceId, {
        status: 'queued', localId: result.id, progress: Number(result.download?.progress) || 0,
        metadataSignature: JSON.stringify([submittedCapture.title, submittedCapture.description, submittedCapture.authorName, submittedCapture.thumbnail, submittedCapture.avatar]),
        issues: Array.isArray(result.issues) ? result.issues : [], message: result.download?.stage || result.download?.message || 'YourTube accepted the post.'
      });
      applyDownload(sourceId, result.download || {});
    } catch (error) {
      setState(sourceId, { status: 'error', message: error?.message || 'Could not queue this X post.' });
    }
  }

  function bindPlayerHover(control, player) {
    if (control.player === player) return;
    control.player?.removeEventListener('pointerenter', control.onPlayerEnter);
    control.player?.removeEventListener('pointerleave', control.onPlayerLeave);
    control.player = player;
    control.onPlayerEnter = () => { control.hovered = true; control.host.dataset.hovered = 'true'; };
    control.onPlayerLeave = () => { control.hovered = false; updateHover(control); };
    player.addEventListener('pointerenter', control.onPlayerEnter, { passive: true });
    player.addEventListener('pointerleave', control.onPlayerLeave, { passive: true });
    control.hovered = player.matches(':hover');
  }

  function addControl(article, player, capture) {
    let control = articleControls.get(article);
    if (control?.host.isConnected) {
      bindPlayerHover(control, player);
      control.capture = capture;
      const state = postStates.get(capture.sourceId) || { sourceId: capture.sourceId, status: 'idle', progress: 0, issues: [], capture };
      state.capture = capture;
      postStates.set(capture.sourceId, state);
      syncHydratedPostMetadata(state);
      control.sourceId = capture.sourceId;
      position(control);
      paint(state);
      return;
    }

    const host = document.createElement('div');
    host.className = 'yourtube-x-media-control';
    host.style.cssText = 'position:fixed;z-index:2147483647;width:60px;height:72px;pointer-events:none;visibility:hidden;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>
      :host{font-family:Arial,sans-serif}.wrap{position:relative;width:60px;height:72px;pointer-events:none}.action{position:absolute;top:0;right:4px;width:48px;height:48px;padding:0;display:grid;place-items:center;border:2px solid #ffffff80;border-radius:50%;background:conic-gradient(#fb3152 var(--progress,0%),#ffffff45 0) padding-box,#101113;box-shadow:0 3px 14px #0009;color:#fff;cursor:pointer;pointer-events:auto;opacity:0;transform:translateY(3px) scale(.94);transition:opacity .15s ease,transform .15s ease,background-color .15s ease}.action::before{content:"";position:absolute;inset:4px;border-radius:50%;background:#17191ceF;z-index:0}.action svg{position:relative;z-index:1;width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}.action[data-state="ready"] svg{fill:currentColor;stroke:none}.action:hover{transform:scale(1.04)}.caption{position:absolute;top:51px;right:0;max-width:190px;padding:4px 7px;border-radius:5px;background:#111e;color:#fff;font-size:11px;white-space:nowrap;pointer-events:none}.issues{position:absolute;top:73px;right:0;max-width:250px;padding:4px 7px;border-radius:5px;background:#251e16ed;color:#ffd693;font-size:10px;white-space:nowrap;pointer-events:none}.issues[hidden]{display:none}:host([data-hovered="true"]) .action,:host([data-state="submitting"]) .action,:host([data-state="queued"]) .action,:host([data-state="downloading"]) .action,:host([data-state="ready"]) .action,:host([data-state="error"]) .action{opacity:1;transform:translateY(0) scale(1)}:host([data-state="ready"]) .action{border-color:#93ddb3}.caption:empty{display:none}
    </style><div class="wrap"><button class="action" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0 4-4m-4 4-4-4M5 18h14"/></svg></button><span class="caption"></span><span class="issues" hidden></span></div>`;
    const button = shadow.querySelector('button');
    const caption = shadow.querySelector('.caption');
    const issues = shadow.querySelector('.issues');
    control = { article, host, button, caption, issues, sourceId: capture.sourceId, capture, hovered: false };
    bindPlayerHover(control, player);
    articleControls.set(article, control);
    liveControls.add(control);
    host.addEventListener('mouseenter', () => { control.hovered = true; host.dataset.hovered = 'true'; });
    host.addEventListener('mouseleave', () => { control.hovered = false; updateHover(control); });
    button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void activate(control.sourceId); });
    (document.body || document.documentElement).append(host);
    if (control.hovered) host.dataset.hovered = 'true';
    position(control);
    const state = postStates.get(capture.sourceId) || { sourceId: capture.sourceId, status: 'idle', progress: 0, issues: [], capture };
    state.capture = capture;
    postStates.set(capture.sourceId, state);
    paint(state);
  }

  function updateHover(control) {
    if (!control.host.isConnected) return;
    const insideButton = Boolean(control.host.matches(':hover') || control.button.matches(':hover'));
    control.host.dataset.hovered = String(control.hovered || insideButton);
  }

  function position(control) {
    if (!control.host.isConnected || !control.player?.isConnected) return;
    const rect = control.player.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 70 || rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) {
      control.host.style.visibility = 'hidden';
      return;
    }
    control.host.style.visibility = 'visible';
    control.host.style.left = `${Math.max(4, Math.min(innerWidth - 64, rect.right - 56))}px`;
    control.host.style.top = `${Math.max(4, Math.min(innerHeight - 76, rect.top + 8))}px`;
    updateHover(control);
  }

  function scan() {
    scanTimer = 0;
    const articles = postContainers();
    for (const article of articles) {
      const players = [...article.querySelectorAll(playerSelector)];
      const visiblePlayer = players.find(candidate => {
        const rect = candidate.getBoundingClientRect();
        return rect.width >= 80 && rect.height >= 70;
      });
      const firstPlayer = players[0];
      const player = visiblePlayer || (firstPlayer?.matches('video') ? firstPlayer.parentElement : firstPlayer);
      if (!player) continue;
      const capture = capturePost(article, player);
      if (!capture) continue;
      addControl(article, player, capture);
    }
    for (const control of [...liveControls]) {
      if (!control.article.isConnected) {
        control.host.remove();
        liveControls.delete(control);
        continue;
      }
      position(control);
    }
    scheduleXReplyCapture();
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(scan, 350);
  }

  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

  function isNonTopicTrendLine(value) {
    const text = String(value || '').replace(/^\s*\d+\s*[·.)-]\s*/, '').trim();
    return !text
      // Explore cards can briefly expose their rank separator before the
      // topic label arrives. Never treat punctuation or an icon as a query.
      || !/[\p{L}\p{N}]/u.test(text)
      || /^\d+(?:[.,]\d+)?$/.test(text)
      || /^trending\s+in\b/i.test(text)
      || /^(?:trend(?:s|ing)?\s+in|im trend|trends? auf|nur auf x|angesagt in)\b/i.test(text)
      || /^(?:trending(?:\s+in)?\b|only on x\b|\d[\d,.]*\s*(?:posts?|tweets?)\b|posts?\s*:?|what'?s happening|show more|more)$/i.test(text)
      || /^\d[\d.,\s]*[kmb]?\s*(?:posts?|tweets?)\b/i.test(text)
      || /\btrending\s*$/i.test(text)
      || /^promoted$/i.test(text);
  }

  function hasXTrendHeading(value) {
    return /\btrending\s+in\b|\bonly on x\b|(?:^|[\s·])trending(?:\s*(?:$|[\n·]))|\b(?:im trend|nur auf x|trends? in|trends? auf)\b/im.test(String(value || ''));
  }

  function xTrendCardTextParts(element) {
    const parts = [];
    // X's cards often concatenate their text in innerText. Preserve the
    // individual rendered text nodes so headings, names and counts stay separate.
    function visit(node) {
      if (node.nodeType === 3) {
        const text = cleanText(node.nodeValue || '', 180).replace(/\uFFFC/g, '').trim();
        if (text) parts.push(text);
        return;
      }
      if (node.nodeType !== 1 || node !== element && node.matches?.('button, [role="button"], svg, [aria-hidden="true"]')) return;
      for (const child of node.childNodes || []) visit(child);
    }
    if (element.childNodes?.length) visit(element);
    if (!parts.length) parts.push(...String(element.innerText || element.textContent || '').split(/\n+/)
      .map(value => cleanText(value, 180).replace(/\uFFFC/g, '').trim()).filter(Boolean));
    return parts;
  }

  function xTrendCardsFromHeadings(root) {
    const cards = new Set();
    // Some Explore layouts have no link or trend test ID on ordinary cards.
    // Find the smallest wrapper containing a trend heading and its name.
    for (const heading of root.querySelectorAll('[dir="auto"], span')) {
      const text = String(heading.textContent || '').trim();
      if (text.length > 100 || !hasXTrendHeading(text) || heading.closest?.('nav, [role="navigation"], [data-testid="sidebarColumn"]')) continue;
      for (let card = heading.parentElement, depth = 0; card && card !== root && depth < 8; card = card.parentElement, depth += 1) {
        const parts = xTrendCardTextParts(card);
        if (String(card.textContent || '').length > 350) break;
        const hasName = parts.some(part => !isNonTopicTrendLine(part.replace(/^\s*[·.)-]\s*/, '')));
        if (hasName && hasXTrendHeading(parts.join('\n'))) {
          cards.add(card);
          break;
        }
      }
    }
    return [...cards];
  }

  function readXTrendingTopics(limit = 30) {
    if (!/^\/explore\/tabs\/trending\/?$/i.test(location.pathname)) {
      return { ok: false, error: 'Open X Explore → Trending before reading the trend list.' };
    }
    const root = document.querySelector('[data-testid="primaryColumn"]') || document;
    const containers = [...root.querySelectorAll('[data-testid="trend"], [data-testid="trendContainer"]')];
    const trendLinks = [...root.querySelectorAll('a[href*="/search?q="]')];
    // Explore also renders trends as clickable divs without a trend test ID
    // or an anchor. Require a visible trend heading before accepting these.
    const semanticCards = [...root.querySelectorAll('[data-testid="cellInnerDiv"], [role="link"], [role="button"]')]
      .filter(element => {
        const text = String(element.innerText || element.textContent || '');
        return hasXTrendHeading(text) || hasXTrendHeading(xTrendCardTextParts(element).join('\n'))
          ? text.length <= 600 && !element.closest?.('nav, [role="navigation"], [data-testid="sidebarColumn"]')
          : false;
      });
    // X sometimes moves the clickable search link outside the visible trend
    // card wrapper. Keep those links as candidates too, while avoiding a
    // second entry for links already covered by a trend container.
    const standaloneLinks = trendLinks.filter(link => !containers.some(container => container.contains(link))
      && !semanticCards.some(card => card.contains(link)));
    const individualContainers = containers.filter(container => !semanticCards.some(card => container !== card && container.contains(card)));
    const semanticOnly = semanticCards.filter(card => !individualContainers.some(container => container === card || container.contains(card) || card.contains(container))
      && !standaloneLinks.some(link => card === link || card.contains(link))
      && !semanticCards.some(other => other !== card && card.contains(other)));
    const candidates = [...new Set([...individualContainers, ...standaloneLinks, ...semanticOnly, ...xTrendCardsFromHeadings(root)])];
    candidates.sort((a, b) => {
      const position = a.compareDocumentPosition?.(b) || 0;
      return position & 4 ? -1 : position & 2 ? 1 : 0;
    });
    const topics = [];
    const seen = new Set();
    for (const container of candidates) {
      const rawText = String(container.innerText || container.textContent || '')
        .replace(/\r/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
      const text = cleanText(rawText, 600);
      if (!text || /\b(promoted|sponsored|advertisement)\b/i.test(text)) continue;
      const lines = [
        ...[...(container.querySelectorAll?.('[data-testid="trendName"]') || [])]
          .map(element => element.innerText || element.textContent || ''),
        ...xTrendCardTextParts(container)
      ].map(line => cleanText(line, 180).replace(/\uFFFC/g, '').trim()).filter(Boolean);
      const searchLink = container.matches?.('a[href*="/search?q="]')
        ? container : container.querySelector?.('a[href*="/search?q="]');
      let query = '';
      let searchUrl = '';
      try {
        const linked = new URL(searchLink?.href || '', location.href);
        const linkedQuery = linked.searchParams.get('q');
        if (linked.protocol === 'https:' && ['x.com', 'www.x.com'].includes(linked.hostname)
          && linked.pathname === '/search' && linkedQuery && !isNonTopicTrendLine(linkedQuery)) {
          query = cleanText(linkedQuery.replace(/\bfilter:videos\b/ig, ''), 180);
          const trendUrl = new URL('https://x.com/search');
          trendUrl.searchParams.set('q', query);
          trendUrl.searchParams.set('src', 'trend_click');
          trendUrl.searchParams.set('vertical', 'trends');
          searchUrl = trendUrl.href;
        }
      } catch {}
      const visibleLabel = lines
        .map(line => line.replace(/^\s*(?:\d+\s*)?[·.)-]\s*/, '').trim())
        .find(line => !isNonTopicTrendLine(line));
      const label = (query.replace(/^"|"$/g, '') || visibleLabel || '').slice(0, 140);
      if (!label || label.length > 140) continue;
      if (!query) {
        if (isNonTopicTrendLine(label)) continue;
        query = label;
        // Some Explore layouts render a clickable card without an anchor.
        // Keep the visible topic usable with X's trend-click search route.
        const trendUrl = new URL('https://x.com/search');
        trendUrl.searchParams.set('q', query);
        trendUrl.searchParams.set('src', 'trend_click');
        trendUrl.searchParams.set('vertical', 'trends');
        searchUrl = trendUrl.href;
      }
      const normalized = label.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      const context = [...new Set([...String(rawText).split(/\n+/), ...lines]
        .map(line => cleanText(line, 180).replace(/^\s*\d+\s*[·.)-]\s*/, '').trim()).filter(Boolean))].filter(line => line !== label && line !== query && (
        /^(?:trending\s+in|trending\s+with|only on x|im trend|trends? auf|nur auf x|angesagt in)\b/i.test(line)
        || /\btrending\s*$/i.test(line)
        || /^\d[\d.,\s]*[kmb]?\s*(?:posts?|tweets?)\b/i.test(line)
      )).slice(0, 4);
      topics.push({ label, query, searchUrl, context, depth: 0, path: [label] });
      if (topics.length >= Math.max(1, Math.min(30, Number(limit) || 30))) break;
    }
    const diagnostic = {
      trendCardCount: containers.length, trendLinkCount: trendLinks.length,
      semanticCardCount: semanticCards.length, candidateCount: candidates.length,
      usableTopicCount: topics.length
    };
    return topics.length
      ? { ok: true, topics, count: topics.length, url: location.href, diagnostic }
      : {
        ok: false,
        error: 'X Explore is open, but its trend cards have not rendered yet.',
        diagnostic: {
          path: location.pathname,
          pageTitle: cleanText(document.title, 120),
          ...diagnostic
        }
      };
  }

  function xExploreScrollTarget() {
    const root = document.querySelector('[data-testid="primaryColumn"]') || document;
    const firstTrend = root.querySelector('[data-testid="trend"], [data-testid="trendContainer"], a[href*="/search?q="]')
      || [...root.querySelectorAll('[data-testid="cellInnerDiv"], [role="link"], [role="button"]')]
        .find(element => /\btrending\s+in\b|\bonly on x\b|\b(?:im trend|nur auf x|trends? in|trends? auf)\b|[·\n]\s*trending\s*(?:$|[·\n])/im.test(String(element.innerText || '')));
    for (let element = firstTrend?.parentElement; element && element !== document.body; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (/(?:auto|scroll|overlay)/.test(style.overflowY)
        && element.clientHeight >= 200 && element.scrollHeight > element.clientHeight + 80) return element;
    }
    return document.scrollingElement || document.documentElement;
  }

  function waitForXTrendingTopics(limit = 30, timeoutMs = 35_000) {
    const maximum = Math.max(1, Math.min(30, Number(limit) || 30));
    const startedAt = Date.now();
    const topicsByQuery = new Map();
    let previousCount = 0;
    let stableAtBottom = 0;
    let lastDiagnostic = null;
    return (async () => {
      for (let round = 0; round < 55 && Date.now() - startedAt < timeoutMs; round += 1) {
        const result = readXTrendingTopics(maximum);
        lastDiagnostic = result.diagnostic || lastDiagnostic;
        if (result.ok) {
          for (const topic of result.topics || []) {
            const key = String(topic.query || topic.label).toLocaleLowerCase().replace(/\s+/g, ' ').trim();
            if (key && !topicsByQuery.has(key)) topicsByQuery.set(key, topic);
          }
        }
        const scrollTarget = xExploreScrollTarget();
        const isDocumentScroller = scrollTarget === document.scrollingElement || scrollTarget === document.documentElement || scrollTarget === document.body;
        const currentY = isDocumentScroller ? Math.max(window.scrollY || 0, scrollTarget.scrollTop || 0) : scrollTarget.scrollTop;
        const viewportHeight = isDocumentScroller ? window.innerHeight : scrollTarget.clientHeight;
        const maximumY = Math.max(0, scrollTarget.scrollHeight - viewportHeight);
        const atBottom = currentY >= maximumY - 48;
        const count = topicsByQuery.size;
        stableAtBottom = atBottom && count === previousCount ? stableAtBottom + 1 : 0;
        previousCount = count;
        if (count >= maximum) {
          return { ok: true, complete: true, topics: [...topicsByQuery.values()].slice(0, maximum), count: Math.min(count, maximum), url: location.href, diagnostic: lastDiagnostic };
        }
        // A sparse page is still useful. Preserve unseen homepage topics when
        // returning it as a partial snapshot.
        if (count > 0 && stableAtBottom >= 12) {
          return { ok: true, complete: false, topics: [...topicsByQuery.values()].slice(0, maximum), count, url: location.href, diagnostic: lastDiagnostic };
        }
        const nextY = Math.min(maximumY, currentY + Math.max(500, Math.floor(viewportHeight * 0.75)));
        if (nextY > currentY + 2) {
          if (isDocumentScroller) window.scrollTo({ top: nextY, behavior: 'instant' });
          else scrollTarget.scrollTo({ top: nextY, behavior: 'instant' });
        }
        await wait(650);
      }
      const topics = [...topicsByQuery.values()].slice(0, maximum);
      return topics.length > 0
        ? { ok: true, complete: false, topics, count: topics.length, url: location.href, diagnostic: lastDiagnostic }
        : {
          ok: false,
          error: `X Explore did not render any usable trend topics within ${Math.round(timeoutMs / 1000)} seconds.`,
          diagnostic: { ...(lastDiagnostic || {}), usableTopicCount: topics.length, path: location.pathname }
        };
    })();
  }

  function discoverXHashtagTopics(captures, acquisitionDepth = 0, acquisitionPath = [], limit = 3) {
    if (acquisitionDepth >= 2) return [];
    const ignored = new Set(['fyp', 'viral', 'trending', 'video', 'videos', 'shorts', 'x', 'twitter', 'news', 'live', 'follow', 'explore', 'subscribe']);
    const known = new Set((Array.isArray(acquisitionPath) ? acquisitionPath : [])
      .flatMap(part => String(part || '').toLocaleLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || []));
    const topics = [];
    const seen = new Set();
    for (const capture of captures) {
      const text = String(capture?.title || capture?.description || '');
      for (const match of text.matchAll(/#([\p{L}\p{N}_]{3,50})/gu)) {
        const tag = String(match[1] || '').trim();
        const normalized = tag.toLocaleLowerCase();
        if (!normalized || ignored.has(normalized) || known.has(normalized) || seen.has(normalized)) continue;
        seen.add(normalized);
        topics.push({ label: `#${tag}`, query: `#${tag}`, sourceId: String(capture?.sourceId || '') });
        if (topics.length >= Math.max(1, Math.min(3, Number(limit) || 3))) return topics;
      }
    }
    return topics;
  }

  function xFeedScrollTarget() {
    const firstPost = threadPostContainers()[0];
    for (let element = firstPost?.parentElement; element && element !== document.body; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (/(?:auto|scroll|overlay)/.test(style.overflowY)
        && element.clientHeight >= 200 && element.scrollHeight > element.clientHeight + 80) return element;
    }
    return document.scrollingElement || document.documentElement;
  }

  async function runAutomaticXAcquisition(limit = 10, acquisitionTopic = '', acquisitionDepth = 0, acquisitionPath = [], acquisition = {}) {
    const startedAt = Date.now();
    const acquisitionLog = (...details) => console.info(`[YourTube acquisition][X][run ${acquisition.runId || 'unassigned'}][acquisition ${acquisition.acquisitionId || 'unassigned'}]`, ...details);
    if (!['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(location.hostname)) {
      throw new Error('Automatic X acquisition must run on an X page.');
    }
    const query = new URLSearchParams(location.search).get('q') || '';
    const params = new URLSearchParams(location.search);
    const trendClickSearch = params.get('src') === 'trend_click' && params.get('vertical') === 'trends';
    const videoSearch = query.includes('filter:videos');
    if (acquisitionTopic && (location.pathname !== '/search' || (!trendClickSearch && !videoSearch))) {
      throw new Error('The selected X trend did not open its trend search results.');
    }
    acquisitionLog('Started.', { url: location.href, readyState: document.readyState, limit });
    const capturesById = new Map();
    const scannedPostIds = new Set();
    const postsWithVideoSignal = new Set();
    const statusPostsWithVideoSignal = new Set();
    const promotedVideoPosts = new Set();
    const statusLinkIds = new Set();
    const diagnosticSamples = new Map();
    const submittedIds = new Set();
    let acquired = 0;
    let updated = 0;
    let alreadyKnown = 0;
    let topicAdded = 0;
    const issues = [];
    const quotaReached = () => (acquisition.topicKey ? topicAdded : acquired) >= limit;
    const safePath = Array.isArray(acquisitionPath)
      ? acquisitionPath.map(part => cleanText(part, 100)).filter(Boolean).slice(0, 3) : [];
    async function submitVisibleCandidates() {
      for (const capture of capturesById.values()) {
        if (quotaReached()) break;
        if (submittedIds.has(capture.sourceId)) continue;
        submittedIds.add(capture.sourceId);
        try {
          const result = await sendRuntimeMessage({
            type: 'yourtube:queue-external-media',
            capture: {
              ...capture, metadataOnly: true, acquisitionTopic,
              acquisitionRunId: String(acquisition.runId || ''), acquisitionId: String(acquisition.acquisitionId || ''),
              acquisitionTopicKey: String(acquisition.topicKey || ''),
              acquisitionTopicLabel: String(acquisition.topicLabel || ''),
              acquisitionTopicUrl: String(acquisition.topicUrl || ''), acquisitionPath: safePath
            }
          });
          if (!result?.ok) throw new Error(result?.error || 'YourTube did not save the X stub.');
          if (result.topicAdded) topicAdded += 1;
          if (result.duplicate) alreadyKnown += 1;
          else if (result.updated) updated += 1;
          else acquired += 1;
        } catch (error) {
          const message = String(error?.message || error).slice(0, 180);
          issues.push(message);
          acquisitionLog('Capture failed.', { sourceId: capture.sourceId, message });
        }
      }
    }
    // Previously saved posts can occupy the first result batch. Scan farther
    // before submitting so a topic has more chances to yield new stubs.
    const scanTarget = 50;
    let previousCount = 0;
    let previousPostCount = 0;
    let stableRounds = 0;
    let latestPostCount = 0;
    const topicScan = Boolean(acquisition.topicKey);
    const maxRounds = topicScan ? 14 : 30;
    const scanDelay = topicScan ? 650 : 1100;
    for (let round = 0; round < maxRounds; round += 1) {
      const posts = postContainers();
      latestPostCount = posts.length;
      for (let postIndex = 0; postIndex < posts.length; postIndex += 1) {
        const article = posts[postIndex];
        const identity = postUrlFrom(article);
        if (identity?.sourceId) scannedPostIds.add(identity.sourceId);
        for (const link of article.querySelectorAll('a[href*="/status/"]')) {
          try {
            const match = new URL(link.href, location.href).pathname.match(statusPath);
            if (match) statusLinkIds.add(match[1]);
          } catch {}
        }
        const key = identity?.sourceId || `unidentified-${postIndex}`;
        const signals = xPostScanSignals(article);
        if (diagnosticSamples.size < 8 && !diagnosticSamples.has(key)) {
          diagnosticSamples.set(key, { sourceId: identity?.sourceId || '', ...signals });
        }
        const player = videoSurfaceFrom(article);
        if (!player) continue;
        postsWithVideoSignal.add(key);
        if (identity?.sourceId) statusPostsWithVideoSignal.add(identity.sourceId);
        if (isPromotedPost(article)) promotedVideoPosts.add(key);
        const capture = capturePost(article, player);
        if (capture?.sourceId && !capturesById.has(capture.sourceId)) capturesById.set(capture.sourceId, capture);
      }
      await submitVisibleCandidates();
      if (quotaReached() || capturesById.size >= scanTarget) break;
      stableRounds = capturesById.size === previousCount && scannedPostIds.size === previousPostCount
        ? stableRounds + 1 : 0;
      previousCount = capturesById.size;
      previousPostCount = scannedPostIds.size;
      // X search is a client-rendered infinite feed. A few empty polls at the
      // top are not evidence that the selected trend has no media; keep the
      // timeline moving long enough for its first result batches to hydrate.
      // Count newly observed posts too, so text-only results above a video do
      // not make the scan look falsely idle.
      if (stableRounds >= (topicScan ? 4 : 5) && round >= (topicScan ? 6 : 12)) break;
      const root = xFeedScrollTarget();
      const isDocumentScroller = root === document.scrollingElement || root === document.documentElement || root === document.body;
      const currentY = isDocumentScroller ? Math.max(window.scrollY || 0, root.scrollTop || 0) : root.scrollTop;
      const viewportHeight = isDocumentScroller ? window.innerHeight : root.clientHeight;
      const maximumY = Math.max(0, root.scrollHeight - viewportHeight);
      const nextY = Math.min(maximumY, currentY + Math.max(600, Math.floor(viewportHeight * 0.82)));
      if (nextY <= currentY) { await wait(scanDelay); continue; }
      if (isDocumentScroller) window.scrollTo({ top: nextY, behavior: 'instant' });
      else root.scrollTo({ top: nextY, behavior: 'instant' });
      await wait(scanDelay);
    }

    const candidates = [...capturesById.values()].slice(0, scanTarget);
    const safeDepth = Math.max(0, Math.min(2, Number(acquisitionDepth) || 0));
    const discoveredTopics = discoverXHashtagTopics(candidates, safeDepth, safePath, 3);
    const diagnostics = {
      renderedPosts: latestPostCount,
      scannedPosts: scannedPostIds.size,
      statusLinks: statusLinkIds.size,
      postsWithVideoSignal: postsWithVideoSignal.size,
      statusPostsWithVideoSignal: statusPostsWithVideoSignal.size,
      promotedVideoPosts: promotedVideoPosts.size,
      videoSignalSamples: [...diagnosticSamples.values()]
    };
    acquisitionLog('Page scan finished.', {
      found: capturesById.size,
      ...diagnostics,
      candidates: candidates.length,
      limit,
      discoveredTopics: discoveredTopics.map(topic => topic.label),
      ids: candidates.map(capture => capture.sourceId),
      scrollY: window.scrollY,
      feedScrollTop: xFeedScrollTarget().scrollTop || 0,
      feedScrollHeight: xFeedScrollTarget().scrollHeight
    });
    if (!candidates.length) {
      const error = latestPostCount
        ? postsWithVideoSignal.size
          ? 'X rendered video posts, but their status IDs could not be matched to the video cards.'
          : 'The selected X trend search loaded posts but no video media was found after scrolling the results.'
        : 'The selected X trend search did not render posts. Check sign-in, consent, or whether X changed its search layout.';
      acquisitionLog('The video scan needs investigation; leaving this trend pending for retry.', {
        error, url: location.href, scannedPosts: scannedPostIds.size,
        renderedPosts: latestPostCount, postsWithVideoSignal: postsWithVideoSignal.size,
        statusPostsWithVideoSignal: statusPostsWithVideoSignal.size,
        promotedVideoPosts: promotedVideoPosts.size,
        videoSignalSamples: [...diagnosticSamples.values()]
      });
      return {
        ok: false,
        count: 0,
        message: error,
        error,
        discoveredTopics: [],
        diagnostics
      };
    }
    const notes = [];
    if (alreadyKnown) notes.push(`${alreadyKnown} already-saved post${alreadyKnown === 1 ? '' : 's'} skipped`);
    if (updated) notes.push(`${updated} saved post${updated === 1 ? '' : 's'} enriched`);
    if (issues.length) notes.push(`${issues.length} item(s) could not be saved${issues[0] ? ` · ${issues[0]}` : ''}`);
    if (!notes.length) notes.push('metadata-only; no media was downloaded');
    const savedOrKnown = acquired + updated + alreadyKnown;
    const result = {
      ok: savedOrKnown > 0,
      count: acquired,
      topicAdded,
      message: notes.join(' · '),
      error: savedOrKnown > 0 ? '' : (issues[0] || 'X video posts were found, but none could be saved to YourTube.'),
      discoveredTopics,
      diagnostics
    };
    acquisitionLog('Finished.', { ...result, updated, alreadyKnown, errors: issues.length, elapsedMs: Date.now() - startedAt });
    return result;
  }

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === 'yourtube:read-x-reply-branch') {
        if (currentStatusIdentity()?.sourceId !== message.sourceId) { sendResponse({ ok: false }); return; }
        readXReplyBranchPage(message.sourceId).then(sendResponse)
          .catch(error => sendResponse({ ok: false, error: error?.message || 'X reply branch could not be read.' }));
        return true;
      }
      if (message?.type === 'yourtube:start-metadata-capture' && message.provider === 'x') {
        const captureId = String(message.captureId || '');
        const sourceId = String(message.sourceId || '');
        const route = currentStatusIdentity();
        const assigned = new URLSearchParams(location.search).get('yourtube_metadata_capture') || '';
        if (!/^[a-f0-9-]{36}$/i.test(captureId) || assigned !== captureId || route?.sourceId !== sourceId) {
          sendResponse({ ok: false, error: 'This page is not the assigned X status capture.' });
          return;
        }
        metadataCaptureId = captureId;
        metadataCaptureJobArmed = true;
        clearTimeout(replyCaptureTimer);
        console.info('[YourTube acquisition][X replies] Assigned metadata job started.', { sourceId, captureId });
        void runQueuedXReplyCapture(captureId, sourceId, message);
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === 'yourtube:read-x-trending-topics') {
        waitForXTrendingTopics(message.limit)
          .then(sendResponse)
          .catch(error => sendResponse({ ok: false, error: error?.message || 'X trending topics could not be read.' }));
        return true;
      }
      if (message?.type !== 'yourtube:auto-acquire' || message.provider !== 'x') return;
      const requestedId = String(message.acquisitionId || '');
      const taskKey = /^[a-f0-9-]{36}$/i.test(requestedId)
        ? requestedId : `${location.href}:${String(message.acquisitionRunId || '')}`;
      let task = automaticXAcquisitionTasks.get(taskKey);
      if (!task) {
        task = runAutomaticXAcquisition(
          Math.max(1, Math.min(10, Number(message.limit) || 10)),
          cleanText(message.acquisitionTopic || '', 160),
          Math.max(0, Math.min(2, Number(message.acquisitionDepth) || 0)),
          Array.isArray(message.acquisitionPath) ? message.acquisitionPath : [],
          {
            runId: message.acquisitionRunId,
            acquisitionId: message.acquisitionId,
            jobId: message.acquisitionJobId,
            topicKey: message.acquisitionTopicKey,
            topicLabel: message.acquisitionTopicLabel,
            topicUrl: message.acquisitionTopicUrl
          }
        );
        automaticXAcquisitionTasks.set(taskKey, task);
        void task.then(
          () => { if (automaticXAcquisitionTasks.get(taskKey) === task) automaticXAcquisitionTasks.delete(taskKey); },
          () => { if (automaticXAcquisitionTasks.get(taskKey) === task) automaticXAcquisitionTasks.delete(taskKey); }
        );
      }
      task
        .then(sendResponse)
        .catch(error => sendResponse({ ok: false, error: error?.message || 'Automatic X acquisition failed.' }));
      return true;
    });
  } catch {}

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('pointerover', event => {
    if (event.target?.closest?.(postContainerSelector)) scheduleScan();
  }, { passive: true });
  window.addEventListener('scroll', () => requestAnimationFrame(() => liveControls.forEach(position)), { passive: true });
  window.addEventListener('resize', () => requestAnimationFrame(() => liveControls.forEach(position)), { passive: true });
  scheduleScan();
})();
