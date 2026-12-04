import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { apply } from '../index.mjs';

function injectedPrompt() {
  let prompt;
  apply({ connection: { createPeer: () => ({}) }, systemPrompt: { section: section => { prompt = section.text; } }, effect() {} });
  return prompt;
}

test('bridge prompt leaves collaboration decisions to the agent within user authorization', () => {
  const prompt = injectedPrompt();
  assert.match(prompt, /用户已授权的范围/);
  assert.match(prompt, /按任务判断/);
  assert.match(prompt, /授权以用户要求为准/);
  assert.doesNotMatch(prompt, /每轮回一次|只回一次|不自动.*循环/);
});

test('bridge prompt routes to project or named chats and preserves the Claude restriction', () => {
  const prompt = injectedPrompt();
  assert.match(prompt, /项目聊天或用户指定的聊天/);
  assert.match(prompt, /核对唯一完整会话 ID/);
  assert.match(prompt, /发给 Claude 时使用用户指定的既有交互会话/);
  assert.match(prompt, /按任务判断/);
  const source = readFileSync(new URL('../index.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /[A-Z]:[/\\]Users[/\\]|\.agents[/\\]memory/i);
  assert.doesNotMatch(prompt, /专用群聊/);
});

test('outbound envelope contains only routing metadata and the original message', async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'rules-consolidation-'));
  const previousCodex = process.env.DSH_BRIDGE_CODEX;
  const previousHome = process.env.DSH_HOME;
  const original = childProcess.execFile;
  const target = 'aaaaaaaa-0000-4000-8000-000000000001';
  const source = 'session-aaaaaaaa-0000-4000-8000-000000000002';
  const requestId = 'rules-consolidation-outbound';
  const executable = path.join(root, process.platform === 'win32' ? 'codex.exe' : 'codex');
  await fs.writeFile(executable, 'never executed', { mode: 0o700 });
  process.env.DSH_BRIDGE_CODEX = executable;
  process.env.DSH_HOME = root;
  t.after(async () => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
    if (previousCodex === undefined) delete process.env.DSH_BRIDGE_CODEX;
    else process.env.DSH_BRIDGE_CODEX = previousCodex;
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await fs.rm(root, { recursive: true });
  });
  let invocation;
  childProcess.execFile = (...args) => {
    assert.equal(invocation, undefined);
    invocation = args;
    args.at(-1)(null, '', '');
  };
  syncBuiltinESMExports();
  const { main } = await import('../cli.mjs?rules-consolidation-envelope');
  const result = await main(['to-codex', '--thread', target, '--source-session', source, '--id', requestId, '--text', 'Check the repaired step.', '--mode', 'queue']);
  assert.equal(result.target, target);
  assert.equal(result.state, 'queued');
  assert.equal(invocation[0], executable);
  assert.deepEqual(invocation[1].slice(0, 4), ['queue', '--thread', target, '--message']);
  const [header, body] = invocation[1][4].split('\n\n');
  assert.equal(body, 'Check the repaired step.');
  assert.equal(header, `[来自 DSH 会话 ${source} 的协作消息；requestId ${requestId}]`);
});
