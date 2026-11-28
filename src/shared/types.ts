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
  /** Size on the wire, when the page's resource timing exposes it. */
  bytes?: number;
  alt?: string;
  /** Lighter URL to use for the preview tile (e.g. the rendered srcset candidate, or a video poster). */
  thumb?: string;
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
  urls: string[];
  /** Sub-folder inside the Downloads directory, or null for the browser default. */
  folder: string | null;
}

export interface DownloadResponse {
  ok: number;
  failed: number;
  /** Chrome download IDs for the files that started, so the popup can show progress. */
  started: { url: string; id: number }[];
}
