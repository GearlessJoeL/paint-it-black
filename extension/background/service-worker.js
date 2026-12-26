import { saveSettings } from '../settings-store.js';
import { companionOrigin } from '../companion-client.js';
import { pendingSelectionKey, removeWindowSession } from '../sidepanel/job-session-store.js';
import { normalizeLanguage, tLang } from '../shared/i18n.js';

const CONTEXT_MENU_ID = 'tailor-resume-for-job';
const NATIVE_LAUNCHER_HOST = 'com.local.resume_tailor.launcher';
const PREVIEW_WINDOW_KEY = 'previewWindowId';
const nativePairings = new Map();

async function configureSidePanelBehavior() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  } catch (err) {
    console.error('Failed to configure sidePanel behavior:', err);
  }
}

async function syncContextMenuTitle(language) {
  let lang = language;
  if (!lang) {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      lang = settings?.language;
    } catch {
      lang = 'en';
    }
  }
  const title = tLang(normalizeLanguage(lang), 'sw.contextMenuTitle');
  try {
    await chrome.contextMenus.update(CONTEXT_MENU_ID, { title });
  } catch {
    try {
      await chrome.contextMenus.removeAll();
      chrome.contextMenus.create({
        id: CONTEXT_MENU_ID,
        title,
        contexts: ['page', 'selection'],
      });
    } catch (err) {
      console.error('Context menu registration failed:', err);
    }
  }
}

// Configure side panel click behavior at startup and on install
configureSidePanelBehavior();
void syncContextMenuTitle();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local' || !changes.settings) return;
  const prev = normalizeLanguage(changes.settings.oldValue?.language);
  const next = normalizeLanguage(changes.settings.newValue?.language);
  if (prev !== next) void syncContextMenuTitle(next);
});

chrome.runtime.onInstalled.addListener(async (details) => {
  await configureSidePanelBehavior();

  if (details.reason === 'install') {
    const existing = await chrome.storage.local.get('settings');
    if (!existing.settings) {
      await saveSettings((current) => current);
    }
    await chrome.tabs.create({ url: chrome.runtime.getURL('setup/setup.html') });
  }

  try {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: tLang(normalizeLanguage(settings?.language), 'sw.contextMenuTitle'),
      contexts: ['page', 'selection'],
    });
  } catch (err) {
    console.error('Context menu registration failed:', err);
  }
});

async function openPanelForCapture(tab, selectionText = '') {
  if (tab?.id == null || tab.windowId == null) return;
  const selection = selectionText.trim().slice(0, 25_000);
  try {
    await Promise.all([
      chrome.sidePanel.open({ windowId: tab.windowId }),
      chrome.storage.session.set({
        [pendingSelectionKey(tab.windowId)]: {
          text: selection,
          url: tab.url || '',
          pageTitle: tab.title || '',
          tabId: tab.id,
          windowId: tab.windowId,
          capturedAt: Date.now(),
        },
      }),
    ]);
    await chrome.runtime.sendMessage({
      type: 'CAPTURE_ACTIVE_JOB',
      tabId: tab.id,
      windowId: tab.windowId,
    }).catch(() => {});
  } catch (err) {
    console.error('Failed to open the job capture panel:', err);
  }
}

chrome.action.onClicked.addListener((tab) => {
  void openPanelForCapture(tab);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;
  void openPanelForCapture(tab, info.selectionText);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-resume-tailor') void openPanelForCapture(tab);
});

chrome.windows.onRemoved.addListener(async (closedWindowId) => {
  try {
    await removeWindowSession(closedWindowId);
    const { [PREVIEW_WINDOW_KEY]: savedId } = await chrome.storage.session.get(PREVIEW_WINDOW_KEY);
    if (savedId === closedWindowId) {
      await chrome.storage.session.remove(PREVIEW_WINDOW_KEY);
    }
  } catch {
    // ignore
  }
});

async function openOrFocusPreviewWindow({ focus = true } = {}) {
  const previewUrl = chrome.runtime.getURL('preview/preview.html');

  try {
    const allWindows = await chrome.windows.getAll({ populate: true });
    for (const win of allWindows) {
      const matchTab = win.tabs?.find((t) => t.url && t.url.startsWith(previewUrl));
      if (matchTab && typeof win.id === 'number') {
        const updateOpts = {};
        if (win.state === 'minimized') updateOpts.state = 'normal';
        if (focus) {
          updateOpts.focused = true;
          updateOpts.drawAttention = true;
        }
        if (Object.keys(updateOpts).length > 0) {
          await chrome.windows.update(win.id, updateOpts);
        }
        await chrome.storage.session.set({ [PREVIEW_WINDOW_KEY]: win.id });
        return { ok: true, windowId: win.id, reused: true };
      }
    }
  } catch {
    // fall through to create
  }

  try {
    const created = await chrome.windows.create({
      url: previewUrl,
      type: 'popup',
      width: 820,
      height: 860,
      focused: Boolean(focus),
    });
    if (created?.id) {
      await chrome.storage.session.set({ [PREVIEW_WINDOW_KEY]: created.id });
    }
    return { ok: true, windowId: created?.id ?? null, reused: false };
  } catch (err) {
    return { ok: false, error: err?.message || 'Could not create preview window' };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'PAIR_COMPANION') {
    if (_sender.id !== chrome.runtime.id || !_sender.url?.startsWith(chrome.runtime.getURL(''))) return;
    let origin;
    try { origin = companionOrigin(message.origin); }
    catch {
      sendResponse({ ok: false, code: 'COMPANION_ORIGIN_MISMATCH' });
      return;
    }
    const key = JSON.stringify([origin, message.protocolVersion]);
    if (!nativePairings.has(key)) {
      const request = chrome.runtime.sendNativeMessage(NATIVE_LAUNCHER_HOST, {
        action: 'pair', origin, protocolVersion: message.protocolVersion,
      }).catch(() => ({ ok: false, code: 'COMPANION_PAIRING_REQUIRED' })).finally(() => nativePairings.delete(key));
      nativePairings.set(key, request);
    }
    (async () => {
      sendResponse(await nativePairings.get(key));
    })();
    return true;
  }

  if (message.type === 'OPEN_PREVIEW_WINDOW') {
    (async () => {
      try {
        const res = await openOrFocusPreviewWindow({ focus: message.focus !== false });
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Could not open preview window' });
      }
    })();
    return true;
  }

  if (message.type === 'ENSURE_SERVER') {
    (async () => {
      try {
        const result = await chrome.runtime.sendNativeMessage(NATIVE_LAUNCHER_HOST, {
          action: 'ensure_server',
        });
        sendResponse({ ok: Boolean(result?.ok), ...result });
      } catch (err) {
        sendResponse({
          ok: false,
          unavailable: true,
          error: err?.message || 'Native launcher host not installed',
        });
      }
    })();
    return true;
  }
});
