const LOCAL_ONLY = 'local-only';
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);
const CLOUD_MODEL = /(?:^|[:/.-])cloud(?:$|[:/.-])/i;

export function assertInferencePolicy(agentId, policy) {
  if (policy === undefined || policy === '' || policy === 'selected') return;
  if (policy === LOCAL_ONLY && agentId === 'api') return;
  throw unavailable();
}

function unavailable() {
  return Object.assign(new Error('Local-only requires a verified Ollama server on this device with cloud features disabled. Reconnect or explicitly choose another backend.'), {
    code: 'LOCAL_INFERENCE_UNVERIFIED',
  });
}

export function configuredOllamaOrigin(env) {
  try {
    const url = new URL(env.PAINT_IT_BLACK_OLLAMA_ORIGIN || '');
    if (url.protocol === 'http:' && LOOPBACK.has(url.hostname) && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* An operator must opt in to a literal loopback endpoint. */ }
  return '';
}

async function readJson(origin, resource, { signal, body } = {}) {
  const timeout = AbortSignal.timeout(3000);
  const reply = await fetch(origin + resource, {
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    throw unavailable();
  }
  return reply.json();
}

export async function checkOllamaCloudDisabled(origin, signal) {
  try {
    const status = await readJson(origin, '/api/status', { signal });
    return status?.cloud?.disabled === true && ['env', 'config', 'both'].includes(status.cloud.source);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function installedLocalModels(inventory) {
  if (!Array.isArray(inventory?.models)) throw unavailable();
  return inventory.models.filter(({ name, digest, size, remote_model, remote_host } = {}) =>
    typeof name === 'string' && !CLOUD_MODEL.test(name) && typeof digest === 'string' && digest.length >= 32 &&
    Number.isFinite(size) && size > 0 && !remote_model && !remote_host);
}

export async function listVerifiedOllamaModels(origin, signal) {
  if (!origin || !await checkOllamaCloudDisabled(origin, signal)) throw unavailable();
  try {
    return installedLocalModels(await readJson(origin, '/api/tags', { signal }));
  } catch {
    signal?.throwIfAborted();
    throw unavailable();
  }
}

export async function verifyOllamaModel(origin, model, signal) {
  const models = await listVerifiedOllamaModels(origin, signal);
  const installed = models.find(({ name }) => name === model || name === `${model}:latest`) ||
    (!model && models.length === 1 ? models[0] : null);
  if (!installed) {
    throw new Error('Choose a model already installed in the verified local Ollama server.');
  }
  try {
    const details = await readJson(origin, '/api/show', { body: { model: installed.name }, signal });
    if (!details?.details?.family || details.remote_host || details.remote_model) throw unavailable();
    return installed.name;
  } catch {
    signal?.throwIfAborted();
    throw unavailable();
  }
}

export async function findWarmOllamaModel(origin, signal) {
  const models = await listVerifiedOllamaModels(origin, signal);
  const active = await readJson(origin, '/api/ps', { signal });
  if (!Array.isArray(active?.models)) return '';
  const candidate = models.find(({ name, digest }) => active.models.some((entry) =>
    (entry?.name === name || entry?.model === name) && entry.digest === digest && !entry.remote_host && !entry.remote_model));
  return candidate ? verifyOllamaModel(origin, candidate.name, signal) : '';
}
