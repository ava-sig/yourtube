import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

// Frame hashes include packet order, timestamps and codec headers. Container
// track identifiers are deliberately excluded by the demuxer.
export function fingerprintMediaStreams(filePath, {
  command = 'ffmpeg', timeoutMs = 600_000, spawnProcess = spawn,
  onStart = () => {}, onEnd = () => {}, isPaused = () => false, pauseError = () => Error('Integrity check paused.')
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, [
      '-hide_banner', '-nostdin', '-v', 'error', '-i', filePath,
      '-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-f', 'framehash', '-hash', 'sha256', 'pipe:1'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    onStart(child);
    const hash = createHash('sha256');
    let buffer = '', packets = 0, settled = false;
    const finish = (error, value = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onEnd(child);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null); }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('#software:')) continue;
        if (/^\d+,/.test(line)) packets++;
        hash.update(`${line}\n`);
      }
    });
    child.stderr.resume();
    child.once('error', () => finish(null));
    child.once('close', code => {
      if (isPaused()) finish(pauseError());
      else if (code === 0 && packets > 0) finish(null, `framehash-v1:${hash.digest('hex')}`);
      else finish(null);
    });
  });
}
