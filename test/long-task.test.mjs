import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LongTask } from '../long-task.mjs';
import { queueCodex } from '../codex-queue.mjs';
import { replyToAntigravity } from '../antigravity-outbox.mjs';

const AG = '11111111-1111-4111-8111-111111111111';
const CODEX = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const REQUEST = 'v03-long-test';
const binding = { ownerSessionId: AG, target: 'codex', targetSessionId: CODEX, complexity: 'long' };
const turn = { targetSessionId: CODEX, turnId: 'native-turn-1' };

async function fixture(t, options) {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'dsh-long-task-'));
  t.after(async () => {
    const target = await fs.realpath(root);
    assert.equal(path.dirname(target), parent);
    assert.ok(path.basename(target).startsWith('dsh-long-task-'));
    await fs.rm(target, { recursive: true });
  });
  const task = new LongTask(REQUEST, root);
  await task.register({ ...binding, ...options });
  return { task, root };
}

function reply(root, sourceSessionId = CODEX) {
  return replyToAntigravity({
    requestId: REQUEST, taskId: 'long-task', bindingId: 'test', from: 'codex',
    sourceSessionId, targetSessionId: AG, text: 'Final test result.',
  }, root);
}

test('delivery, observation and execution each report their own deadlines', async t => {
  const { task } = await fixture(t, { deliveryMs: 25, executionMs: 180000 });
  const initial = await task.status();
  assert.equal(initial.defaultWaitMs, 300000);
  assert.equal(initial.executionDeadlineAt, null);
  assert.equal(initial.deliveryDeadlineAt, null);
  assert.equal((await task.status(Date.now() + 3600000)).delivery, 'not_dispatched');
  await task.recordDispatch(AG);
  const dispatched = await task.status();
  assert.equal(dispatched.deliveryDeadlineAt, dispatched.dispatchAt + 25);
  assert.equal((await task.status(dispatched.deliveryDeadlineAt)).delivery, 'unconfirmed_after_deadline');
  await task.recordNative('running', turn);
  const running = await task.status();
  const later = await task.status(running.executionDeadlineAt);
  assert.equal(later.delivery, 'accepted');
  assert.equal(later.execution, 'running');
  assert.equal(later.executionPastDeadline, true);
});

test('short wait expires while a real queue receipt and running evidence stay attached to the job', async t => {
  const { task, root } = await fixture(t);
  let dispatched = 0;
  const invoke = async () => {
    dispatched++;
    return { stdout: `Queued message ${ITEM} for thread ${CODEX}.\n` };
  };
  const command = { requestId: REQUEST, target: CODEX, text: 'Run the test once.' };
  await queueCodex(command, invoke, root);
  const queued = await task.status();
  assert.equal(queued.delivery, 'queued');
  assert.equal(queued.originalQueueItemId, ITEM);
  await task.recordNative('running', turn);
  const expired = await task.wait({ ownerSessionId: AG, waitId: 'first', waitMs: 25 });
  assert.equal(expired.waitState, 'timed_out');
  assert.equal(expired.execution, 'running');
  const recovered = new LongTask(REQUEST, root);
  assert.equal((await recovered.status()).execution, 'running');
  assert.equal((await queueCodex(command, invoke, root)).duplicate, true);
  assert.equal(dispatched, 1);
  await reply(root);
  const done = await recovered.wait({ ownerSessionId: AG, waitId: 'second', waitMs: 250 });
  assert.equal(done.waitState, 'task_finished');
  assert.equal(done.execution, 'completed');
  assert.equal(done.requestId, REQUEST);
  assert.equal(Object.hasOwn(done, 'text'), false);
});

test('a filesystem event completes a live wait before the deadline', { timeout: 2000 }, async t => {
  const { task, root } = await fixture(t);
  const controller = new AbortController();
  const wait = task.wait({ ownerSessionId: AG, waitId: 'watch', waitMs: 10000, signal: controller.signal });
  t.after(() => controller.abort());
  // Let the waiter attach its event watchers before publishing.
  await new Promise(resolve => setTimeout(resolve, 45));
  await reply(root);
  const result = await wait;
  assert.equal(result.waitState, 'task_finished');
  assert.equal(result.execution, 'completed');
});

test('only the initiator can wait, and stopping a wait preserves execution and permits another wait', async t => {
  const { task, root } = await fixture(t);
  await assert.rejects(task.wait({ ownerSessionId: CODEX, waitId: 'peer' }), { code: 'initiator_only' });
  await task.recordNative('running', turn);
  await task.control('stop', AG, 'first');
  const stopped = await task.wait({ ownerSessionId: AG, waitId: 'first', waitMs: 500 });
  assert.equal(stopped.waitState, 'stopped');
  assert.equal(stopped.execution, 'running');
  await reply(root);
  assert.equal((await task.wait({ ownerSessionId: AG, waitId: 'another', waitMs: 500 })).waitState, 'task_finished');
});

test('cancelling the collaboration does not claim native termination and a late reply cannot continue it', async t => {
  const { task, root } = await fixture(t);
  await task.recordNative('running', turn);
  await task.control('cancel', AG);
  assert.equal((await task.wait({ ownerSessionId: AG, waitId: 'waiting', waitMs: 100 })).waitState, 'cancel_requested');
  assert.equal((await task.status()).execution, 'running');
  await reply(root);
  const result = await task.status();
  assert.equal(result.execution, 'completed');
  assert.equal(result.cancelRequested, true);
  assert.equal(result.continueWorkflow, false);
});

test('cancelled work is never newly dispatched and only the initiator can dispatch a bound task', async t => {
  const { task } = await fixture(t);
  const unexpected = () => assert.fail('native dispatch should not be called');
  await assert.rejects(task.dispatchCodex({ ownerSessionId: CODEX, text: 'A task.' }, unexpected), { code: 'initiator_only' });
  await task.control('cancel', AG);
  await assert.rejects(task.dispatchCodex({ ownerSessionId: AG, text: 'A task.' }, unexpected), { code: 'cancel_requested' });
});

test('does not accept a result that claims the request ID from another session', async t => {
  const { task, root } = await fixture(t);
  await reply(root, ITEM);
  await assert.rejects(task.status(), { code: 'reply_binding_mismatch' });
});
