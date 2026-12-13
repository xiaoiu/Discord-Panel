'use strict';
const { HttpError, json, readBody } = require('../lib/http-util');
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

  if (pathname === '/api/password-history' && method === 'GET') {
    const target = String(url.searchParams.get('username') || session.username).trim();
    if (target.toLowerCase() !== session.username.toLowerCase()) requireAdmin(session);
    return json(res, 200, {
      username: target,
      history: accounts.listPasswordHistory(target),
      limit: accounts.PASSWORD_HISTORY_LIMIT,
    });
  }

  requireAdmin(session);

  if (pathname === '/api/audit' && method === 'GET') {
    // SEC-18: Clamp limit strictly to [1, 200] (prevents SQLite LIMIT -1 full-table dump)
    const rawLimit = Number.parseInt(String(url.searchParams.get('limit') || '50'), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
    const rawBefore = url.searchParams.get('beforeId');
    let beforeId;
    if (rawBefore !== null && rawBefore !== '') {
      const parsedBefore = Number.parseInt(String(rawBefore), 10);
      if (!Number.isFinite(parsedBefore) || parsedBefore <= 0) {
        throw new HttpError(400, '审计分页游标无效');
      }
      beforeId = parsedBefore;
    }
    return json(res, 200, {
      events: accounts.listAuditLog({ limit, beforeId }),
    });
  }

  if (pathname === '/api/audit' && method === 'POST') {
    checkCsrf(req, session);
    const body = await readBody(req, 16 * 1024);
    const rawAction = String(body.action || '').trim().replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
    if (!rawAction) throw new HttpError(400, '缺少操作类型');
    // SEC-18: Namespace manual annotations under `manual.` to prevent spoofing system audit events
    const safeAction = rawAction.startsWith('manual.') ? rawAction : `manual.${rawAction}`;
    accounts.audit({
      actor: session.username,
      action: safeAction,
      target: String(body.target || '').slice(0, 128) || null,
      ip: clientIp(req),
      detail: body.detail && typeof body.detail === 'object' ? body.detail : { note: String(body.note || '') },
    });
    return json(res, 201, { ok: true });
  }

  return false;
}

module.exports = { routeAudit };
