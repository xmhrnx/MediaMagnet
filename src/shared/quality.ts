import type { MediaItem } from './types';
import { upgradeCandidates } from './upgrade';

export type Quality = 'best' | 'shown' | 'smallest';

export const QUALITY_LABEL: Record<Quality, string> = {
  best: 'Best quality',
  shown: 'As shown on page',
  smallest: 'Smallest file',
};

type Downloadable = Pick<MediaItem, 'url' | 'kind'> & Partial<Pick<MediaItem, 'sources' | 'shown'>>;

/**
 * The URLs to try, in order, for one item. The first is the one we want; the rest are
 * fallbacks the background worker uses if a download fails (e.g. a guessed original that
 * doesn't exist), so every chain ends with versions the page itself is known to serve.
 */
export function downloadChain(item: Downloadable, quality: Quality): string[] {
  const page = item.sources?.length ? item.sources.map((s) => s.url) : [item.url];
  const best = page[0] ?? item.url;
  let chain: string[];
  if (quality === 'shown') chain = [item.shown ?? best, ...page];
  else if (quality === 'smallest') chain = [...page].reverse();
  else chain = [...(item.kind === 'image' ? upgradeCandidates(best) : []), ...page];
  return [...new Set(chain)];
}
