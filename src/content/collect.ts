import type { CollectResult, MediaItem, MediaKind, MediaOrigin } from '../shared/types';

/**
 * Injected into the page with chrome.scripting.executeScript.
 * It is serialised with Function#toString, so it must be fully self-contained:
 * no imports or references to anything outside its own body (types are fine).
 */
export function collectMedia(): CollectResult {
  const IMAGE_EXT = new Set(['jpg', 'jpeg', 'jfif', 'png', 'apng', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'heif', 'jxl']);
  const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'avi', '3gp']);
  const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba', 'mid', 'midi']);
  const STREAM_RE = /\.(m3u8|mpd)(\?|#|$)/i;
  const MIME_EXT: Record<string, string> = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico', 'video/mp4': 'mp4', 'video/webm': 'webm',
    'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'weba',
  };

  const items = new Map<string, MediaItem>();
  /** URLs we deliberately skipped (tracking pixels, smaller srcset variants) so the network pass doesn't re-add them. */
  const ignored = new Set<string>();
  /** URLs the page has actually loaded (vs. lazy/preload="none" media it hasn't fetched yet). */
  const loaded = new Set<string>();
  let order = 0;
  let streams = 0;

  const resolve = (raw: string | null | undefined): string | null => {
    const value = raw?.trim();
    if (!value) return null;
    try {
      const url = new URL(value, document.baseURI);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        url.hash = '';
        return url.href;
      }
      if (url.protocol === 'data:' || url.protocol === 'blob:') return url.href;
    } catch {
      /* not a URL */
    }
    return null;
  };

  const extOf = (url: string): string => {
    if (url.startsWith('data:')) {
      const mime = /^data:([^;,]+)/i.exec(url)?.[1]?.toLowerCase() ?? '';
      return MIME_EXT[mime] ?? mime.split('/')[1]?.split('+')[0]?.replace(/^x-/, '') ?? '';
    }
    try {
      return /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase() ?? '';
    } catch {
      return '';
    }
  };

  const kindOf = (ext: string): MediaKind | null =>
    IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : AUDIO_EXT.has(ext) ? 'audio' : null;

  const add = (raw: string | null | undefined, kind: MediaKind, origin: MediaOrigin, extra: Partial<MediaItem> = {}) => {
    const url = resolve(raw);
    if (!url || url.startsWith('blob:')) return;
    const existing = items.get(url);
    if (existing) {
      if (!existing.width && extra.width) {
        existing.width = extra.width;
        existing.height = extra.height;
      }
      existing.alt ||= extra.alt;
      existing.thumb ||= extra.thumb;
      return;
    }
    const item: MediaItem = { url, kind, ext: extOf(url), origin, order: order++, foundAt: 0 };
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== '' && value !== 0) (item as unknown as Record<string, unknown>)[key] = value;
    }
    items.set(url, item);
  };

  /** Largest candidate in a srcset (w or x descriptors). */
  const bestFromSrcset = (srcset: string | null | undefined): string | null => {
    if (!srcset) return null;
    let best: string | null = null;
    let bestScore = -1;
    for (const candidate of srcset.split(/,\s+/)) {
      const [url, descriptor] = candidate.trim().split(/\s+/);
      if (!url) continue;
      const score = descriptor ? parseFloat(descriptor) || 1 : 1;
      if (score > bestScore) {
        best = url;
        bestScore = score;
      }
    }
    return best;
  };

  const usableThumb = (url: string | null): string | undefined =>
    url && !(url.startsWith('data:') && url.length < 400) ? url : undefined;

  // <img>, including common lazy-loading attributes and the largest srcset candidate.
  for (const img of document.querySelectorAll('img')) {
    const { naturalWidth: w, naturalHeight: h } = img;
    const current = resolve(img.currentSrc || img.src);
    if (img.complete && w > 0 && w <= 2 && h <= 2) {
      if (current) ignored.add(current); // tracking pixel
      continue;
    }
    const best = bestFromSrcset(img.getAttribute('srcset') ?? img.dataset['srcset']);
    const lazy = img.dataset['src'] ?? img.dataset['original'] ?? img.dataset['lazySrc'];
    const target = resolve(best ?? lazy ?? current);
    if (!target) continue;
    const same = target === current;
    if (current && img.complete && w > 0) loaded.add(current);
    if (!same && current) ignored.add(current);
    add(target, 'image', 'img', {
      alt: img.alt || undefined,
      thumb: same ? undefined : usableThumb(current),
      width: same && w ? w : undefined,
      height: same && h ? h : undefined,
    });
  }

  // <video> / <audio> plus their <source> children and posters.
  for (const el of document.querySelectorAll<HTMLMediaElement>('video, audio')) {
    const isVideo = el instanceof HTMLVideoElement;
    const kind: MediaKind = isVideo ? 'video' : 'audio';
    const poster = isVideo ? resolve(el.poster) : null;
    if (poster) add(poster, 'image', 'poster');

    const sources = new Set<string>();
    for (const raw of [el.currentSrc, el.src, ...Array.from(el.querySelectorAll('source'), (s) => s.src)]) {
      const url = resolve(raw);
      if (url) sources.add(url);
    }
    let streamed = false;
    if (el.readyState > 0 && el.currentSrc) loaded.add(el.currentSrc);
    for (const url of sources) {
      if (url.startsWith('blob:') || STREAM_RE.test(url)) {
        streamed = true;
        continue;
      }
      add(url, kind, isVideo ? 'video' : 'audio', {
        thumb: poster ?? undefined,
        width: isVideo ? el.videoWidth || undefined : undefined,
        height: isVideo ? el.videoHeight || undefined : undefined,
      });
    }
    if (streamed) streams++;
  }

  // Inline <svg> artwork big enough to matter (skips icon sprites).
  for (const svg of document.querySelectorAll('svg')) {
    if (svg.parentElement?.closest('svg') || svg.querySelector('use')) continue;
    const rect = svg.getBoundingClientRect();
    if (rect.width < 48 || rect.height < 48) continue;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!clone.getAttribute('width')) clone.setAttribute('width', String(Math.round(rect.width)));
    if (!clone.getAttribute('height')) clone.setAttribute('height', String(Math.round(rect.height)));
    const data = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`;
    add(data, 'image', 'svg', { width: Math.round(rect.width), height: Math.round(rect.height) });
  }

  // CSS background images.
  const elements = document.querySelectorAll('*');
  const limit = Math.min(elements.length, 8000);
  for (let i = 0; i < limit; i++) {
    const bg = getComputedStyle(elements[i]!).backgroundImage;
    if (!bg || bg === 'none' || !bg.includes('url(')) continue;
    for (const match of bg.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)) add(match[2], 'image', 'css');
  }

  // Social preview media.
  for (const meta of document.querySelectorAll<HTMLMetaElement>(
    'meta[property^="og:image"], meta[name^="twitter:image"], meta[property^="og:video"], meta[property^="og:audio"]',
  )) {
    const key = meta.getAttribute('property') ?? meta.getAttribute('name') ?? '';
    if (/:(width|height|type|alt)$/.test(key)) continue;
    const url = resolve(meta.content);
    if (!url) continue;
    const byExt = kindOf(extOf(url));
    if (key.includes('image')) add(url, 'image', 'meta');
    else if (byExt) add(url, byExt, 'meta'); // og:video is often an HTML player page; keep real files only
  }

  // Links that point straight at media files.
  for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const url = resolve(a.href);
    const kind = url ? kindOf(extOf(url)) : null;
    if (url && kind) add(url, kind, 'link', { alt: a.textContent?.trim().slice(0, 120) || undefined });
  }

  // Resource timing tells us when each file was fetched, which is when it was "found".
  // The default buffer only holds 250 entries, so enlarge it the first time we run on a page;
  // the tracker lives in the extension's isolated world and survives until the page navigates.
  type Tracker = { seen: Map<string, { at: number; exact: boolean }>; bufferWasFull: boolean };
  const scope = globalThis as typeof globalThis & { __mediaMagnet?: Tracker };
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  const firstScan = !scope.__mediaMagnet;
  const tracker = (scope.__mediaMagnet ??= { seen: new Map(), bufferWasFull: resources.length >= 250 });
  if (firstScan) performance.setResourceTimingBufferSize(20_000);

  const fetchedAt = new Map<string, number>();
  let lastFetch = 0;
  for (const entry of resources) {
    const url = resolve(entry.name);
    if (url && !fetchedAt.has(url)) fetchedAt.set(url, entry.startTime);
    lastFetch = Math.max(lastFetch, entry.startTime);
  }

  // Anything else the page fetched (lazy galleries, CSS in shadow roots…), plus byte sizes.
  for (const entry of resources) {
    const url = resolve(entry.name);
    if (!url || ignored.has(url)) continue;
    if (entry.responseStatus >= 400) continue; // broken (e.g. a missing favicon)
    const bytes = entry.encodedBodySize || undefined;
    const existing = items.get(url);
    if (existing) {
      existing.bytes ||= bytes;
      continue;
    }
    const kind = kindOf(extOf(url));
    if (kind) add(url, kind, 'network', { bytes });
  }

  const origin = performance.timeOrigin;
  const now = origin + performance.now();
  for (const item of items.values()) {
    const fetched = fetchedAt.get(item.url) ?? (item.thumb ? fetchedAt.get(item.thumb) : undefined);
    const known = tracker.seen.get(item.url);
    let found: { at: number; exact: boolean };
    if (known?.exact) found = known;
    else if (fetched !== undefined) found = { at: origin + fetched, exact: true };
    else if (known) found = known;
    else if (!firstScan) found = { at: now, exact: true }; // appeared since the last scan
    else if (tracker.bufferWasFull && (loaded.has(item.url) || (item.thumb && loaded.has(item.thumb)))) {
      // Fetched after the page's timing buffer filled up, so it's newer than everything recorded.
      found = { at: origin + lastFetch + 1 + item.order / 1000, exact: false };
    } else {
      found = { at: origin, exact: false }; // part of the page from the start (or not loaded yet)
    }
    tracker.seen.set(item.url, found);
    item.foundAt = found.at;
  }

  return { items: [...items.values()], streams, title: document.title, host: location.hostname };
}
