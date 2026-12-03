import path from 'node:path';
import { BridgeStore, UUID, bridgeRoot, fault } from './store.mjs';
import { publishOnce } from './v03-store.mjs';

export async function queueCodex({ requestId, target, text, resume = false }, invoke, root = bridgeRoot()) {
  if (typeof target !== 'string' || !UUID.test(target)) throw fault('invalid_session_id');
  if (typeof text !== 'string' || !text.trim()) throw fault('invalid_text');
  if (typeof resume !== 'boolean') throw fault('invalid_resume_option');
  const directory = path.join(root, 'v03-dev', 'codex-queue');
  target = target.toLowerCase();
  const store = new BridgeStore(directory);
  const record = { requestId, target, transport: 'codex_queue', resumeRequested: resume };
  const duplicate = await publishOnce(directory, requestId, { ...record, text });
  const receiptPath = path.join(directory, `${requestId}.receipt.json`);
  if (duplicate) {
    const receipt = await store.optional(receiptPath);
    return { ...(receipt ?? { ...record, state: 'dispatch_unconfirmed' }), duplicate: true };
  }

  const args = ['queue', '--thread', target, '--message', text];
  if (resume) args.push('--resume');
  const result = await invoke(args).catch(error => ({ ...error, executionFailed: true }));
  const line = String(result.stdout ?? '').match(/^Queued message ([\da-f-]+) for thread ([\da-f-]+)\.$/im);
  const confirmed = Boolean(line && UUID.test(line[1]) && line[2].toLowerCase() === target);
  const receipt = {
    ...record,
    state: confirmed ? 'queued' : 'dispatch_unconfirmed',
    ...(confirmed ? { queueItemId: line[1].toLowerCase() } : {}),
    ...(resume ? { resumeWarning: /could not resume thread/i.test(String(result.stderr ?? '')) } : {}),
    ...(result.executionFailed ? { executionFailed: true } : {}),
  };
  await store.write(receiptPath, receipt);
  return { ...receipt, duplicate: false };
}
