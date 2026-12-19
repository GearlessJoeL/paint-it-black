import { createManualPairingCode, loopbackOrigin, pairInstalledCompanion } from '../server/companion-auth.mjs';
import { loadConfig } from '../server/config.mjs';

const [mode, requested] = process.argv.slice(2);
const config = loadConfig();
const origin = loopbackOrigin(requested || `http://127.0.0.1:${config.port}`);

try {
  if (!origin || Number(new URL(origin).port || 80) !== config.port) {
    throw new Error('Use the HTTP loopback address and port of this companion. Set PORT for a custom installation.');
  }
  if (mode === 'code') {
    const code = createManualPairingCode({ dataDir: config.dataDir, origin });
    process.stdout.write(`Companion: ${origin}\nPairing code (expires in 5 minutes): ${code}\n`);
  } else {
    if (mode !== 'native' && mode !== 'health') throw new Error('Choose code or health.');
    const grant = await pairInstalledCompanion({ dataDir: config.dataDir, origin, signal: AbortSignal.timeout(5000) });
    if (mode === 'native') process.stdout.write(JSON.stringify(grant));
    else {
      const response = await fetch(`${origin}/api/health`, {
        headers: { Authorization: `Bearer ${grant.token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Companion health check returned HTTP ${response.status}.`);
      const health = await response.json();
      process.stdout.write(JSON.stringify(health));
    }
  }
} catch (error) {
  if (mode === 'native') {
    process.stdout.write(JSON.stringify({ ok: false, code: error.code || 'COMPANION_UNAVAILABLE', error: error.message }));
  } else {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
