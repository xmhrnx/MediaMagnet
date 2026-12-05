// Page-side helpers shared by the popup's scanner (collect.ts) and the on-page buttons (overlay.ts).
// Both are bundled content scripts, so this module runs inside the page's isolated world.

import type { MediaKind, Source } from './types';

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'jfif', 'png', 'apng', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'heif', 'jxl']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'avi', '3gp']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'weba', 'mid', 'midi']);
export const STREAM_RE = /\.(m3u8|mpd)(\?|#|$)/i;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico', 'video/mp4': 'mp4', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'weba',
};

/** Absolute http(s)/data/blob URL without the fragment, or null. */
export function resolveUrl(raw: string | null | undefined, base = document.baseURI): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value, base);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      url.hash = '';
      return url.href;
    }
    if (url.protocol === 'data:' || url.protocol === 'blob:') return url.href;
  } catch {
    /* not a URL */
  }
  return null;
}

export function extOf(url: string): string {
  if (url.startsWith('data:')) {
    const mime = /^data:([^;,]+)/i.exec(url)?.[1]?.toLowerCase() ?? '';
    return MIME_EXT[mime] ?? mime.split('/')[1]?.split('+')[0]?.replace(/^x-/, '') ?? '';
  }
  try {
    return /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase() ?? '';
  } catch {
    return '';
  }
}

export function kindOf(ext: string): MediaKind | null {
  return IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : AUDIO_EXT.has(ext) ? 'audio' : null;
}

/** Attributes sites use for a zoom / full-size version of an image. */
const HIRES_ATTRS = [
  'data-zoom-image', 'data-zoom-src', 'data-zoom', 'data-large', 'data-large-src', 'data-large-file',
  'data-full', 'data-full-src', 'data-fullsrc', 'data-orig-file', 'data-hires', 'data-hi-res',
  'data-highres', 'data-src-large', 'data-big', 'data-original-src',
];
/** Lazy-loading attributes that hold the real (displayed-size) image. */
const LAZY_ATTRS = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy'];

/** Score for sources the page explicitly labels as full-size; above any srcset width. */
const FULL_SIZE = 1e7;

class SourceList {
  private map = new Map<string, Source>();

  push(raw: string | null | undefined, score: number, label?: string, size?: { width: number; height: number }) {
    const url = resolveUrl(raw);
    if (!url || url.startsWith('blob:') || STREAM_RE.test(url)) return;
    if (url.startsWith('data:') && url.length < 400) return; // lazy-load placeholder
    const existing = this.map.get(url);
    if (existing && existing.score >= score) {
      if (!existing.width && size?.width) Object.assign(existing, size);
      return;
    }
    const source: Source = { url, score };
    if (label) source.label = label;
    if (size?.width && size.height) Object.assign(source, { width: Math.round(size.width), height: Math.round(size.height) });
    this.map.set(url, source);
  }

  /** Best first; ties keep insertion order (the playing/displayed source is pushed first). */
  sorted(): Source[] {
    return [...this.map.values()].sort((a, b) => b.score - a.score);
  }
}

interface Candidate {
  url: string;
  value: number;
  unit: 'w' | 'x';
}

function parseSrcset(srcset: string | null | undefined): Candidate[] {
  if (!srcset) return [];
  const out: Candidate[] = [];
  for (const candidate of srcset.split(/,\s+/)) {
    const [url, descriptor = '1x'] = candidate.trim().split(/\s+/);
    if (url) out.push({ url, value: parseFloat(descriptor) || 1, unit: descriptor.endsWith('w') ? 'w' : 'x' });
  }
  return out;
}

/** Every version of an image the page offers, best first. */
export function imageSources(img: HTMLImageElement): Source[] {
  const list = new SourceList();
  const cssWidth = img.getBoundingClientRect().width || img.width || img.naturalWidth || 1;
  const current = img.currentSrc || img.src;
  const currentUrl = resolveUrl(current);

  const candidates = parseSrcset(img.getAttribute('srcset') ?? img.getAttribute('data-srcset'));
  if (img.parentElement instanceof HTMLPictureElement) {
    for (const source of img.parentElement.querySelectorAll('source')) {
      candidates.push(...parseSrcset(source.getAttribute('srcset') ?? source.getAttribute('data-srcset')));
    }
  }

  // Pixel width of a "1x" candidate. Best taken from the loaded image itself: if the page shows
  // its 1x file and that file is 1200px wide, the 2x file is ~2400px, whatever the CSS width.
  const shownDensity = candidates.find((c) => c.unit === 'x' && resolveUrl(c.url) === currentUrl)?.value;
  const perX = img.naturalWidth && shownDensity ? img.naturalWidth / shownDensity : cssWidth;

  // Height/width ratio of the artwork, to turn a srcset width into a full size.
  const rect = img.getBoundingClientRect();
  const ratio = img.naturalWidth ? img.naturalHeight / img.naturalWidth : rect.width ? rect.height / rect.width : 0;
  const sized = (width: number) => (ratio ? { width, height: width * ratio } : undefined);

  list.push(current, img.naturalWidth || cssWidth, 'shown', img.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : undefined);
  for (const attr of LAZY_ATTRS) list.push(img.getAttribute(attr), cssWidth + 0.5);
  for (const c of candidates) {
    const width = c.unit === 'w' ? c.value : c.value * perX;
    list.push(c.url, width, `${c.value}${c.unit}`, c.unit === 'w' || img.naturalWidth ? sized(width) : undefined);
  }
  for (const attr of HIRES_ATTRS) list.push(img.getAttribute(attr), FULL_SIZE, 'full size');

  // Thumbnail wrapped in a link to the full image (lightboxes, galleries).
  const link = img.closest('a[href]') as HTMLAnchorElement | null;
  const linked = link && resolveUrl(link.href);
  if (linked && kindOf(extOf(linked)) === 'image') list.push(linked, FULL_SIZE - 1, 'linked');

  return list.sorted();
}

/** Parse a resolution hint such as "1080p", "720", "1920x1080" or "HD". */
function resolutionHint(text: string | null | undefined): number {
  if (!text) return 0;
  const dims = /(\d{3,4})\s*[x×]\s*(\d{3,4})/.exec(text);
  if (dims) return Math.min(Number(dims[1]), Number(dims[2]));
  const p = /(?:^|[^\d])(\d{3,4})\s*p(?![a-z])/i.exec(text) ?? /^(\d{3,4})$/.exec(text.trim());
  if (p) return Number(p[1]);
  if (/\b(4k|uhd)\b/i.test(text)) return 2160;
  if (/\bfull\s*hd|fhd\b/i.test(text)) return 1080;
  if (/\bhd\b/i.test(text)) return 720;
  if (/\bsd\b/i.test(text)) return 480;
  return 0;
}

/** Every file a <video>/<audio> element can play, best first (by labelled resolution). */
export function mediaElementSources(el: HTMLMediaElement): Source[] {
  const list = new SourceList();
  const playing = el.currentSrc || el.src;
  const video = el instanceof HTMLVideoElement ? el : null;
  const playingHeight = video?.videoHeight ?? 0;
  const aspect = video?.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
  const sized = (height: number) => (video && height > 1 ? { width: height * aspect, height } : undefined);
  list.push(playing, playingHeight || resolutionHint(playing) || 1, 'playing',
    video?.videoWidth ? { width: video.videoWidth, height: video.videoHeight } : sized(resolutionHint(playing)));
  for (const source of el.querySelectorAll('source')) {
    const hint = Math.max(
      ...['size', 'res', 'data-res', 'data-quality', 'label', 'title', 'data-label'].map((a) => resolutionHint(source.getAttribute(a))),
      resolutionHint(source.src),
    );
    list.push(source.src, hint || 0.5, hint ? `${hint}p` : undefined, sized(hint));
  }
  return list.sorted();
}
