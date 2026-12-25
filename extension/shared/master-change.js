import { companionFetch } from '../companion-client.js';
import { formatDateLocale, t } from './i18n.js';

export const MASTER_CHANGED_KEY = 'resumeMasterChanged';

export function masterContext(items, resumeId) {
  const masters = items.filter((item) => item.kind === 'master');
  const active = masters.find((item) => item.active);
  const selected = resumeId && items.find((item) => item.id === resumeId);
  const boundId = selected?.kind === 'master' ? selected.id : selected?.masterId;
  const previous = masters.find((item) => !item.active && (resumeId ? item.id === boundId : item.previous));
  return { active, previous, selected };
}

export async function readMasterContext(serverUrl, resumeId) {
  const response = await companionFetch(serverUrl, '/api/resumes', { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(t('masterChange.checkError'));
  return masterContext((await response.json()).items, resumeId);
}

export function masterLabel(master) {
  const name = master.name || master.filename;
  const date = Date.parse(master.importedAt || master.updatedAt);
  if (!Number.isFinite(date)) return name;
  return name + ' · ' + new Date(date).toLocaleString(formatDateLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

export async function deletePreviousMaster(serverUrl, { active, previous }) {
  if (!previous?.canQuickDelete || previous.active || !active?.active || previous.id === active.id) {
    throw new Error(t('masterChange.mustStay'));
  }
  const response = await companionFetch(serverUrl, `/api/resumes/${encodeURIComponent(previous.id)}/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previousMasterOf: active.id }), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || t('masterChange.deleteError'));
  }
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Setup has already activated the import. A job can independently keep its old
// draft or start with the new master. Neither choice deletes any saved work.
export function showMasterChange(serverUrl, context, { job, signal } = {}) {
  if (signal?.aborted) return Promise.resolve('stale');
  const { active, previous } = context;
  const dialog = element('dialog', '', 'master-change');
  dialog.setAttribute('aria-labelledby', 'master-change-title');
  dialog.setAttribute('aria-describedby', 'master-change-description');
  const title = element('h2', job ? t('masterChange.titleJob') : t('masterChange.titleUpdated'));
  title.id = 'master-change-title';
  const description = element('p', job
    ? t('masterChange.descJob', { job })
    : t('masterChange.descUpdated'));
  description.id = 'master-change-description';
  const comparison = element('dl');
  for (const [label, master] of [[t('masterChange.updatedLabel'), active], [t('masterChange.previousLabel'), previous]]) {
    comparison.append(element('dt', label), element('dd', masterLabel(master)));
  }
  const keep = element('button', job ? t('masterChange.keepCurrentDraft') : t('masterChange.keepPreviousMaster'), 'master-secondary');
  const primary = element('button', job ? t('masterChange.useUpdatedMaster') : t('common.done'), 'master-primary');
  const actions = element('div', '', 'master-actions');
  const note = element('p', '', 'master-note');
  const status = element('p', '', 'master-error');
  status.setAttribute('role', 'alert');
  dialog.append(title, description, comparison, note, status, actions);
  primary.onclick = () => dialog.close(job ? 'switch' : 'keep');
  keep.onclick = () => dialog.close('keep');
  if (job) actions.append(primary, keep);
  else actions.append(previous.canQuickDelete ? keep : primary);
  let deleting = false;
  if (previous.canQuickDelete) {
    note.textContent = t('masterChange.noDraftsPrompt');
    const remove = element('button', t('masterChange.deletePrevious'), 'master-danger');
    actions.append(remove);
    remove.onclick = () => {
      const cancel = element('button', t('common.cancel'), 'master-secondary');
      const confirm = element('button', t('masterChange.deletePermanently'), 'master-danger');
      const original = [...actions.children];
      const question = note.textContent;
      note.textContent = t('masterChange.deleteConfirmNote');
      actions.replaceChildren(cancel, confirm);
      cancel.focus();
      cancel.onclick = () => {
        actions.replaceChildren(...original);
        note.textContent = question;
        status.textContent = '';
        remove.focus();
      };
      confirm.onclick = async () => {
        deleting = cancel.disabled = confirm.disabled = true;
        try {
          await deletePreviousMaster(serverUrl, context);
          dialog.close('deleted');
        } catch (error) {
          status.textContent = error.message;
        } finally {
          deleting = cancel.disabled = confirm.disabled = false;
        }
      };
    };
  } else if (previous.draftCount) {
    note.textContent = t('masterChange.keptForDrafts', {
      count: previous.draftCount,
      unit: previous.draftCount === 1 ? t('masterChange.draftUnitOne') : t('masterChange.draftUnitMany'),
    });
  } else {
    note.textContent = t('masterChange.staysInFolder');
  }
  dialog.addEventListener('cancel', (event) => { if (deleting) event.preventDefault(); });
  return new Promise((resolve) => {
    const dismiss = () => dialog.close('stale');
    dialog.addEventListener('close', () => {
      signal?.removeEventListener('abort', dismiss);
      dialog.remove();
      resolve(dialog.returnValue || 'cancel');
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    signal?.addEventListener('abort', dismiss, { once: true });
  });
}
