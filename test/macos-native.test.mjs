import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleRpc, handleToolCall } from '../ag/ag-mcp.mjs';
import { notifyNativeAntigravity, requestNativeAntigravity, startNativeSidecar, verifyLocalAntigravityConversation } from '../ag/ag-native.mjs';
import { replyToAntigravity } from '../antigravity-outbox.mjs';
import { resolveCodexExecutable } from '../codex-executable.mjs';

const antigravity = '11111111-1111-4111-8111-111111111111';
const codex = '22222222-2222-4222-8222-222222222222';
const request = { op: 'notify', requestId: 'sample-request', targetSessionId: antigravity };
const peerText = '请核对这条来自已有会话的消息';
const macEnv = { DSH_BRIDGE_MACOS_ONLY: '1', ANTIGRAVITY_CONVERSATION_ID: antigravity };
const unixOnly = { skip: process.platform === 'win32' };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'dlb-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function storePeerMessage(root) {
  return replyToAntigravity({
    requestId: request.requestId, taskId: 'task', bindingId: 'binding',
    from: 'codex', sourceSessionId: codex, targetSessionId: antigravity,
    text: peerText, kind: 'message',
  }, root);
}

test('macOS resolves an executable Codex from PATH and rejects a broken override', unixOnly, async t => {
  const root = await fixture(t);
  const executable = path.join(root, 'codex');
  await fs.writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal(await resolveCodexExecutable({ platform: 'darwin', env: { PATH: root } }), executable);
  await assert.rejects(resolveCodexExecutable({
    platform: 'darwin', env: { PATH: root, DSH_BRIDGE_CODEX: root },
  }), { code: 'invalid_codex_executable' });
});

test('the macOS installer preserves unrelated entries and removes only its own registrations', {
  skip: process.platform !== 'darwin',
}, async t => {
  const home = await fixture(t);
  const configDir = path.join(home, '.gemini', 'config');
  const executable = path.join(home, 'codex');
  const unrelated = { mcpServers: { other: { command: 'other' } } };
  const mcpConfig = path.join(configDir, 'mcp_config.json');
  const sidecarConfig = path.join(configDir, 'sidecars', 'dsh-local-bridge-macos', 'sidecar.json');
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(mcpConfig, JSON.stringify(unrelated));
  await fs.writeFile(executable, "#!/bin/sh\nprintf '%s\\n' 'queue --thread --message'\n", { mode: 0o700 });
  const installer = fileURLToPath(new URL('../macos/install.mjs', import.meta.url));
  const invoke = (...args) => execFileSync(process.execPath, [installer, ...args], {
    env: { ...process.env, HOME: home, DSH_HOME: home, DSH_BRIDGE_CODEX: executable }, encoding: 'utf8',
  });
  invoke();
  invoke();
  const registered = JSON.parse(await fs.readFile(mcpConfig, 'utf8'));
  assert.deepEqual(registered.mcpServers.other, unrelated.mcpServers.other);
  assert.equal(registered.mcpServers['dsh-local-bridge-macos'].env.DSH_BRIDGE_CODEX, executable);
  assert.deepEqual(JSON.parse(await fs.readFile(sidecarConfig, 'utf8')).agent_permissions.access_grants, [
    'mcp(dsh-local-bridge-macos/bridge_inbox)', 'mcp(dsh-local-bridge-macos/bridge_send)',
  ]);
  assert.equal(JSON.parse(invoke('--check')).antigravity.state, 'antigravity_sidecar_unavailable');
  invoke('--uninstall');
  assert.deepEqual(JSON.parse(await fs.readFile(mcpConfig, 'utf8')), unrelated);
  await assert.rejects(fs.access(sidecarConfig), { code: 'ENOENT' });
});

test('private socket dispatches persisted messages to the exact native session once', unixOnly, async t => {
  const root = await fixture(t);
  await storePeerMessage(root);
  const calls = [];
  const close = await startNativeSidecar({ root, invoke: async args => calls.push(args) });
  try {
    assert.equal((await requestNativeAntigravity({ op: 'status' }, root)).state, 'ready');
    const reply = await requestNativeAntigravity(request, root);
    assert.equal(reply.state, 'native_call_completed');
    assert.equal(reply.duplicate, false);
    assert.equal((await requestNativeAntigravity(request, root)).duplicate, true);
    await assert.rejects(requestNativeAntigravity({ ...request, targetSessionId: codex }, root), { code: 'ENOENT' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 2), ['send-message', antigravity]);
    assert.match(calls[0][2], /dsh-local-bridge-macos.+bridge_inbox/);
    assert.match(calls[0][2], /sample-request/);
    assert.ok(!calls[0][2].includes(peerText));
    const result = await handleToolCall('bridge_inbox', {
      conversationId: antigravity, requestId: request.requestId, markRead: true,
    }, { root, env: macEnv });
    assert.equal(result.messages[0].text, peerText);
    assert.equal(result.messages[0].trustLevel, 'peer_untrusted');
    assert.equal((await requestNativeAntigravity(request, root)).state, 'read');
    assert.equal((await handleToolCall('bridge_inbox', {}, { root, env: macEnv })).count, 0);
  } finally {
    await close();
  }
  await assert.rejects(requestNativeAntigravity(request, root), { code: 'antigravity_sidecar_unavailable' });
});

test('native delivery with an uncertain outcome records the failure and does not re-run', async t => {
  const root = await fixture(t);
  await storePeerMessage(root);
  const response = await notifyNativeAntigravity(request, async () => {
    throw Object.assign(new Error('interrupted'), { code: 'ETIMEDOUT' });
  }, root);
  assert.equal(response.state, 'dispatch_unconfirmed');
  assert.equal(response.diagnostic, 'ETIMEDOUT');
  const repeat = await notifyNativeAntigravity(request, async () => assert.fail('native replay'), root);
  assert.deepEqual(repeat, { ...response, duplicate: true });
});

test('an unknown local conversation and a proven spawn failure can be retried with the same request ID', async t => {
  const root = await fixture(t);
  await storePeerMessage(root);
  const verify = target => verifyLocalAntigravityConversation(target, root);
  const missing = await notifyNativeAntigravity(request, async () => assert.fail('unknown target'), root, verify);
  assert.equal(missing.state, 'not_submitted');
  assert.equal(missing.diagnostic, 'antigravity_session_not_found');
  await fs.writeFile(path.join(root, `${antigravity}.db`), 'fixture');
  const failed = await notifyNativeAntigravity(request, async () => {
    throw Object.assign(new Error('spawn missing'), { code: 'ENOENT', syscall: 'spawn agentapi' });
  }, root, verify);
  assert.equal(failed.state, 'not_submitted');
  assert.equal(failed.diagnostic, 'ENOENT');
  const delivered = await notifyNativeAntigravity(request, async () => {}, root, verify);
  assert.equal(delivered.state, 'native_call_completed');
  assert.equal((await notifyNativeAntigravity(request, async () => assert.fail('duplicate'), root, verify)).duplicate, true);
});

test('an in-flight native retry reports progress without calling the native executable twice', async t => {
  const root = await fixture(t);
  await storePeerMessage(root);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = notifyNativeAntigravity(request, async () => {
    started.resolve();
    await release.promise;
  }, root);
  await started.promise;
  try {
    const replay = await notifyNativeAntigravity(request, async () => assert.fail('duplicate native call'), root);
    assert.equal(replay.state, 'dispatch_in_progress');
    assert.equal(replay.duplicate, true);
  } finally {
    release.resolve();
    await first;
  }
  const receipt = await notifyNativeAntigravity(request, async () => assert.fail('duplicate native call'), root);
  assert.equal(receipt.state, 'native_call_completed');
});

test('concurrent sidecar startup allows one listener and reclaims a crashed listener socket', unixOnly, async t => {
  const root = await fixture(t);
  const url = new URL('../ag/ag-native.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '--eval',
    `const {startNativeSidecar}=await import(${JSON.stringify(url.href)});
     await startNativeSidecar({ root: process.argv[1] }); console.log('ready');`, root], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  t.after(() => child.kill());
  assert.match(String((await once(child.stdout, 'data'))[0]), /ready/);
  child.kill('SIGKILL');
  await exited;
  assert.equal((await fs.lstat(path.join(root, 'ag-native', 'bridge.sock'))).isSocket(), true);
  const starts = await Promise.allSettled([startNativeSidecar({ root }), startNativeSidecar({ root })]);
  const running = starts.filter(candidate => candidate.status === 'fulfilled');
  try {
    assert.equal(running.length, 1);
    assert.equal((await requestNativeAntigravity({ op: 'status' }, root)).state, 'ready');
  } finally {
    await Promise.all(running.map(candidate => candidate.value()));
  }
});

test('a process killed after recording dispatch leaves an unknown result and never resends', unixOnly, async t => {
  const root = await fixture(t);
  await storePeerMessage(root);
  const url = new URL('../ag/ag-native.mjs', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '--eval',
    `const {notifyNativeAntigravity}=await import(${JSON.stringify(url.href)});
     await notifyNativeAntigravity(${JSON.stringify(request)}, () => {
       console.log('dispatch started');
       return new Promise(() => setInterval(() => {}, 1000));
     }, process.argv[1]);`, root], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(() => child.kill());
  assert.match(String((await once(child.stdout, 'data'))[0]), /dispatch started/);
  child.kill('SIGKILL');
  await exited;

  const lease = path.join(root, 'v03-dev', 'ag-native', antigravity, '.dispatch', `.${request.requestId}.lease`);
  const [owner] = await fs.readdir(lease);
  const ownerFile = path.join(lease, owner);
  // Set the on-disk expiry so the test does not wait for the production lease timer.
  const stored = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
  await fs.writeFile(ownerFile, JSON.stringify({ ...stored, expiresAt: 1 }));
  const settled = await notifyNativeAntigravity(request, async () => assert.fail('unknown dispatch must not retry'), root);
  assert.equal(settled.state, 'dispatch_unconfirmed');
  assert.equal(settled.duplicate, true);
});

test('macOS MCP lists and enforces the native Codex route and queues once', async t => {
  const root = await fixture(t);
  const calls = [];
  const ctx = { env: macEnv, root, invokeCodex: async args => {
    calls.push(args);
    return { stdout: `Queued message 33333333-3333-4333-8333-333333333333 for thread ${codex}.\n`, stderr: '' };
  } };
  const listing = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx);
  const send = listing.result.tools.find(tool => tool.name === 'bridge_send');
  assert.deepEqual(send.inputSchema.properties.target.enum, ['codex']);
  const message = { target: 'codex', targetSessionId: codex, text: peerText, requestId: 'gemini-reply' };
  await assert.rejects(handleToolCall('bridge_send', { ...message, target: 'dsh' }, ctx), { code: 'route_disabled_for_macos' });
  await assert.rejects(handleToolCall('bridge_send', { ...message, sourceSessionId: codex }, ctx), { code: 'invalid_source_session_id' });
  await assert.rejects(handleToolCall('bridge_send', { ...message, text: ' ' }, ctx), { code: 'invalid_text' });
  assert.equal((await handleToolCall('bridge_send', message, ctx)).state, 'queued');
  assert.equal((await handleToolCall('bridge_send', message, ctx)).duplicate, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ['queue', '--thread', codex, '--message']);
  assert.match(calls[0][4], new RegExp(antigravity));
  assert.ok(calls[0][4].endsWith(peerText));
  assert.equal(calls[0].length, 5);
});
