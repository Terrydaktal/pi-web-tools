import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { fetchPageHtml } from '../web-tools/aimode.ts';

const execFileAsync = promisify(execFile);

async function fixture(t: TestContext, source: string, executable = true) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-browser-launch-test-'));
  t.after(async () => {
    try {
      const pid = Number(await readFile(join(dir, 'browser.pid'), 'utf8'));
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const chromePath = join(dir, 'browser.mjs');
  await writeFile(chromePath, `#!${process.execPath}\n${source}`, { mode: executable ? 0o700 : 0o600 });
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return { dir, chromePath, port, host: '127.0.0.1', userDataDir: join(dir, 'profile'), url: 'about:blank' };
}

async function expectStartupFailure(t: TestContext, source: string, executable = true) {
  const options = await fixture(t, source, executable);
  const started = performance.now();
  let failure: Error | undefined;
  await assert.rejects(fetchPageHtml(options), (error: Error) => {
    failure = error;
    return true;
  });
  assert(performance.now() - started < 3000, 'startup failure should not wait for the 30-second timeout');
  assert(failure);
  const logPath = failure.message.match(/Browser log: (.+)/)?.[1];
  assert(logPath, 'failure must identify its diagnostic log');
  assert.equal(dirname(logPath), options.userDataDir);
  return { message: failure.message, log: await readFile(logPath, 'utf8') };
}

test('reports an early exit and bounded diagnostics, retaining the full stderr log', { timeout: 5000 }, async t => {
  const diagnostic = 'Could not find the Qt platform plugin "wayland"';
  const stderr = `${'earlier output\n'.repeat(2000)}${diagnostic}\n`;
  const result = await expectStartupFailure(t,
    `import { writeSync } from 'node:fs';\nwriteSync(2, ${JSON.stringify(stderr)});\nprocess.exit(17);`);
  assert.match(result.message, /exited with code 17/);
  assert(result.message.includes(diagnostic));
  assert(result.message.length < 9000);
  assert.equal(result.log, stderr);
});

test('reports signal termination with stderr', { timeout: 5000 }, async t => {
  const result = await expectStartupFailure(t,
    `import { writeSync } from 'node:fs';\nwriteSync(2, 'browser startup interrupted\\n');\nprocess.kill(process.pid, 'SIGTERM');`);
  assert.match(result.message, /exited with signal SIGTERM/);
  assert.match(result.message, /browser startup interrupted/);
});

test('reports spawn errors instead of emitting an unhandled process error', { timeout: 5000 }, async t => {
  const result = await expectStartupFailure(t, '', false);
  assert.match(result.message, /Could not start .*EACCES/);
});

test('a ready browser remains detached after the calling process exits', { timeout: 8000 }, async t => {
  const options = await fixture(t, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const port = Number(process.argv.find(arg => arg.startsWith('--remote-debugging-port=')).split('=')[1]);
writeFileSync(new URL('./browser.pid', import.meta.url), String(process.pid));
createServer((request, response) => {
  if (request.url === '/json/version') {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ Browser: 'fixture' }));
  } else {
    response.writeHead(503);
    response.end('fixture stops before page navigation');
  }
}).listen(port, '127.0.0.1');
`);
  const engineUrl = new URL('../web-tools/aimode.ts', import.meta.url).href;
  const parentPath = join(options.dir, 'parent.mjs');
  await writeFile(parentPath, `
import { fetchPageHtml } from ${JSON.stringify(engineUrl)};
let ready = false;
try {
  await fetchPageHtml({ ...${JSON.stringify(options)}, onProgress(phase) { if (phase === 'Browser launched') ready = true; } });
} catch (error) {
  if (!ready || !error.message.includes('fixture stops before page navigation')) throw error;
}
console.log('browser ready');
`);
  const result = await execFileAsync(process.execPath, [parentPath], {
    env: { ...process.env, TMPDIR: options.dir },
    timeout: 4000,
  });
  assert.match(result.stdout, /browser ready/);
  const response = await fetch(`http://127.0.0.1:${options.port}/json/version`, { signal: AbortSignal.timeout(1000) });
  assert.deepEqual(await response.json(), { Browser: 'fixture' });
});
