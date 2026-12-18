'use strict';
const { HttpError } = require('./http-util');
const accounts = require('./accounts-db');
const { getHistoryDb, renameWebhookOwnerPrefix } = require('./store');
const { syncSessionUsername } = require('./session');
const { renameRoutingOperatorUsername } = require('./volunteer-routing');

async function renameAccountUsername({ userId, newUsername, actor, ip = null }) {
  const nextName = typeof newUsername === 'string' ? newUsername : '';
  if (!/^[A-Za-z0-9]{2,64}$/.test(nextName) || nextName.toLowerCase() === 'root') {
    throw new HttpError(400, '用户名仅限 2–64 位英文字母或数字，不能使用 root');
  }
  const existing = accounts.getUserById(userId);
  if (!existing || existing.hidden || existing.role === 'root') {
    throw new HttpError(404, '未找到该用户');
  }
  if (existing.username === nextName) {
    return { oldUsername: existing.username, user: existing, changed: false };
  }
  const conflictId = accounts.findUserIdByUsername(nextName);
  if (conflictId && conflictId !== existing.id) {
    throw new HttpError(409, '此用户名已存在');
  }

  const renamed = accounts.renameUserById(existing.id, nextName);
  if (!renamed) {
    throw new HttpError(404, '未找到该用户');
  }

  syncSessionUsername(existing.id, nextName);

  try {
    await renameWebhookOwnerPrefix(renamed.oldUsername, nextName);
  } catch {
    /* ignore if bot config does not exist yet */
  }

  try {
    const historyDb = getHistoryDb();
    if (historyDb) {
      renameRoutingOperatorUsername(historyDb, renamed.oldUsername, nextName);
    }
  } catch {
    /* ignore if history db is not initialized yet */
  }

  accounts.audit({
    actor: actor || nextName,
    action: 'user.rename',
    target: nextName,
    ip,
    detail: { userId: existing.id, from: renamed.oldUsername, to: nextName },
  });

  return { oldUsername: renamed.oldUsername, user: renamed.user, changed: true };
}

module.exports = { renameAccountUsername };
