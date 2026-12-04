import path from 'node:path';
import { ID, SESSION_ID, UUID, bridgeRoot, fault } from './store.mjs';
import { publishBridgeRecord } from './v03-store.mjs';

export async function replyToAntigravity({ requestId, taskId, bindingId, from, sourceSessionId, targetSessionId, text, relay, kind = 'reply' }, root = bridgeRoot()) {
  if (![requestId, taskId, bindingId].every(id => typeof id === 'string' && ID.test(id))) throw fault('invalid_routing_id');
  if (!['codex', 'dsh'].includes(from)) throw fault('invalid_sender');
  if (typeof sourceSessionId !== 'string' || typeof targetSessionId !== 'string'
    || !(from === 'dsh' ? SESSION_ID : UUID).test(sourceSessionId) || !UUID.test(targetSessionId)) throw fault('invalid_session_id');
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 32768) throw fault('invalid_text');
  if (!['message', 'reply'].includes(kind) || (kind === 'message' && from !== 'codex')) throw fault('invalid_message_kind');
  if (relay && (from !== 'dsh' || relay.via !== 'codex' || typeof relay.sessionId !== 'string' || !UUID.test(relay.sessionId)
    || !(Number.isSafeInteger(relay.nativeTurn) || (typeof relay.nativeTurn === 'string' && ID.test(relay.nativeTurn))))) {
    throw fault('invalid_relay_provenance');
  }

  const message = {
    v: 1, requestId, ...(kind === 'reply' ? { inReplyTo: requestId } : {}), taskId, bindingId, from,
    sourceSessionId: sourceSessionId.toLowerCase(), target: 'antigravity',
    targetSessionId: targetSessionId.toLowerCase(), kind, state: kind === 'reply' ? 'completed' : 'pending', text,
    ...(relay ? { relay: { via: relay.via, sessionId: relay.sessionId.toLowerCase(), nativeTurn: relay.nativeTurn } } : {}),
  };
  const directory = path.join(root, 'v03-dev', 'ag-inbox', message.targetSessionId);
  const duplicate = await publishBridgeRecord(directory, requestId, message);
  return { requestId, state: 'stored', targetSessionId: message.targetSessionId, duplicate };
}
