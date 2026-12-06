'use strict';
/**
 * Encrypted Volunteer Routing Store + Excel (.xlsx) Import/Export + Conflict Resolution.
 *
 * Security model:
 * - Each volunteer route row stores sensitive fields (userId, volunteerName,
 *   managerUsername, webhookTargetId, note) encrypted at rest with AES-256-GCM
 *   using a 256-bit key stored in PRIVATE_DIR/volunteer-routing.key (mode 0600).
 * - Exact lookups and conflict detection use salted HMAC-SHA256 blind indexes
 *   (user_id_hash, manager_hash) so plaintext UserIDs are never indexed in SQLite.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const { PRIVATE_DIR, SNOWFLAKE } = require('./paths');

const CONFLICT_REASON = 'USERID同时存在于两个管理员的名单当中，需要进一步确认是谁的';
const ROUTING_KEY_FILE = process.env.PANEL_ROUTING_KEY_FILE
  || path.join(PRIVATE_DIR, 'volunteer-routing.key');

let cachedKey = null;

function ensureRoutingKey(keyFile = ROUTING_KEY_FILE) {
  if (cachedKey && keyFile === ROUTING_KEY_FILE) return cachedKey;
  const dir = path.dirname(keyFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  let keyBuf;
  try {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    keyBuf = Buffer.from(raw, 'base64url');
    if (keyBuf.length !== 32) throw new Error('invalid key length');
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.message !== 'invalid key length') throw err;
    keyBuf = crypto.randomBytes(32);
    const tmp = `${keyFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${keyBuf.toString('base64url')}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, keyFile);
  }
  try {
    fs.chmodSync(keyFile, 0o600);
  } catch { /* ignore if read-only in bot process */ }
  if (keyFile === ROUTING_KEY_FILE) cachedKey = keyBuf;
  return keyBuf;
}

function blindHash(kind, value, key = ensureRoutingKey()) {
  return crypto
    .createHmac('sha256', key)
    .update(`${kind}:${String(value || '').trim().toLowerCase()}`)
    .digest('base64url');
}

function encryptRoutePayload(payload, key = ensureRoutingKey()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: 'AES-256-GCM',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  });
}

function decryptRoutePayload(envelopeStr, key = ensureRoutingKey()) {
  const env = typeof envelopeStr === 'string' ? JSON.parse(envelopeStr) : envelopeStr;
  const iv = Buffer.from(env.iv, 'base64url');
  const tag = Buffer.from(env.tag, 'base64url');
  const ct = Buffer.from(env.ct, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

function isBoss(role) {
  return role === 'root' || role === 'admin';
}

function isManagerOrBoss(role) {
  return role === 'root' || role === 'admin' || role === 'manager';
}

function normalizeUserId(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'object') {
    if (raw.text !== undefined) raw = raw.text;
    else if (raw.result !== undefined) raw = raw.result;
    else if (Array.isArray(raw.richText)) raw = raw.richText.map((r) => r.text).join('');
  }
  const str = String(raw).trim().replace(/^['"`\s]+|['"`\s]+$/g, '');
  if (!str) return '';
  if (/^\d{17,20}$/.test(str)) return str;
  // Strip accidental trailing .0 from numeric Excel cells
  const cleaned = str.replace(/\.0+$/, '');
  return /^\d{17,20}$/.test(cleaned) ? cleaned : '';
}

function cellText(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'object') {
    if (raw.text !== undefined) return String(raw.text).trim();
    if (raw.result !== undefined) return String(raw.result).trim();
    if (Array.isArray(raw.richText)) return raw.richText.map((r) => r.text || '').join('').trim();
  }
  return String(raw).trim();
}

function readAllRoutesDecrypted(db, key = ensureRoutingKey()) {
  const rows = db
    .prepare('SELECT id, user_id_hash, manager_hash, encrypted_payload, created_by, created_at, updated_at FROM volunteer_routes ORDER BY updated_at DESC, created_at DESC')
    .all();
  const decoded = [];
  for (const row of rows) {
    try {
      const payload = decryptRoutePayload(row.encrypted_payload, key);
      decoded.push({
        id: row.id,
        userId: String(payload.userId || ''),
        volunteerName: String(payload.volunteerName || ''),
        managerUsername: String(payload.managerUsername || ''),
        webhookTargetId: String(payload.webhookTargetId || ''),
        note: String(payload.note || ''),
        createdBy: row.created_by,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    } catch {
      /* skip corrupted row */
    }
  }
  // Group by userId to detect cross-manager conflicts
  const managersByUser = new Map();
  for (const item of decoded) {
    if (!managersByUser.has(item.userId)) managersByUser.set(item.userId, new Set());
    managersByUser.get(item.userId).add(item.managerUsername);
  }
  return decoded.map((item) => {
    const managers = [...(managersByUser.get(item.userId) || [])];
    const conflict = managers.length > 1;
    return {
      ...item,
      conflict,
      conflictManagers: conflict ? managers : [],
      conflictReason: conflict ? CONFLICT_REASON : null,
    };
  });
}

function listRoutesForViewer(db, viewer) {
  const all = readAllRoutesDecrypted(db);
  if (isBoss(viewer.role)) {
    return all;
  }
  if (viewer.role === 'manager') {
    const me = String(viewer.username || '').toLowerCase();
    // Same UserID visible to BOTH managers when conflicted, plus all own routes
    const myConflictUserIds = new Set(
      all
        .filter((r) => r.conflict && r.conflictManagers.some((m) => m.toLowerCase() === me))
        .map((r) => r.userId),
    );
    return all.filter(
      (r) => r.managerUsername.toLowerCase() === me || myConflictUserIds.has(r.userId),
    );
  }
  return [];
}

function lookupUserRouting(db, userId, keyFile = ROUTING_KEY_FILE) {
  const uid = String(userId || '').trim();
  if (!SNOWFLAKE.test(uid)) {
    return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
  }
  let key;
  try {
    key = ensureRoutingKey(keyFile);
  } catch {
    return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
  }
  const hash = blindHash('uid', uid, key);
  const rows = db
    .prepare('SELECT id, encrypted_payload, created_at, updated_at FROM volunteer_routes WHERE user_id_hash = ? ORDER BY created_at ASC')
    .all(hash);
  if (!rows.length) {
    return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
  }
  const routes = [];
  for (const row of rows) {
    try {
      const payload = decryptRoutePayload(row.encrypted_payload, key);
      if (String(payload.userId) === uid) {
        routes.push({
          id: row.id,
          userId: uid,
          volunteerName: String(payload.volunteerName || ''),
          managerUsername: String(payload.managerUsername || ''),
          webhookTargetId: String(payload.webhookTargetId || ''),
          note: String(payload.note || ''),
        });
      }
    } catch { /* ignore */ }
  }
  const managers = [...new Set(routes.map((r) => r.managerUsername).filter(Boolean))];
  if (managers.length > 1) {
    return {
      status: 'conflict',
      routes,
      managers,
      conflictReason: CONFLICT_REASON,
    };
  }
  if (managers.length === 1) {
    return {
      status: 'matched',
      routes,
      managers,
      manager: managers[0],
      webhookTargetId: routes[0]?.webhookTargetId || '',
      conflictReason: null,
    };
  }
  return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
}

function upsertVolunteerRoute(db, { userId, volunteerName = '', managerUsername, webhookTargetId = '', note = '', actor }) {
  const uid = normalizeUserId(userId);
  if (!uid) throw new Error('UserID 格式无效，需为 17–20 位 Discord 数字 ID');
  const mgr = String(managerUsername || '').trim().slice(0, 64);
  if (!mgr) throw new Error('缺少负责管理员用户名');
  const key = ensureRoutingKey();
  const uidHash = blindHash('uid', uid, key);
  const mgrHash = blindHash('mgr', mgr, key);
  const payload = {
    userId: uid,
    volunteerName: String(volunteerName || '').trim().slice(0, 100),
    managerUsername: mgr,
    webhookTargetId: String(webhookTargetId || '').trim().slice(0, 64),
    note: String(note || '').trim().slice(0, 200),
  };
  const encrypted = encryptRoutePayload(payload, key);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  db.prepare(`
    INSERT INTO volunteer_routes (id, user_id_hash, manager_hash, encrypted_payload, key_version, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?)
    ON CONFLICT(user_id_hash, manager_hash) DO UPDATE SET
      encrypted_payload = excluded.encrypted_payload,
      updated_at = excluded.updated_at
  `).run(id, uidHash, mgrHash, encrypted, actor || mgr, now, now);

  return lookupUserRouting(db, uid);
}

function deleteVolunteerRoute(db, { id, viewer }) {
  const all = readAllRoutesDecrypted(db);
  const target = all.find((r) => r.id === id);
  if (!target) return { deleted: false, reason: 'not_found' };
  if (!isBoss(viewer.role)) {
    const me = String(viewer.username || '').toLowerCase();
    const involved = target.managerUsername.toLowerCase() === me
      || (target.conflict && target.conflictManagers.some((m) => m.toLowerCase() === me));
    if (!involved) return { deleted: false, reason: 'forbidden' };
  }
  db.prepare('DELETE FROM volunteer_routes WHERE id = ?').run(id);
  return { deleted: true, route: target };
}

function resolveHeaderIndex(headers) {
  const norm = headers.map((h) => String(h || '').trim().toLowerCase().replace(/[\s_\-()（）]+/g, ''));
  const find = (candidates) => norm.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));
  return {
    userId: find(['userid', 'discordid', 'discorduserid', '志愿者id', '用户id', 'uid']),
    volunteerName: find(['volunteername', '志愿者姓名', '志愿者名称', '姓名', '名称', 'name', 'nickname', '昵称']),
    manager: find(['manager', 'managerusername', 'admin', '负责管理员', '管理员', '中层', '负责人', '归属管理员', 'owner']),
    webhookTargetId: find(['webhooktargetid', 'webhookid', 'webhook', 'make目标id', 'make目标', '目标id']),
    note: find(['note', 'remark', '备注', '说明']),
  };
}

async function importXlsxBuffer(db, { buffer, viewer, defaultManager = '' }) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error('Excel 文件中没有可用的工作表');

  const headerRow = sheet.getRow(1);
  const headerValues = [];
  for (let c = 1; c <= Math.max(headerRow.cellCount, 10); c += 1) {
    headerValues.push(cellText(headerRow.getCell(c).value));
  }
  const cols = resolveHeaderIndex(headerValues);
  // Fallback positional layout if no recognizable header row
  const hasHeader = cols.userId >= 0;
  const idx = hasHeader ? cols : { userId: 0, volunteerName: 1, manager: 2, webhookTargetId: 3, note: 4 };
  const startRow = hasHeader ? 2 : 1;

  let imported = 0;
  let skipped = 0;
  const errors = [];
  const conflictUsers = new Map();
  const boss = isBoss(viewer.role);

  for (let r = startRow; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const rawUid = row.getCell(idx.userId + 1).value;
    const rawName = idx.volunteerName >= 0 ? row.getCell(idx.volunteerName + 1).value : '';
    const rawMgr = idx.manager >= 0 ? row.getCell(idx.manager + 1).value : '';
    const rawWh = idx.webhookTargetId >= 0 ? row.getCell(idx.webhookTargetId + 1).value : '';
    const rawNote = idx.note >= 0 ? row.getCell(idx.note + 1).value : '';

    if (!cellText(rawUid) && !cellText(rawName) && !cellText(rawMgr)) continue;

    const userId = normalizeUserId(rawUid);
    if (!userId) {
      skipped += 1;
      if (errors.length < 15) errors.push(`第 ${r} 行：UserID 无效（需为 17–20 位数字）`);
      continue;
    }

    let managerUsername = cellText(rawMgr) || String(defaultManager || '').trim() || viewer.username;
    if (!boss) {
      // Middle-tier manager imports into their own roster
      managerUsername = viewer.username;
    }

    const res = upsertVolunteerRoute(db, {
      userId,
      volunteerName: cellText(rawName),
      managerUsername,
      webhookTargetId: cellText(rawWh),
      note: cellText(rawNote),
      actor: viewer.username,
    });
    imported += 1;
    if (res.status === 'conflict') {
      conflictUsers.set(userId, res.managers);
    }
  }

  return {
    imported,
    skipped,
    errors,
    conflicts: [...conflictUsers.entries()].map(([userId, managers]) => ({
      userId,
      managers,
      reason: CONFLICT_REASON,
    })),
  };
}

async function buildTemplateXlsxBuffer(sampleManager = 'admin', locale = 'zh-CN') {
  const en = locale === 'en';
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(en ? 'Volunteer Roster' : '志愿者路由名单');
  sheet.columns = en
    ? [
        { header: 'UserID', key: 'userId', width: 24 },
        { header: 'Volunteer Name', key: 'volunteerName', width: 22 },
        { header: 'Manager', key: 'managerUsername', width: 18 },
        { header: 'Make Target ID (Optional)', key: 'webhookTargetId', width: 26 },
        { header: 'Note (Optional)', key: 'note', width: 36 },
      ]
    : [
        { header: 'UserID', key: 'userId', width: 24 },
        { header: '志愿者姓名', key: 'volunteerName', width: 20 },
        { header: '负责管理员', key: 'managerUsername', width: 18 },
        { header: 'Make目标ID(可选)', key: 'webhookTargetId', width: 22 },
        { header: '备注(可选)', key: 'note', width: 28 },
      ];
  sheet.getRow(1).font = { bold: true };
  sheet.addRow({
    userId: '123456789012345678',
    volunteerName: en ? 'Sample Volunteer A' : '示例志愿者A',
    managerUsername: sampleManager,
    webhookTargetId: '',
    note: en
      ? 'Format UserID as Text so spreadsheet apps do not truncate digits'
      : '请将 UserID 设置为文本格式以免被科学计数法截断',
  });
  sheet.getColumn(1).numFmt = '@';
  const buf = await workbook.xlsx.writeBuffer();
  return Buffer.from(buf);
}

function resolveConflictForRouting(db, { userId, messageId = null, targetManager, resolveRouting = true, viewer }) {
  const uid = normalizeUserId(userId);
  if (!uid) throw new Error('UserID 无效');
  const target = String(targetManager || '').trim();
  if (!target) throw new Error('请选择归属管理员');

  const routing = lookupUserRouting(db, uid);
  const allManagers = new Set(routing.managers.map((m) => m.toLowerCase()));

  // Check if message itself has conflict_managers_json
  if (messageId) {
    const msgRow = db.prepare('SELECT conflict_managers_json FROM received_messages WHERE message_id = ?').get(messageId);
    if (msgRow?.conflict_managers_json) {
      try {
        for (const m of JSON.parse(msgRow.conflict_managers_json)) allManagers.add(String(m).toLowerCase());
      } catch { /* ignore */ }
    }
  }

  if (!isBoss(viewer.role)) {
    const me = String(viewer.username || '').toLowerCase();
    if (!allManagers.has(me)) {
      const err = new Error('无权裁决与您无关的冲突记录');
      err.status = 403;
      throw err;
    }
  }

  const now = new Date().toISOString();
  let updatedMessages = 0;

  if (messageId) {
    const info = db.prepare(`
      UPDATE received_messages
      SET conflict_flag = 0,
          conflict_status = 'resolved',
          routing_manager = ?,
          resolved_by = ?,
          resolved_manager = ?,
          resolved_at = ?,
          make_status = CASE WHEN make_status = 'routing_conflict' THEN 'conflict_resolved' ELSE make_status END
      WHERE message_id = ?
    `).run(target, viewer.username, target, now, messageId);
    updatedMessages = info.changes || 0;
  } else {
    const info = db.prepare(`
      UPDATE received_messages
      SET conflict_flag = 0,
          conflict_status = 'resolved',
          routing_manager = ?,
          resolved_by = ?,
          resolved_manager = ?,
          resolved_at = ?,
          make_status = CASE WHEN make_status = 'routing_conflict' THEN 'conflict_resolved' ELSE make_status END
      WHERE user_id = ? AND conflict_flag = 1
    `).run(target, viewer.username, target, now, uid);
    updatedMessages = info.changes || 0;
  }

  let removedRoutes = 0;
  if (resolveRouting) {
    const key = ensureRoutingKey();
    const uidHash = blindHash('uid', uid, key);
    const keepMgrHash = blindHash('mgr', target, key);
    const delInfo = db.prepare(
      'DELETE FROM volunteer_routes WHERE user_id_hash = ? AND manager_hash != ?',
    ).run(uidHash, keepMgrHash);
    removedRoutes = delInfo.changes || 0;
    // Also mark any remaining pending conflict messages for this userId resolved
    const extraInfo = db.prepare(`
      UPDATE received_messages
      SET conflict_flag = 0,
          conflict_status = 'resolved',
          routing_manager = ?,
          resolved_by = ?,
          resolved_manager = ?,
          resolved_at = ?,
          make_status = CASE WHEN make_status = 'routing_conflict' THEN 'conflict_resolved' ELSE make_status END
      WHERE user_id = ? AND conflict_flag = 1
    `).run(target, viewer.username, target, now, uid);
    updatedMessages += extraInfo.changes || 0;
  }

  return { updatedMessages, removedRoutes, resolvedManager: target, resolvedAt: now };
}

module.exports = {
  CONFLICT_REASON,
  ROUTING_KEY_FILE,
  ensureRoutingKey,
  blindHash,
  encryptRoutePayload,
  decryptRoutePayload,
  isBoss,
  isManagerOrBoss,
  normalizeUserId,
  readAllRoutesDecrypted,
  listRoutesForViewer,
  lookupUserRouting,
  upsertVolunteerRoute,
  deleteVolunteerRoute,
  importXlsxBuffer,
  buildTemplateXlsxBuffer,
  resolveConflictForRouting,
};
