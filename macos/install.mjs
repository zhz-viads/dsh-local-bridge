import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { BridgeStore, bridgeRoot, ensureDirectory } from '../store.mjs';
import { resolveCodexExecutable } from '../codex-executable.mjs';
import { requestNativeAntigravity } from '../ag/ag-native.mjs';

const id = 'dsh-local-bridge-macos';
const sidecarScript = fileURLToPath(new URL('../ag/ag-native.mjs', import.meta.url));
const mcpScript = fileURLToPath(new URL('../ag/ag-mcp.mjs', import.meta.url));
const configRoot = path.join(homedir(), '.gemini', 'config');
const sidecarDirectory = path.join(configRoot, 'sidecars', id);
const sidecarFile = path.join(sidecarDirectory, 'sidecar.json');
const appConfig = path.join(configRoot, 'config.json');
const mcpConfig = path.join(configRoot, 'mcp_config.json');
const execute = promisify(execFile);
const bridgeEnv = process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {};
const sidecar = {
  display_name: 'DSH Local Bridge (macOS)',
  description: 'Deliver local bridge notices to existing Antigravity conversations.',
  command: process.execPath,
  args: [sidecarScript],
  restart_policy: 'on-failure',
  agent_permissions: {
    access_grants: [`mcp(${id}/bridge_inbox)`, `mcp(${id}/bridge_send)`],
  },
  ...(process.env.DSH_HOME ? { env: bridgeEnv } : {}),
};

async function checkCodex() {
  const codex = await resolveCodexExecutable();
  const help = await execute(codex, ['queue', '--help'], { timeout: 5000 }).catch(() => null);
  if (!help?.stdout.includes('--thread') || !help.stdout.includes('--message')) {
    throw new Error('The selected Codex executable does not support queue --thread --message');
  }
  return codex;
}

async function main(action) {
  if (process.platform !== 'darwin') throw new Error('macOS only');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22 or newer is required');
  if (action === '--check') {
    const codex = await checkCodex();
    const native = await requestNativeAntigravity({ op: 'status' }).catch(error => ({ state: error.code ?? 'unavailable' }));
    console.log(JSON.stringify({ codex, node: process.execPath, bridgeRoot: bridgeRoot(), antigravity: native }, null, 2));
    return;
  }
  if (![undefined, '--uninstall'].includes(action)) throw new Error('Use install.mjs, --check, or --uninstall');
  const store = new BridgeStore(configRoot);
  const config = await store.optional(appConfig) ?? {};
  const configured = await store.optional(mcpConfig) ?? {};
  const existing = await store.optional(sidecarFile);
  if (config.sidecars?.[id] && !existing) throw new Error('The sidecar name is already registered elsewhere');
  if (existing && existing.args?.[0] !== sidecarScript) throw new Error('The sidecar name belongs to a different checkout');
  if (configured.mcpServers?.[id] && configured.mcpServers[id].args?.[0] !== mcpScript) {
    throw new Error('The MCP server name belongs to a different checkout');
  }
  if (action === '--uninstall') {
    if (config.sidecars?.[id]) { delete config.sidecars[id]; await store.write(appConfig, config); }
    if (configured.mcpServers?.[id]) { delete configured.mcpServers[id]; await store.write(mcpConfig, configured); }
    if (existing) await fs.unlink(sidecarFile);
    console.log('Removed the macOS bridge registrations. Stored messages remain available.');
    return;
  }
  const codex = await checkCodex();
  const mcp = {
    command: process.execPath,
    args: [mcpScript],
    env: { ...bridgeEnv, DSH_BRIDGE_MACOS_ONLY: '1', DSH_BRIDGE_CODEX: codex },
  };
  await ensureDirectory(sidecarDirectory);
  if (!isDeepStrictEqual(existing, sidecar)) await store.write(sidecarFile, sidecar);
  if (!isDeepStrictEqual(configured.mcpServers?.[id], mcp)) {
    (configured.mcpServers ??= {})[id] = mcp;
    await store.write(mcpConfig, configured);
  }
  if (config.sidecars?.[id]?.enabled !== true) {
    (config.sidecars ??= {})[id] = { enabled: true };
    await store.write(appConfig, config);
  }
  console.log('Installed the Antigravity sidecar and MCP configuration. Run install.mjs --check for readiness.');
}

main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
