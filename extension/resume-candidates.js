import { companionFetch } from './companion-client.js';
import { t } from './shared/i18n.js';

export async function candidateAction(serverUrl, resumeId, action, fields = {}, signal) {
  const response = await companionFetch(serverUrl, `/api/resumes/${encodeURIComponent(resumeId)}/candidate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...fields }), signal,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Object.assign(new Error(data?.error || t('candidate.updateError')), {
    code: data?.code, status: response.status,
  });
  return data;
}
