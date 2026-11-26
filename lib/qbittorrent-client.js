const asHttpError = (message, status) => Object.assign(new Error(message), { status });

export class QBittorrentClient {
  constructor({ url, username, password, timeoutMs = 8_000 }) {
    if (!url || !username || !password) {
      throw new Error('qBittorrent backend needs a local Web UI URL, username, and password.');
    }
    this.baseUrl = new URL(url);
    if (!['http:', 'https:'].includes(this.baseUrl.protocol)) {
      throw new Error('qBittorrent Web UI URL must use HTTP or HTTPS.');
    }
    this.baseUrl.pathname = `${this.baseUrl.pathname.replace(/\/$/, '')}/`;
    this.username = username;
    this.password = password;
    this.timeoutMs = timeoutMs;
    this.cookie = '';
    this.loginPromise = null;
  }

  async request(endpoint, { method = 'GET', body, retryAuth = true } = {}) {
    if (endpoint !== 'auth/login' && !this.cookie) await this.login();
    const url = new URL(`api/v2/${endpoint}`, this.baseUrl);
    const headers = {
      Origin: this.baseUrl.origin,
      Referer: this.baseUrl.href
    };
    if (this.cookie) headers.Cookie = this.cookie;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    let response;
    try {
      response = await fetch(url, { method, headers, body, signal: controller.signal });
    } catch (error) {
      const message = error.name === 'AbortError'
        ? `qBittorrent Web UI request timed out at ${url.origin}.`
        : `Could not reach the qBittorrent Web UI at ${url.origin}: ${error.message || error}`;
      throw new Error(message, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    const responseText = await response.text();
    if (response.status === 403 && retryAuth && endpoint !== 'auth/login') {
      this.cookie = '';
      await this.login();
      return this.request(endpoint, { method, body, retryAuth: false });
    }
    if (!response.ok) {
      throw asHttpError(`qBittorrent Web API ${endpoint} returned HTTP ${response.status}${responseText ? `: ${responseText.slice(0, 300)}` : ''}.`, response.status);
    }
    return { response, text: responseText };
  }

  async login() {
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      const body = new URLSearchParams({ username: this.username, password: this.password });
      const { response, text } = await this.request('auth/login', { method: 'POST', body, retryAuth: false });
      if (text.trim() === 'Fails.') throw new Error('qBittorrent rejected the Web UI credentials.');
      const setCookies = response.headers.getSetCookie?.() || [response.headers.get('set-cookie') || ''];
      const sessionCookie = setCookies.map(value => value.split(';', 1)[0])
        .find(value => /^(?:SID|QBT_SID(?:_\d+)?)=/i.test(value)) || '';
      if (!sessionCookie) {
        throw new Error(`qBittorrent Web UI login returned HTTP ${response.status} without a session cookie${text.trim() ? ` (${text.trim().slice(0, 80)})` : ''}.`);
      }
      this.cookie = sessionCookie;
    })().finally(() => { this.loginPromise = null; });
    return this.loginPromise;
  }

  async apiVersion() {
    return (await this.request('app/version')).text.trim();
  }

  async listTorrents(infoHash) {
    const query = new URLSearchParams({ hashes: infoHash });
    const { text } = await this.request(`torrents/info?${query}`);
    return JSON.parse(text);
  }

  async getFiles(infoHash) {
    const query = new URLSearchParams({ hash: infoHash });
    const { text } = await this.request(`torrents/files?${query}`);
    return JSON.parse(text);
  }

  async getTrackers(infoHash) {
    const query = new URLSearchParams({ hash: infoHash });
    const { text } = await this.request(`torrents/trackers?${query}`);
    return JSON.parse(text);
  }

  async addTorrent(bytes, fileName, savePath) {
    const body = new FormData();
    body.append('torrents', new Blob([bytes], { type: 'application/x-bittorrent' }), fileName);
    body.append('savepath', savePath);
    body.append('paused', 'true');
    body.append('root_folder', 'true');
    body.append('skip_checking', 'false');
    return (await this.request('torrents/add', { method: 'POST', body })).text.trim();
  }

  async setFilePriority(infoHash, fileIds, priority) {
    if (!fileIds.length) return;
    const body = new URLSearchParams({
      hash: infoHash,
      id: fileIds.join('|'),
      priority: String(priority)
    });
    await this.request('torrents/filePrio', { method: 'POST', body });
  }

  async setUploadLimit(infoHash, bytesPerSecond = 0) {
    const body = new URLSearchParams({ hashes: infoHash, limit: String(bytesPerSecond) });
    await this.request('torrents/setUploadLimit', { method: 'POST', body });
  }

  async pause(infoHash) {
    const body = new URLSearchParams({ hashes: infoHash });
    try {
      await this.request('torrents/stop', { method: 'POST', body });
    } catch (error) {
      if (error.status !== 404) throw error;
      await this.request('torrents/pause', { method: 'POST', body });
    }
  }

  async resume(infoHash) {
    const body = new URLSearchParams({ hashes: infoHash });
    try {
      await this.request('torrents/start', { method: 'POST', body });
    } catch (error) {
      if (error.status !== 404) throw error;
      await this.request('torrents/resume', { method: 'POST', body });
    }
  }

  async remove(infoHash, deleteFiles = false) {
    const body = new URLSearchParams({ hashes: infoHash, deleteFiles: String(deleteFiles) });
    await this.request('torrents/delete', { method: 'POST', body });
  }
}
