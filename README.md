# MediaMagnet

A Chromium extension (Chrome, Edge, Brave, Arc…) that gathers every image, video and audio file on the page you're viewing into one panel. Nothing downloads until you ask: grab one file, a few, or all of them in a click.

<p>
  <img src="docs/screenshot-light.png" alt="MediaMagnet popup, light theme" width="380">
  <img src="docs/screenshot-dark.png" alt="MediaMagnet popup, dark theme, videos tab" width="380">
  <img src="docs/screenshot-downloads.png" alt="Downloads finished, with Saved badges and a Show in folder button" width="380">
  <img src="docs/screenshot-page-button.png" alt="Download button on an image in a web page" width="330">
</p>

## What it finds

- `<img>`, including the largest `srcset` candidate and lazy-load attributes (`data-src`, `data-srcset`, `data-original`)
- `<video>` / `<audio>` and their `<source>` children, plus video posters
- CSS background images
- Inline `<svg>` artwork (48px and up)
- `og:image` / `twitter:image` and direct `og:video` / `og:audio` files
- Links that point straight at media files
- Media the page fetched that isn't in the DOM (via resource timing), which also provides file sizes

"Found" time comes from the page's resource timing (when each file was fetched). The first time the popup runs on a page it also raises the browser's 250-entry timing buffer so later finds are timed precisely; anything that appears between two opens of the popup counts as newest.

The grid is virtualised: only the tiles near the viewport exist in the DOM, so pages with thousands of files stay responsive.

Tracking pixels, the smaller `srcset` variants and broken (4xx/5xx) requests are skipped. Players backed by `blob:`/MSE, HLS (`.m3u8`) or DASH (`.mpd`) streams can't be saved as a single file; the popup tells you how many it found.

## Using it

Click the toolbar icon or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd>.

| Action | How |
| --- | --- |
| Select / unselect | Click a tile. <kbd>Shift</kbd>+click selects a range |
| Select all / clear | **Select all** button, <kbd>Ctrl/⌘</kbd>+<kbd>A</kbd>, <kbd>Esc</kbd> |
| Download | **Download N** (selected) or **Download all N** (nothing selected); <kbd>Ctrl/⌘</kbd>+<kbd>Enter</kbd> |
| Single file | Hover a tile → download button |
| Preview / play | Hover → expand button, or double-click a tile |
| Filter | Type tabs, search box (<kbd>/</kbd> to focus), **Size** button for dimensions |
| Sort | **Recently found** (default: whatever the page loaded last, usually what you're looking at), First found, Page order, Largest (by pixel area), Name, File type |
| Rescan | ↻ button or <kbd>R</kbd> (e.g. after scrolling a lazy-loading page) |

While files download, Chrome's download bubble stays closed (it would otherwise cover the popup, and dismissing it closes the popup). Progress shows in the popup instead: a bar above the footer, a **Saving** / **Saved** / **Failed** badge on each tile, and a **Show in folder** button when the batch finishes. The bubble comes back as soon as MediaMagnet's downloads are done. Files you've already downloaded are marked **Saved** the next time you open the popup.

### Size filter

The **Size** button next to the search box filters images and videos by dimensions: presets (Medium ≥ 500×300, Large ≥ 1000×600, Full HD, 4K), a custom minimum width and height, and orientation (landscape, portrait, square). **Include unknown sizes** decides whether files whose size couldn't be read are kept. Audio is never filtered out. The button shows the active filter, e.g. `W 1500+` or `Portrait`.

Sizes come from the page's own markup where possible, and images the page has already loaded are measured, so **Largest first** and the size filter work on CSS backgrounds and linked images too. A tile reading `≥ 800×600` is a lower bound: a bigger version exists but its exact size isn't known.

### Download quality

Pages often hold several versions of the same file. MediaMagnet keeps them together as one tile ("3 sizes") and the **Download quality** setting picks which one to save:

- **Best quality** (default): the largest version the page offers (`srcset` / `<picture>` sizes, labelled `<video>` resolutions such as 1080p, zoom/full-size attributes like `data-zoom-image`, and thumbnails linked to their full image). For images on well-known hosts it first tries the original upload behind a resized copy: WordPress, Wikimedia, Twitter/X, Pinterest, Google (Photos/Blogger), Shopify, Reddit, Imgur, YouTube thumbnails, Amazon, Unsplash, imgix, Cloudinary, Medium, Wix, Squarespace and Discord.
- **As shown on page**: exactly what the page is displaying.
- **Smallest file**.

If a version fails (a guessed original that doesn't exist, a server error, or a web page served instead of the file), MediaMagnet quietly moves on to the next best one, so a download never ends up worse than what's on the page. The preview dialog says which version will be saved.

### Download buttons on pages

Turn on **Download buttons on pages** in settings and a download button appears in the corner of any image or video you hover, on any site, without opening the popup. It follows the quality setting, shows Saving / Saved on the button, and doesn't trigger the page's own links or lightboxes. It works on images covered by transparent overlays or links (Instagram-style grids, card covers), inside open shadow DOM, and on large CSS background images; icons under 80×60 are skipped. This needs access to the sites you visit, so Chrome asks for that permission when you switch it on; switching it off removes the buttons and gives the permission back.

### Settings

Settings (sliders icon):
- **Download quality**: Best quality / As shown on page / Smallest file (see above).
- **Download buttons on pages**: see above (off by default).
- **Save into a site folder**: files go to `Downloads/MediaMagnet/<site>/`. Chrome still picks the file name and extension from the server's response.
- **Keep Chrome's download bubble closed**: see above (on by default).
- **Hide tiny images**: hides images under 64px (icons, spacers).

## Permissions

`activeTab` + `scripting` (read the current page only when you open the popup), `downloads`, `downloads.ui` (hide the download bubble during MediaMagnet's downloads), `storage` (settings).

Optional: access to all sites, requested only if you turn on **Download buttons on pages** and released when you turn it off. No network requests of its own, no analytics.

## Development

```bash
npm install
```

```bash
npm run build
```

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and pick the `dist/` folder.

```bash
npm run dev
```

rebuilds TypeScript on change (reload the extension afterwards). `npm run icons` re-renders the PNG icons from `assets/*.svg` (needs Playwright).

### Layout

```
public/              manifest, popup.html, popup.css, icons (copied to dist/)
src/content/collect.ts   page scanner, injected with chrome.scripting (dist/collect.js)
src/content/overlay.ts   on-page download buttons (optional content script)
src/popup/popup.ts       popup UI
src/background/background.ts  download queue, quality fallbacks, folder naming, bubble control
src/shared/media.ts      finds every version of an image/video on the page
src/shared/upgrade.ts    URL rules for originals on common image hosts
src/shared/quality.ts    picks the download order for the quality setting
src/shared/types.ts      shared types
assets/              icon sources (SVG)
scripts/             build + icon rendering
```

## Known limits

- Sites that block hotlinking may refuse downloads or thumbnails, because the request doesn't carry the page's referrer.
- Cross-origin iframes may be skipped: `activeTab` only grants access to the page's own origin.
- Chromium only (uses `downloads.onDeterminingFilename`, CSS `light-dark()`, popover API). Minimum Chrome 125.
