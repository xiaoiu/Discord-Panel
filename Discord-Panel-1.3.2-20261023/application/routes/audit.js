'use strict';
const { json, readBody } = require('../lib/http-util');
const accounts = require('../lib/accounts-db');
const {
  requireSession,
  requireAdmin,
  checkCsrf,
  clientIp,
} = require('../lib/session');

async function routeAudit(method, pathname, req, res, url) {
  if (!pathname.startsWith('/api/audit') && !pathname.startsWith('/api/password-history')) {
    return false;
  }

  const session = await requireSession(req);

  // password history: self or admin
  if (pathname === '/api/password-history' && method === 'GET') {
    const target = String(url.searchParams.get('username') || session.username);
    if (target !== session.username) requireAdmin(session);
    return json(res, 200, {
      username: target,
      history: accounts.listPasswordHistory(target),
      limit: accounts.PASSWORD_HISTORY_LIMIT,
    });
  }

  requireAdmin(session);

  if (pathname === '/api/audit' && method === 'GET') {
    const limit = Math.min(Number(url.searchParams.get('limit') || 50) || 50, 200);
    const beforeId = url.searchParams.get('beforeId')
      ? Number(url.searchParams.get('beforeId'))
      : undefined;
    return json(res, 200, {
      events: accounts.listAuditLog({ limit, beforeId }),
    });
  }

  if (pathname === '/api/audit' && method === 'POST') {
    // manual annotation (admin)
    checkCsrf(req, session);
    const body = await readBody(req, 16 * 1024);
    const action = String(body.action || '').trim().slice(0, 64);
    if (!action) return false;
    accounts.audit({
      actor: session.username,
      action,
      target: String(body.target || '').slice(0, 128) || null,
      ip: clientIp(req),
      detail: body.detail && typeof body.detail === 'object' ? body.detail : { note: String(body.note || '') },
    });
    return json(res, 201, { ok: true });
  }

  return false;
}

module.exports = { routeAudit };
