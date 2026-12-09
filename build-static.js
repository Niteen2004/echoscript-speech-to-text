#!/usr/bin/env node
/**
 * Build a single-file static version of the app into docs/index.html.
 *
 * The static build has no backend: the front end detects that the API is
 * unreachable and stores transcripts in IndexedDB instead. That makes the
 * same UI deployable to GitHub Pages, Netlify, Cloudflare Pages or any
 * static host.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let html = read('public/index.html');
const css = read('public/styles.css');
const js = read('public/app.js');

html = html.replace(
  '<link rel="stylesheet" href="styles.css" />',
  '<style>\n' + css + '\n</style>'
);
html = html.replace(
  '<script src="app.js"></script>',
  '<script>\n' + js + '\n</script>'
);

fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
fs.writeFileSync(path.join(root, 'docs', 'index.html'), html);
fs.writeFileSync(path.join(root, 'docs', '.nojekyll'), '');

const kb = (Buffer.byteLength(html) / 1024).toFixed(1);
console.log('docs/index.html written (' + kb + ' kB, self-contained)');
