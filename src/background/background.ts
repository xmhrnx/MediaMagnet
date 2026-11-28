import type { DownloadRequest, DownloadResponse } from '../shared/types';

const CONCURRENCY = 4;
const ACTIVE_KEY = 'activeDownloadIds';

/** URL → sub-folder for downloads started by MediaMagnet, consumed in onDeterminingFilename. */
const pendingFolders = new Map<string, string>();

// Let Chrome work out the real file name (including the extension from the MIME type),
// then just prefix it with our folder. Downloads we didn't start are left untouched.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const key = pendingFolders.has(item.url) ? item.url : item.finalUrl;
  const folder = pendingFolders.get(key);
  if (!folder) return;
  pendingFolders.delete(key);
  suggest({ filename: `${folder}/${item.filename}`, conflictAction: 'uniquify' });
});

/* ───────────── Chrome's download bubble ─────────────
 * The bubble pops open over the extension popup on every download, and dismissing it
 * closes the popup too. While MediaMagnet's own downloads run we hide Chrome's download
 * UI (the popup shows progress instead) and restore it as soon as they're finished.
 * The IDs live in storage.session so a restarted service worker can still restore it.
 */

/** Batches currently being started; the UI must stay hidden until their IDs are recorded. */
let starting = 0;
let queue: Promise<unknown> = Promise.resolve();

/** Run storage read-modify-write steps one at a time. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

/** Last state we applied; null after a worker restart so the first call always goes through. */
let bubbleHidden: boolean | null = null;

async function setBubbleHidden(hidden: boolean) {
  if (bubbleHidden === hidden) return;
  bubbleHidden = hidden;
  try {
    await chrome.downloads.setUiOptions({ enabled: !hidden });
  } catch (error) {
    // Another extension may be holding the UI hidden; nothing to do.
    console.debug('[MediaMagnet] setUiOptions', error);
  }
}

async function shouldHideBubble(): Promise<boolean> {
  const { hideBubble } = await chrome.storage.local.get({ hideBubble: true });
  return hideBubble !== false;
}

function trackActive(ids: number[]) {
  return serial(async () => {
    const stored = (await chrome.storage.session.get({ [ACTIVE_KEY]: [] }))[ACTIVE_KEY] as number[];
    await chrome.storage.session.set({ [ACTIVE_KEY]: [...new Set([...stored, ...ids])] });
  });
}

/** Drop finished downloads from the active list; bring the bubble back once none are left. */
function reconcile() {
  return serial(async () => {
    const stored = (await chrome.storage.session.get({ [ACTIVE_KEY]: [] }))[ACTIVE_KEY] as number[];
    const still: number[] = [];
    for (const id of stored) {
      const [item] = await chrome.downloads.search({ id });
      if (item?.state === 'in_progress') still.push(id);
    }
    await chrome.storage.session.set({ [ACTIVE_KEY]: still });
    if (!still.length && !starting) await setBubbleHidden(false);
  });
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state && delta.state.current !== 'in_progress') void reconcile();
});

// A fresh service worker (or browser start) must never leave the bubble switched off.
void reconcile();

/* ───────────── downloading ───────────── */

chrome.runtime.onMessage.addListener((message: DownloadRequest, _sender, sendResponse) => {
  if (message?.type !== 'mm:download') return;
  void downloadAll(message).then(sendResponse);
  return true; // keep the channel open for the async response
});

async function downloadAll({ urls, folder }: DownloadRequest): Promise<DownloadResponse> {
  const queue = [...new Set(urls)];
  const result: DownloadResponse = { ok: 0, failed: 0, started: [] };

  starting++;
  try {
    if (await shouldHideBubble()) await setBubbleHidden(true);

    const worker = async () => {
      for (let url = queue.shift(); url; url = queue.shift()) {
        if (folder) pendingFolders.set(url, folder);
        try {
          const id = await chrome.downloads.download({ url, conflictAction: 'uniquify' });
          result.started.push({ url, id });
          result.ok++;
        } catch (error) {
          pendingFolders.delete(url);
          result.failed++;
          console.warn('[MediaMagnet] download failed', url, error);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
    await trackActive(result.started.map((s) => s.id));
  } finally {
    starting--;
    void reconcile();
  }
  return result;
}
