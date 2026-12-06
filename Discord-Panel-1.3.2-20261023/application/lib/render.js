'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { PUBLIC_DIR } = require('./paths');

const LAYOUT = path.join(PUBLIC_DIR, 'layouts', 'app-shell.html');
const layoutCache = new Map();

function loadLayout(name) {
  if (layoutCache.has(name)) return layoutCache.get(name);
  const html = fs.readFileSync(name, 'utf8');
  layoutCache.set(name, html);
  return html;
}

/**
 * Pages may either be:
 * - full HTML documents (legacy / setup) — returned as-is
 * - a body fragment file name like "views/overview.html" composed into the shared shell
 */
function renderPage(pageName) {
  const filePath = path.join(PUBLIC_DIR, pageName);
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.startsWith('<!-- @view')) return raw;

  const metaMatch = raw.match(/^<!-- @view\s+([\s\S]*?)-->/);
  let meta = { page: 'overview', title: 'Discord 志愿者控制台' };
  if (metaMatch) {
    try {
      meta = { ...meta, ...JSON.parse(metaMatch[1]) };
    } catch {
      /* keep defaults */
    }
  }
  const body = raw.slice(metaMatch ? metaMatch[0].length : 0).trim();
  const layout = loadLayout(LAYOUT);
  return layout
    .replace(/\{\{PAGE\}\}/g, meta.page)
    .replace(/\{\{TITLE\}\}/g, meta.title)
    .replace('{{VIEW}}', body);
}

module.exports = { renderPage };
