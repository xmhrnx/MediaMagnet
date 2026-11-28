# MediaMagnet

A Chromium extension (Chrome, Edge, Brave, Arc…) that gathers every image, video and audio file on the page you're viewing into one panel. Nothing downloads until you ask: grab one file, a few, or all of them in a click.

<p>
  <img src="docs/screenshot-light.png" alt="MediaMagnet popup, light theme" width="380">
  <img src="docs/screenshot-dark.png" alt="MediaMagnet popup, dark theme, videos tab" width="380">
  <img src="docs/screenshot-downloads.png" alt="Downloads finished, with Saved badges and a Show in folder button" width="380">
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
| Filter | Type tabs, search box (<kbd>/</kbd> to focus) |
| Sort | **Recently found** (default: whatever the page loaded last, usually what you're looking at), First found, Page order, Largest, Name, File type |
| Rescan | ↻ button or <kbd>R</kbd> (e.g. after scrolling a lazy-loading page) |

While files download, Chrome's download bubble stays closed (it would otherwise cover the popup, and dismissing it closes the popup). Progress shows in the popup instead: a bar above the footer, a **Saving** / **Saved** / **Failed** badge on each tile, and a **Show in folder** button when the batch finishes. The bubble comes back as soon as MediaMagnet's downloads are done. Files you've already downloaded are marked **Saved** the next time you open the popup.

Settings (sliders icon):
- **Save into a site folder**: files go to `Downloads/MediaMagnet/<site>/`. Chrome still picks the file name and extension from the server's response.
- **Keep Chrome's download bubble closed**: see above (on by default).
- **Hide tiny images**: hides images under 64px (icons, spacers).

## Permissions

`activeTab` + `scripting` (read the current page only when you open the popup, no broad host access), `downloads`, `downloads.ui` (hide the download bubble during MediaMagnet's downloads), `storage` (settings). No network requests of its own, no analytics.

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
src/content/collect.ts   page scanner, injected with chrome.scripting
src/popup/popup.ts       popup UI
src/background/background.ts  download queue + folder naming
src/shared/types.ts      shared types
assets/              icon sources (SVG)
scripts/             build + icon rendering
```

## Known limits

- Sites that block hotlinking may refuse downloads or thumbnails, because the request doesn't carry the page's referrer.
- Cross-origin iframes may be skipped: `activeTab` only grants access to the page's own origin.
- Chromium only (uses `downloads.onDeterminingFilename`, CSS `light-dark()`, popover API). Minimum Chrome 125.
