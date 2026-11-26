export function parseBencode(buffer) {
  let offset = 0;
  let nodes = 0;
  let infoNode = null;

  function parse(depth = 0) {
    if (depth > 50 || ++nodes > 250_000 || offset >= buffer.length) {
      throw new Error('The torrent manifest is malformed or too deeply nested.');
    }
    const start = offset;
    const marker = buffer[offset];

    if (marker >= 48 && marker <= 57) {
      const colon = buffer.indexOf(58, offset);
      if (colon < 0) throw new Error('The torrent manifest contains a malformed byte string.');
      const lengthText = buffer.toString('ascii', offset, colon);
      if (!/^(0|[1-9]\d*)$/.test(lengthText)) throw new Error('The torrent manifest contains an invalid byte-string length.');
      const length = Number(lengthText);
      if (!Number.isSafeInteger(length) || length > buffer.length - colon - 1) {
        throw new Error('The torrent manifest contains an out-of-range byte string.');
      }
      offset = colon + 1;
      const value = buffer.subarray(offset, offset + length);
      offset += length;
      return { value, start, end: offset };
    }

    if (marker === 105) {
      const end = buffer.indexOf(101, offset + 1);
      if (end < 0) throw new Error('The torrent manifest contains an unterminated integer.');
      const raw = buffer.toString('ascii', offset + 1, end);
      if (!/^(0|-?[1-9]\d*)$/.test(raw)) throw new Error('The torrent manifest contains an invalid integer.');
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) throw new Error('The torrent manifest contains an integer outside the supported range.');
      offset = end + 1;
      return { value, start, end: offset };
    }

    if (marker === 108) {
      offset += 1;
      const value = [];
      while (buffer[offset] !== 101) {
        if (offset >= buffer.length) throw new Error('The torrent manifest contains an unterminated list.');
        value.push(parse(depth + 1).value);
      }
      offset += 1;
      return { value, start, end: offset };
    }

    if (marker === 100) {
      offset += 1;
      const value = new Map();
      while (buffer[offset] !== 101) {
        if (offset >= buffer.length) throw new Error('The torrent manifest contains an unterminated dictionary.');
        const keyNode = parse(depth + 1);
        if (!Buffer.isBuffer(keyNode.value)) throw new Error('The torrent manifest contains a non-string dictionary key.');
        const key = keyNode.value.toString('utf8');
        if (value.has(key)) throw new Error('The torrent manifest contains a duplicate dictionary key.');
        const valueNode = parse(depth + 1);
        value.set(key, valueNode.value);
        if (depth === 0 && key === 'info') infoNode = valueNode;
      }
      offset += 1;
      return { value, start, end: offset };
    }

    throw new Error('The torrent manifest contains an unknown bencode marker.');
  }

  const rootNode = parse();
  if (offset !== buffer.length || !(rootNode.value instanceof Map) || !infoNode) {
    throw new Error('The torrent manifest is incomplete or has trailing data.');
  }
  return { root: rootNode.value, info: infoNode.value, infoStart: infoNode.start, infoEnd: infoNode.end };
}

export function torrentTextField(dictionary, ...keys) {
  for (const key of keys) {
    const value = dictionary?.get(key);
    if (Buffer.isBuffer(value)) {
      const text = value.toString('utf8').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) return text;
    }
  }
  return '';
}

function safeSegment(value) {
  const segment = String(value || '').normalize('NFC');
  if (!segment || segment === '.' || segment === '..'
    || segment.includes('/') || segment.includes('\\')
    || /[\u0000-\u001f\u007f<>:"|?*]/.test(segment)
    || /[. ]$/.test(segment) || /^[A-Za-z]:/.test(segment)) {
    throw new Error('The torrent contains an unsafe file path.');
  }
  return segment;
}

export function safeTorrentPath(value) {
  const raw = String(value || '');
  if (!raw || raw.startsWith('/') || raw.includes('\\')) throw new Error('The torrent contains an unsafe file path.');
  return raw.split('/').map(safeSegment).join('/');
}

export function torrentFileList(info) {
  if (!(info instanceof Map)) throw new Error('The torrent manifest has no valid info dictionary.');
  if (info.has('meta version')) throw new Error('BitTorrent v2 and hybrid manifests are not supported yet.');

  const torrentName = safeTorrentPath(torrentTextField(info, 'name.utf-8', 'name'));
  if (torrentName.includes('/')) throw new Error('The torrent name must be one folder or file name.');
  const multiFile = info.get('files');
  const files = Array.isArray(multiFile)
    ? multiFile.map((entry, index) => {
      if (!(entry instanceof Map)) throw new Error(`Torrent file entry ${index + 1} is malformed.`);
      const length = entry.get('length');
      const rawParts = entry.get('path.utf-8') || entry.get('path');
      if (!Array.isArray(rawParts) || !rawParts.length) throw new Error(`Torrent file entry ${index + 1} has no path.`);
      const relativePath = safeTorrentPath(rawParts.map(part => {
        if (!Buffer.isBuffer(part)) throw new Error(`Torrent file entry ${index + 1} has a malformed path.`);
        return part.toString('utf8');
      }).join('/'));
      if (!Number.isSafeInteger(length) || length < 0) throw new Error(`Torrent file entry ${index + 1} has an invalid size.`);
      return { path: relativePath, length };
    })
    : [{ path: torrentName, length: info.get('length') }];

  if (!files.length || files.some(file => !Number.isSafeInteger(file.length) || file.length < 0)) {
    throw new Error('The torrent has no usable files.');
  }
  const seen = new Set();
  const portablePaths = new Set();
  for (const file of files) {
    if (seen.has(file.path)) throw new Error('The torrent contains duplicate file paths.');
    seen.add(file.path);
    const portablePath = file.path.normalize('NFC').toLowerCase();
    if (portablePaths.has(portablePath)) throw new Error('The torrent contains paths that collide on a case-insensitive file system.');
    portablePaths.add(portablePath);
  }
  return { torrentName, files, multiFile: Array.isArray(multiFile) };
}
