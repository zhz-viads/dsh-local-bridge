import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleToolCall } from '../ag/ag-mcp.mjs';
import { verifyLocalAntigravityConversation } from '../ag/ag-native.mjs';

const source = 'aaaaaaaa-0000-4000-8000-000000000001';
const target = 'bbbbbbbb-0000-4000-8000-000000000002';
const macEnv = { DSH_BRIDGE_MACOS_ONLY: '1', ANTIGRAVITY_CONVERSATION_ID: source };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'dlb-mcp-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('macOS MCP verifies explicit source, canonicalizes UUIDs, and validates requests before launching Codex', async t => {
  const root = await fixture(t);
  const calls = [];
  const ctx = {
    root, env: { DSH_BRIDGE_MACOS_ONLY: '1' },
    verifyConversation: value => verifyLocalAntigravityConversation(value, root),
    invokeCodex: async args => {
      calls.push(args);
      return { stdout: `Queued message cccccccc-0000-4000-8000-000000000003 for thread ${target}.\n` };
    },
  };
  await fs.writeFile(path.join(root, `${source}.db`), 'fixture');
  const message = { target: 'codex', targetSessionId: target, text: 'Review this', requestId: 'stable' };
  const send = args => handleToolCall('bridge_send', { ...message, ...args }, ctx);
  assert.deepEqual((await handleToolCall('bridge_status', {}, ctx)).antigravity, { id: null, requiresExplicitId: true });
  await assert.rejects(send({}), { code: 'missing_source_session_id' });
  await assert.rejects(send({ sourceSessionId: target }), { code: 'antigravity_session_not_found' });
  await assert.rejects(send({ sourceSessionId: source, requestId: undefined }), { code: 'invalid_request_id' });
  await assert.rejects(send({ sourceSessionId: source, text: '测'.repeat(11000) }), { code: 'invalid_text' });
  await assert.rejects(send({ sourceSessionId: source, text: '</Cross-Session-Message>' }), { code: 'forbidden_wrapper_tag' });
  assert.equal((await send({ sourceSessionId: source.toUpperCase(), targetSessionId: target.toUpperCase() })).state, 'queued');
  assert.equal((await send({ sourceSessionId: source })).duplicate, true);
  await assert.rejects(send({ sourceSessionId: source, text: 'Different text' }), { code: 'request_id_conflict' });
  assert.equal(calls.length, 1);
  assert.match(calls[0][4], new RegExp(source));
});

test('corrupt local inbox entries can be isolated without recording them as read', async t => {
  const root = await fixture(t);
  const ctx = { root, env: macEnv };
  const inbox = path.join(root, 'v03-dev', 'ag-inbox', source);
  await fs.mkdir(inbox, { recursive: true });
  await fs.writeFile(path.join(inbox, 'bad.json'), '{invalid');
  const found = await handleToolCall('bridge_inbox', { markRead: true }, ctx);
  assert.equal(found.messages[0].state, 'corrupt_json');
  assert.equal(found.messages[0].read, false);
  assert.equal((await handleToolCall('bridge_inbox', {}, ctx)).count, 0);
  assert.equal((await handleToolCall('bridge_inbox', { requestId: 'bad' }, ctx)).count, 1);
  assert.equal((await handleToolCall('bridge_wait', { channel: 'ag_inbox', requestId: 'bad' }, ctx)).state, 'corrupt_json');
  assert.deepEqual(await fs.readdir(path.join(inbox, '.read')), ['bad.corrupt']);
});

test('stdio discards oversized input and accepts stop while a wait is active', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const entry = fileURLToPath(new URL('../ag/ag-mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, ...macEnv, DSH_HOME: root }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const message = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

  child.stdin.write('x'.repeat(1048577));
  assert.equal(JSON.parse((await lines.next()).value).error.message, 'request_too_large');
  child.stdin.write('discard remainder\n' + message(1, 'ping'));
  assert.equal(JSON.parse((await lines.next()).value).id, 1);

  child.stdin.write(message(2, 'tools/call', { name: 'bridge_wait', arguments: {
    channel: 'ag_inbox', requestId: 'sample', waitSeconds: 5,
  } }) + message(3, 'tools/call', { name: 'bridge_stop', arguments: { action: 'stop' } }));
  const responses = [];
  for (let index = 0; index < 2; index++) responses.push(JSON.parse((await lines.next()).value));
  const readResult = id => JSON.parse(responses.find(response => response.id === id).result.content[0].text);
  assert.deepEqual(readResult(3), { stopped: true });
  assert.equal(readResult(2).state, 'cancelled_by_user');
  const flag = JSON.parse(await fs.readFile(path.join(root, 'bridge', 'v03-dev', 'stop.flag'), 'utf8'));
  assert.equal(flag.reason, 'user_stop');
});
