import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function privateCodexArgs({ binaryPath, env, cwd, signal }) {
  const pluginsDisabled = ['-c', 'features.plugins=false'];
  const { stdout } = await execFileAsync(binaryPath, ['mcp', 'list', '--json', ...pluginsDisabled], {
    env, cwd, signal, timeout: 5000,
  });
  const servers = JSON.parse(stdout);
  if (!Array.isArray(servers) || servers.some((server) => !/^[\w-]+$/.test(server?.name || ''))) {
    throw new Error('Could not isolate the Codex resume request from configured integrations.');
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

export const PRIVATE_ANTIGRAVITY_ARGS = [
  '--sandbox',
  '--settings', JSON.stringify({
    toolPermission: 'strict',
    permissions: {
      deny: ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'mcp']
        .map((action) => `${action}(*)`),
    },
    hooks: {},
  }),
];
