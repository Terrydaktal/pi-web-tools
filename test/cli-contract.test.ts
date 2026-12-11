import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WEB_TOOL_NAMES } from '../web-tools/tool-contract.ts';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/pi-web-tools.ts', import.meta.url));

test('CLI rejects unsafe extraction arguments before contacting a browser', async () => {
  for (const limits of [['--context', '-1'], ['--max', '0'], ['--max', 'NaN'],
    ['--max', '1.5'], ['--context', '10000', '--max', '20']]) {
    await assert.rejects(execute(process.execPath, [cli, 'extract_webpage_snippets', '--url', 'http://127.0.0.1:1',
      '--query', 'needle', '--no-launch', ...limits]), (error: any) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /contextChars|maxMatches|snippet|budget/i);
      assert.doesNotMatch(error.stderr, /Connecting|Launching|Navigating/);
      return true;
    });
  }
});

test('CLI enforces Unicode search byte limits without browser work', async () => {
  await assert.rejects(execute(process.execPath, [cli, 'google_ai_search', '--query', '😀'.repeat(2049), '--no-launch']),
    (error: any) => {
      assert.match(error.stderr, /8192 UTF-8 bytes/);
      assert.doesNotMatch(error.stderr, /Connecting|Launching|Navigating/);
      return true;
    });
});

test('CLI help states one-shot continuity and extraction budgets', async () => {
  const result = await execute(process.execPath, [cli, '--help']);
  const legacyCli = fileURLToPath(new URL('../bin/ai-mode-search.ts', import.meta.url));
  assert.deepEqual(await execute(process.execPath, [legacyCli, '--help']), result);
  assert.match(result.stdout, /conversations close on exit/);
  assert.match(result.stdout, /50000 chars/);
  for (const name of WEB_TOOL_NAMES) {
    assert.match(result.stdout, new RegExp(`bin/pi-web-tools\\.ts ${name} `));
  }
  assert.match(result.stdout, /Compatibility aliases: search, fetch, extract/);
});

test('legacy and canonical CLI names keep the same validation path without browser work', async () => {
  for (const [canonical, legacy, flags, expected] of [
    ['google_ai_search', 'search', [], /google_ai_search requires --query/],
    ['fetch_webpage', 'fetch', [], /fetch_webpage requires --url/],
    ['extract_webpage_snippets', 'extract', ['--url', 'http://127.0.0.1:1', '--query', 'needle', '--context', '-1'], /contextChars/],
  ] as const) {
    let canonicalError = '';
    for (const name of [canonical, legacy]) {
      await assert.rejects(execute(process.execPath, [cli, name, '--no-launch', ...flags]), (error: any) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, expected);
        assert.doesNotMatch(error.stderr, /Connecting|Launching|Navigating/);
        if (name === canonical) canonicalError = error.stderr;
        else assert.equal(error.stderr, canonicalError);
        return true;
      });
    }
  }
});
