export type MediaKind = 'image' | 'video' | 'audio';

export type MediaOrigin =
  | 'img'
  | 'video'
  | 'audio'
  | 'poster'
  | 'css'
  | 'svg'
  | 'meta'
  | 'link'
  | 'network';

/** One version of a media file the page offers (a srcset size, a <source> resolution…). */
export interface Source {
  url: string;
  /** Higher is better: pixel width for images, height (e.g. 1080) for video. */
  score: number;
  label?: string;
  /** Pixel size when the page reveals it (loaded image, srcset width, labelled video resolution). */
  width?: number;
  height?: number;
}

export interface MediaItem {
  url: string;
  kind: MediaKind;
  /** Lower-case file extension without the dot, or '' when unknown. */
  ext: string;
  origin: MediaOrigin;
  /** Position on the page, used for "page order" sorting. */
  order: number;
  /** When the page first loaded or showed this file (epoch ms), used for "recently found" sorting. */
  foundAt: number;
  width?: number;
  height?: number;
  /** True when width/height is a lower bound (a full-size version we haven't measured). */
  approx?: boolean;
  /** Size on the wire, when the page's resource timing exposes it. */
  bytes?: number;
  alt?: string;
  /** Lighter URL to use for the preview tile (e.g. the rendered srcset candidate, or a video poster). */
  thumb?: string;
  /** The version currently displayed/playing on the page, when it differs from `url`. */
  shown?: string;
  /** Every version the page offers, best first (includes `url`). Omitted when there is only one. */
  sources?: Source[];
}

export interface CollectResult {
  items: MediaItem[];
  /** Media elements backed by blob:/MSE/HLS streams, which can't be saved as a file. */
  streams: number;
  title: string;
  host: string;
}

export interface DownloadRequest {
  type: 'mm:download';
  /** `key` identifies the item (its MediaItem url); `chain` is the URLs to try in order. */
  items: { key: string; chain: string[] }[];
  /** Sub-folder inside the Downloads directory, or null for the browser default. */
  folder: string | null;
}

export interface DownloadResponse {
  ok: number;
  failed: number;
  /** Chrome download IDs for the files that started, so the popup can show progress. */
  started: { key: string; id: number }[];
}

/** Broadcast by the background worker as tracked downloads progress (to the popup and the page). */
export interface DownloadEvent {
  type: 'mm:download-event';
  key: string;
  id: number;
  state: 'retrying' | 'complete' | 'failed';
  /** For 'retrying': the download that replaced `id`. */
  nextId?: number;
}
