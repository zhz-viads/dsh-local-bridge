import { promises as fs } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BridgeStore, UUID, SESSION_ID, ID, VERSION, bridgeRoot, fault, fingerprint, isLive, isAvailable, TERMINAL, validateRequest } from './store.mjs';
import { replyToAntigravity } from './antigravity-outbox.mjs';
import { queueCodex } from './codex-queue.mjs';
import { resolveCodexExecutable } from './codex-executable.mjs';
import { requestNativeAntigravity } from './ag/ag-native.mjs';

const execute = promisify(execFile);

export async function readResult(store, id, waitSeconds = 0) {
  if (!ID.test(id) || !Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 900) throw fault('invalid_result_request');
  const deadline = Date.now() + waitSeconds * 1000;
  let missingSince;
  do {
    const result = await store.optional(store.file('outbox', id));
    if (result && (TERMINAL.has(result.state) || Date.now() >= deadline)) return result;
    if (Date.now() >= deadline) return result || { requestId: id, state: 'queued' };
    const status = await store.optional(path.join(store.root, 'status.json'));
    if (status) {
      missingSince = undefined;
      if (!isAvailable(status)) throw fault('dsh_not_running_or_bridge_unavailable');
    } else {
      missingSince ??= Date.now();
      if (Date.now() - missingSince >= 5000) throw fault('dsh_not_running_or_bridge_unavailable');
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
  } while (true);
}

export async function submit(store, request) {
  validateRequest(request, `${request.requestId}.json`);
  const status = await store.optional(path.join(store.root, 'status.json'));
  if (!isAvailable(status)) throw fault('dsh_not_running_or_bridge_unavailable');
  if (request.from === 'antigravity' && !status.acceptedSenders?.includes('antigravity')) {
    throw fault('dsh_sender_requires_compatible_bridge');
  }
  if (request.mode === 'steer' && !status.promptModes?.includes('steer')) throw fault('dsh_steering_requires_bridge_reload');
  const target = store.file('inbox', request.requestId);
  const existing = await store.optional(target);
  if (existing && fingerprint(existing) !== fingerprint(request)) throw fault('request_id_conflict');
  if (!existing) await store.write(target, request);
  return { v: 1, requestId: request.requestId, state: 'queued' };
}

function options(args, switchName) {
  const result = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2);
    if (!args[i].startsWith('--') || Object.hasOwn(result, key)) throw fault('invalid_arguments');
    if (key === switchName) {
      result[key] = true;
    } else {
      if (args[i + 1] === undefined) throw fault('invalid_arguments');
      result[key] = args[++i];
    }
  }
  return result;
}

async function body(opts) {
  if (Boolean(opts.file) === Boolean(opts.text)) throw fault('provide_text_or_file');
  let text = opts.text;
  if (opts.file) {
    const info = await fs.lstat(opts.file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32768) throw fault('invalid_message_file');
    text = await fs.readFile(opts.file, 'utf8');
  }
  if (!text?.trim() || Buffer.byteLength(text) > 32768) throw fault('invalid_text');
  if (/<\/?cross-session-message\b/i.test(text)) throw fault('forbidden_wrapper_tag');
  return text;
}

function view(record) {
  if (!record || typeof record !== 'object') return record;
  const { tracker, hash, ...rest } = record;
  return rest;
}

function asText(record) {
  const head = `state: ${record?.state ?? 'unknown'}${record?.code ? ` (${record.code})` : ''}`;
  return { __plain: record?.text ? `${head}\n\n${record.text}` : head };
}

async function readJsonLines(file, limit = 16777216) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const info = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw fault('index_unreadable'); });
    if (!info) throw fault('index_not_found');
    if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw fault('unsafe_index');
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch { throw fault('index_unreadable'); }
    const lines = text.split('\n');
    const rows = [];
    let retry = false;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      try { rows.push(JSON.parse(lines[i])); }
      catch {
        // A writer may still be appending the final line. Reread once; never skip it.
        if (attempt === 0 && i === lines.length - 1) { retry = true; break; }
        throw fault('index_incomplete');
      }
    }
    if (!retry) return rows;
  }
}

export async function findSessions(store, opts) {
  const kinds = ['codex', 'dsh'].filter(kind => opts[kind] !== undefined);
  if (kinds.length !== 1 || !String(opts[kinds[0]]).trim()) throw fault('find_needs_codex_or_dsh_name');
  const name = String(opts[kinds[0]]).trim();
  let matches;
  if (kinds[0] === 'codex') {
    const index = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'session_index.jsonl');
    const latest = new Map();
    for (const row of await readJsonLines(index)) {
      if (typeof row?.id !== 'string' || !UUID.test(row.id) || typeof row.thread_name !== 'string' || typeof row.updated_at !== 'string') throw fault('index_incomplete');
      const known = latest.get(row.id);
      if (!known || row.updated_at > known.updated_at) latest.set(row.id, row);
    }
    matches = [...latest.values()].filter(row => row.thread_name === name)
      .map(row => ({ id: row.id, updatedAt: row.updated_at }));
  } else {
    const status = await store.optional(path.join(store.root, 'status.json'));
    if (!isLive(status)) throw fault('dsh_not_running_or_bridge_unavailable');
    matches = (status.sessions || []).filter(item => item.title === name)
      .map(item => ({ id: item.sessionId, updatedAt: item.updatedAt }));
  }
  matches.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { kind: kinds[0], name, unique: matches.length === 1 ? matches[0].id : null, matches };
}

async function peerShell() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    path.join(homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'native', 'powershell', 'pwsh.exe'),
  ];
  for (const candidate of candidates) if ((await fs.stat(candidate).catch(() => null))?.isFile()) return candidate;
  throw fault('peer_powershell_runtime_unavailable');
}

async function outbound(command, opts) {
  const target = command === 'to-codex' ? opts.thread : opts.session;
  const sourceSessionId = opts['source-session'];
  if (!UUID.test(target) || !SESSION_ID.test(sourceSessionId)) throw fault('invalid_session_id');
  const id = opts.id || randomUUID();
  if (!ID.test(id)) throw fault('invalid_request_id');
  const mode = opts.mode ?? 'queue';
  if (command === 'to-codex') {
    if (mode === 'steer') throw fault('codex_desktop_steering_unavailable');
    if (mode !== 'queue') throw fault('invalid_prompt_mode');
  }
  if (command === 'to-codex' && (opts.from || opts.resume)) {
    const from = opts.from === 'gemini' ? 'antigravity' : (opts.from ?? 'dsh');
    if (!['dsh', 'antigravity'].includes(from)) throw fault('invalid_arguments');
    if (from === 'antigravity' && !UUID.test(sourceSessionId)) throw fault('invalid_session_id');
    if (!opts.id) throw fault('request_id_required');
    const sender = from === 'antigravity' ? 'Antigravity' : 'DSH';
    const text = `[来自 ${sender} 会话 ${sourceSessionId} 的协作消息；requestId ${id}]\n\n${await body(opts)}`;
    const executable = await resolveCodexExecutable();
    return queueCodex({ requestId: id, target: target.toLowerCase(), text, resume: opts.resume === true },
      args => execute(executable, args, { windowsHide: true, timeout: 15000, maxBuffer: 1048576 }));
  }
  // Only to-claude accepts the validated sender label; to-codex keeps its DSH default.
  const from = opts.from ?? 'dsh';
  if (!['dsh', 'codex'].includes(from)) throw fault('invalid_from');
  const sender = from === 'codex' ? 'Codex' : 'DSH';
  const text = `[来自 ${sender} 会话 ${opts['source-session']} 的协作消息；requestId ${id}]\n\n${await body(opts)}`;
  if (command === 'to-codex') {
    await execute(await resolveCodexExecutable(), ['queue', '--thread', target, '--message', text], { windowsHide: true, timeout: 15000, maxBuffer: 1048576 });
    return { requestId: id, state: 'queued', target, transport: 'codex_queue' };
  }
  const store = new BridgeStore();
  await store.init();
  const messageFile = path.join(store.root, `outbound-${id}.tmp`);
  try {
    await fs.writeFile(messageFile, text, { flag: 'wx', mode: 0o600 });
    await execute(await peerShell(), ['-NoProfile', '-File', fileURLToPath(new URL('./claude-peer.ps1', import.meta.url)),
      '-SessionId', target, '-MessageFile', messageFile, '-FromName', sender], { windowsHide: true, timeout: 15000, maxBuffer: 1048576 }).catch(error => {
      if (String(error.stderr).includes('claude_session_requires_interactive')) throw fault('claude_session_requires_interactive');
      throw error;
    });
    return { requestId: id, state: 'written', target, transport: 'claude_peer' };
  } finally { await fs.unlink(messageFile).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  if (['help', '--help', '-h'].includes(command) && rest.length === 0) return {
    usage: 'dsh-bridge <command> [options]',
    commands: {
      status: 'Show bridge availability and heartbeat.',
      list: 'List existing DSH sessions with their complete IDs.',
      send: '--session <DSH-ID> --from <codex|claude|dsh|antigravity> --source-session <sender-ID> --file <UTF-8-file> [--mode steer|queue] [--id <requestId>] [--wait <seconds>]',
      result: '<requestId> [--wait <seconds>] [--format json|text]',
      find: '--codex <chat name> | --dsh <DSH title>  (exact name; returns the unique ID or all matches)',
      'native-status': 'Check the macOS Antigravity Sidecar and locate the Codex executable.',
      'to-codex': '--thread <Codex-UUID> --source-session <sender-ID> --file <UTF-8-file> [--mode queue] [--id <requestId>] [--from antigravity|dsh] [--resume]',
      'to-antigravity': '--session <Antigravity-UUID> --from <codex|dsh> --source-session <sender-ID> --id <requestId> --task <taskId> --binding <bindingId> --file <UTF-8-file> [--native] [--kind message|reply]',
      'to-claude': '--session <Claude-UUID> --source-session <sender-ID> --file <UTF-8-file> [--from dsh|codex] [--id <requestId>]  (interactive Claude sessions only; --from defaults to dsh, Codex passes --from codex with its thread UUID)',
    },
    example: 'dsh-bridge send --session session-11111111-1111-4111-8111-111111111111 --from codex --source-session 22222222-2222-4222-8222-222222222222 --file message.txt --wait 60',
    notes: 'Use full IDs from list or find. --text may replace --file. DSH and Codex default to queue. DSH steering is explicit and needs a compatible Host.',
  };
  if (command === 'native-status' && rest.length === 0) {
    if (process.platform !== 'darwin') throw fault('antigravity_sidecar_requires_macos');
    const codex = await resolveCodexExecutable();
    const status = await requestNativeAntigravity({ op: 'status' }).catch(error => ({ state: error.code ?? 'unavailable' }));
    return { codex, antigravity: status };
  }
  const store = new BridgeStore(bridgeRoot());
  if (command === 'result') {
    const [id, ...flags] = rest;
    const opts = options(flags);
    if (Object.keys(opts).some(key => !['wait', 'format'].includes(key))) throw fault('invalid_arguments');
    if (opts.format !== undefined && !['json', 'text'].includes(opts.format)) throw fault('invalid_format');
    const record = view(await readResult(store, id, Number(opts.wait || 0)));
    return opts.format === 'text' ? asText(record) : record;
  }
  const opts = options(rest, command === 'to-codex' ? 'resume' : command === 'to-antigravity' ? 'native' : undefined);
  const allowed = command === 'send' ? ['session', 'from', 'source-session', 'file', 'text', 'id', 'wait', 'format', 'mode']
    : command === 'find' ? ['codex', 'dsh']
    : command === 'to-codex' ? ['thread', 'source-session', 'file', 'text', 'id', 'mode', 'from', 'resume']
      : command === 'to-antigravity' ? ['session', 'from', 'source-session', 'file', 'text', 'id', 'task', 'binding', 'kind', 'native']
      : command === 'to-claude' ? ['session', 'source-session', 'file', 'text', 'id', 'from'] : [];
  if (Object.keys(opts).some(key => !allowed.includes(key))) throw fault('invalid_arguments');
  if (opts.wait !== undefined && (!Number.isFinite(Number(opts.wait)) || Number(opts.wait) < 0 || Number(opts.wait) > 900)) throw fault('invalid_wait');
  if (opts.format !== undefined && !['json', 'text'].includes(opts.format)) throw fault('invalid_format');
  if (['to-codex', 'to-claude'].includes(command)) return outbound(command, opts);
  if (command === 'to-antigravity') {
    if (opts.native && (process.platform !== 'darwin' || opts.from !== 'codex')) throw fault('antigravity_native_route_disabled');
    const result = await replyToAntigravity({
      requestId: opts.id, taskId: opts.task, bindingId: opts.binding, kind: opts.kind,
      from: opts.from, sourceSessionId: opts['source-session'], targetSessionId: opts.session, text: await body(opts),
    });
    if (!opts.native) return result;
    const notification = await requestNativeAntigravity({
      op: 'notify', requestId: result.requestId, targetSessionId: result.targetSessionId,
    }).catch(error => ({ state: error.code ?? 'dispatch_unconfirmed' }));
    return { ...result, notification };
  }
  if (command === 'find') return findSessions(store, opts);
  if (command === 'status') {
    const status = await store.optional(path.join(store.root, 'status.json'));
    return { ...status, live: isLive(status), clientVersion: VERSION };
  }
  if (!['list', 'send'].includes(command)) throw fault('usage_status_list_send_result_to_codex_to_claude');
  const now = Date.now();
  const request = { v: 1, op: command === 'list' ? 'list' : 'send', requestId: opts.id || randomUUID(), createdAt: now, expiresAt: now + 900000 };
  if (command === 'send') Object.assign(request, { from: opts.from, sourceSessionId: opts['source-session'],
    sessionId: opts.session, mode: opts.mode ?? 'queue', text: await body(opts) });
  const receipt = await submit(store, request);
  if (!(command === 'list' || opts.wait)) return receipt;
  const record = view(await readResult(store, request.requestId, Number(opts.wait || 10)));
  return opts.format === 'text' ? asText(record) : record;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(value => process.stdout.write(typeof value?.__plain === 'string' ? value.__plain + '\n' : JSON.stringify(value, null, 2) + '\n')).catch(error => {
    process.stderr.write(JSON.stringify({ error: /^[A-Za-z0-9_/-]{1,100}$/.test(error.code || '') ? error.code : 'bridge_client_failure' }) + '\n');
    process.exitCode = 1;
  });
}
