import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertInferencePolicy } from './inference-policy.mjs';

export function requestBackendSettings(input = {}) {
  return {
    provider: input.apiProvider || '',
    apiKey: input.apiKey || '',
    baseUrl: input.apiBaseUrl || '',
    ...(input.inferencePolicy ? { inferencePolicy: input.inferencePolicy } : {}),
  };
}

export async function runPrivateResumeModel(agent, { agentId = agent.id, apiConfig = {}, sessionKey, ...options }) {
  assertInferencePolicy(agentId, apiConfig.inferencePolicy);
  options.signal?.throwIfAborted();
  if (sessionKey !== undefined && typeof agent.runUnifiedTurn === 'function' &&
      (agentId === 'api' || typeof agent.runStructuredPrompt !== 'function')) {
    return agent.runUnifiedTurn({ ...options, apiConfig, sessionKey });
  }
  if (agentId === 'api') return agent.runStructuredPrompt({ ...options, apiConfig });
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'paint-it-black-agent-'));
  try {
    const connectionOptions = options.connectionTest ? { connectionTest: true } : { privateResume: true };
    return await agent.runStructuredPrompt({ ...options, ...connectionOptions, cwd });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
