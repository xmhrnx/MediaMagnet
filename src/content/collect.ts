import { extOf, imageSources, kindOf, mediaElementSources, resolveUrl as resolve, STREAM_RE } from '../shared/media';
import type { CollectResult, MediaItem, MediaKind, MediaOrigin, Source } from '../shared/types';

/**
 * Scans the page for media. Bundled as dist/collect.js and injected with
 * chrome.scripting.executeScript({ files }) — see collect-entry.ts.
 */
/** Pixel size of the best version: known exactly, or (approx) at least as big as a smaller known one. */
function sizeOf(sources: Source[]): Pick<MediaItem, 'width' | 'height' | 'approx'> {
  const best = sources[0];
  if (best?.width && best.height) return { width: best.width, height: best.height };
  const known = sources.filter((s) => s.width && s.height).sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
  return known ? { width: known.width, height: known.height, approx: true } : {};
}

/** Read an image's pixel size. Files the page already loaded come straight from the cache. */
function measure(url: string, timeout: number): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    const done = (size: { width: number; height: number } | null) => {
      clearTimeout(timer);
      img.onload = img.onerror = null;
      resolve(size);
    };
    const timer = setTimeout(() => {
      img.src = '';
      done(null);
    }, timeout);
    img.onload = () => done(img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : null);
    img.onerror = () => done(null);
    img.src = url;
  });
}

export async function collectMedia(): Promise<CollectResult> {
  const items = new Map<string, MediaItem>();
  /** URLs we deliberately skipped (tracking pixels, smaller srcset variants) so the network pass doesn't re-add them. */
  const ignored = new Set<string>();
  /** URLs the page has actually loaded (vs. lazy/preload="none" media it hasn't fetched yet). */
  const loaded = new Set<string>();
  let order = 0;
  let streams = 0;

  const add = (raw: string | null | undefined, kind: MediaKind, origin: MediaOrigin, extra: Partial<MediaItem> = {}) => {
    const url = resolve(raw);
    if (!url || url.startsWith('blob:') || ignored.has(url)) return;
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

  // <img>, including common lazy-loading attributes and the largest srcset candidate.
  for (const img of document.querySelectorAll('img')) {
    const { naturalWidth: w, naturalHeight: h } = img;
    const current = resolve(img.currentSrc || img.src);
    if (img.complete && w > 0 && w <= 2 && h <= 2) {
      if (current) ignored.add(current); // tracking pixel
      continue;
    }
    const sources = imageSources(img);
    const target = sources[0]?.url;
    if (!target) continue;
    const same = target === current;
    if (current && img.complete && w > 0) loaded.add(current);
    // Smaller variants are part of this item, not items of their own.
    for (const source of sources.slice(1)) ignored.add(source.url);
    if (current && !same) ignored.add(current);
    const shown = current && !(current.startsWith('data:') && current.length < 400) ? current : undefined;
    add(target, 'image', 'img', {
      alt: img.alt || undefined,
      thumb: same ? undefined : shown,
      shown: same ? undefined : shown,
      sources: sources.length > 1 ? sources : undefined,
      ...sizeOf(sources),
    });
  }

  // <video> / <audio> plus their <source> children and posters.
  for (const el of document.querySelectorAll<HTMLMediaElement>('video, audio')) {
    const isVideo = el instanceof HTMLVideoElement;
    const kind: MediaKind = isVideo ? 'video' : 'audio';
    const poster = isVideo ? resolve(el.poster) : null;
    if (poster) add(poster, 'image', 'poster');

    if (el.readyState > 0 && el.currentSrc) loaded.add(el.currentSrc);
    const sources = mediaElementSources(el);
    const target = sources[0]?.url;
    if (!target) {
      // Only blob:/MSE, HLS or DASH sources: nothing that saves as a single file.
      const raw = [el.currentSrc, el.src, ...Array.from(el.querySelectorAll('source'), (s) => s.src)];
      if (raw.some((u) => u && (u.startsWith('blob:') || STREAM_RE.test(u)))) streams++;
      continue;
    }
    for (const source of sources.slice(1)) ignored.add(source.url);
    const playing = resolve(el.currentSrc);
    const same = !playing || playing === target;
    add(target, kind, isVideo ? 'video' : 'audio', {
      thumb: poster ?? undefined,
      shown: same ? undefined : playing,
      sources: sources.length > 1 ? sources : undefined,
      ...(isVideo ? sizeOf(sources) : {}),
    });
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
    const kind = url && !ignored.has(url) ? kindOf(extOf(url)) : null;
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

  // Measure images we have no size for, so "Largest first" and the size filter work from the
  // start. Only files the page has already fetched (cached, no new downloads); capped in time.
  const unmeasured = [...items.values()].filter(
    (item) =>
      item.kind === 'image' &&
      (!item.width || item.approx) &&
      !item.url.startsWith('data:') &&
      (item.origin === 'css' || item.origin === 'network' || fetchedAt.has(item.url) || loaded.has(item.url)),
  );
  await Promise.all(
    unmeasured.slice(0, 600).map(async (item) => {
      const size = await measure(item.url, 1500);
      if (size) {
        item.width = size.width;
        item.height = size.height;
        delete item.approx;
      }
    }),
  );

  return { items: [...items.values()], streams, title: document.title, host: location.hostname };
}
