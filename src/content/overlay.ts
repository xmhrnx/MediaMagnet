// On-page download buttons: hover an image or video and a MediaMagnet button appears in its corner.
// Registered dynamically (see shared/overlay-registration.ts) once the user enables it in settings.

import { imageSources, mediaElementSources } from '../shared/media';
import { downloadChain, QUALITY_LABEL, type Quality } from '../shared/quality';
import type { DownloadEvent, DownloadRequest, DownloadResponse, MediaKind } from '../shared/types';

interface OverlaySettings {
  showOverlay: boolean;
  quality: Quality;
  subfolder: boolean;
}

const MIN_IMAGE = { w: 120, h: 80 };
const MIN_VIDEO = { w: 160, h: 90 };
const INSET = 8;
const SIZE = 34;

const scope = globalThis as typeof globalThis & { __mediaMagnetOverlay?: boolean };

if (!scope.__mediaMagnetOverlay && /^https?:$/.test(location.protocol)) {
  scope.__mediaMagnetOverlay = true;
  void start();
}

async function start() {
  const settings = (await chrome.storage.local.get({ showOverlay: false, quality: 'best', subfolder: true })) as OverlaySettings;
  let overlay: Overlay | null = settings.showOverlay ? new Overlay(settings) : null;

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, change] of Object.entries(changes)) {
      (settings as unknown as Record<string, unknown>)[key] = change.newValue;
    }
    if (settings.showOverlay && !overlay) overlay = new Overlay(settings);
    else if (!settings.showOverlay && overlay) {
      overlay.destroy();
      overlay = null;
    }
    overlay?.refreshLabel();
  });

  chrome.runtime.onMessage.addListener((message: DownloadEvent) => {
    if (message?.type === 'mm:download-event') overlay?.onDownloadEvent(message);
  });
}

const ICONS = {
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>',
  done: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  failed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
};

const STYLE = `
  :host { all: initial; }
  .wrap {
    position: fixed; top: 0; left: 0; z-index: 2147483647;
    display: flex; align-items: center; gap: 6px; flex-direction: row-reverse;
    pointer-events: none; opacity: 0; translate: 0 -3px; scale: .9; transform-origin: top right;
    transition: opacity .14s, translate .18s cubic-bezier(.2,.8,.2,1), scale .18s cubic-bezier(.2,.8,.2,1);
    font: 600 12px/1.3 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  .wrap.on { opacity: 1; translate: 0 0; scale: 1; }
  .wrap.on button { pointer-events: auto; }
  button {
    all: unset; box-sizing: border-box; display: grid; place-items: center;
    width: ${SIZE}px; height: ${SIZE}px; border-radius: 11px; cursor: pointer; color: #fff;
    background: linear-gradient(135deg, #5b5bff, #a341f5 55%, #ff4d8d);
    box-shadow: 0 6px 16px -4px rgb(60 10 140 / .55), inset 0 0 0 1px rgb(255 255 255 / .28);
    transition: scale .15s, box-shadow .15s, background .2s;
  }
  button:hover { scale: 1.08; box-shadow: 0 8px 20px -4px rgb(255 77 141 / .55), inset 0 0 0 1px rgb(255 255 255 / .35); }
  button:active { scale: .96; }
  button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
  svg { width: 17px; height: 17px; }
  .tip {
    padding: 5px 9px; border-radius: 8px; white-space: nowrap; color: #fff;
    background: rgb(17 12 40 / .86); box-shadow: 0 4px 14px rgb(0 0 0 / .25);
    opacity: 0; translate: 4px 0; transition: opacity .14s, translate .14s;
  }
  .wrap:has(button:hover) .tip, .wrap.busy .tip, .wrap.done .tip, .wrap.failed .tip { opacity: 1; translate: 0 0; }
  .wrap.busy button { background: rgb(17 12 40 / .86); }
  .wrap.busy button svg { display: none; }
  .wrap.busy button::after {
    content: ""; width: 16px; height: 16px; border-radius: 50%;
    border: 2px solid rgb(255 255 255 / .3); border-top-color: #fff; animation: spin .7s linear infinite;
  }
  .wrap.done button { background: #12b981; }
  .wrap.failed button { background: #e23d6c; }
  @keyframes spin { to { rotate: 1turn; } }
  @media (prefers-reduced-motion: reduce) { .wrap, .tip, button { transition: none; } }
`;

type Status = 'idle' | 'busy' | 'done' | 'failed';

class Overlay {
  private host = document.createElement('mediamagnet-overlay');
  private wrap: HTMLDivElement;
  private button: HTMLButtonElement;
  private tip: HTMLSpanElement;
  private target: HTMLImageElement | HTMLVideoElement | null = null;
  private frame = 0;
  private hideTimer = 0;
  private pointer = { x: -1, y: -1 };
  /** Download status per media key, so the button reflects it when you hover that media again. */
  private status = new Map<string, Status>();
  private idToKey = new Map<number, string>();
  /** Events that arrived before sendMessage returned the download's id (very fast downloads). */
  private early = new Map<number, DownloadEvent>();
  private abort = new AbortController();

  constructor(private settings: OverlaySettings) {
    const shadow = this.host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>${STYLE}</style><div class="wrap"><button type="button"></button><span class="tip"></span></div>`;
    this.wrap = shadow.querySelector('.wrap')!;
    this.button = shadow.querySelector('button')!;
    this.tip = shadow.querySelector('.tip')!;
    this.button.innerHTML = ICONS.download;
    document.documentElement.append(this.host);

    const opts = { capture: true, passive: true, signal: this.abort.signal };
    window.addEventListener('pointermove', (e) => this.onPointer(e), opts);
    window.addEventListener('scroll', () => this.schedule(), opts);
    window.addEventListener('resize', () => this.schedule(), opts);
    document.addEventListener('pointerleave', () => this.hideSoon(), { signal: this.abort.signal });
    this.button.addEventListener('click', (e) => this.onClick(e), { signal: this.abort.signal });
    // Don't let the page's own handlers (lightboxes, links) react to clicks on the button.
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'dblclick', 'contextmenu'] as const) {
      this.button.addEventListener(type, (e) => e.stopPropagation(), { signal: this.abort.signal });
    }
    this.refreshLabel();
  }

  destroy() {
    this.abort.abort();
    cancelAnimationFrame(this.frame);
    this.host.remove();
  }

  private onPointer(event: PointerEvent) {
    this.pointer = { x: event.clientX, y: event.clientY };
    this.schedule();
  }

  private schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.update();
    });
  }

  private update() {
    const { x, y } = this.pointer;
    if (x < 0) return;
    let found: HTMLImageElement | HTMLVideoElement | null = null;
    for (const el of document.elementsFromPoint(x, y)) {
      if (el === this.host) {
        found = this.target; // pointer is on our own button
        break;
      }
      const media = el instanceof HTMLPictureElement ? el.querySelector('img') : el;
      if (media instanceof HTMLImageElement || media instanceof HTMLVideoElement) {
        if (this.eligible(media)) found = media;
        break;
      }
    }

    if (!found) return this.hideSoon();
    clearTimeout(this.hideTimer);
    if (found !== this.target) {
      this.target = found;
      this.applyStatus();
    }
    this.place();
  }

  private eligible(media: HTMLImageElement | HTMLVideoElement): boolean {
    const rect = media.getBoundingClientRect();
    const min = media instanceof HTMLVideoElement ? MIN_VIDEO : MIN_IMAGE;
    if (rect.width < min.w || rect.height < min.h) return false;
    return this.sourcesOf(media).length > 0;
  }

  private sourcesOf(media: HTMLImageElement | HTMLVideoElement) {
    return media instanceof HTMLImageElement ? imageSources(media) : mediaElementSources(media);
  }

  private place() {
    if (!this.target?.isConnected) return this.hide();
    const rect = this.target.getBoundingClientRect();
    const top = Math.min(Math.max(rect.top, 0) + INSET, innerHeight - SIZE - INSET);
    const right = Math.max(Math.min(rect.right, innerWidth) - INSET, SIZE + INSET);
    if (rect.bottom < SIZE || rect.top > innerHeight - SIZE) return this.hide();
    this.wrap.style.top = `${Math.round(top)}px`;
    this.wrap.style.left = `${Math.round(right - this.wrap.offsetWidth)}px`;
    this.wrap.classList.add('on');
  }

  private hideSoon() {
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => this.hide(), 220);
  }

  private hide() {
    this.wrap.classList.remove('on');
    this.target = null;
  }

  private keyOf(media: HTMLImageElement | HTMLVideoElement): string | null {
    return this.sourcesOf(media)[0]?.url ?? null;
  }

  refreshLabel() {
    this.applyStatus();
  }

  private applyStatus() {
    const key = this.target && this.keyOf(this.target);
    const status = (key && this.status.get(key)) || 'idle';
    this.wrap.classList.remove('busy', 'done', 'failed');
    if (status !== 'idle') this.wrap.classList.add(status);
    this.button.innerHTML = status === 'done' ? ICONS.done : status === 'failed' ? ICONS.failed : ICONS.download;
    const label =
      status === 'busy' ? 'Saving…'
      : status === 'done' ? 'Saved'
      : status === 'failed' ? 'Download failed · click to retry'
      : `Download · ${QUALITY_LABEL[this.settings.quality] ?? QUALITY_LABEL.best}`;
    this.tip.textContent = label;
    this.button.setAttribute('aria-label', label);
    if (this.wrap.classList.contains('on')) this.place(); // tip width changed
  }

  private setStatus(key: string, status: Status) {
    this.status.set(key, status);
    this.applyStatus();
  }

  private async onClick(event: MouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    const media = this.target;
    if (!media) return;
    const sources = this.sourcesOf(media);
    const key = sources[0]?.url;
    if (!key || this.status.get(key) === 'busy') return;

    const kind: MediaKind = media instanceof HTMLImageElement ? 'image' : 'video';
    const shown = media instanceof HTMLImageElement ? media.currentSrc || media.src : media.currentSrc;
    const chain = downloadChain({ url: key, kind, sources, shown }, this.settings.quality);
    const host = location.hostname.replace(/^www\./, '').replace(/[^a-z0-9.-]+/gi, '_') || 'page';
    const request: DownloadRequest = {
      type: 'mm:download',
      items: [{ key, chain }],
      folder: this.settings.subfolder ? `MediaMagnet/${host}` : null,
    };

    this.setStatus(key, 'busy');
    try {
      const result: DownloadResponse = await chrome.runtime.sendMessage(request);
      const started = result.started[0];
      if (!started) return this.setStatus(key, 'failed');
      this.idToKey.set(started.id, key);
      const early = this.early.get(started.id);
      if (early) {
        this.early.delete(started.id);
        this.onDownloadEvent(early);
      }
    } catch {
      this.setStatus(key, 'failed');
    }
  }

  onDownloadEvent(event: DownloadEvent) {
    const key = this.idToKey.get(event.id);
    if (!key) {
      if (this.early.size < 50) this.early.set(event.id, event);
      return;
    }
    this.idToKey.delete(event.id);
    if (event.state === 'retrying' && event.nextId !== undefined) this.idToKey.set(event.nextId, key);
    else this.setStatus(key, event.state === 'complete' ? 'done' : 'failed');
  }
}
