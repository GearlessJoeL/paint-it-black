import { t, translateEffortLabel } from '../shared/i18n.js';

export function getSavedApiModel(settings) {
  return String(settings.customModel || '').trim() ||
    (settings.agentId === 'api' ? String(settings.model || '').trim() : '');
}

export function getCliEffortOptions(agent, modelId, preferredEffort = '') {
  const models = agent?.models || [];
  const model = modelId && modelId !== 'cli-default'
    ? models.find((entry) => entry.id === modelId)
    : models.find((entry) => entry.isDefault) || models.find((entry) => entry.id === 'default');
  const efforts = [...new Set(Array.isArray(model?.efforts) ? model.efforts : [])]
    .filter((effort) => typeof effort === 'string' && effort);
  return {
    options: [
      { value: '', label: t('effort.autoCliDefault') },
      ...efforts.map((value) => ({ value, label: translateEffortLabel(value) })),
    ],
    value: efforts.includes(preferredEffort) ? preferredEffort : '',
    disabled: efforts.length === 0,
  };
}

export function getCliModelHint(agent) {
  const name = agent?.id === 'claude' ? 'Claude Code' : 'Codex';
  if (agent?.modelsSource === 'live') {
    return t('modelOptions.loadedLive', { name });
  }
  const detail = String(agent?.modelDiscoveryError || '').slice(0, 240);
  if (agent?.modelsSource === 'cached') {
    return t('modelOptions.cached', { name, detail: detail || t('modelOptions.reconnectRefresh') });
  }
  return t('modelOptions.unavailable', { name, detail: detail || t('modelOptions.reconnectRetry') });
}
