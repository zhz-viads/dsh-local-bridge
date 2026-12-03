import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { BridgeStore, ID, assertDirectory, ensureDirectory, fault } from './store.mjs';

const execute = promisify(execFile);
const ownerFilePattern = /^owner-[a-f0-9-]{36}\.json$/i;
let ownStart;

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

/** Saves long-task state without taking over a live publisher or the P0 lock. */
export async function publishRecoverably(directory, id, record) {
  if (typeof id !== 'string' || !ID.test(id)) throw fault('invalid_request_id');
  const store = new BridgeStore(directory);
  await ensureDirectory(store.root);
  const file = path.join(store.root, `${id}.json`);
  const initial = await store.optional(file);
  if (initial) return replay(initial, record);

  const nonce = randomUUID();
  const ownerName = `owner-${nonce}.json`;
  const lease = path.join(store.root, `.${id}.lease`);
  const staging = path.join(store.root, `.${id}-${nonce}.tmp`);
  await fs.mkdir(staging, { mode: 0o700 });
  let acquired = false;
  try {
    const procStart = await (ownStart ??= windowsProcessStart(process.pid));
    await store.write(path.join(staging, ownerName), { pid: process.pid, procStart, expiresAt: Date.now() + 30000 });
    acquired = await claimLease(staging, lease);
    if (!acquired && await reclaimLease(store, lease)) acquired = await claimLease(staging, lease);
    const existing = await store.optional(file);
    if (existing) return replay(existing, record);
    if (!acquired) throw fault('publication_in_progress');
    await store.write(file, { ...record, at: Date.now() });
    return false;
  } finally {
    await releaseLease(acquired ? lease : staging, ownerName);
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
  const currentStart = owner.procStart === null ? null : await windowsProcessStart(owner.pid);
  return currentStart !== null && currentStart !== owner.procStart;
}

async function windowsProcessStart(pid) {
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
