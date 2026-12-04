import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { BridgeStore, ID, assertDirectory, ensureDirectory, fault } from './store.mjs';

const execute = promisify(execFile);
const ownerFilePattern = /^owner-[a-f0-9-]{36}\.json$/i;
let ownStart;

export function publishBridgeRecord(directory, id, record) {
  return (process.platform === 'darwin' ? publishRecoverably : publishOnce)(directory, id, record);
}

export async function publishOnce(directory, id, record) {
  if (typeof id !== 'string' || !ID.test(id)) throw fault('invalid_request_id');
  const store = new BridgeStore(directory);
  await ensureDirectory(store.root);
  const destination = path.join(store.root, `${id}.json`);
  const claim = path.join(store.root, `.${id}.lock`);
  const existing = await store.optional(destination);
  if (existing) return replay(existing, record);

  try {
    await fs.mkdir(claim, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const published = await store.optional(destination);
    if (published) return replay(published, record);
    throw fault('publication_in_progress');
  }
  try {
    const published = await store.optional(destination);
    if (published) return replay(published, record);
    await store.write(destination, { ...record, at: Date.now() });
    return false;
  } finally {
    await fs.rmdir(claim);
  }
}

function replay(published, record) {
  const { at, ...existing } = published;
  if (!Number.isSafeInteger(at) || !isDeepStrictEqual(existing, record)) throw fault('request_id_conflict');
  return true;
}

/** Saves state without taking over a live publisher or the P0 lock. */
export async function publishRecoverably(directory, id, record) {
  if (typeof id !== 'string' || !ID.test(id)) throw fault('invalid_request_id');
  const store = new BridgeStore(directory);
  await ensureDirectory(store.root);
  const file = path.join(store.root, `${id}.json`);
  const initial = await store.optional(file);
  if (initial) return replay(initial, record);
  return withLease(store, id, async acquired => {
    const existing = await store.optional(file);
    if (existing) return replay(existing, record);
    if (!acquired) throw fault('publication_in_progress');
    await store.write(file, { ...record, at: Date.now() });
    return false;
  });
}

async function withLease(store, id, action) {
  const nonce = randomUUID();
  const ownerName = `owner-${nonce}.json`;
  const lease = path.join(store.root, `.${id}.lease`);
  const staging = path.join(store.root, `.${id}-${nonce}.tmp`);
  await fs.mkdir(staging, { mode: 0o700 });
  let acquired = false;
  try {
    const procStart = await (ownStart ??= processStart(process.pid));
    await store.write(path.join(staging, ownerName), { pid: process.pid, procStart, expiresAt: Date.now() + 30000 });
    acquired = await claimLease(staging, lease);
    if (!acquired && await reclaimLease(store, lease)) acquired = await claimLease(staging, lease);
    return await action(acquired);
  } finally {
    await releaseLease(acquired ? lease : staging, ownerName);
  }
}

export async function withBridgeLease(directory, id, action) {
  if (typeof id !== 'string' || !ID.test(id)) throw fault('invalid_request_id');
  const store = new BridgeStore(directory);
  await ensureDirectory(store.root);
  return withLease(store, id, async acquired => {
    if (!acquired) throw fault('publication_in_progress');
    return action();
  });
}

export async function dispatchBridgeRecord(directory, id, record, publicRecord, dispatch) {
  if (typeof id !== 'string' || !ID.test(id)) throw fault('invalid_request_id');
  const store = new BridgeStore(directory);
  const file = path.join(store.root, `${id}.json`);
  const receipt = path.join(store.root, `${id}.receipt.json`);
  let ownsLease = false;
  try {
    return await withBridgeLease(path.join(store.root, '.dispatch'), id, async () => {
      ownsLease = true;
      const duplicate = await publishRecoverably(store.root, id, record);
      if (duplicate) {
        const saved = await store.optional(receipt);
        if (saved?.state !== 'not_submitted') {
          return { ...(saved ?? { ...publicRecord, state: 'dispatch_unconfirmed' }), duplicate: true };
        }
        // Consume the safe-retry receipt before attempting another native call.
        await store.write(receipt, { ...publicRecord, state: 'dispatch_unconfirmed' });
      }
      const result = { ...publicRecord, ...await dispatch() };
      await store.write(receipt, result);
      return { ...result, duplicate: false };
    });
  } catch (error) {
    if (ownsLease || error.code !== 'publication_in_progress') throw error;
    const published = await store.optional(file);
    if (published) replay(published, record);
    return { ...publicRecord, state: 'dispatch_in_progress', duplicate: true };
  }
}

async function claimLease(staging, lease) {
  try {
    await fs.rename(staging, lease);
    return true;
  } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    try {
      await assertDirectory(lease);
    } catch (issue) {
      if (issue.code !== 'ENOENT') throw issue;
    }
    return false;
  }
}

async function reclaimLease(store, lease) {
  let entries;
  try {
    await assertDirectory(lease);
    entries = await fs.readdir(lease);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return true;
  }
  if (entries.length === 0) return removeEmptyLease(lease);
  if (entries.length !== 1 || !ownerFilePattern.test(entries[0])) throw fault('invalid_lease');
  const file = path.join(lease, entries[0]);
  const owner = await store.optional(file);
  if (!owner) return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !Number.isSafeInteger(owner.expiresAt)
    || !(owner.procStart === null || (typeof owner.procStart === 'string' && /^\d+$/.test(owner.procStart)))) throw fault('invalid_lease');
  if (Date.now() < owner.expiresAt || !await ownerExited(owner)) return false;
  try {
    await fs.unlink(file);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return removeEmptyLease(lease);
}

async function releaseLease(lease, ownerName) {
  await fs.unlink(path.join(lease, ownerName)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  await removeEmptyLease(lease);
}

async function removeEmptyLease(lease) {
  try {
    await fs.rmdir(lease);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) return false;
    throw error;
  }
}

async function ownerExited(owner) {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  const currentStart = owner.procStart === null ? null : await processStart(owner.pid);
  return currentStart !== null && currentStart !== owner.procStart;
}

async function processStart(pid) {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execute('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 2000,
      });
      const start = Date.parse(`${stdout.trim()} UTC`);
      return Number.isFinite(start) ? String(start) : null;
    } catch {
      return null;
    }
  }
  if (process.platform !== 'win32') return null;
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await execute(executable, [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
    ], { windowsHide: true, timeout: 2000 });
    const start = stdout.trim();
    return /^\d+$/.test(start) ? start : null;
  } catch {
    return null;
  }
}
