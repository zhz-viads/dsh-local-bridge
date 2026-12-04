import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { fault } from './store.mjs';

async function executable(file) {
  try {
    await fs.access(file, constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

export async function resolveCodexExecutable({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.DSH_BRIDGE_CODEX) {
    if (!path.isAbsolute(env.DSH_BRIDGE_CODEX) || !await executable(env.DSH_BRIDGE_CODEX)) {
      throw fault('invalid_codex_executable');
    }
    return env.DSH_BRIDGE_CODEX;
  }
  if (platform === 'darwin') {
    const app = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
    const candidates = [
      ...(env.CODEX_CLI_PATH && path.isAbsolute(env.CODEX_CLI_PATH) ? [env.CODEX_CLI_PATH] : []),
      ...String(env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'codex')),
      app, path.join(home, app.slice(1)),
    ];
    for (const file of candidates) if (await executable(file)) return file;
  }
  if (platform === 'win32') {
    const root = path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
    const candidates = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, 'codex.exe');
      const info = await fs.stat(file).catch(() => null);
      if (info?.isFile()) candidates.push({ file, at: info.mtimeMs });
    }
    candidates.sort((a, b) => b.at - a.at);
    if (candidates.length) return candidates[0].file;
  }
  throw fault('codex_executable_not_found');
}
