// The on-page download buttons need a content script on every site, which needs the optional
// "<all_urls>" host permission. Registration is dynamic so nothing runs on pages until the
// user turns the feature on (and grants access) from the popup's settings.

export const OVERLAY_ORIGINS = ['<all_urls>'];
const OVERLAY_ID = 'mediamagnet-overlay';

export function hasOverlayPermission(): Promise<boolean> {
  return chrome.permissions.contains({ origins: OVERLAY_ORIGINS });
}

/** Register (or remove) the overlay content script; when enabling, also add it to open tabs. */
export async function setOverlayRegistered(enabled: boolean) {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [OVERLAY_ID] });
  if (enabled && !existing.length) {
    await chrome.scripting.registerContentScripts([
      { id: OVERLAY_ID, js: ['overlay.js'], matches: ['<all_urls>'], allFrames: true, runAt: 'document_idle' },
    ]);
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    await Promise.allSettled(
      tabs.map((tab) => chrome.scripting.executeScript({ target: { tabId: tab.id!, allFrames: true }, files: ['overlay.js'] })),
    );
  } else if (!enabled && existing.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [OVERLAY_ID] });
  }
}
