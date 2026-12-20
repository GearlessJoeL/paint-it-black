import { companionFetch } from '../companion-client.js';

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
  if (!response.ok) throw new Error('Could not check the current master. Reconnect and try again.');
  return masterContext((await response.json()).items, resumeId);
}

export function masterLabel(master) {
  const name = master.name || master.filename;
  const date = Date.parse(master.importedAt || master.updatedAt);
  if (!Number.isFinite(date)) return name;
  return name + ' · ' + new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export async function deletePreviousMaster(serverUrl, { active, previous }) {
  if (!previous?.canQuickDelete || previous.active || !active?.active || previous.id === active.id) {
    throw new Error('This master must stay available for your saved work.');
  }
  const response = await companionFetch(serverUrl, `/api/resumes/${encodeURIComponent(previous.id)}/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previousMasterOf: active.id }), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || 'Could not delete the previous master. Refresh and try again.');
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
  const title = element('h2', job ? 'Use the updated master?' : 'Master resume updated');
  title.id = 'master-change-title';
  const description = element('p', job
    ? `${job} still uses the previous master. Switch to start a separate resume for this job. Your earlier draft and any pending preview stay in Resumes.`
    : 'New jobs will use this import. You can switch existing drafts from the side panel.');
  description.id = 'master-change-description';
  const comparison = element('dl');
  for (const [label, master] of [['Updated', active], ['Previous', previous]]) {
    comparison.append(element('dt', label), element('dd', masterLabel(master)));
  }
  const keep = element('button', job ? 'Keep current draft' : 'Keep previous master', 'master-secondary');
  const primary = element('button', job ? 'Use updated master' : 'Done', 'master-primary');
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
    note.textContent = 'No saved drafts use the previous master. Delete its imported copy?';
    const remove = element('button', 'Delete previous master', 'master-danger');
    actions.append(remove);
    remove.onclick = () => {
      const cancel = element('button', 'Cancel', 'master-secondary');
      const confirm = element('button', 'Delete permanently', 'master-danger');
      const original = [...actions.children];
      const question = note.textContent;
      note.textContent = 'This permanently deletes the previous import and its local PDF. Your original upload and the updated master stay intact.';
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
    note.textContent = `The previous master is kept for ${previous.draftCount} saved draft${previous.draftCount === 1 ? '' : 's'}.`;
  } else {
    note.textContent = 'The previous master stays in its original folder.';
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
