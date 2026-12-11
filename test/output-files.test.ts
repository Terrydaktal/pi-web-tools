import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, lstat, rm, symlink, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { saveFullOutput } from '../web-tools/output-files.ts';

test('full output uses a private directory and owner-only file even with a permissive umask', async () => {
  const previousMask = process.umask(0);
  let path: string | undefined;
  try {
    path = await saveFullOutput('search', 'Synthetic complete output 😀\nsecond line');
    assert.equal(await readFile(path, 'utf8'), 'Synthetic complete output 😀\nsecond line');
    assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await lstat(path)).isSymbolicLink(), false);
    assert.equal(basename(path), 'search.md');
  } finally {
    process.umask(previousMask);
    if (path) await rm(dirname(path), { recursive: true, force: true });
  }
});

test('concurrent same-kind outputs get independent unique paths and exact contents', async () => {
  const paths: string[] = [];
  try {
    const outputs = Array.from({ length: 20 }, (_, index) => `Synthetic response ${index} 😀\n`);
    paths.push(...await Promise.all(outputs.map(text => saveFullOutput('fetch', text))));
    assert.equal(new Set(paths).size, outputs.length);
    assert.equal(new Set(paths.map(dirname)).size, outputs.length);
    assert.deepEqual(await Promise.all(paths.map(path => readFile(path, 'utf8'))), outputs);
  } finally {
    await Promise.all(paths.map(path => rm(dirname(path), { recursive: true, force: true })));
  }
});

test('an old predictable output-path symlink is never opened or overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-web-output-synthetic-victim-'));
  const victim = join(dir, 'victim.md');
  const legacy = join(tmpdir(), `pi-search-synthetic-${randomUUID()}.md`);
  let output: string | undefined;
  try {
    await writeFile(victim, 'Synthetic untouched original', { mode: 0o600 });
    await symlink(victim, legacy);
    output = await saveFullOutput('search', 'New synthetic response');
    assert.notEqual(output, legacy);
    assert.equal(await readFile(victim, 'utf8'), 'Synthetic untouched original');
    assert.equal(await readFile(output, 'utf8'), 'New synthetic response');
    assert.equal((await lstat(legacy)).isSymbolicLink(), true);
  } finally {
    await rm(legacy, { force: true });
    await rm(dir, { recursive: true, force: true });
    if (output) await rm(dirname(output), { recursive: true, force: true });
  }
});

test('invalid runtime output kinds cannot escape a private directory', async () => {
  const escaped = join(tmpdir(), `pi-web-output-invalid-${randomUUID()}.md`);
  for (const kind of ['../' + basename(escaped).slice(0, -3), '/tmp/escape', '', null, 'unknown']) {
    await assert.rejects(saveFullOutput(kind as 'search', 'synthetic output'), /kind|search|fetch|extract/);
  }
  await assert.rejects(access(escaped), { code: 'ENOENT' });
});
