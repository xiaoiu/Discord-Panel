'use strict';

const FORBIDDEN_COOKIE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function secureHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://cdn.discordapp.com https://media.discordapp.net; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

function safeDecodeURIComponent(value) {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const out = Object.create(null);
  for (const item of String(req?.headers?.cookie || '').split(';')) {
    const i = item.indexOf('=');
    if (i <= 0) continue;
    const rawKey = item.slice(0, i).trim();
    if (!rawKey || FORBIDDEN_COOKIE_KEYS.has(rawKey)) continue;
    const decoded = safeDecodeURIComponent(item.slice(i + 1).trim());
    if (decoded !== null) {
      out[rawKey] = decoded;
    }
  }
  return out;
}

async function readBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('non_object_json');
    }
    return parsed;
  } catch {
    throw new HttpError(400, '请求格式无效');
  }
}

module.exports = {
  HttpError,
  json,
  secureHeaders,
  safeDecodeURIComponent,
  parseCookies,
  readBody,
};
