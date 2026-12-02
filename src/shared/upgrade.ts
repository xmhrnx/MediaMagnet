// Known URL patterns where an image host serves a resized copy and the original is one rewrite away.
// These are guesses: the background worker falls back to the next candidate if one fails,
// so each rule only needs to be right most of the time, never to be the only option.

/** Likely higher-quality versions of `raw`, best first (never includes `raw` itself). */
export function upgradeCandidates(raw: string): string[] {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return [];
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return [];

  const out: string[] = [];
  const host = u.hostname;
  const path = u.pathname;
  const add = (next: URL | string) => {
    const href = String(next);
    if (href !== raw && !out.includes(href)) out.push(href);
  };
  const withPath = (pathname: string, keepQuery = false) => {
    const next = new URL(u.href);
    next.pathname = pathname;
    if (!keepQuery) next.search = '';
    return next;
  };
  const withoutParams = (...names: string[]) => {
    const next = new URL(u.href);
    for (const name of names) next.searchParams.delete(name);
    return next;
  };

  // WordPress resized copies: photo-300x200.jpg → photo.jpg
  if (path.includes('/wp-content/uploads/')) {
    const original = path.replace(/-\d{2,5}x\d{2,5}(?=\.[a-z0-9]+$)/i, '');
    if (original !== path) add(withPath(original));
    else if (u.search) add(withPath(path)); // Jetpack/Photon ?resize=… / ?w=…
  }

  // Wikimedia thumbnails: /thumb/a/ab/File.jpg/220px-File.jpg → /a/ab/File.jpg
  if (host === 'upload.wikimedia.org') {
    const m = /^(.*)\/thumb(\/[0-9a-f]\/[0-9a-f]{2}\/[^/]+)\/[^/]+$/.exec(path);
    if (m) add(withPath(m[1]! + m[2]!));
  }

  // Twitter / X: ?name=small → ?name=orig (also the legacy :large suffix)
  if (host === 'pbs.twimg.com' && path.startsWith('/media/')) {
    const next = withPath(path.replace(/:[a-z]+$/i, ''), true);
    next.searchParams.set('name', 'orig');
    add(next);
  }

  // Pinterest: /236x/… → /originals/…, then the largest standard size
  if (host === 'i.pinimg.com') {
    const m = /^\/(\d+x\d*|\d+x)(\/.*)$/.exec(path);
    if (m && m[1] !== 'originals') {
      add(withPath(`/originals${m[2]}`));
      if (m[1] !== '736x') add(withPath(`/736x${m[2]}`));
    }
  }

  // Google Photos / Blogger / YouTube avatars: …=w400-h300-c → …=s0 (original size)
  if (/(^|\.)googleusercontent\.com$|(^|\.)ggpht\.com$|(^|\.)bp\.blogspot\.com$/.test(host)) {
    if (/=[a-z][\w-]*$/i.test(path)) add(withPath(path.replace(/=[a-z][\w-]*$/i, '=s0'), true));
    else if (/\/[swh]\d+(-[a-z0-9-]+)?\//i.test(path)) add(withPath(path.replace(/\/[swh]\d+(-[a-z0-9-]+)?\//i, '/s0/'), true));
  }

  // Shopify: photo_400x.jpg / photo_small.jpg → photo.jpg, and drop ?width=
  if (host === 'cdn.shopify.com' || path.includes('/cdn/shop/')) {
    const original = path.replace(
      /_(\d+x\d*|\d*x\d+|pico|icon|thumb|small|compact|medium|large|grande|1024x1024|2048x2048)(_crop_[a-z]+)?(@\dx)?(?=\.[a-z0-9]+$)/i,
      '',
    );
    const next = withPath(original, true);
    for (const name of ['width', 'height', 'crop']) next.searchParams.delete(name);
    add(next);
  }

  // Reddit previews → the original upload
  if (host === 'preview.redd.it') add(`https://i.redd.it${path}`);

  // Imgur thumbnails: abcdefgm.jpg (size suffix) → abcdefg.jpg
  if (host === 'i.imgur.com') {
    const m = /^\/([A-Za-z0-9]{7})[sbtmlh]\.(\w+)$/.exec(path);
    if (m) add(`https://i.imgur.com/${m[1]}.${m[2]}`);
  }

  // YouTube thumbnails → the 1280×720 version (missing for some old videos; falls back)
  if (/^i\d?\.ytimg\.com$/.test(host)) {
    const m = /^\/vi(?:_webp)?\/([^/]+)\/(?!maxres)[a-z0-9_]*\.(?:jpg|webp)$/i.exec(path);
    if (m) add(`https://i.ytimg.com/vi/${m[1]}/maxresdefault.jpg`);
  }

  // Amazon: photo._AC_SX300_.jpg → photo.jpg
  if (/(^|\.)media-amazon\.com$|(^|\.)ssl-images-amazon\.com$/.test(host)) {
    const original = path.replace(/\._[^/]*_(?=\.[a-z0-9]+$)/i, '');
    if (original !== path) add(withPath(original));
  }

  // Unsplash / imgix: strip resize parameters
  if ((host === 'images.unsplash.com' || host.endsWith('.imgix.net')) && u.search) {
    add(withoutParams('w', 'h', 'q', 'fit', 'crop', 'dpr', 'auto', 'fm', 'cs', 'max-w', 'max-h'));
  }

  // Cloudinary: strip transformation segments (/upload/c_fill,w_400/v123/…)
  if (host === 'res.cloudinary.com' || host.endsWith('.cloudinary.com')) {
    const m = /^(.*\/(?:image|video)\/upload\/)((?:[a-z]{1,3}_[^/]+\/)+)(.*)$/.exec(path);
    if (m) add(withPath(m[1]! + m[3]!, true));
  }

  // Medium: /v2/resize:fit:720/format:webp/1*abc.png or /max/800/1*abc.png → /v2/1*abc.png
  if (host === 'miro.medium.com') {
    const file = path.split('/').pop();
    if (file && path !== `/v2/${file}`) add(withPath(`/v2/${file}`));
  }

  // Wix: /media/abc.jpg/v1/fill/w_400,…/abc.jpg → /media/abc.jpg
  if (host === 'static.wixstatic.com') {
    const m = /^(\/media\/[^/]+)\/v1\//.exec(path);
    if (m) add(withPath(m[1]!));
  }

  // Squarespace: ?format=500w → ?format=original
  if (host.endsWith('squarespace-cdn.com') && u.searchParams.get('format') !== 'original') {
    const next = new URL(u.href);
    next.searchParams.set('format', 'original');
    add(next);
  }

  // Discord media proxy: drop the resize parameters (keep the signature)
  if (host === 'media.discordapp.net') add(withoutParams('width', 'height', 'format', 'quality'));

  return out;
}
