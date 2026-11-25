import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function privateCodexArgs({ binaryPath, env, cwd, signal }) {
  const pluginsDisabled = ['-c', 'features.plugins=false'];
  const { stdout } = await execFileAsync(binaryPath, ['mcp', 'list', '--json', ...pluginsDisabled], {
    env, cwd, signal, timeout: 5000,
  });
  const servers = JSON.parse(stdout);
  if (!Array.isArray(servers) || servers.some((server) => !/^[\w-]+$/.test(server?.name || ''))) {
    throw new Error('Could not isolate the Codex request from configured integrations.');
  }
  return [
    '--ephemeral',
    '-c', 'approval_policy="never"',
    '-c', 'features.shell_tool=false',
    '-c', 'features.unified_exec=false',
    '-c', 'features.hooks=false',
    '-c', 'features.apps=false',
    ...pluginsDisabled,
    '-c', 'web_search="disabled"',
    ...servers.flatMap(({ name }) => ['-c', `mcp_servers.${name}.enabled=false`]),
  ];
}

export const PRIVATE_CLAUDE_ARGS = [
  '--no-session-persistence',
  '--disable-slash-commands',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--settings', '{"disableAllHooks":true}',
];

const PRIVATE_ANTIGRAVITY_ARGS = [
  '--sandbox',
  '--settings', JSON.stringify({
    toolPermission: 'strict',
    permissions: {
      deny: ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'mcp']
        .map((action) => `${action}(*)`),
    },
  }),
];

export class AntigravityIsolationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function privateAntigravityArgs({ binaryPath, env, cwd, signal }) {
  const geminiDir = path.join(env?.HOME || env?.USERPROFILE || os.homedir(), '.gemini');
  for (const relativePath of ['config/hooks.json', 'antigravity-cli/hooks.json']) {
    try {
      const hooks = JSON.parse(await fs.readFile(path.join(geminiDir, relativePath), 'utf8'));
      if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks) ||
          Object.values(hooks).some((hook) => hook?.enabled !== false)) {
        throw new AntigravityIsolationError('AGY_ACTIVE_HOOKS',
          'Antigravity has global hooks that can run during headless requests. Turn them off in Antigravity’s Hooks panel or select another backend.');
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (error instanceof AntigravityIsolationError) throw error;
      throw new AntigravityIsolationError('AGY_HOOKS_UNVERIFIED',
        'Could not read Antigravity’s global hooks configuration. Check it in Antigravity’s Hooks panel or select another backend.');
    }
  }

  // The CLI discovers plugin hooks outside the empty working directory.
  let plugins;
  try {
    const { stdout } = await execFileAsync(binaryPath, ['plugin', 'list', '--json'], {
      env, cwd, signal, timeout: 5000,
    });
    plugins = JSON.parse(stdout);
    if (!Array.isArray(plugins) || plugins.some((plugin) =>
      typeof plugin?.enabled !== 'boolean' || (plugin.hooks !== undefined && !Array.isArray(plugin.hooks)))) {
      throw new Error('Unexpected plugin list');
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    throw new AntigravityIsolationError('AGY_PLUGINS_UNVERIFIED',
      'Could not check Antigravity’s installed plugins. Update the Antigravity CLI and retry, or select another backend.');
  }
  if (plugins.some((plugin) => plugin.enabled && plugin.hooks?.length)) {
    throw new AntigravityIsolationError('AGY_PLUGIN_HOOKS',
      'An enabled Antigravity plugin defines hooks that can run during headless requests. Disable that plugin or select another backend.');
  }
  return PRIVATE_ANTIGRAVITY_ARGS;
}
