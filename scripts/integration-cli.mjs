import {
  clearIntegrationTokens,
  createIntegrationToken,
  DEFAULT_INTEGRATION_SCOPES,
  INTEGRATION_SCOPES,
  listIntegrationTokens,
  loopbackOrigin,
  pairInstalledCompanion,
  revokeIntegrationToken,
  rotateIntegrationTokens,
} from '../server/companion-auth.mjs';
import { loadConfig, loadIntegrationConfig, saveIntegrationConfig } from '../server/config.mjs';

function parseArgs(argv) {
  const [command = 'status', ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = rest[i + 1];
        i += 1;
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, flags, positionals };
}

function parseScopes(value) {
  if (!value) return [...DEFAULT_INTEGRATION_SCOPES];
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

async function companionRequest(config, pathname, { method = 'GET', body } = {}) {
  const origin = loopbackOrigin(`http://127.0.0.1:${config.port}`);
  const grant = await pairInstalledCompanion({
    dataDir: config.dataDir,
    origin,
    signal: AbortSignal.timeout(5000),
  });
  const response = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${grant.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  if (!response.ok) {
    throw new Error(parsed?.error || `Companion returned HTTP ${response.status}.`);
  }
  return parsed;
}

const { command, flags, positionals } = parseArgs(process.argv.slice(2));
const config = loadConfig();

try {
  if (command === 'init') {
    const scopes = parseScopes(flags.scopes);
    const patch = {
      enabled: true,
      ...(flags.agent ? { defaultAgentId: String(flags.agent) } : {}),
      ...(flags.policy ? { inferencePolicy: String(flags.policy) } : {}),
      ...(flags['allow-auto'] === true ? { allowUnattendedAuto: true } : {}),
      ...(flags['allow-contact'] === true ? { allowContactRead: true } : {}),
    };
    const nextConfig = saveIntegrationConfig(config, patch);
    const created = createIntegrationToken({
      dataDir: config.dataDir,
      label: typeof flags.label === 'string' ? flags.label : 'default',
      scopes,
    });
    process.stdout.write(JSON.stringify({
      ok: true,
      note: 'Save this token now; it will not be displayed again.',
      token: created.token,
      tokenId: created.id,
      label: created.label,
      scopes: created.scopes,
      integration: nextConfig,
    }, null, 2) + '\n');
  } else if (command === 'rotate') {
    const scopes = parseScopes(flags.scopes);
    const rotated = rotateIntegrationTokens({
      dataDir: config.dataDir,
      label: typeof flags.label === 'string' ? flags.label : 'default',
      scopes,
    });
    process.stdout.write(JSON.stringify({
      ok: true,
      note: 'All prior tokens were revoked immediately. Save this new token now.',
      token: rotated.token,
      tokenId: rotated.id,
      label: rotated.label,
      scopes: rotated.scopes,
      revokedCount: rotated.revokedCount,
    }, null, 2) + '\n');
  } else if (command === 'revoke') {
    const id = positionals[0] || flags.id;
    if (!id) throw new Error('Pass a 16-hex token ID to revoke.');
    const revoked = revokeIntegrationToken({ dataDir: config.dataDir, id });
    if (!revoked) throw new Error(`Active token "${id}" was not found.`);
    process.stdout.write(JSON.stringify({ ok: true, revokedId: id }, null, 2) + '\n');
  } else if (command === 'disable') {
    const revokedCount = clearIntegrationTokens({ dataDir: config.dataDir });
    const nextConfig = saveIntegrationConfig(config, { enabled: false });
    process.stdout.write(JSON.stringify({ ok: true, revokedCount, integration: nextConfig }, null, 2) + '\n');
  } else if (command === 'status') {
    const integration = loadIntegrationConfig(config);
    const tokens = listIntegrationTokens({ dataDir: config.dataDir });
    process.stdout.write(JSON.stringify({
      ok: true,
      companionOrigin: `http://${config.host}:${config.port}`,
      availableScopes: INTEGRATION_SCOPES,
      integration,
      tokens,
    }, null, 2) + '\n');
  } else if (command === 'approvals') {
    const sub = positionals[0] || 'list';
    if (sub === 'list') {
      const status = typeof flags.status === 'string' ? flags.status : 'pending';
      const data = await companionRequest(config, `/api/integration/approvals?status=${encodeURIComponent(status)}`);
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else if (sub === 'approve') {
      const approvalId = positionals[1];
      if (!approvalId) throw new Error('Pass an approvalId (apr_...) to approve.');
      const data = await companionRequest(config, `/api/integration/approvals/${encodeURIComponent(approvalId)}/approve`, {
        method: 'POST',
      });
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else if (sub === 'reject') {
      const approvalId = positionals[1];
      if (!approvalId) throw new Error('Pass an approvalId (apr_...) to reject.');
      const data = await companionRequest(config, `/api/integration/approvals/${encodeURIComponent(approvalId)}/reject`, {
        method: 'POST',
        body: { reason: typeof flags.reason === 'string' ? flags.reason : '' },
      });
      process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    } else {
      throw new Error('Usage: integration-cli.mjs approvals [list | approve <approvalId> | reject <approvalId> [--reason ...]]');
    }
  } else {
    throw new Error('Usage: integration-cli.mjs <init|rotate|revoke|disable|status|approvals>');
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
