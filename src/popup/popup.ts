import { hasOverlayPermission, OVERLAY_ORIGINS } from '../shared/overlay-registration';
import { downloadChain, QUALITY_LABEL, type Quality } from '../shared/quality';
import type { CollectResult, DownloadEvent, DownloadRequest, DownloadResponse, MediaItem, MediaKind } from '../shared/types';
import { icons } from './icons';

type Filter = 'all' | MediaKind;
type Sort = 'recent' | 'first' | 'page' | 'largest' | 'name' | 'type';

interface Settings {
  subfolder: boolean;
  hideSmall: boolean;
  /** Read by the background worker: hide Chrome's download bubble during our downloads. */
  hideBubble: boolean;
  /** Which version of each file to download. */
  quality: Quality;
  /** Download buttons on images/videos in web pages (needs the optional site-access permission). */
  showOverlay: boolean;
}

/** A collected item plus values the popup derives once instead of on every filter/sort. */
interface Entry extends MediaItem {
  name: string;
  haystack: string;
}

type Orientation = 'any' | 'landscape' | 'portrait' | 'square';
interface SizeFilter {
  minW: number;
  minH: number;
  orientation: Orientation;
  /** Keep images/videos whose size couldn't be read. */
  includeUnknown: boolean;
}
const NO_SIZE_FILTER: SizeFilter = { minW: 0, minH: 0, orientation: 'any', includeUnknown: true };

const DEFAULT_SETTINGS: Settings = { subfolder: true, hideSmall: true, hideBubble: true, quality: 'best', showOverlay: false };
const SMALL_PX = 64;

// Grid geometry: keep in sync with popup.css (.grid gap, .meta height + card border).
const COLS = 3;
const GAP = 10;
const META_H = 48;
/** Extra rows rendered above and below the viewport so fast scrolling doesn't flash blanks. */
const OVERSCAN_ROWS = 3;
/** Built cards kept around (with their loaded thumbnails) after scrolling out of view. */
const CARD_CACHE = 240;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const el = {
  site: $('site'),
  main: $('main'),
  grid: $<HTMLUListElement>('grid'),
  query: $<HTMLInputElement>('query'),
  sort: $<HTMLSelectElement>('sort'),
  sizeButton: $<HTMLButtonElement>('size-button'),
  sizeLabel: $('size-label'),
  sizePanel: $('size-filter'),
  rescan: $<HTMLButtonElement>('rescan'),
  selectAll: $<HTMLButtonElement>('select-all'),
  selCount: $('sel-count'),
  download: $<HTMLButtonElement>('download'),
  downloadLabel: $('download-label'),
  streams: $('streams'),
  progress: $('progress'),
  toast: $('toast'),
  settings: $('settings'),
  states: {
    loading: $('state-loading'),
    empty: $('state-empty'),
    nomatch: $('state-nomatch'),
    blocked: $('state-blocked'),
  },
  preview: {
    dialog: $<HTMLDialogElement>('preview'),
    stage: $('preview-stage'),
    name: $('preview-name'),
    meta: $('preview-meta'),
    quality: $('preview-quality'),
    copy: $<HTMLButtonElement>('preview-copy'),
    open: $<HTMLButtonElement>('preview-open'),
    download: $<HTMLButtonElement>('preview-download'),
    close: $<HTMLButtonElement>('preview-close'),
  },
};

const state = {
  items: [] as Entry[],
  byUrl: new Map<string, Entry>(),
  selected: new Set<string>(),
  visible: [] as Entry[],
  filter: 'all' as Filter,
  query: '',
  size: { ...NO_SIZE_FILTER },
  sort: 'recent' as Sort,
  host: '',
  anchor: null as string | null,
  previewing: null as Entry | null,
  phase: 'loading' as 'loading' | 'blocked' | 'ready',
  settings: { ...DEFAULT_SETTINGS },
};

/* ───────────────────────── helpers ───────────────────────── */

function fileName(item: MediaItem): string {
  if (item.url.startsWith('data:')) return `inline-${item.order + 1}${item.ext ? `.${item.ext}` : ''}`;
  try {
    const url = new URL(item.url);
    const last = url.pathname.split('/').filter(Boolean).pop();
    if (!last) return url.hostname;
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  } catch {
    return item.url;
  }
}

function toEntry(item: MediaItem): Entry {
  const name = fileName(item);
  return { ...item, name, haystack: `${name} ${item.ext} ${item.kind} ${item.alt ?? ''}`.toLowerCase() };
}

function formatBytes(bytes?: number): string {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const durations = new Map<string, number>();

function describe(item: MediaItem): string {
  const parts: string[] = [];
  if (item.width && item.height) parts.push(`${item.approx ? '≥ ' : ''}${item.width}×${item.height}`);
  const duration = durations.get(item.url);
  if (duration) parts.push(formatDuration(duration));
  const size = formatBytes(item.bytes);
  if (size) parts.push(size);
  if (item.sources && item.sources.length > 1) parts.push(`${item.sources.length} sizes`);
  if (!parts.length) parts.push(item.kind === 'image' ? 'Image' : item.kind === 'video' ? 'Video' : 'Audio');
  return parts.join(' · ');
}

function sanitizeFolder(host: string): string {
  return host.replace(/^www\./, '').replace(/[^a-z0-9.-]+/gi, '_') || 'page';
}

function isSmall(item: MediaItem): boolean {
  return item.kind === 'image' && !!item.width && !!item.height && (item.width < SMALL_PX || item.height < SMALL_PX);
}

let toastTimer: number | undefined;
function toast(message: string, tone: 'ok' | 'error' = 'ok', action?: { label: string; run: () => void }) {
  const text = document.createElement('span');
  text.textContent = message;
  el.toast.replaceChildren(text);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      action.run();
      el.toast.hidePopover();
    });
    el.toast.append(button);
  }
  el.toast.dataset['tone'] = tone;
  if (!el.toast.matches(':popover-open')) el.toast.showPopover();
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.toast.hidePopover(), action ? 6000 : 2600);
}

function showState(name: keyof typeof el.states | null) {
  for (const [key, node] of Object.entries(el.states)) node.hidden = key !== name;
  el.grid.hidden = name !== null;
}

/* ───────────────────────── scanning ───────────────────────── */

async function scan() {
  state.phase = 'loading';
  showState('loading');
  el.streams.hidden = true;
  cards.clear();
  state.items = [];
  state.byUrl.clear();
  state.selected.clear();
  durations.clear();
  render();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || !/^(https?|file):/i.test(tab.url)) {
    el.site.textContent = 'Unavailable here';
    state.phase = 'blocked';
    return showState('blocked');
  }

  try {
    state.host = new URL(tab.url).hostname || 'local file';
  } catch {
    state.host = 'page';
  }
  el.site.textContent = state.host;
  el.site.title = tab.title ?? '';

  let frames: chrome.scripting.InjectionResult<CollectResult>[];
  try {
    frames = (await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['collect.js'] })) as typeof frames;
  } catch {
    try {
      // Some cross-origin frames can't be reached with activeTab; fall back to the top frame.
      frames = (await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['collect.js'] })) as typeof frames;
    } catch (error) {
      $('blocked-detail').textContent = tab.url.startsWith('file:')
        ? 'To scan local files, enable “Allow access to file URLs” for MediaMagnet in chrome://extensions.'
        : String((error as Error).message ?? error);
      state.phase = 'blocked';
      return showState('blocked');
    }
  }

  let streams = 0;
  let order = 0;
  for (const frame of frames.sort((a, b) => a.frameId - b.frameId)) {
    const result = frame.result;
    if (!result) continue;
    streams += result.streams;
    for (const item of result.items) {
      const existing = state.byUrl.get(item.url);
      if (existing) {
        existing.bytes ||= item.bytes;
        existing.width ||= item.width;
        existing.height ||= item.height;
        existing.foundAt = Math.min(existing.foundAt, item.foundAt);
        continue;
      }
      const entry = toEntry({ ...item, order: order++ });
      state.byUrl.set(item.url, entry);
      state.items.push(entry);
    }
  }

  if (streams) {
    el.streams.hidden = false;
    el.streams.textContent = `${streams} streamed ${streams === 1 ? 'player uses' : 'players use'} protected or segmented video that can’t be saved as a file.`;
  }

  state.phase = 'ready';
  el.main.scrollTop = 0;
  render();
  void downloads.loadHistory();
}

/* ───────────────────────── cards ───────────────────────── */

const cardTemplate = document.createElement('template');
cardTemplate.innerHTML = `
  <li class="card">
    <label class="card-hit">
      <input type="checkbox" class="card-check" />
      <span class="thumb"></span>
      <span class="tick">${icons.check}</span>
      <span class="badge"></span>
      <span class="status" aria-live="polite"></span>
      <span class="meta"><span class="name"></span><span class="dims"></span></span>
    </label>
    <div class="card-actions">
      <button type="button" data-action="preview" title="Preview" aria-label="Preview">${icons.expand}</button>
      <button type="button" data-action="download" title="Download" aria-label="Download">${icons.download}</button>
    </div>
  </li>`.trim();

/** LRU cache of built cards. Only the cards in (and near) the viewport are attached to the DOM. */
const cards = {
  map: new Map<string, HTMLLIElement>(),
  get(item: Entry): HTMLLIElement {
    let card = this.map.get(item.url);
    if (card) {
      this.map.delete(item.url); // refresh LRU position
    } else {
      card = createCard(item);
    }
    this.map.set(item.url, card);
    if (this.map.size > CARD_CACHE) {
      for (const [url, old] of this.map) {
        if (this.map.size <= CARD_CACHE) break;
        if (old.isConnected) continue;
        releaseCard(old);
        this.map.delete(url);
      }
    }
    return card;
  },
  clear() {
    for (const card of this.map.values()) releaseCard(card);
    this.map.clear();
  },
};

function releaseCard(card: HTMLLIElement) {
  // Stop any network activity for media that's leaving the cache.
  for (const media of card.querySelectorAll<HTMLMediaElement | HTMLImageElement>('img, video')) {
    media.removeAttribute('src');
    if (media instanceof HTMLMediaElement) media.load();
  }
}

function createCard(item: Entry): HTMLLIElement {
  const card = cardTemplate.content.firstElementChild!.cloneNode(true) as HTMLLIElement;
  card.dataset['kind'] = item.kind;
  card.dataset['url'] = item.url;

  const check = card.querySelector<HTMLInputElement>('.card-check')!;
  check.setAttribute('aria-label', `Select ${item.alt || item.name}`);
  card.querySelector('.badge')!.textContent = item.ext || item.kind;
  const name = card.querySelector<HTMLElement>('.name')!;
  name.textContent = item.name;
  name.title = item.name;
  card.querySelector('.dims')!.textContent = describe(item);
  card.querySelector('.thumb')!.append(createThumb(item, card));
  return card;
}

let lateFilter: number | undefined;
function updateDims(item: Entry, card: HTMLElement) {
  card.querySelector('.dims')!.textContent = describe(item);
  // A thumbnail revealed a size that filters this tile out: drop it, batched so a burst of loads
  // re-renders once, and without moving what you're looking at. The order is never changed here.
  if (!passesSize(item)) {
    clearTimeout(lateFilter);
    lateFilter = window.setTimeout(() => render({ keepPosition: true, keepOrder: true }), 250);
  }
}

function createThumb(item: Entry, card: HTMLElement): HTMLElement {
  const fallback = (glyph: string) => {
    const art = document.createElement('span');
    art.className = 'art';
    art.innerHTML = glyph;
    return art;
  };

  if (item.kind === 'audio') {
    const art = fallback(icons.music);
    art.classList.add('audio');
    art.insertAdjacentHTML('beforeend', '<span class="wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>');
    return art;
  }

  const wrap = document.createElement('span');
  wrap.className = 'media';

  if (item.kind === 'video' && !item.thumb) {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'metadata';
    video.playsInline = true;
    video.src = `${item.url}#t=0.5`;
    video.addEventListener('loadedmetadata', () => {
      item.width ||= video.videoWidth || undefined;
      item.height ||= video.videoHeight || undefined;
      if (Number.isFinite(video.duration)) durations.set(item.url, video.duration);
      updateDims(item, card);
    });
    video.addEventListener('error', () => video.getAttribute('src') && wrap.replaceChildren(fallback(icons.film)), { once: true });
    wrap.append(video);
  } else {
    const img = new Image();
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.alt = '';
    img.src = item.thumb ?? item.url;
    img.addEventListener('load', () => {
      wrap.classList.add('loaded');
      if (item.kind === 'image' && !item.width && img.src === item.url) {
        item.width = img.naturalWidth;
        item.height = img.naturalHeight;
        updateDims(item, card);
      }
    });
    img.addEventListener('error', () => img.getAttribute('src') && wrap.replaceChildren(fallback(item.kind === 'video' ? icons.film : icons.broken)), { once: true });
    wrap.append(img);
  }

  if (item.kind === 'video') wrap.insertAdjacentHTML('beforeend', `<span class="play">${icons.play}</span>`);
  return wrap;
}

/* ───────────────────────── virtual grid ───────────────────────── */

const layout = { rowH: 0, start: -1, end: -1, frame: 0 };

function measure() {
  const width = el.grid.clientWidth;
  if (!width) return;
  const col = (width - GAP * (COLS - 1)) / COLS;
  const cardH = Math.round(col + META_H);
  layout.rowH = cardH + GAP;
  el.grid.style.setProperty('--card-h', `${cardH}px`);
}

/** Attach just the cards that intersect the scroll viewport (plus overscan). */
function paint(force = false) {
  if (!layout.rowH) measure();
  const total = state.visible.length;
  const rows = Math.ceil(total / COLS);
  const rowH = layout.rowH || 1;
  const top = el.main.scrollTop - el.grid.offsetTop;
  const firstRow = Math.max(0, Math.floor(top / rowH) - OVERSCAN_ROWS);
  const lastRow = Math.min(rows, Math.ceil((top + el.main.clientHeight) / rowH) + OVERSCAN_ROWS);
  const start = firstRow * COLS;
  const end = Math.min(total, lastRow * COLS);

  el.grid.style.blockSize = rows ? `${rows * rowH - GAP}px` : '0px';
  el.grid.style.paddingBlockStart = `${firstRow * rowH}px`;

  if (!force && start === layout.start && end === layout.end) return;
  layout.start = start;
  layout.end = end;
  el.grid.replaceChildren(...state.visible.slice(start, end).map((item) => cards.get(item)));
  syncCards();
}

function schedulePaint() {
  if (layout.frame) return;
  layout.frame = requestAnimationFrame(() => {
    layout.frame = 0;
    paint();
  });
}

/* ───────────────────────── view ───────────────────────── */

const sorters: Record<Sort, (a: Entry, b: Entry) => number> = {
  recent: (a, b) => b.foundAt - a.foundAt || a.order - b.order,
  first: (a, b) => a.foundAt - b.foundAt || a.order - b.order,
  page: (a, b) => a.order - b.order,
  largest: (a, b) =>
    (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0) || (b.bytes ?? 0) - (a.bytes ?? 0) || a.order - b.order,
  name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
  type: (a, b) => a.kind.localeCompare(b.kind) || a.ext.localeCompare(b.ext) || a.order - b.order,
};

function sizeFilterActive(): boolean {
  const f = state.size;
  return f.minW > 0 || f.minH > 0 || f.orientation !== 'any';
}

/** Size rules: the "hide tiny images" setting plus the size filter (audio has no size). */
function passesSize(item: MediaItem): boolean {
  if (state.settings.hideSmall && isSmall(item)) return false;
  if (item.kind === 'audio' || !sizeFilterActive()) return true;
  const f = state.size;
  const { width: w, height: h } = item;
  if (!w || !h) return f.includeUnknown;
  if (w < f.minW || h < f.minH) return Boolean(item.approx) && f.includeUnknown; // only a lower bound
  const ratio = w / h;
  if (f.orientation === 'landscape') return ratio > 1.05;
  if (f.orientation === 'portrait') return ratio < 0.95;
  if (f.orientation === 'square') return ratio >= 0.95 && ratio <= 1.05;
  return true;
}

interface RenderOptions {
  /** Keep the tile at the top of the view where it is (for changes the user didn't ask for). */
  keepPosition?: boolean;
  /** Keep the current order instead of re-sorting (sizes learned late mustn't shuffle tiles). */
  keepOrder?: boolean;
}

function render(options: RenderOptions = {}) {
  const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  // Remember the first tile in view so it can stay put.
  const previous = state.visible;
  let anchor: { index: number; offset: number } | null = null;
  if (options.keepPosition && layout.rowH) {
    const top = Math.max(0, el.main.scrollTop - el.grid.offsetTop);
    const row = Math.floor(top / layout.rowH);
    anchor = { index: row * COLS, offset: top - row * layout.rowH };
  }

  const counts: Record<Filter, number> = { all: 0, image: 0, video: 0, audio: 0 };
  const visible: Entry[] = [];
  for (const item of state.items) {
    if (!passesSize(item)) continue;
    if (terms.length && !terms.every((term) => item.haystack.includes(term))) continue;
    counts.all++;
    counts[item.kind]++;
    if (state.filter === 'all' || item.kind === state.filter) visible.push(item);
  }
  if (options.keepOrder) {
    const rank = new Map(previous.map((item, i) => [item.url, i]));
    state.visible = visible.sort((a, b) => (rank.get(a.url) ?? Infinity) - (rank.get(b.url) ?? Infinity) || sorters[state.sort](a, b));
  } else {
    state.visible = visible.sort(sorters[state.sort]);
  }

  for (const node of document.querySelectorAll<HTMLElement>('[data-count]')) {
    node.textContent = String(counts[node.dataset['count'] as Filter]);
  }

  if (state.phase === 'ready') {
    if (state.items.length === 0) showState('empty');
    else if (state.visible.length === 0) showState('nomatch');
    else showState(null);
  }

  paint(true);
  if (anchor) {
    // First surviving tile at or after the old top tile; scroll so it sits where it was.
    const kept = new Map(state.visible.map((item, i) => [item.url, i]));
    const survivor = previous.slice(anchor.index).find((item) => kept.has(item.url));
    if (survivor) {
      const row = Math.floor(kept.get(survivor.url)! / COLS);
      el.main.scrollTop = el.grid.offsetTop + row * layout.rowH + anchor.offset;
      paint(true);
    }
  }
  syncFooter();
  syncSizeButton();
}

/** Reflect selection on the attached cards only. */
function syncCards() {
  for (const card of el.grid.children as HTMLCollectionOf<HTMLLIElement>) {
    const on = state.selected.has(card.dataset['url']!);
    if (card.classList.contains('selected') !== on) card.classList.toggle('selected', on);
    const check = card.firstElementChild!.firstElementChild as HTMLInputElement;
    if (check.checked !== on) check.checked = on;

    const status = downloads.byKey.get(card.dataset['url']!) ?? '';
    if ((card.dataset['dl'] ?? '') !== status) {
      if (status) card.dataset['dl'] = status;
      else delete card.dataset['dl'];
      card.querySelector('.status')!.textContent = STATUS_LABEL[status] ?? '';
    }
  }
}

function syncFooter() {
  let n = 0;
  for (const item of state.visible) if (state.selected.has(item.url)) n++;
  const total = state.visible.length;

  el.grid.classList.toggle('selecting', n > 0);
  const batch = downloads.batch;
  el.selCount.textContent = batch
    ? `Saving ${batch.settled} of ${batch.ids.size}…`
    : n ? `${n} of ${total} selected` : total ? `${total} item${total === 1 ? '' : 's'}` : '';
  el.selectAll.textContent = n && n === total ? 'Clear' : 'Select all';
  el.selectAll.disabled = total === 0;
  el.download.disabled = total === 0;
  el.downloadLabel.textContent = n ? `Download ${n}` : total ? `Download all ${total}` : 'Download';
}

function syncSelection() {
  syncCards();
  syncFooter();
}

/* ───────────────────────── size filter ───────────────────────── */

const SIZE_PRESETS: Record<string, [number, number]> = {
  any: [0, 0],
  medium: [500, 300],
  large: [1000, 600],
  hd: [1920, 1080],
  '4k': [3840, 2160],
};

function syncSizeButton() {
  const f = state.size;
  const active = sizeFilterActive();
  const parts: string[] = [];
  if (f.minW || f.minH) parts.push(f.minW && f.minH ? `${f.minW}×${f.minH}+` : f.minW ? `W ${f.minW}+` : `H ${f.minH}+`);
  if (f.orientation !== 'any') parts.push(f.orientation[0]!.toUpperCase() + f.orientation.slice(1));
  el.sizeLabel.textContent = active ? parts.join(' · ') : 'Size';
  el.sizeButton.classList.toggle('active', active);
  el.sizeButton.title = active ? `Size filter: ${parts.join(', ')}` : 'Filter by size';

  const panel = el.sizePanel;
  const preset = Object.entries(SIZE_PRESETS).find(([, [w, h]]) => w === f.minW && h === f.minH)?.[0];
  for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
    button.setAttribute('aria-pressed', String(button.dataset['preset'] === preset));
  }
  const minW = panel.querySelector<HTMLInputElement>('[name="min-w"]')!;
  const minH = panel.querySelector<HTMLInputElement>('[name="min-h"]')!;
  if (document.activeElement !== minW) minW.value = f.minW ? String(f.minW) : '';
  if (document.activeElement !== minH) minH.value = f.minH ? String(f.minH) : '';
  panel.querySelector<HTMLInputElement>(`[name="orientation"][value="${f.orientation}"]`)!.checked = true;
  panel.querySelector<HTMLInputElement>('[name="unknown"]')!.checked = f.includeUnknown;
}

function bindSizeFilter() {
  const panel = el.sizePanel;
  const apply = () => {
    el.main.scrollTop = 0;
    render();
  };

  for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
    button.addEventListener('click', () => {
      const [w, h] = SIZE_PRESETS[button.dataset['preset']!]!;
      state.size.minW = w;
      state.size.minH = h;
      apply();
    });
  }

  let typing: number | undefined;
  for (const name of ['min-w', 'min-h'] as const) {
    const input = panel.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    input.addEventListener('input', () => {
      clearTimeout(typing);
      typing = window.setTimeout(() => {
        const value = Math.max(0, Math.floor(Number(input.value) || 0));
        if (name === 'min-w') state.size.minW = value;
        else state.size.minH = value;
        apply();
      }, 200);
    });
  }

  for (const radio of panel.querySelectorAll<HTMLInputElement>('[name="orientation"]')) {
    radio.addEventListener('change', () => {
      state.size.orientation = radio.value as Orientation;
      apply();
    });
  }

  panel.querySelector<HTMLInputElement>('[name="unknown"]')!.addEventListener('change', (event) => {
    state.size.includeUnknown = (event.target as HTMLInputElement).checked;
    apply();
  });

  panel.querySelector('#size-reset')!.addEventListener('click', () => {
    state.size = { ...NO_SIZE_FILTER };
    apply();
  });

  syncSizeButton();
}

/* ───────────────────────── downloads ───────────────────────── */

async function download(items: MediaItem[]) {
  if (!items.length) return;
  const request: DownloadRequest = {
    type: 'mm:download',
    items: items.map((item) => ({ key: item.url, chain: downloadChain(item, state.settings.quality) })),
    folder: state.settings.subfolder ? `MediaMagnet/${sanitizeFolder(state.host)}` : null,
  };
  el.download.classList.add('pulling');
  try {
    const result: DownloadResponse = await chrome.runtime.sendMessage(request);
    const started = new Set(result.started.map((s) => s.key));
    for (const { key } of request.items) if (!started.has(key)) downloads.byKey.set(key, 'failed');
    downloads.add(result.started);
    if (result.failed && !result.ok) toast(`Couldn’t start ${result.failed === 1 ? 'the download' : 'any downloads'}`, 'error');
    else if (result.failed) toast(`${result.failed} of ${request.items.length} couldn’t start`, 'error');
  } catch (error) {
    toast(`Download failed: ${(error as Error).message}`, 'error');
  } finally {
    el.download.classList.remove('pulling');
  }
}

/* ───────────────────────── download progress ───────────────────────── */

type DownloadStatus = 'active' | 'done' | 'failed';
const STATUS_LABEL: Record<string, string> = { active: 'Saving', done: 'Saved', failed: 'Failed' };

/**
 * Tracks MediaMagnet's downloads inside the popup, standing in for Chrome's download bubble
 * (which the background worker keeps closed so it can't cover, and then close, this popup).
 * Outcomes come from the background worker, which also retries fallback URLs.
 */
const downloads = {
  /** Status per item key (the MediaItem url). */
  byKey: new Map<string, DownloadStatus>(),
  keyById: new Map<number, string>(),
  /** Events that arrived before sendMessage returned their download id. */
  early: new Map<number, DownloadEvent>(),
  batch: null as null | { ids: Set<number>; settled: number; failed: number; lastDone: number | null },
  poll: 0,

  add(started: { key: string; id: number }[]) {
    if (!started.length) return syncSelection();
    this.batch ??= { ids: new Set(), settled: 0, failed: 0, lastDone: null };
    for (const { key, id } of started) {
      this.keyById.set(id, key);
      this.byKey.set(key, 'active');
      this.batch.ids.add(id);
    }
    el.progress.hidden = false;
    this.startPolling();
    syncSelection();
    for (const { id } of started) {
      const event = this.early.get(id);
      if (event) {
        this.early.delete(id);
        this.onEvent(event);
      }
    }
    void this.refresh();
  },

  onEvent(event: DownloadEvent) {
    const key = this.keyById.get(event.id);
    if (!key) {
      if (this.early.size < 500) this.early.set(event.id, event);
      return;
    }
    if (event.state === 'retrying' && event.nextId !== undefined) {
      // Same file, next URL in its chain (e.g. a guessed original didn't exist).
      this.keyById.delete(event.id);
      this.keyById.set(event.nextId, key);
      if (this.batch?.ids.delete(event.id)) this.batch.ids.add(event.nextId);
      return;
    }
    this.settle(event.id, event.state === 'complete' ? 'complete' : 'interrupted');
  },

  settle(id: number, outcome: 'complete' | 'interrupted') {
    const key = this.keyById.get(id);
    if (!key || this.byKey.get(key) !== 'active') return;
    this.byKey.set(key, outcome === 'complete' ? 'done' : 'failed');
    const batch = this.batch;
    if (batch?.ids.has(id)) {
      batch.settled++;
      if (outcome === 'complete') batch.lastDone = id;
      else batch.failed++;
      if (batch.settled >= batch.ids.size) this.finish();
    }
    syncSelection();
  },

  finish() {
    const batch = this.batch;
    if (!batch) return;
    this.batch = null;
    clearInterval(this.poll);
    this.poll = 0;
    el.progress.style.setProperty('--p', '1');
    setTimeout(() => {
      if (!this.batch) el.progress.hidden = true;
    }, 600);

    const saved = batch.ids.size - batch.failed;
    const lastDone = batch.lastDone;
    const show = lastDone === null ? undefined : { label: 'Show in folder', run: () => chrome.downloads.show(lastDone) };
    if (!saved) toast(batch.failed === 1 ? 'Download failed' : `${batch.failed} downloads failed`, 'error');
    else if (batch.failed) toast(`${saved} saved · ${batch.failed} failed`, 'error', show);
    else toast(saved === 1 ? 'Saved' : `${saved} files saved`, 'ok', show);
  },

  startPolling() {
    if (!this.poll) this.poll = window.setInterval(() => void this.refresh(), 400);
  },

  /** onChanged doesn't report bytes, so poll in-progress items for a smooth bar. */
  async refresh() {
    const batch = this.batch;
    if (!batch) return;
    const active = await chrome.downloads.search({ state: 'in_progress' });
    let partial = 0;
    for (const item of active) {
      if (batch.ids.has(item.id) && item.totalBytes > 0) partial += item.bytesReceived / item.totalBytes;
    }
    el.progress.style.setProperty('--p', String(Math.min(1, (batch.settled + partial) / batch.ids.size)));
    // Catch completions whose event we missed (failures are reported by the worker after retries).
    for (const id of batch.ids) {
      const key = this.keyById.get(id);
      if (key && this.byKey.get(key) === 'active' && !active.some((a) => a.id === id)) {
        const [item] = await chrome.downloads.search({ id });
        if (item?.state === 'complete') this.settle(id, 'complete');
      }
    }
  },

  /** Mark media on this page that was already downloaded earlier (in any quality). */
  async loadHistory() {
    if (!state.byUrl.size) return;
    const keyFor = new Map<string, string>();
    for (const item of state.items) {
      for (const url of downloadChain(item, 'best')) keyFor.set(url, item.url);
      if (item.shown) keyFor.set(item.shown, item.url);
    }
    const history = await chrome.downloads.search({ limit: 5000, orderBy: ['-startTime'] });
    for (const item of history) {
      const key = keyFor.get(item.url) ?? keyFor.get(item.finalUrl);
      if (!key || this.byKey.has(key)) continue;
      if (item.state === 'complete' && item.exists) this.byKey.set(key, 'done');
    }
    syncCards();
  },
};

chrome.runtime.onMessage.addListener((message: DownloadEvent) => {
  if (message?.type === 'mm:download-event') downloads.onEvent(message);
});

/* ───────────────────────── preview ───────────────────────── */

function openPreview(item: Entry) {
  const p = el.preview;
  state.previewing = item;
  p.name.textContent = item.name;
  p.meta.textContent = `${(item.ext || item.kind).toUpperCase()} · ${describe(item)}`;
  p.quality.textContent = qualityNote(item);

  // Frame the stage to the media's shape (refined once the file loads).
  const setRatio = (w?: number, h?: number) => {
    if (w && h) p.stage.style.setProperty('--ratio', `${w} / ${h}`);
    else p.stage.style.removeProperty('--ratio');
  };
  setRatio(item.width, item.height);

  let media: HTMLElement;
  if (item.kind === 'image') {
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.alt = item.alt ?? '';
    img.addEventListener('load', () => setRatio(img.naturalWidth, img.naturalHeight), { once: true });
    img.src = item.url;
    media = img;
  } else {
    const player = document.createElement(item.kind === 'video' ? 'video' : 'audio');
    player.controls = true;
    player.autoplay = true;
    player.src = item.url;
    if (player instanceof HTMLVideoElement && item.thumb) player.poster = item.thumb;
    player.addEventListener('loadedmetadata', () => {
      if (player instanceof HTMLVideoElement) setRatio(player.videoWidth, player.videoHeight);
      if (Number.isFinite(player.duration)) durations.set(item.url, player.duration);
      p.meta.textContent = `${(item.ext || item.kind).toUpperCase()} · ${describe(item)}`;
    });
    media = player;
  }
  p.stage.dataset['kind'] = item.kind;
  p.stage.replaceChildren(media);
  p.dialog.showModal();
}

/** One line explaining which version a download will save. */
function qualityNote(item: Entry): string {
  const setting = state.settings.quality;
  const sizes = item.sources?.length ?? 1;
  const chain = downloadChain(item, setting);
  const first = chain[0];
  const pageBest = item.sources?.[0]?.url ?? item.url;
  const label = item.sources?.find((s) => s.url === first)?.label;
  let note = `Saves: ${QUALITY_LABEL[setting].toLowerCase()}`;
  if (setting === 'best' && first !== pageBest) note += ' · tries the full-size original first';
  else if (label && !['shown', 'playing'].includes(label)) note += ` (${label})`;
  if (sizes > 1) note += ` · ${sizes} versions on this page`;
  return note;
}

function closePreview() {
  el.preview.dialog.close();
}

/* ───────────────────────── events ───────────────────────── */

function bindEvents() {
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="filter"]')) {
    radio.addEventListener('change', () => {
      state.filter = radio.value as Filter;
      el.main.scrollTop = 0;
      render();
    });
  }

  let searchTimer: number | undefined;
  el.query.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.query = el.query.value;
      el.main.scrollTop = 0;
      render();
    }, 60);
  });

  el.sort.value = state.sort;
  el.sort.addEventListener('change', () => {
    state.sort = el.sort.value as Sort;
    el.main.scrollTop = 0;
    render();
  });

  el.main.addEventListener('scroll', schedulePaint, { passive: true });
  new ResizeObserver(() => {
    measure();
    paint(true);
  }).observe(el.grid);

  el.rescan.addEventListener('click', () => void scan());

  el.selectAll.addEventListener('click', () => {
    const allSelected = state.visible.every((item) => state.selected.has(item.url));
    for (const item of state.visible) {
      if (allSelected) state.selected.delete(item.url);
      else state.selected.add(item.url);
    }
    syncSelection();
  });

  el.download.addEventListener('click', () => {
    const chosen = state.visible.filter((item) => state.selected.has(item.url));
    void download(chosen.length ? chosen : state.visible);
  });

  // A mouse click on a tile would focus its (visually hidden) checkbox or button, and Chrome
  // scrolls a newly focused element into view — that made the list jump. Mouse clicks don't
  // need focus here; selection and buttons still work, and keyboard focus is unaffected.
  el.grid.addEventListener('mousedown', (event) => {
    if ((event.target as HTMLElement).closest('.card')) event.preventDefault();
  });

  // Card selection (with shift-click ranges) and per-card actions, via delegation.
  el.grid.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLLIElement>('.card');
    const item = card && state.byUrl.get(card.dataset['url']!);
    if (!item) return;

    const action = target.closest<HTMLButtonElement>('button[data-action]')?.dataset['action'];
    if (action === 'download') return void download([item]);
    if (action === 'preview') return openPreview(item);

    const isCheckbox = target instanceof HTMLInputElement && target.classList.contains('card-check');
    if (!isCheckbox && target.closest('.card-hit')) {
      // A click on the tile is a click on its <label>, which would focus the hidden checkbox —
      // and focusing scrolls it into view, so the list jumped. Toggle it ourselves instead.
      event.preventDefault();
      const check = card.querySelector<HTMLInputElement>('.card-check')!;
      check.checked = !check.checked;
      select(item, check.checked, event.shiftKey);
      return;
    }
    // Keyboard (Tab + Space) still goes through the real checkbox.
    if (isCheckbox) select(item, target.checked, event.shiftKey);
  });

  function select(item: Entry, checked: boolean, range: boolean) {
    {
      const from = range && state.anchor ? state.visible.findIndex((i) => i.url === state.anchor) : -1;
      if (from >= 0) {
        const to = state.visible.indexOf(item);
        for (const { url } of state.visible.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          if (checked) state.selected.add(url);
          else state.selected.delete(url);
        }
      } else if (checked) state.selected.add(item.url);
      else state.selected.delete(item.url);
      state.anchor = item.url;
      syncSelection();
    }
  }

  el.grid.addEventListener('dblclick', (event) => {
    const card = (event.target as HTMLElement).closest<HTMLLIElement>('.card');
    const item = card && state.byUrl.get(card.dataset['url']!);
    if (item) {
      event.preventDefault();
      openPreview(item);
    }
  });

  // Preview dialog.
  const p = el.preview;
  p.copy.innerHTML = `${icons.copy}<span>Copy link</span>`;
  p.open.innerHTML = `${icons.link}<span>Open</span>`;
  p.download.innerHTML = `${icons.download}<span>Download</span>`;
  p.close.addEventListener('click', closePreview);
  p.dialog.addEventListener('click', (event) => {
    if (event.target === p.dialog) closePreview(); // backdrop
  });
  p.dialog.addEventListener('close', () => {
    p.stage.replaceChildren(); // stop playback
    state.previewing = null;
  });
  p.copy.addEventListener('click', async () => {
    if (!state.previewing) return;
    await navigator.clipboard.writeText(state.previewing.url);
    toast('Link copied');
  });
  p.open.addEventListener('click', () => {
    if (state.previewing) void chrome.tabs.create({ url: state.previewing.url });
  });
  p.download.addEventListener('click', () => {
    if (state.previewing) void download([state.previewing]);
  });

  // Settings.
  for (const key of ['subfolder', 'hideSmall', 'hideBubble'] as const) {
    const input = el.settings.querySelector<HTMLInputElement>(`input[name="${key}"]`)!;
    input.checked = state.settings[key];
    input.addEventListener('change', () => {
      state.settings[key] = input.checked;
      void chrome.storage.local.set({ [key]: input.checked });
      render();
    });
  }

  const quality = el.settings.querySelector<HTMLSelectElement>('select[name="quality"]')!;
  quality.value = state.settings.quality;
  quality.addEventListener('change', () => {
    state.settings.quality = quality.value as Quality;
    void chrome.storage.local.set({ quality: state.settings.quality });
  });

  const overlay = el.settings.querySelector<HTMLInputElement>('input[name="showOverlay"]')!;
  overlay.checked = state.settings.showOverlay;
  overlay.addEventListener('change', async () => {
    if (overlay.checked) {
      // Has to run straight from the click. Chrome's prompt can close this popup; if so the
      // background worker picks up the grant (permissions.onAdded) and switches the buttons on.
      const granted = await chrome.permissions.request({ origins: OVERLAY_ORIGINS });
      if (!granted) {
        overlay.checked = false;
        toast('Buttons on pages need access to the sites you visit', 'error');
        return;
      }
      state.settings.showOverlay = true;
      await chrome.storage.local.set({ showOverlay: true });
      await chrome.runtime.sendMessage({ type: 'mm:sync-overlay' });
      toast('Hover any image or video to download it');
    } else {
      state.settings.showOverlay = false;
      await chrome.storage.local.set({ showOverlay: false });
      // Give back site access; the buttons are switched off either way.
      await chrome.permissions.remove({ origins: OVERLAY_ORIGINS }).catch(() => false);
      await chrome.runtime.sendMessage({ type: 'mm:sync-overlay' });
    }
  });

  bindSizeFilter();

  // Keyboard shortcuts.
  document.addEventListener('keydown', (event) => {
    if (p.dialog.open) return;
    const typing = event.target instanceof HTMLInputElement && event.target.type === 'search';
    if (typing) {
      if (event.key === 'Escape' && el.query.value) {
        event.preventDefault();
        el.query.value = '';
        state.query = '';
        render();
      }
      return;
    }
    if (event.target instanceof HTMLSelectElement) return;
    if (event.key === '/') {
      event.preventDefault();
      el.query.focus();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      for (const item of state.visible) state.selected.add(item.url);
      syncSelection();
    } else if (event.key === 'Escape' && state.selected.size) {
      event.preventDefault();
      state.selected.clear();
      syncSelection();
    } else if (event.key.toLowerCase() === 'r' && !event.ctrlKey && !event.metaKey) {
      void scan();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      el.download.click();
    }
  });
}

/* ───────────────────────── boot ───────────────────────── */

async function init() {
  const stored = (await chrome.storage.local.get(DEFAULT_SETTINGS)) as Partial<Settings>;
  state.settings = { ...DEFAULT_SETTINGS, ...stored };
  // The toggle reflects reality: on only while the site-access permission is still granted.
  state.settings.showOverlay &&= await hasOverlayPermission();
  bindEvents();
  await scan();
}

void init();
