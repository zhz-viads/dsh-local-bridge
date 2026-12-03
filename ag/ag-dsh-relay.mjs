/**
 * Thin Antigravity wrapper over the single canonical root `DshRelay` (`../dsh-relay.mjs`).
 * Avoids duplicate relay logic or conflicting envelopes for the same requestId.
 */

import { DshRelay } from '../dsh-relay.mjs';
import { bridgeRoot } from '../store.mjs';

export function sendDshRelay(params, options = {}) {
  const relay = new DshRelay(params.requestId, { root: options.root ?? bridgeRoot(), ...(options.journal ? { journal: options.journal } : {}) });
  return relay.send({
    originSessionId: params.originSessionId,
    relaySessionId: params.relaySessionId,
    targetSessionId: params.targetSessionId,
    title: params.title,
    text: params.text,
    taskId: params.taskId,
    bindingId: params.bindingId,
  });
}

export function collectDshRelay(requestId, waitSeconds = 0, options = {}) {
  const relay = new DshRelay(requestId, { root: options.root ?? bridgeRoot(), ...(options.journal ? { journal: options.journal } : {}) });
  return relay.collect(waitSeconds);
}
