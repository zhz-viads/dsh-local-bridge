import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DshRelay } from '../dsh-relay.mjs';
import { BridgeStore, fingerprint } from '../store.mjs';

const origin = '11111111-1111-4111-8111-111111111111';
const codex = '22222222-2222-4222-8222-222222222222';
const dsh = 'session-33333333-3333-4333-8333-333333333333';
const requestId = 'verified-relay-case';
const route = {
  originSessionId: origin, relaySessionId: codex, targetSessionId: dsh,
  title: 'Independent relay test', text: 'One native request', taskId: 'dsh-test', bindingId: 'trial-binding',
};

async function fixture(t, sessions = [{ title: route.title, sessionId: dsh, running: false, agentAvailable: true }]) {
  const parent = await fs.realpath(tmpdir());
  const base = await fs.mkdtemp(path.join(parent, 'dsh-relay-test-'));
  t.after(async () => {
    const target = await fs.realpath(base);
    assert.equal(path.dirname(target), parent);
    assert.ok(path.basename(target).startsWith('dsh-relay-test-'));
    await fs.rm(target, { recursive: true });
  });
  const root = path.join(base, 'bridge');
  const journal = path.join(base, 'journal');
  const bridge = new BridgeStore(root);
  await bridge.init();
  await bridge.write(path.join(root, 'status.json'), { state: 'ready', at: Date.now(), sessions });
  return { bridge, relay: new DshRelay(requestId, { root, journal }), root, journal };
}

test('relays via Codex, preserves original endpoint IDs and recovers an outbox reply after the forwarding process exits', async t => {
  const { bridge, relay, root, journal } = await fixture(t);
  assert.equal((await relay.send(route)).state, 'queued');
  assert.equal((await relay.collect()).state, 'awaiting_dsh_reply');
  const inboxPath = bridge.file('inbox', requestId);
  const request = await bridge.read(inboxPath);
  assert.equal(request.from, 'codex');
  assert.equal(request.sourceSessionId, codex);
  assert.equal(request.sessionId, dsh);
  for (const marker of [origin, codex, dsh, requestId, route.text]) assert.ok(request.text.includes(marker));
  await fs.unlink(inboxPath);
  await bridge.write(bridge.file('outbox', requestId), {
    v: 1, requestId, from: 'codex', sessionId: dsh, hash: fingerprint(request),
    state: 'completed', turn: 13, text: 'Late native DSH reply.', at: Date.now(),
  });

  const moduleUrl = new URL('../dsh-relay.mjs', import.meta.url).href;
  function collectInNewProcess() {
    const child = spawnSync(process.execPath, [
      '--input-type=module', '-e',
      `import {DshRelay} from ${JSON.stringify(moduleUrl)}; const [id,root,journal]=process.argv.slice(1); console.log(JSON.stringify(await new DshRelay(id,{root,journal}).collect()));`,
      requestId, root, journal,
    ], { encoding: 'utf8', windowsHide: true, cwd: path.dirname(fileURLToPath(moduleUrl)) });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  assert.equal(collectInNewProcess().duplicate, false);
  assert.equal(collectInNewProcess().duplicate, true);
  assert.deepEqual(await bridge.names('inbox'), []);
  assert.equal((await relay.send(route)).duplicate, true);
  assert.deepEqual(await bridge.names('inbox'), []);
  const envelope = await bridge.read(path.join(root, 'v03-dev', 'ag-inbox', origin, `${requestId}.json`));
  assert.equal(envelope.from, 'dsh');
  assert.equal(envelope.sourceSessionId, dsh);
  assert.equal(envelope.targetSessionId, origin);
  assert.equal(envelope.inReplyTo, requestId);
  assert.equal(envelope.text, 'Late native DSH reply.');
  assert.deepEqual(envelope.relay, { via: 'codex', sessionId: codex, nativeTurn: 13 });
});

test('rejects a different DSH session or a duplicate title before writing an inbox request', async t => {
  const wrong = 'session-44444444-4444-4444-8444-444444444444';
  const { bridge, relay } = await fixture(t, [
    { title: route.title, sessionId: dsh, running: false, agentAvailable: true },
    { title: route.title, sessionId: wrong, running: false, agentAvailable: true },
  ]);
  await assert.rejects(relay.send(route), { code: 'test_session_binding_mismatch' });
  assert.deepEqual(await bridge.names('inbox'), []);
});

test('an unverified native reply never reaches the origin, and an uncertain dispatch is not repeated', async t => {
  const { bridge, relay } = await fixture(t);
  await relay.send(route);
  await fs.unlink(bridge.file('inbox', requestId));
  assert.deepEqual(await relay.send(route), { requestId, state: 'queued', duplicate: true });
  await bridge.write(bridge.file('outbox', requestId), {
    requestId, sessionId: dsh, from: 'codex', hash: 'unrelated', state: 'completed', text: 'unrelated',
  });
  await assert.rejects(relay.collect(), { code: 'dsh_reply_binding_mismatch' });
  assert.deepEqual(await bridge.names('inbox'), []);
});
