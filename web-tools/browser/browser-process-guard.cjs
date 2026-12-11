const fs = require('node:fs');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

function processInfo(pid) {
  try {
    const dir = `/proc/${pid}`;
    const raw = fs.readFileSync(`${dir}/stat`, 'utf8');
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    return { pid, group: Number(fields[2]), start: fields[19], state: fields[0], uid: fs.statSync(dir).uid };
  } catch { return null; }
}

function processes() {
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))
    .map(name => processInfo(Number(name))).filter(info => info && info.uid === process.getuid() && info.state !== 'Z');
}

function profileProcesses(profile) {
  if (!profile) return [];
  const flag = `--user-data-dir=${profile}`;
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return processes().filter(info => {
    if (info.pid === process.pid) return false;
    try {
      const args = fs.readFileSync(`/proc/${info.pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      // Chrome rewrites argv into one space-separated process title on Linux.
      return args.length === 1 ? new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(args[0]) : args.includes(flag);
    } catch { return false; }
  });
}

async function startBrowserGuard(profile = null) {
  const worker = fork(__filename, ['--guard'], { execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let sequence = 0;
  const pending = new Map();
  worker.on('message', message => {
    if (message.event === 'browser-exit') { guard.failure = message.failure; return; }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    message.error ? request.reject(new Error(message.error)) : request.resolve(message.value);
  });
  const fail = error => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
    pending.clear();
  };
  worker.on('error', fail);
  worker.on('disconnect', () => fail(new Error('Browser cleanup guard disconnected')));
  function request(action, data = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Browser guard ${action} timed out`)); }, 10000);
      pending.set(id, { resolve, reject, timer });
      const onError = error => {
        if (!error || !pending.delete(id)) return;
        clearTimeout(timer);
        reject(error);
      };
      try { worker.send({ id, action, ...data }, onError); }
      catch (error) { onError(error); }
    });
  }
  const guard = {
    failure: null,
    launch: options => request('launch', { options }),
    track: pid => request('track', { pid }),
    cleanup: () => request('cleanup'),
    detach: () => request('detach'),
  };
  try { await request('init', { profile }); }
  catch (error) { if (worker.connected) worker.disconnect(); throw error; }
  worker.unref();
  worker.channel?.unref();
  return guard;
}

async function runGuard() {
  const send = message => {
    if (!process.connected) return;
    try { process.send(message, () => {}); } catch {}
  };
  let profile = null;
  let profileIdentity = null;
  let tracked = null;
  const discoveredGroups = new Map();
  let browser = null;
  let detached = false;
  let closing = null;
  let logPath = null;
  let logTail = Buffer.alloc(0);
  let logTimer = null;
  const flushLog = () => {
    clearTimeout(logTimer);
    logTimer = null;
    if (logPath) {
      try { fs.writeFileSync(logPath, logTail, { mode: 0o600 }); }
      catch { logPath = null; } // A full disk must not kill the ownership guard.
    }
  };
  const trackedMembers = () => {
    const groups = [...discoveredGroups.values(), ...(tracked ? [tracked] : [])].filter(info => {
      const current = processInfo(info.pid);
      return !current || current.start === info.start; // Exclude reused PIDs.
    });
    return processes().filter(info => groups.some(group => info.group === group.pid));
  };
  const signalOwned = signal => {
    const profileMembers = profileProcesses(profile);
    for (const info of profileMembers) {
      if (info.group === info.pid) discoveredGroups.set(info.pid, info);
    }
    const matches = [...trackedMembers(), ...profileMembers];
    for (const info of new Map(matches.map(info => [info.pid, info])).values()) {
      const current = processInfo(info.pid);
      if (current?.start !== info.start) continue;
      try { process.kill(info.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  };
  const cleanup = () => {
    if (closing) return closing;
    closing = (async () => {
      signalOwned('SIGTERM');
      await delay(250);
      signalOwned('SIGKILL');
      const deadline = Date.now() + 2000;
      while (trackedMembers().length || profileProcesses(profile).length) {
        if (Date.now() >= deadline) throw new Error('Owned browser processes did not exit; profile retained');
        signalOwned('SIGKILL');
        await delay(50);
      }
      flushLog();
      if (profile && fs.existsSync(profile)) {
        const stat = fs.lstatSync(profile);
        if (stat.dev !== profileIdentity.dev || stat.ino !== profileIdentity.ino) throw new Error('Temporary profile identity changed');
        fs.rmSync(profile, { recursive: true, force: true });
      }
    })();
    return closing;
  };
  const finish = async () => {
    try { await cleanup(); process.exit(0); }
    catch { process.exit(1); }
  };
  process.on('disconnect', () => { if (!detached) void finish(); });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { void finish(); });
  process.on('message', async message => {
    const reply = (value, error) => {
      send({ id: message.id, value, error: error?.message });
    };
    try {
      if (message.action === 'init') {
        const candidate = message.profile;
        if (candidate) {
          const identity = fs.lstatSync(candidate);
          if (!identity.isDirectory() || identity.uid !== process.getuid()) throw new Error('Invalid temporary profile');
          const owner = JSON.parse(fs.readFileSync(path.join(candidate, '.chatbot-profile-owner.json'), 'utf8'));
          if (owner.application !== 'chatbot' || owner.pid !== process.ppid || owner.startTime !== processInfo(process.ppid)?.start) {
            throw new Error('Temporary profile is not owned by the caller');
          }
          profile = candidate;
          profileIdentity = identity;
        }
        reply();
      } else if (message.action === 'track') {
        tracked = processInfo(message.pid);
        if (tracked && (tracked.group !== tracked.pid || tracked.uid !== process.getuid())) throw new Error('Browser does not have an owned process group');
        tracked ||= { pid: message.pid, start: null };
        reply();
      } else if (message.action === 'launch') {
        const { executablePath, args, env } = message.options;
        logPath = message.options.logPath;
        browser = spawn(executablePath, args, { env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
        browser.stderr.on('data', chunk => {
          logTail = Buffer.concat([logTail, chunk]).subarray(-65536);
          if (!logTimer) logTimer = setTimeout(flushLog, 100);
        });
        const failed = failure => {
          flushLog();
          send({ event: 'browser-exit', failure });
          if (detached) void finish();
        };
        browser.once('error', error => failed(`Could not start ${executablePath}: ${error.message}`));
        browser.once('exit', (code, signal) => failed(`${executablePath} exited with ${signal ? `signal ${signal}` : `code ${code}`} before the debug port became reachable.`));
        // The leader may already have exited while its helpers still hold the
        // owned group ID. A future live PID with an unknown start is excluded.
        tracked = browser.pid ? processInfo(browser.pid) || { pid: browser.pid, start: null } : null;
        reply(browser.pid);
      } else if (message.action === 'cleanup') {
        await cleanup();
        reply();
        if (process.connected) process.disconnect();
        process.exitCode = 0;
      } else if (message.action === 'detach') {
        // A ready persistent browser intentionally outlives its caller. Keep
        // draining bounded stderr and clean up its helpers when Chrome exits.
        detached = true;
        flushLog();
        reply();
        if (process.connected) process.disconnect();
        if (!browser || browser.exitCode !== null || browser.signalCode !== null) void finish();
      }
    } catch (error) { reply(undefined, error); }
  });
}

if (require.main === module) void runGuard();

function ownTemporaryProfile(profile) {
  const self = processInfo(process.pid);
  if (!self) throw new Error('Could not establish temporary browser ownership');
  fs.writeFileSync(path.join(profile, '.chatbot-profile-owner.json'),
    JSON.stringify({ application: 'chatbot', pid: self.pid, startTime: self.start }),
    { flag: 'wx', mode: 0o600 });
}

module.exports = { startBrowserGuard, profileProcesses, ownTemporaryProfile };
