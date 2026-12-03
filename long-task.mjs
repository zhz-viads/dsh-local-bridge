import { watch } from 'node:fs';
import path from 'node:path';
import { BridgeStore, ID, SESSION_ID, UUID, bridgeRoot, ensureDirectory, fault } from './store.mjs';
import { publishRecoverably } from './v03-store.mjs';
import { queueCodex } from './codex-queue.mjs';

const WAIT_PROFILES = { short: [15000, 30000], standard: [30000, 180000], long: [60000, 300000] };
const NATIVE_STATES = ['accepted', 'running', 'failed', 'cancelled'];
const WAIT_ID = /^[a-z0-9_-]{1,59}$/i;

function checkId(id, pattern = ID) {
  if (typeof id !== 'string' || !pattern.test(id)) throw fault('invalid_identifier');
  return id.toLowerCase();
}

function checkDuration(ms, limit) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > limit) throw fault('invalid_duration');
  return ms;
}

export class LongTask {
  constructor(requestId, root = bridgeRoot()) {
    this.id = checkId(requestId);
    if (requestId !== this.id) throw fault('invalid_identifier');
    this.transportRoot = root;
    this.root = path.join(root, 'v03-dev');
    this.directory = path.join(this.root, 'long-tasks', this.id);
    this.store = new BridgeStore(this.directory);
    this.bridge = new BridgeStore(this.root);
  }

  event(name) {
    return this.store.optional(path.join(this.directory, `${name}.json`));
  }

  async register({ ownerSessionId, target, targetSessionId, complexity = 'standard', deliveryMs, executionMs = null }) {
    if (!Object.hasOwn(WAIT_PROFILES, complexity) || !['codex', 'dsh'].includes(target)) throw fault('invalid_task_configuration');
    const [defaultDeliveryMs, waitMs] = WAIT_PROFILES[complexity];
    return publishRecoverably(this.directory, 'request', {
      requestId: this.id,
      ownerSessionId: checkId(ownerSessionId, UUID),
      target,
      targetSessionId: checkId(targetSessionId, target === 'codex' ? UUID : SESSION_ID),
      complexity,
      deliveryMs: checkDuration(deliveryMs ?? defaultDeliveryMs, 3600000),
      waitMs,
      executionMs: executionMs === null ? null : checkDuration(executionMs, 604800000),
    });
  }

  async binding() {
    const job = await this.event('request');
    if (job?.requestId !== this.id) throw fault('unknown_request');
    return job;
  }

  async recordNative(state, { targetSessionId, turnId }) {
    if (!NATIVE_STATES.includes(state)) throw fault('invalid_native_state');
    const job = await this.binding();
    if (typeof targetSessionId !== 'string' || targetSessionId.toLowerCase() !== job.targetSessionId) throw fault('invalid_target');
    return publishRecoverably(this.directory, state, { turnId: checkId(turnId), targetSessionId: job.targetSessionId });
  }

  async dispatchCodex({ ownerSessionId, text, resume = true }, invoke) {
    const job = await this.binding();
    if (checkId(ownerSessionId, UUID) !== job.ownerSessionId) throw fault('initiator_only');
    if (job.target !== 'codex') throw fault('invalid_target');
    if (await this.event('cancel-request')) throw fault('cancel_requested');
    return queueCodex({ requestId: this.id, target: job.targetSessionId, text, resume }, invoke, this.transportRoot);
  }

  async recordDispatch(ownerSessionId) {
    const job = await this.binding();
    if (checkId(ownerSessionId, UUID) !== job.ownerSessionId) throw fault('initiator_only');
    if (await this.event('cancel-request')) throw fault('cancel_requested');
    return publishRecoverably(this.directory, 'dispatch', { targetSessionId: job.targetSessionId });
  }

  async control(action, ownerSessionId, waitId) {
    const job = await this.binding();
    if (checkId(ownerSessionId, UUID) !== job.ownerSessionId) throw fault('initiator_only');
    if (action === 'cancel') return publishRecoverably(this.directory, 'cancel-request', {});
    if (action === 'stop') return publishRecoverably(this.directory, `stop-${checkId(waitId, WAIT_ID)}`, {});
    throw fault('invalid_control');
  }

  async status(now = Date.now()) {
    const job = await this.binding();
    const inbox = path.join(this.root, 'ag-inbox', job.ownerSessionId);
    const codexRecord = suffix => job.target === 'codex'
      ? this.bridge.optional(path.join(this.root, 'codex-queue', `${this.id}${suffix}.json`)) : null;
    const [accepted, running, failed, cancelled, cancelRequest, reply, receipt, codexDispatch, dispatch] = await Promise.all([
      this.event('accepted'), this.event('running'), this.event('failed'), this.event('cancelled'), this.event('cancel-request'),
      this.bridge.optional(path.join(inbox, `${this.id}.json`)),
      codexRecord('.receipt'), codexRecord(''), this.event('dispatch'),
    ]);
    if (reply && (reply.v !== 1 || reply.kind !== 'reply' || reply.state !== 'completed'
      || reply.requestId !== this.id || reply.inReplyTo !== this.id || reply.from !== job.target
      || reply.sourceSessionId !== job.targetSessionId || reply.targetSessionId !== job.ownerSessionId
      || !Number.isSafeInteger(reply.at))) throw fault('reply_binding_mismatch');
    if (receipt && (receipt.requestId !== this.id || receipt.target !== job.targetSessionId)) throw fault('delivery_binding_mismatch');
    if (codexDispatch && (codexDispatch.requestId !== this.id || codexDispatch.target !== job.targetSessionId
      || !Number.isSafeInteger(codexDispatch.at))) throw fault('delivery_binding_mismatch');
    if (dispatch && (dispatch.targetSessionId !== job.targetSessionId || !Number.isSafeInteger(dispatch.at))) throw fault('delivery_binding_mismatch');
    const dispatchAt = dispatch?.at ?? codexDispatch?.at ?? null;
    const deliveryDeadlineAt = dispatchAt === null ? null : dispatchAt + job.deliveryMs;
    const executionDeadlineAt = running && job.executionMs !== null ? running.at + job.executionMs : null;
    const termination = [cancelled && [cancelled.at, 'cancelled'], failed && [failed.at, 'failed'], reply && [reply.at, 'completed']]
      .filter(Boolean).sort((a, b) => a[0] - b[0])[0];
    const delivery = accepted || running || termination ? 'accepted'
      : receipt?.state === 'queued' ? 'queued'
        : deliveryDeadlineAt === null ? 'not_dispatched' : now >= deliveryDeadlineAt ? 'unconfirmed_after_deadline' : 'unconfirmed';
    const execution = termination?.[1] ?? (running ? 'running' : accepted ? 'accepted' : 'unconfirmed');
    return {
      requestId: this.id, delivery, execution, dispatchAt, deliveryDeadlineAt, executionDeadlineAt,
      executionPastDeadline: !termination && executionDeadlineAt !== null && now >= executionDeadlineAt,
      acceptedAt: accepted?.at ?? running?.at ?? null, startedAt: running?.at ?? null,
      nativeTurnId: running?.turnId ?? accepted?.turnId ?? null,
      originalQueueItemId: receipt?.queueItemId ?? null, resumeWarning: receipt?.resumeWarning ?? null,
      cancelRequested: Boolean(cancelRequest), replyAt: reply?.at ?? null,
      continueWorkflow: Boolean(execution === 'completed' && !cancelRequest),
      defaultWaitMs: job.waitMs,
    };
  }

  async wait({ ownerSessionId, waitId, waitMs, signal }) {
    const job = await this.binding();
    if (checkId(ownerSessionId, UUID) !== job.ownerSessionId) throw fault('initiator_only');
    const stop = `stop-${checkId(waitId, WAIT_ID)}`;
    const milliseconds = checkDuration(waitMs ?? job.waitMs, 900000);
    const inbox = path.join(this.root, 'ag-inbox', job.ownerSessionId);
    const receipts = path.join(this.root, 'codex-queue');
    await ensureDirectory(inbox);
    if (job.target === 'codex') await ensureDirectory(receipts);

    return new Promise((resolve, reject) => {
      const watchers = [];
      const deadline = Date.now() + milliseconds;
      let last;
      let finished = false;
      let refreshRequested = false;
      let refreshing = false;
      let fallback;
      const complete = (error, waitState) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearInterval(fallback);
        signal?.removeEventListener('abort', refresh);
        for (const watcher of watchers) watcher.close();
        if (error) reject(error);
        else resolve({ ...last, waitState });
      };
      async function refresh() {
        refreshRequested = true;
        if (refreshing || finished) return;
        refreshing = true;
        try {
          do {
            refreshRequested = false;
            const [state, stopped] = await Promise.all([thisTask.status(), thisTask.event(stop)]);
            last = state;
            if (stopped || signal?.aborted) return complete(null, 'stopped');
            if (state.cancelRequested) return complete(null, 'cancel_requested');
            if (['completed', 'failed', 'cancelled'].includes(state.execution)) return complete(null, 'task_finished');
            if (Date.now() >= deadline) return complete(null, 'timed_out');
          } while (refreshRequested);
        } catch (error) {
          complete(error);
        } finally {
          refreshing = false;
        }
      }
      const thisTask = this;
      const timer = setTimeout(refresh, milliseconds);
      signal?.addEventListener('abort', refresh, { once: true });
      const ensureFallback = () => { fallback ??= setInterval(refresh, 5000); };
      for (const directory of [this.directory, inbox, ...(job.target === 'codex' ? [receipts] : [])]) {
        try {
          const watcher = watch(directory, refresh);
          watcher.on('error', ensureFallback);
          watchers.push(watcher);
        } catch {
          ensureFallback();
        }
      }
      refresh();
    });
  }
}
