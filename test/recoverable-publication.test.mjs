import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishRecoverably } from '../v03-store.mjs';

async function fixture(t) {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-lease-test-'));
  t.after(async () => {
    const target = await fs.realpath(root);
    assert.equal(path.dirname(target), parent);
    assert.ok(path.basename(target).startsWith('dsh-lease-test-'));
    await fs.rm(target, { recursive: true });
  });
  return root;
}

async function lease(root, owner) {
  const directory = path.join(root, '.request.lease');
  await fs.mkdir(directory);
  if (owner) await fs.writeFile(path.join(directory, `owner-${randomUUID()}.json`), JSON.stringify(owner));
}

test('an expired lease of an exited publisher can be replaced and the resulting record stays immutable', async t => {
  const root = await fixture(t);
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(child.status, 0);
  const pid = Number(child.stdout);
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
  await lease(root, { pid, procStart: null, expiresAt: 1 });
  assert.equal(await publishRecoverably(root, 'request', { value: 1 }), false);
  assert.equal(await publishRecoverably(root, 'request', { value: 1 }), true);
  await assert.rejects(publishRecoverably(root, 'request', { value: 2 }), { code: 'request_id_conflict' });
});

test('a live owner without verifiable start data is kept even after lease expiry', async t => {
  const root = await fixture(t);
  await lease(root, { pid: process.pid, procStart: null, expiresAt: 1 });
  await assert.rejects(publishRecoverably(root, 'request', { value: 1 }), { code: 'publication_in_progress' });
  assert.equal((await fs.readdir(path.join(root, '.request.lease'))).length, 1);
});

test('reclaim compares Windows and macOS process start time when a PID is reused', {
  skip: !['win32', 'darwin'].includes(process.platform),
}, async t => {
  const root = await fixture(t);
  await lease(root, { pid: process.pid, procStart: '1', expiresAt: 1 });
  assert.equal(await publishRecoverably(root, 'request', { value: 1 }), false);
});

test('an empty recovery lease cannot block publication or replace an existing P0 lock', async t => {
  const root = await fixture(t);
  await lease(root);
  await fs.mkdir(path.join(root, '.request.lock'));
  assert.equal(await publishRecoverably(root, 'request', { value: 1 }), false);
  assert.deepEqual((await fs.readdir(root)).sort(), ['.request.lock', 'request.json']);
});
