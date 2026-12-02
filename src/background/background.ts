import { hasOverlayPermission, OVERLAY_ORIGINS, setOverlayRegistered } from '../shared/overlay-registration';
import type { DownloadEvent, DownloadRequest, DownloadResponse } from '../shared/types';

const CONCURRENCY = 4;
const ACTIVE_KEY = 'activeDownloadIds';
const CHAINS_KEY = 'downloadChains';

/** What's left to try for a download, if the current URL fails. Mirrored to storage.session. */
interface ChainRecord {
  key: string;
  rest: string[];
  folder: string | null;
  /** Tab that asked (the on-page button), to report back to. */
  tabId?: number;
  /** Kind expected from the item, to spot HTML error pages served with a 200. */
  media: boolean;
}

/** URL → sub-folder for downloads started by MediaMagnet, consumed in onDeterminingFilename. */
const pendingFolders = new Map<string, string>();
/** In-memory copy of chain records (storage.session is the durable copy). */
const chains = new Map<number, ChainRecord>();
/** Downloads we cancelled ourselves because the server sent a web page instead of media. */
const rejected = new Set<number>();

let queue: Promise<unknown> = Promise.resolve();
/** Run storage read-modify-write steps one at a time. */
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

async function loadChains(): Promise<Record<string, ChainRecord>> {
  return ((await chrome.storage.session.get({ [CHAINS_KEY]: {} }))[CHAINS_KEY] ?? {}) as Record<string, ChainRecord>;
}

async function saveChain(id: number, record: ChainRecord | null) {
  const stored = await loadChains();
  if (record) stored[id] = record;
  else delete stored[id];
  await chrome.storage.session.set({ [CHAINS_KEY]: stored });
}

async function chainFor(id: number): Promise<ChainRecord | undefined> {
  return chains.get(id) ?? (await loadChains())[id];
}

// Let Chrome work out the real file name (including the extension from the MIME type),
// then just prefix it with our folder. Downloads we didn't start are left untouched.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const record = chains.get(item.id);
  if (record?.media && record.rest.length && /^text\/html/i.test(item.mime)) {
    // A guessed "original" URL that answered with a web page: drop it and try the next one.
    rejected.add(item.id);
    suggest();
    void chrome.downloads.cancel(item.id);
    return;
  }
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

async function addActive(ids: number[]) {
  const stored = (await chrome.storage.session.get({ [ACTIVE_KEY]: [] }))[ACTIVE_KEY] as number[];
  await chrome.storage.session.set({ [ACTIVE_KEY]: [...new Set([...stored, ...ids])] });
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

/* ───────────── progress events ───────────── */

function broadcast(event: DownloadEvent, tabId?: number) {
  chrome.runtime.sendMessage(event).catch(() => undefined); // popup, if open
  if (tabId !== undefined) chrome.tabs.sendMessage(tabId, event).catch(() => undefined); // on-page button
}

/** A download stopped: try the next URL in its chain, or report the outcome. */
function settle(id: number, state: 'complete' | 'interrupted', error?: string) {
  return serial(async () => {
    const record = await chainFor(id);
    if (!record) return;
    chains.delete(id);
    await saveChain(id, null);

    if (state === 'complete') return broadcast({ type: 'mm:download-event', key: record.key, id, state: 'complete' }, record.tabId);

    // Server said no (404, 403…) or sent a web page: the URL was a guess or has gone stale.
    const retryable = rejected.delete(id) || /^SERVER_|^NETWORK_INVALID_REQUEST/.test(error ?? '');
    let [next, ...rest] = retryable ? record.rest : [];
    while (next) {
      try {
        if (record.folder) pendingFolders.set(next, record.folder);
        const nextId = await chrome.downloads.download({ url: next, conflictAction: 'uniquify' });
        const nextRecord = { ...record, rest };
        chains.set(nextId, nextRecord);
        await saveChain(nextId, nextRecord);
        await addActive([nextId]);
        void chrome.downloads.erase({ id }); // keep the failed guess out of the downloads list
        return broadcast({ type: 'mm:download-event', key: record.key, id, state: 'retrying', nextId }, record.tabId);
      } catch {
        pendingFolders.delete(next);
        [next, ...rest] = rest;
      }
    }
    broadcast({ type: 'mm:download-event', key: record.key, id, state: 'failed' }, record.tabId);
  });
}

chrome.downloads.onChanged.addListener((delta) => {
  const next = delta.state?.current;
  if (next === 'complete' || next === 'interrupted') {
    void settle(delta.id, next, delta.error?.current).then(() => reconcile());
  }
});

// A fresh service worker (or browser start) must never leave the bubble switched off.
void reconcile();

/* ───────────── downloading ───────────── */

chrome.runtime.onMessage.addListener((message: DownloadRequest | { type: 'mm:sync-overlay' }, sender, sendResponse) => {
  if (message?.type === 'mm:sync-overlay') {
    void syncOverlay().then(() => sendResponse(true));
    return true;
  }
  if (message?.type !== 'mm:download') return;
  void downloadAll(message, sender.tab?.id).then(sendResponse);
  return true; // keep the channel open for the async response
});

async function downloadAll({ items, folder }: DownloadRequest, tabId?: number): Promise<DownloadResponse> {
  const work = [...items];
  const result: DownloadResponse = { ok: 0, failed: 0, started: [] };

  starting++;
  try {
    if (await shouldHideBubble()) await setBubbleHidden(true);

    const worker = async () => {
      for (let item = work.shift(); item; item = work.shift()) {
        const chain = [...new Set(item.chain)];
        let started = false;
        // Try URLs until Chrome accepts one (it rejects malformed/unsupported URLs up front);
        // server-side failures are handled later in settle().
        while (chain.length && !started) {
          const url = chain.shift()!;
          if (folder) pendingFolders.set(url, folder);
          try {
            const id = await chrome.downloads.download({ url, conflictAction: 'uniquify' });
            const record: ChainRecord = { key: item.key, rest: chain, folder, tabId, media: !url.startsWith('data:') };
            chains.set(id, record);
            await serial(() => saveChain(id, record));
            result.started.push({ key: item.key, id });
            result.ok++;
            started = true;
          } catch (error) {
            pendingFolders.delete(url);
            console.warn('[MediaMagnet] download failed', url, error);
          }
        }
        if (!started) result.failed++;
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, work.length) }, worker));
    await serial(() => addActive(result.started.map((s) => s.id)));
  } finally {
    starting--;
    void reconcile();
  }
  return result;
}

/* ───────────── on-page buttons ───────────── */

async function syncOverlay() {
  const { showOverlay } = await chrome.storage.local.get({ showOverlay: false });
  const permitted = await hasOverlayPermission();
  if (showOverlay && !permitted) await chrome.storage.local.set({ showOverlay: false });
  await setOverlayRegistered(Boolean(showOverlay) && permitted);
}

// The popup can close while Chrome's permission prompt is open, so the grant is handled here.
chrome.permissions.onAdded.addListener(async ({ origins }) => {
  if (!origins?.some((o) => OVERLAY_ORIGINS.includes(o))) return;
  await chrome.storage.local.set({ showOverlay: true });
  await setOverlayRegistered(true);
});

chrome.permissions.onRemoved.addListener(async ({ origins }) => {
  if (!origins?.some((o) => OVERLAY_ORIGINS.includes(o))) return;
  await chrome.storage.local.set({ showOverlay: false });
  await setOverlayRegistered(false);
});

chrome.runtime.onInstalled.addListener(() => void syncOverlay());
chrome.runtime.onStartup.addListener(() => void syncOverlay());
