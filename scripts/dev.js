import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configuredTimeout = Number(process.env.YOURTUBE_SHUTDOWN_TIMEOUT_MS);
const shutdownTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
  ? Math.floor(configuredTimeout)
  : 2500;
const watchedDirectories = [
  { path: root, matches: filename => filename === 'server.js' },
  { path: path.join(root, 'lib'), recursive: true, matches: filename => filename.endsWith('.js') },
  { path: path.join(root, 'scripts'), recursive: true, matches: filename => filename.endsWith('.js') }
];

let serverProcess = null;
let restarting = false;
let restartPending = false;
let shuttingDown = false;
let shutdownSignal = null;
let restartTimer = null;
let forcedExitTimer = null;
const watchers = [];

const closeWatchers = () => {
  for (const watcher of watchers) watcher.close();
  watchers.length = 0;
};

const startServer = () => {
  if (shuttingDown) return;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, YOURTUBE_SHUTDOWN_TIMEOUT_MS: String(shutdownTimeoutMs) }
  });
  serverProcess = child;

  child.once('error', error => {
    if (serverProcess !== child) return;
    serverProcess = null;
    shuttingDown = true;
    closeWatchers();
    console.error('[dev] Could not start YourTube:', error.message || error);
    process.exitCode = 1;
  });

  child.once('exit', (code, signal) => {
    if (serverProcess === child) serverProcess = null;
    if (forcedExitTimer) clearTimeout(forcedExitTimer);
    forcedExitTimer = null;

    if (shuttingDown) {
      process.exitCode = shutdownSignal === 'SIGINT' ? 130 : 143;
      return;
    }

    if (restarting) {
      restarting = false;
      console.log('[dev] YourTube restarted after a source change.');
      startServer();
      if (restartPending) scheduleRestart();
      return;
    }

    closeWatchers();
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
    if (code !== 0 || signal) {
      console.error(`[dev] YourTube exited${signal ? ` on ${signal}` : ` with code ${code}`}.`);
    }
  });
};

function scheduleRestart() {
  if (shuttingDown || restarting || !serverProcess) return;
  restartPending = false;
  restarting = true;
  console.log('[dev] Source change detected; gracefully restarting YourTube.');
  const child = serverProcess;
  try { child.kill('SIGTERM'); }
  catch (error) { console.warn('[dev] Could not signal YourTube:', error.message || error); }
  forcedExitTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, shutdownTimeoutMs + 7000);
  forcedExitTimer.unref?.();
}

for (const target of watchedDirectories) {
  try {
    const watcher = watch(target.path, { recursive: Boolean(target.recursive) }, (eventType, filename) => {
      const changedName = filename == null ? '' : String(filename);
      if (changedName && !target.matches(changedName)) return;
      restartPending = true;
      clearTimeout(restartTimer);
      restartTimer = setTimeout(scheduleRestart, 250);
    });
    watcher.on('error', error => console.warn(`[dev] Watcher error for ${target.path}:`, error.message || error));
    watchers.push(watcher);
  } catch (error) {
    console.warn(`[dev] Could not watch ${target.path}:`, error.message || error);
  }
}

console.log('[dev] Watching server.js and JavaScript files under lib/ and scripts/.');
startServer();

function stop(signal) {
  if (shuttingDown) {
    try { serverProcess?.kill('SIGKILL'); } catch {}
    return;
  }
  shuttingDown = true;
  shutdownSignal = signal;
  clearTimeout(restartTimer);
  closeWatchers();
  if (!serverProcess) {
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    return;
  }
  try { serverProcess.kill(signal); } catch {}
  forcedExitTimer = setTimeout(() => {
    try { serverProcess?.kill('SIGKILL'); } catch {}
  }, shutdownTimeoutMs + 7000);
  forcedExitTimer.unref?.();
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
