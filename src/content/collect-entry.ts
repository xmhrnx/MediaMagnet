// Entry for dist/collect.js. Built as an IIFE whose global is `__mediaMagnetCollect`;
// scripts/build.mjs appends `__mediaMagnetCollect.run();` so that call is the script's
// final expression, which chrome.scripting.executeScript returns as the injection result.
import { collectMedia } from './collect';

export const run = collectMedia;
