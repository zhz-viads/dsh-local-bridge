import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { replyToAntigravity } from './antigravity-outbox.mjs';
import { readResult, submit } from './cli.mjs';
import { BridgeStore, ID, SESSION_ID, UUID, bridgeRoot, fault, fingerprint, isAvailable, validateRequest } from './store.mjs';
import { publishRecoverably } from './v03-store.mjs';

const journalRoot = fileURLToPath(new URL('./.relay-state/', import.meta.url));

export class DshRelay {
  constructor(requestId, { root = bridgeRoot(), journal = journalRoot } = {}) {
    if (typeof requestId !== 'string' || requestId !== requestId.toLowerCase() || !ID.test(requestId)) {
      throw fault('invalid_request_id');
    }
    this.id = requestId;
    this.directory = path.join(journal, requestId);
    this.state = new BridgeStore(this.directory);
    this.dsh = new BridgeStore(root);
  }

  event(name) {
    return this.state.optional(path.join(this.directory, `${name}.json`));
  }

  async send({ originSessionId, relaySessionId, targetSessionId, title, text, taskId, bindingId }) {
    if (![originSessionId, relaySessionId].every(id => typeof id === 'string' && UUID.test(id))
      || typeof targetSessionId !== 'string' || !SESSION_ID.test(targetSessionId)) throw fault('invalid_session_id');
    if (![taskId, bindingId].every(id => typeof id === 'string' && ID.test(id))) throw fault('invalid_routing_id');
    if (typeof title !== 'string' || !title.trim() || title.length > 160 || /[\r\n]/.test(title)) throw fault('invalid_test_title');
    if (typeof text !== 'string' || !text.trim() || /<\/?cross-session-message\b/i.test(text)) throw fault('invalid_text');

    const route = {
      requestId: this.id, from: 'antigravity', originSessionId: originSessionId.toLowerCase(),
      via: 'codex', relaySessionId: relaySessionId.toLowerCase(),
      target: 'dsh', targetSessionId: targetSessionId.toLowerCase(), title, text, taskId, bindingId,
    };
    validateRequest(this.request(route, Date.now()), `${this.id}.json`);
    if (!await this.event('route')) {
      const status = await this.dsh.optional(path.join(this.dsh.root, 'status.json'));
      if (!isAvailable(status)) throw fault('dsh_not_running_or_bridge_unavailable');
      const sameTitle = status.sessions?.filter(session => session.title === title) ?? [];
      if (sameTitle.length !== 1 || sameTitle[0].sessionId !== route.targetSessionId) {
        throw fault('test_session_binding_mismatch');
      }
      if (sameTitle[0].running !== false || sameTitle[0].agentAvailable !== true) throw fault('test_session_unavailable');
    }
    await publishRecoverably(this.directory, 'route', route);
    const recorded = await this.event('route');
    const request = this.request(recorded, Date.now());
    const native = await this.dsh.optional(this.dsh.file('outbox', this.id));
    if (native) {
      this.verifyResult(request, native);
      await publishRecoverably(this.directory, 'dispatch', { requestId: this.id });
      return { requestId: this.id, state: native.state, duplicate: true };
    }
    if (await publishRecoverably(this.directory, 'dispatch', { requestId: this.id })) {
      const previous = await this.event('queued');
      return { requestId: this.id, state: previous ? 'queued' : 'dispatch_unconfirmed', duplicate: true };
    }
    const queued = await submit(this.dsh, request);
    await publishRecoverably(this.directory, 'queued', { requestId: this.id });
    return { ...queued, duplicate: false };
  }

  request(route, createdAt) {
    return {
      v: 1, op: 'send', requestId: this.id, from: route.via, sourceSessionId: route.relaySessionId,
      sessionId: route.targetSessionId, mode: 'queue', createdAt, expiresAt: createdAt + 900000,
      text: `[Antigravity source session ${route.originSessionId}; Codex program relay ${route.relaySessionId}; DSH target ${route.targetSessionId}; requestId ${this.id}]\n\n${route.text}`,
    };
  }

  verifyResult(request, result) {
    if (result.requestId !== this.id || result.sessionId !== request.sessionId || result.from !== request.from
      || result.hash !== fingerprint(request)) throw fault('dsh_reply_binding_mismatch');
  }

  async collect(waitSeconds = 0) {
    const route = await this.event('route');
    if (route?.requestId !== this.id || !await this.event('dispatch')) throw fault('unknown_relay_request');
    const request = this.request(route, route.at);
    const result = await readResult(this.dsh, this.id, waitSeconds);
    // readResult returns an optimistic queue placeholder when no outbox record exists.
    if (!Object.hasOwn(result, 'hash')) return { requestId: this.id, state: 'awaiting_dsh_reply' };
    this.verifyResult(request, result);
    if (result.state !== 'completed') {
      return { requestId: this.id, state: result.state === 'failed' && result.code === 'reply_timeout'
        ? 'tracking_unconfirmed' : result.state, ...(result.code ? { code: result.code } : {}) };
    }
    if (result.archived && typeof result.text !== 'string') return { requestId: this.id, state: 'native_reply_archived' };
    return replyToAntigravity({
      requestId: this.id, taskId: route.taskId, bindingId: route.bindingId,
      from: 'dsh', sourceSessionId: route.targetSessionId, targetSessionId: route.originSessionId,
      text: result.text, relay: { via: 'codex', sessionId: route.relaySessionId, nativeTurn: result.turn },
    }, this.dsh.root);
  }
}

async function main([action, ...args]) {
  if (!['send', 'collect'].includes(action)) throw fault('usage_relay_send_or_collect');
  const optionNames = action === 'send'
    ? ['request-id', 'origin-session', 'relay-session', 'target-session', 'title', 'text', 'task-id', 'binding-id']
    : ['request-id', 'wait'];
  const { values } = parseArgs({ args, options: Object.fromEntries(optionNames.map(name => [name, { type: 'string' }])) });
  const relay = new DshRelay(values['request-id']);
  if (action === 'collect') return relay.collect(Number(values.wait ?? 0));
  return relay.send({
    originSessionId: values['origin-session'], relaySessionId: values['relay-session'], targetSessionId: values['target-session'],
    title: values.title, text: values.text, taskId: values['task-id'], bindingId: values['binding-id'],
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(JSON.stringify({ error: /^[a-z0-9_-]+$/i.test(error.code ?? '') ? error.code : 'dsh_relay_failed' }));
    process.exitCode = 1;
  });
}
