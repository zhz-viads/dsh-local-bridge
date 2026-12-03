import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { replyToAntigravity } from '../antigravity-outbox.mjs';
import { queueCodex } from '../codex-queue.mjs';

const CODEX = '12345678-1111-4111-8111-0123456789ab';
const AG = '12345678-2222-4222-8222-0123456789ab';
const ITEM = '12345678-3333-4333-8333-0123456789ab';
const request = { requestId: 'v03-smoke-1', target: CODEX, text: 'One native trial.', resume: true };
const reply = {
  requestId: request.requestId, taskId: 'v03-smoke', bindingId: 'local',
  from: 'codex', sourceSessionId: CODEX, targetSessionId: AG, text: 'Reply to one native trial.',
};

async function scratch(t) {
  const parent = await fs.realpath(tmpdir());
  const directory = await fs.mkdtemp(path.join(parent, 'dsh-v03-test-'));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), parent);
    assert.ok(path.basename(resolved).startsWith('dsh-v03-test-'));
    await fs.rm(resolved, { recursive: true });
  });
  return directory;
}

test('Codex queue receipt retains the queue item and failed resume warning without redelivery', async t => {
  const root = await scratch(t);
  let calls = 0;
  const invoke = async args => {
    calls++;
    assert.deepEqual(args, ['queue', '--thread', CODEX, '--message', request.text, '--resume']);
    return {
      stdout: `Queued message ${ITEM} for thread ${CODEX}.\r\n`,
      stderr: `Warning: message was queued, but could not resume thread ${CODEX}: no daemon\r\n`,
    };
  };
  const first = await queueCodex(request, invoke, root);
  assert.equal(first.state, 'queued');
  assert.equal(first.queueItemId, ITEM);
  assert.equal(first.resumeWarning, true);
  assert.equal(first.duplicate, false);
  assert.deepEqual(await queueCodex(request, invoke, root), { ...first, duplicate: true });
  await assert.rejects(queueCodex({ ...request, target: AG }, invoke, root), { code: 'request_id_conflict' });
  assert.equal(calls, 1);
});

test('unknown Codex delivery is retained without speculative retransmission', async t => {
  const root = await scratch(t);
  let calls = 0;
  const invoke = async () => {
    calls++;
    throw Object.assign(new Error('subprocess timed out'), { stdout: '' });
  };
  const first = await queueCodex(request, invoke, root);
  assert.equal(first.state, 'dispatch_unconfirmed');
  assert.equal(first.executionFailed, true);
  assert.equal((await queueCodex(request, invoke, root)).state, 'dispatch_unconfirmed');
  assert.equal(calls, 1);
});

test('Antigravity reply is stored under its target session and retained byte-for-byte on replay', async t => {
  const root = await scratch(t);
  const first = await replyToAntigravity(reply, root);
  const file = path.join(root, 'v03-dev', 'ag-inbox', AG, request.requestId + '.json');
  const raw = await fs.readFile(file, 'utf8');
  const record = JSON.parse(raw);
  assert.equal(first.state, 'stored');
  assert.equal(record.inReplyTo, request.requestId);
  assert.equal(record.sourceSessionId, CODEX);
  assert.equal(record.targetSessionId, AG);
  assert.equal(record.text, reply.text);
  assert.equal(record.state, 'completed');
  assert.equal((await replyToAntigravity(reply, root)).duplicate, true);
  await assert.rejects(replyToAntigravity({ ...reply, text: 'Conflicting reply.' }, root), { code: 'request_id_conflict' });
  await assert.rejects(replyToAntigravity({ ...reply, targetSessionId: '../other' }, root), { code: 'invalid_session_id' });
  assert.equal(await fs.readFile(file, 'utf8'), raw);
});

test('two concurrent inconsistent replies cannot overwrite each other', async t => {
  const root = await scratch(t);
  const results = await Promise.allSettled([
    replyToAntigravity(reply, root),
    replyToAntigravity({ ...reply, text: 'A contradictory result.' }, root),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(['publication_in_progress', 'request_id_conflict'].includes(rejected.reason.code));
});

test('the CLI publishes a correlated reply through the configured DSH home', async t => {
  const root = await scratch(t);
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const receipt = JSON.parse(execFileSync(process.execPath, [
    cli, 'to-antigravity', '--session', AG, '--from', 'codex', '--source-session', CODEX,
    '--id', request.requestId, '--task', reply.taskId, '--binding', reply.bindingId, '--text', reply.text,
  ], { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8', windowsHide: true }));
  assert.equal(receipt.state, 'stored');
  const file = path.join(root, 'bridge', 'v03-dev', 'ag-inbox', AG, request.requestId + '.json');
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).text, reply.text);
});
