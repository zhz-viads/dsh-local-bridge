import { promises as fs, watch } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { LongTask } from '../long-task.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SAFE_ENUM = /^[a-z0-9_-]{1,32}$/i;

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--long-task' || key === '--any-unread') {
      opts[key.slice(2)] = true;
      continue;
    }
    const val = argv[++i];
    if (!key?.startsWith('--') || val === undefined) {
      throw new Error(`invalid_arg:${key ?? ''}`);
    }
    opts[key.slice(2)] = val;
  }
  return opts;
}

function sanitizeId(value, re) {
  return typeof value === 'string' && re.test(value) ? value : null;
}

/**
 * Security boundary: background task stdout is delivered inside SYSTEM_MESSAGE
 * by Antigravity. Never include untrusted peer text or arbitrary free-form fields.
 * Only emit strict allowlisted routing metadata and instruct the active turn to
 * read the body via MCP bridge_inbox (Tool Result low-trust layer).
 */
export function buildSafeWakeupSummary(msg, requestId, conversationId) {
  return {
    state: 'received',
    requestId,
    conversationId: conversationId.toLowerCase(),
    from: sanitizeId(msg.from, SAFE_ENUM) || 'unknown',
    kind: sanitizeId(msg.kind, SAFE_ENUM) || 'reply',
    peerState: sanitizeId(msg.state, SAFE_ENUM) || 'unknown',
    taskId: sanitizeId(msg.taskId, ID_RE),
    bindingId: sanitizeId(msg.bindingId, ID_RE),
    at: Number.isSafeInteger(msg.at) ? msg.at : null,
    nextAction: 'call_bridge_inbox_to_read_untrusted_body',
  };
}

export function buildSafeLongTaskSummary(result, conversationId) {
  return {
    mode: 'long_task',
    requestId: sanitizeId(result.requestId, ID_RE),
    conversationId: conversationId.toLowerCase(),
    waitState: sanitizeId(result.waitState, SAFE_ENUM) || 'unknown',
    delivery: sanitizeId(result.delivery, SAFE_ENUM) || 'unknown',
    execution: sanitizeId(result.execution, SAFE_ENUM) || 'unknown',
    continueWorkflow: Boolean(result.continueWorkflow),
    cancelRequested: Boolean(result.cancelRequested),
    originalQueueItemId: sanitizeId(result.originalQueueItemId, UUID_RE),
    resumeWarning: typeof result.resumeWarning === 'boolean' ? result.resumeWarning : null,
    replyAt: Number.isSafeInteger(result.replyAt) ? result.replyAt : null,
    defaultWaitMs: Number.isSafeInteger(result.defaultWaitMs) ? result.defaultWaitMs : null,
    nextAction: result.waitState === 'task_finished'
      ? 'call_bridge_inbox_to_read_untrusted_body'
      : 'inspect_long_task_status_do_not_resend',
  };
}

async function readJsonSafe(filePath, maxBytes = 1048576) {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const info = await fs.lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
        return { error: 'unsafe_file' };
      }
      const raw = await fs.readFile(filePath, 'utf8');
      return { data: JSON.parse(raw) };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || err instanceof SyntaxError) {
        await new Promise(r => setTimeout(r, Math.min(20 * (attempt + 1), 150)));
        continue;
      }
      return { error: err.code || 'read_error' };
    }
  }
  return { error: 'read_retry_exhausted' };
}

async function checkTarget(inboxDir, requestId, conversationId) {
  const targetFile = path.join(inboxDir, `${requestId}.json`);
  const res = await readJsonSafe(targetFile);
  if (!res) return null;
  if (res.error) return { state: 'error', error: res.error, requestId, conversationId };
  const msg = res.data;
  if (!msg || typeof msg !== 'object') return { state: 'error', error: 'invalid_payload', requestId, conversationId };
  if (msg.requestId && msg.requestId !== requestId && msg.inReplyTo !== requestId) {
    return { state: 'error', error: 'request_id_mismatch', requestId, conversationId };
  }
  if (msg.kind === 'status') return null;
  return buildSafeWakeupSummary(msg, requestId, conversationId);
}

async function checkAnyUnread(inboxDir, conversationId) {
  const readDir = path.join(inboxDir, '.read');
  const readSet = new Set(
    (await fs.readdir(readDir).catch(() => [])).filter(f => f.endsWith('.ack')).map(f => f.slice(0, -4))
  );
  const files = (await fs.readdir(inboxDir).catch(() => [])).filter(f => f.endsWith('.json'));
  for (const file of files) {
    const reqId = file.slice(0, -5);
    if (!ID_RE.test(reqId) || readSet.has(reqId)) continue;
    const found = await checkTarget(inboxDir, reqId, conversationId);
    if (found) return found;
  }
  return null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const conversationId = opts.conversation || process.env.ANTIGRAVITY_CONVERSATION_ID;
  const requestId = opts.request;
  const anyUnread = Boolean(opts['any-unread']);
  if (!conversationId || !UUID_RE.test(conversationId)) throw new Error('invalid_conversation_id');
  if (!anyUnread && (!requestId || !ID_RE.test(requestId))) throw new Error('invalid_request_id');

  if (opts['long-task']) {
    const bridgeBase = opts['bridge-root'] || path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'bridge');
    const waitMs = opts.timeout !== undefined ? Math.min(900, Math.max(1, Number(opts.timeout))) * 1000 : undefined;
    const task = new LongTask(requestId, bridgeBase);
    const result = await task.wait({
      ownerSessionId: conversationId.toLowerCase(),
      waitId: opts['wait-id'] || `win-${Date.now()}`,
      waitMs,
    });
    process.stdout.write(JSON.stringify(buildSafeLongTaskSummary(result, conversationId), null, 2) + '\n');
    return;
  }

  const timeoutSec = Math.min(900, Math.max(1, Number(opts.timeout ?? 180)));
  const root = opts.root || path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'bridge', 'v03-dev');
  const inboxDir = path.join(root, 'ag-inbox', conversationId.toLowerCase());
  await fs.mkdir(inboxDir, { recursive: true });

  const stopFile = path.join(root, 'stop.flag');
  const deadline = Date.now() + timeoutSec * 1000;
  const probe = () => anyUnread ? checkAnyUnread(inboxDir, conversationId) : checkTarget(inboxDir, requestId, conversationId);

  const immediate = await probe();
  if (immediate) {
    process.stdout.write(JSON.stringify(immediate, null, 2) + '\n');
    return;
  }

  let settled = false;
  let watcher;
  const finish = (payload) => {
    if (settled) return;
    settled = true;
    try { watcher?.close(); } catch {}
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  };

  try {
    watcher = watch(inboxDir, async () => {
      if (settled) return;
      const found = await probe();
      if (found) finish(found);
    });
    watcher.on('error', () => {});
  } catch {
    // Fallback to polling loop below.
  }

  while (!settled && Date.now() < deadline) {
    const stopped = await fs.lstat(stopFile).then(() => true).catch(() => false);
    if (stopped) {
      finish({ state: 'cancelled_by_user', requestId: requestId || 'any_unread', conversationId: conversationId.toLowerCase(), at: Date.now() });
      return;
    }
    const found = await probe();
    if (found) {
      finish(found);
      return;
    }
    await new Promise(r => setTimeout(r, Math.min(300, Math.max(50, deadline - Date.now()))));
  }

  if (!settled) {
    finish({
      state: 'wait_timeout',
      requestId: requestId || 'any_unread',
      conversationId: conversationId.toLowerCase(),
      waitedSeconds: timeoutSec,
      at: Date.now(),
      nextAction: 'check_peer_status_do_not_blindly_resend',
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    process.stderr.write(JSON.stringify({ state: 'error', error: String(err?.message || err) }) + '\n');
    process.exitCode = 1;
  });
}
