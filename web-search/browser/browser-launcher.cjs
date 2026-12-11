const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { startBrowserGuard, ownTemporaryProfile } = require('./browser-process-guard.cjs');

function resolveChromePath(explicit) {
  return [explicit, process.env.CHROME_PATH, process.env.CHROMIUM_PATH, process.env.CHROMIUM_BIN,
    '/usr/bin/chromium', '/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].find(candidate => candidate && fs.existsSync(candidate)) || null;
}

async function launchBrowserDetached({ chromePath, host = '127.0.0.1', port = 9233, userDataDir, waitMs = 30000, signal }) {
  signal?.throwIfAborted();
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  // One bounded log per persistent profile, including failed launch attempts.
  const logPath = path.join(userDataDir, 'chatbot-launch.log');
  fs.writeFileSync(logPath, '', { mode: 0o600 });
  const guard = await startBrowserGuard();
  try {
    await guard.launch({ executablePath: chromePath, logPath,
      args: [`--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`, `--remote-debugging-address=${host}`,
        '--start-minimized', '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
      env: { ...process.env, DISPLAY: process.env.DISPLAY || ':0', XAUTHORITY: process.env.XAUTHORITY || `${process.env.HOME || '/root'}/.Xauthority` },
    });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      let reachable = false;
      try {
        const timeout = AbortSignal.timeout(Math.max(1, Math.min(500, deadline - Date.now())));
        const response = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/json/version`, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok || !(await response.json()).Browser) throw new Error('Invalid Chrome debug endpoint');
        reachable = true;
      } catch { signal?.throwIfAborted(); }
      if (reachable) { await guard.detach(); return; }
      if (guard.failure) throw new Error(guard.failure);
      await delay(Math.min(100, Math.max(0, deadline - Date.now())), undefined, { signal });
    }
    throw new Error(`Launched ${chromePath} but the debug port ${host}:${port} did not become reachable within ${waitMs}ms.`);
  } catch (error) {
    try { await guard.cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `Browser launch and cleanup failed: ${error.message}; ${cleanupError.message}`); }
    if (signal?.aborted) throw signal.reason;
    let stderr = '';
    try { stderr = fs.readFileSync(logPath).subarray(-8192).toString('utf8').trim(); } catch {}
    throw new Error(`${error.message}\nBrowser log: ${logPath}${stderr ? `\nBrowser stderr (last 8 KiB):\n${stderr}` : ''}`, { cause: error });
  }
}

async function launchPublicBrowser({ proxyPort, signal, chromePath = resolveChromePath() }) {
  signal?.throwIfAborted();
  if (!chromePath) throw new Error('No Chrome/Chromium binary found. Install Chromium or set CHROME_PATH.');
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'pi-web-render-'));
  const logPath = path.join(profile, 'browser.log');
  let guard;
  try {
    ownTemporaryProfile(profile);
    guard = await startBrowserGuard(profile);
    signal?.throwIfAborted();
    await guard.launch({
      executablePath: chromePath,
      logPath,
      args: [
        `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
        `--proxy-server=http://127.0.0.1:${proxyPort}`, '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic',
        '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
        '--disable-background-networking', '--disable-sync', '--disable-background-timer-throttling', 'about:blank',
      ],
      env: { ...process.env, XDG_CONFIG_HOME: profile },
    });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        const port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
        if (Number.isInteger(port) && port > 0 && port <= 65535) return { port, close: () => guard.cleanup() };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (guard.failure) throw new Error(guard.failure);
      await delay(50, undefined, { signal });
    }
    throw new Error('The temporary browser did not start within 15 seconds.');
  } catch (error) {
    let tail = '';
    try { tail = fs.readFileSync(logPath).subarray(-4096).toString('utf8').trim(); } catch {}
    if (guard) {
      try { await guard.cleanup(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], `${error.message}; ${cleanupError.message}`); }
    } else fs.rmSync(profile, { recursive: true, force: true });
    if (signal?.aborted) throw signal.reason;
    if (tail) throw new Error(`${error.message}\n${tail}`, { cause: error });
    throw error;
  }
}

module.exports = { resolveChromePath, launchBrowserDetached, launchPublicBrowser };
