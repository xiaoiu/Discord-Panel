'use strict';
/**
 * Encrypted Volunteer Routing Store + Excel (.xlsx) Import/Export + Conflict Resolution.
 * Builds on ./routing-core (HKDF-SHA256 subkey separation + AES-256-GCM + Fail-Closed lookup).
 */
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const ExcelJS = require('exceljs');
const routingCore = require('./routing-core');
const {
  normalizeRole,
  isManagerRole,
  isOperatorRole,
  operatorScopeKeys,
  canAccessOperatorScope,
  usernameKey,
} = require('./access-policy');

const {
  CONFLICT_REASON,
  ROUTING_KEY_FILE,
  deriveKeyBundle,
  loadRoutingKey,
  ensureRoutingKey,
  resetRoutingKeyCache,
  blindHash,
  legacyBlindHash,
  blindHashCandidates,
  encryptRoutePayload,
  decryptRoutePayload,
  isBoss,
  isManagerOrBoss,
  lookupUserRouting,
} = routingCore;

const MAX_XLSX_ZIP_ENTRIES = 200;
const MAX_XLSX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_ROWS = 10000;
const WEBHOOK_TARGET_HEADERS = [
  'webhooktargetid', 'webhookid', 'webhook', 'maketargetid', 'make目标id', 'make目标', '目标id',
];

function exposedError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  err.expose = true;
  return err;
}

function runInImmediateTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Inspect ZIP header & Central Directory before passing buffer to ExcelJS
 * to block Zip Bombs, ZIP64 oversized payloads, and non-ZIP files.
 */
function inspectZipSafety(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > 8 * 1024 * 1024) {
    throw exposedError('Excel 文件为空或超过 8 MB 限制');
  }
  if (buffer.readUInt32LE(0) !== 0x04034b50) {
    throw exposedError('仅支持有效的 .xlsx 格式文件');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 near tail
  const minEocdOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (
      buffer.readUInt32LE(i) === 0x06054b50
      && buffer.readUInt16LE(i + 20) === buffer.length - i - 22
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw exposedError('Excel 压缩结构损坏，无法解析');
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0
    || centralDirectoryDisk !== 0
    || entriesOnDisk !== totalEntries
    || totalEntries === 0
    || totalEntries > MAX_XLSX_ZIP_ENTRIES
  ) {
    throw exposedError('Excel 内部条目数量超出安全限制');
  }
  if (
    cdSize === 0xffffffff
    || cdOffset === 0xffffffff
    || cdOffset + cdSize !== eocdOffset
  ) {
    throw exposedError('Excel 压缩目录超出安全限制');
  }

  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalUncompressed = 0;
  let seenEntries = 0;

  while (ptr + 46 <= cdEnd && seenEntries < totalEntries) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) {
      throw exposedError('Excel 压缩目录签名无效');
    }
    const flags = buffer.readUInt16LE(ptr + 8);
    const compressionMethod = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const uncompressedSize = buffer.readUInt32LE(ptr + 24);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const entryEnd = ptr + 46 + nameLen + extraLen + commentLen;

    if (
      compressedSize === 0xffffffff
      || uncompressedSize === 0xffffffff
      || localHeaderOffset === 0xffffffff
      || entryEnd > cdEnd
      || (flags & 0x0001) !== 0
    ) {
      throw exposedError('Excel 压缩条目无效或超出安全限制');
    }

    const fileName = buffer.toString('utf8', ptr + 46, Math.min(cdEnd, ptr + 46 + nameLen));
    if (fileName.includes('..') || path.isAbsolute(fileName) || fileName.startsWith('/') || fileName.startsWith('\\')) {
      throw exposedError('Excel 内部路径不合法');
    }

    const declaredRemaining = MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES - totalUncompressed;
    const maxEntryBytes = Math.min(MAX_XLSX_SINGLE_ENTRY_BYTES, declaredRemaining);
    if (uncompressedSize > maxEntryBytes) {
      throw exposedError('Excel 解压体积超出安全上限');
    }

    if (localHeaderOffset + 30 > cdOffset || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw exposedError('Excel 本地压缩头无效');
    }
    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (
      localMethod !== compressionMethod
      || ((localFlags ^ flags) & 0x0009) !== 0
      || localNameLen !== nameLen
      || dataOffset > cdOffset
      || compressedSize > cdOffset - dataOffset
      || !buffer.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + localNameLen)
        .equals(buffer.subarray(ptr + 46, ptr + 46 + nameLen))
    ) {
      throw exposedError('Excel 本地压缩数据边界无效');
    }

    const compressedData = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let actualUncompressedSize;
    if (compressionMethod === 0) {
      actualUncompressedSize = compressedSize;
    } else if (compressionMethod === 8) {
      try {
        actualUncompressedSize = zlib.inflateRawSync(compressedData, {
          maxOutputLength: maxEntryBytes + 1,
        }).length;
      } catch {
        throw exposedError('Excel 解压内容无效或超出安全上限');
      }
    } else {
      throw exposedError('Excel 使用了不支持的压缩格式');
    }

    if (actualUncompressedSize > maxEntryBytes || actualUncompressedSize !== uncompressedSize) {
      throw exposedError('Excel 实际解压体积与声明不符或超出安全上限');
    }
    totalUncompressed += actualUncompressedSize;
    if (totalUncompressed > MAX_XLSX_TOTAL_UNCOMPRESSED_BYTES) {
      throw exposedError('Excel 解压总体积超出 32 MB 安全上限');
    }

    ptr = entryEnd;
    seenEntries += 1;
  }

  if (seenEntries !== totalEntries || ptr !== cdEnd) {
    throw exposedError('Excel 压缩目录条目不完整');
  }
}

function sanitizeSpreadsheetCell(value) {
  const str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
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
  const bundle = deriveKeyBundle(key);
  const rows = db
    .prepare('SELECT id, user_id_hash, manager_hash, encrypted_payload, created_by, created_at, updated_at FROM volunteer_routes ORDER BY updated_at DESC, created_at DESC')
    .all();
  const decoded = [];
  for (const row of rows) {
    try {
      const payload = decryptRoutePayload(row.encrypted_payload, bundle);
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
      /* skip corrupted row in UI listing */
    }
  }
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

function listRoutesForViewer(db, viewer, users = null) {
  const all = readAllRoutesDecrypted(db);
  if (isBoss(viewer.role)) {
    return all;
  }
  const scope = operatorScopeKeys(viewer, users);
  if (!scope || scope.size === 0) return [];
  const conflictUserIds = new Set(
    all
      .filter((r) => r.conflict && r.conflictManagers.some((m) => scope.has(usernameKey(m))))
      .map((r) => r.userId),
  );
  // The peer row of an in-scope conflict is visible so the conflict can be
  // understood/yielded, but unrelated personnel from other branches are not.
  return all.filter(
    (r) => scope.has(usernameKey(r.managerUsername)) || conflictUserIds.has(r.userId),
  );
}

function resolveCanonicalManager(rawManager, validManagers) {
  const candidate = String(rawManager || '').trim().slice(0, 64);
  if (!candidate) throw exposedError('缺少负责 Operator 用户名');
  if (validManagers instanceof Map) {
    const canonical = validManagers.get(candidate.toLowerCase());
    if (!canonical) {
      throw exposedError('指定的负责 Operator 不存在或不在当前作用域内');
    }
    return canonical;
  }
  return candidate;
}

function validateWebhookTargetId(rawTargetId, validWebhookIds, managerUsername = null, validWebhookOwners = null) {
  const targetId = String(rawTargetId || '').trim().slice(0, 64);
  if (!targetId) return '';
  if (validWebhookIds instanceof Set && !validWebhookIds.has(targetId)) {
    throw exposedError('指定的专属 Make 目标不存在或不在当前作用域内');
  }
  if (validWebhookOwners instanceof Map && managerUsername) {
    const owner = validWebhookOwners.get(targetId);
    if (!owner || usernameKey(owner) !== usernameKey(managerUsername)) {
      throw exposedError('专属 Make 目标必须属于该志愿者的负责 Operator');
    }
  }
  return targetId;
}

function upsertVolunteerRouteCore(db, bundle, {
  userId,
  volunteerName = '',
  managerUsername,
  webhookTargetId = '',
  preserveTargetIfBlank = false,
  note = '',
  actor,
  validManagers = null,
  validWebhookIds = null,
  validWebhookOwners = null,
}) {
  const uid = normalizeUserId(userId);
  if (!uid) throw exposedError('UserID 格式无效，需为 17–20 位 Discord 数字 ID');
  const mgr = resolveCanonicalManager(managerUsername, validManagers);
  let whId = validateWebhookTargetId(webhookTargetId, validWebhookIds, mgr, validWebhookOwners);
  if (preserveTargetIfBlank && !whId) {
    // Read inside the write transaction, after identity and ownership are final.
    // Even a removed target must keep its ID so the bot still fails closed.
    const current = lookupUserRouting(db, uid);
    if (current.status === 'error') throw exposedError('无法读取原有路由，已停止导入', 500);
    const prior = current.routes.find((r) => usernameKey(r.managerUsername) === usernameKey(mgr));
    whId = prior?.webhookTargetId || '';
  }

  const uidHash = blindHash('uid', uid, bundle);
  const mgrHash = blindHash('mgr', mgr, bundle);
  const oldUidHash = legacyBlindHash('uid', uid, bundle);
  const oldMgrHash = legacyBlindHash('mgr', mgr, bundle);

  const payload = {
    userId: uid,
    volunteerName: String(volunteerName || '').trim().slice(0, 100),
    managerUsername: mgr,
    webhookTargetId: whId,
    note: String(note || '').trim().slice(0, 200),
  };
  const encrypted = encryptRoutePayload(payload, bundle);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  // Remove any legacy v1 row for the same (uid, mgr) pair before upserting v2
  if (oldUidHash !== uidHash || oldMgrHash !== mgrHash) {
    db.prepare('DELETE FROM volunteer_routes WHERE user_id_hash = ? AND manager_hash = ?')
      .run(oldUidHash, oldMgrHash);
  }

  db.prepare(`
    INSERT INTO volunteer_routes (id, user_id_hash, manager_hash, encrypted_payload, key_version, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 2, ?, ?, ?)
    ON CONFLICT(user_id_hash, manager_hash) DO UPDATE SET
      encrypted_payload = excluded.encrypted_payload,
      key_version = 2,
      updated_at = excluded.updated_at
  `).run(id, uidHash, mgrHash, encrypted, actor || mgr, now, now);

  return uid;
}

function upsertVolunteerRoute(db, params) {
  const bundle = deriveKeyBundle(ensureRoutingKey());
  const uid = runInImmediateTx(db, () => upsertVolunteerRouteCore(db, bundle, params));
  return lookupUserRouting(db, uid);
}

// Both Excel paths patch the target only when the sheet supplies a value.
// Manual edits can still explicitly clear the target.
function runImportTransaction(db, fn) {
  const bundle = deriveKeyBundle(ensureRoutingKey());
  const saveRow = (params) => upsertVolunteerRouteCore(db, bundle, { ...params, preserveTargetIfBlank: true });
  return runInImmediateTx(db, () => fn(saveRow));
}

function deleteScopedRoute(db, target, viewer, users) {
  if (!target) return { deleted: false, reason: 'not_found' };
  // SEC-04 + hierarchy scope: manager=own, middle=subordinate managers,
  // boss=all. A visible conflict peer row is not deletable cross-branch.
  if (!canAccessOperatorScope(viewer, target.managerUsername, users)) {
    return { deleted: false, reason: 'forbidden' };
  }
  db.prepare('DELETE FROM volunteer_routes WHERE id = ?').run(target.id);
  return { deleted: true, route: target };
}

function deleteVolunteerRoute(db, { id, viewer, users = null }) {
  const target = readAllRoutesDecrypted(db).find((r) => r.id === id);
  return deleteScopedRoute(db, target, viewer, users);
}

function removeMissingRoutes(db, { candidates, keepUserIds, viewer, users }) {
  // Decrypt once inside the import transaction, not once per removal.
  const ids = new Set(candidates.map((r) => r.routeId));
  if (!ids.size) return 0;
  let removed = 0;
  for (const route of readAllRoutesDecrypted(db)) {
    if (!ids.has(route.id) || keepUserIds.has(route.userId)) continue;
    if (deleteScopedRoute(db, route, viewer, users).deleted) removed += 1;
  }
  return removed;
}

function resolveHeaderIndex(headers) {
  const norm = headers.map((h) => String(h || '').trim().toLowerCase().replace(/[\s_\-()（）]+/g, ''));
  const find = (candidates) => norm.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));
  return {
    userId: find(['userid', 'discordid', 'discorduserid', '志愿者id', '用户id', 'uid']),
    volunteerName: find(['volunteername', '志愿者姓名', '志愿者名称', '姓名', '名称', 'name', 'nickname', '昵称']),
    manager: find(['operator', 'operatorusername', 'manager', 'managerusername', 'admin', '负责operator', '负责管理者', '负责管理员', '管理员', '中层', '负责人', '归属管理员', 'owner']),
    webhookTargetId: find(WEBHOOK_TARGET_HEADERS),
    note: find(['note', 'remark', '备注', '说明']),
  };
}

async function importXlsxBuffer(db, {
  buffer,
  viewer,
  defaultManager = '',
  validManagers = null,
  validWebhookIds = null,
  validWebhookOwners = null,
}) {
  inspectZipSafety(buffer);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw exposedError('Excel 文件中没有可用的工作表');
  if (sheet.rowCount > MAX_XLSX_ROWS) {
    throw exposedError(`Excel 行数超过 ${MAX_XLSX_ROWS} 行安全上限`);
  }

  const headerRow = sheet.getRow(1);
  const headerValues = [];
  for (let c = 1; c <= Math.min(Math.max(headerRow.cellCount, 10), 50); c += 1) {
    headerValues.push(cellText(headerRow.getCell(c).value));
  }
  const cols = resolveHeaderIndex(headerValues);
  const hasHeader = cols.userId >= 0;
  const idx = hasHeader ? cols : { userId: 0, volunteerName: 1, manager: 2, webhookTargetId: 3, note: 4 };
  const startRow = hasHeader ? 2 : 1;

  let imported = 0;
  let skipped = 0;
  const errors = [];
  const touchedUids = new Set();
  const boss = isBoss(viewer.role);

  runImportTransaction(db, (saveRow) => {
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

      let managerUsername = cellText(rawMgr) || String(defaultManager || '').trim();
      if (isOperatorRole(viewer.role)) {
        // Operator import flow remains pinned to the operator themself.
        managerUsername = viewer.username;
      } else if (!managerUsername && boss) {
        managerUsername = viewer.username;
      }
      // Middle import: the sheet/default must name a subordinate manager;
      // validManagers is already scope-filtered by the route, so cross-branch
      // rows are skipped by resolveCanonicalManager below.

      try {
        saveRow({
          userId,
          volunteerName: cellText(rawName),
          managerUsername,
          webhookTargetId: cellText(rawWh),
          note: cellText(rawNote),
          actor: viewer.username,
          validManagers,
          validWebhookIds,
          validWebhookOwners,
        });
        imported += 1;
        touchedUids.add(userId);
      } catch (rowErr) {
        skipped += 1;
        if (errors.length < 15) {
          errors.push(`第 ${r} 行：${rowErr.expose ? rowErr.message : '数据校验未通过'}`);
        }
      }
    }
  });

  const conflictUsers = new Map();
  for (const uid of touchedUids) {
    const res = lookupUserRouting(db, uid);
    if (res.status === 'conflict') {
      conflictUsers.set(uid, res.managers);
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

async function buildTemplateXlsxBuffer(sampleManager = 'operator', locale = 'zh-CN') {
  const en = locale === 'en';
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(en ? 'Volunteer Roster' : '志愿者路由名单');
  sheet.columns = en
    ? [
        { header: 'UserID', key: 'userId', width: 24 },
        { header: 'Volunteer Name', key: 'volunteerName', width: 22 },
        { header: 'Operator', key: 'managerUsername', width: 18 },
        { header: 'Make Target ID (Optional)', key: 'webhookTargetId', width: 26 },
        { header: 'Note (Optional)', key: 'note', width: 36 },
      ]
    : [
        { header: 'UserID', key: 'userId', width: 24 },
        { header: '志愿者姓名', key: 'volunteerName', width: 20 },
        { header: '负责 Operator', key: 'managerUsername', width: 18 },
        { header: 'Make目标ID(可选)', key: 'webhookTargetId', width: 22 },
        { header: '备注(可选)', key: 'note', width: 28 },
      ];
  sheet.getRow(1).font = { bold: true };
  sheet.addRow({
    userId: '123456789012345678',
    volunteerName: en ? 'Sample Volunteer A' : '示例志愿者A',
    managerUsername: sanitizeSpreadsheetCell(sampleManager),
    webhookTargetId: '',
    note: en
      ? 'Format UserID as Text so spreadsheet apps do not truncate digits'
      : '请将 UserID 设置为文本格式以免被科学计数法截断',
  });
  sheet.getColumn(1).numFmt = '@';
  const buf = await workbook.xlsx.writeBuffer();
  return Buffer.from(buf);
}

function selectedMessageIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 100
      || ids.some((id) => typeof id !== 'string' || !/^\d{17,20}$/.test(id))
      || new Set(ids).size !== ids.length) {
    throw exposedError('请选择 1 到 100 条不同的消息');
  }
  return ids;
}

function resolveConflictForRouting(db, {
  userId,
  messageId = null,
  messageIds = null,
  enqueue = null,
  targetManager,
  resolveRouting = true,
  viewer,
  validManagers = null,
  users = null,
}) {
  const selected = messageIds !== null ? selectedMessageIds(messageIds)
    : messageId ? selectedMessageIds([messageId]) : [];
  if ((messageId && messageIds !== null) || (enqueue && !selected.length)) {
    throw exposedError('请明确选择需要处理的消息');
  }
  const uid = normalizeUserId(userId);
  if (!uid) throw exposedError('UserID 无效');
  const rawTarget = String(targetManager || '').trim();
  if (!rawTarget) throw exposedError('请选择归属 Operator');
  const target = resolveCanonicalManager(rawTarget, validManagers);
  const bundle = deriveKeyBundle(ensureRoutingKey());

  return runInImmediateTx(db, () => {
    const routing = lookupUserRouting(db, uid);
    if (routing.status === 'error') {
      throw exposedError('路由密钥或加密数据异常，无法执行裁决', 500);
    }

    if (resolveRouting && !selected.length && routing.status === 'matched'
        && usernameKey(routing.manager) !== usernameKey(target)) {
      throw exposedError('当前名单归属已变化，请刷新核对，或取消同步后仅确认消息归属', 409);
    }

    const candidateMap = new Map();
    for (const m of routing.managers) {
      candidateMap.set(String(m).toLowerCase(), m);
    }

    const findPending = db.prepare('SELECT * FROM received_messages WHERE message_id = ?');
    for (const id of selected) {
      const msgRow = findPending.get(id);
      if (!msgRow) throw exposedError('目标冲突消息不存在', 404);
      if (String(msgRow.user_id) !== uid) throw exposedError('消息与 UserID 不匹配', 400);
      if ((!msgRow.conflict_flag && msgRow.conflict_status !== 'pending')
          || msgRow.conflict_status === 'resolved' || msgRow.resolved_at) {
        throw exposedError('冲突已处理，请刷新列表', 409);
      }
      let peers;
      try { peers = JSON.parse(msgRow.conflict_managers_json || '[]'); } catch { peers = null; }
      if (!Array.isArray(peers) || peers.some((name) => typeof name !== 'string' || !name.trim())) {
        throw exposedError('冲突记录无效');
      }
      // A stale browser tab may refer to a conflict which is now settled or
      // involves another branch. Never rewrite a newer roster from that tab.
      if (resolveRouting && (!routing.managers.some((name) => usernameKey(name) === usernameKey(target))
          || routing.managers.some((name) => !peers.some((peer) => usernameKey(peer) === usernameKey(name))))) {
        throw exposedError('当前名单归属已变化，请刷新核对，或取消同步后仅确认消息归属', 409);
      }
      if (!isBoss(viewer.role)) {
        const scope = operatorScopeKeys(viewer, users);
        const inScope = peers.filter((name) => scope?.has(usernameKey(name)));
        if (!inScope.length || (isManagerRole(viewer.role) && inScope.length !== peers.length)) {
          throw exposedError('无权裁决与您无关的冲突记录', 403);
        }
        if (!peers.some((name) => usernameKey(name) === usernameKey(target))) {
          throw exposedError('仅可在当前冲突涉及的 Operator 之间确认归属', 400);
        }
      }
      for (const m of peers) {
        const name = String(m || '').trim();
        if (name && !candidateMap.has(usernameKey(name))) candidateMap.set(usernameKey(name), name);
      }
    }

    if (candidateMap.size === 0) {
      throw exposedError('未找到该 UserID 的待裁决记录', 404);
    }

    const me = String(viewer.username || '').toLowerCase();
    const targetLower = target.toLowerCase();

    if (!isBoss(viewer.role)) {
      if (!candidateMap.has(targetLower)) {
        throw exposedError('仅可在当前冲突涉及的 Operator 之间确认归属', 400);
      }
      const scope = operatorScopeKeys(viewer, users);
      const candidatesInScope = [...candidateMap.keys()]
        .filter((candidate) => scope?.has(candidate));
      if (candidatesInScope.length === 0) {
        throw exposedError('无权裁决与您无关的冲突记录', 403);
      }
      if (isOperatorRole(viewer.role)) {
        if (!candidateMap.has(me)) {
          throw exposedError('无权裁决与您无关的冲突记录', 403);
        }
        // SEC-04: an operator may yield ownership to the peer, but cannot
        // unilaterally claim contested ownership and wipe the peer's roster.
        if (targetLower === me) {
          throw exposedError('Operator 只能放弃、把志愿者让给对方，不能自己认领；想归入自己名下，请由 Manager 或 Founder 确认', 403);
        }
      } else if (isManagerRole(viewer.role)) {
        const allCandidatesInScope = [...candidateMap.keys()]
          .every((candidate) => scope?.has(candidate));
        if (!allCandidatesInScope) {
          throw exposedError('跨 Manager 冲突仅可由 Founder 最终裁决', 403);
        }
      } else {
        throw exposedError('无权裁决冲突记录', 403);
      }
    }

    const now = new Date().toISOString();
    // Preserve the legacy "resolve roster" request. New batch requests
    // always restrict history changes to their explicit message IDs.
    const affected = messageIds !== null || !resolveRouting ? selected : [];
    const restrict = affected.length ? ` AND message_id IN (${affected.map(() => '?').join(',')})` : '';
    const markResolved = db.prepare(`
      UPDATE received_messages
      SET conflict_flag = 0, conflict_status = 'resolved', routing_manager = ?,
          resolved_by = ?, resolved_manager = ?, resolved_at = ?,
          make_status = CASE WHEN make_status = 'routing_conflict' THEN 'conflict_resolved' ELSE make_status END
      WHERE user_id = ? AND (conflict_flag = 1 OR conflict_status = 'pending')${restrict}
    `);
    const updatedMessages = markResolved.run(target, viewer.username, target, now, uid, ...affected).changes;

    let removedRoutes = 0;
    if (resolveRouting) {
      const [uidV2, uidV1] = blindHashCandidates('uid', uid, bundle);
      const [mgrV2, mgrV1] = blindHashCandidates('mgr', target, bundle);
      const uidPlaceholders = uidV1 ? '?, ?' : '?';
      const mgrPlaceholders = mgrV1 ? '?, ?' : '?';
      const args = [
        ...(uidV1 ? [uidV2, uidV1] : [uidV2]),
        ...(mgrV1 ? [mgrV2, mgrV1] : [mgrV2]),
      ];
      const delInfo = db.prepare(
        `DELETE FROM volunteer_routes WHERE user_id_hash IN (${uidPlaceholders}) AND manager_hash NOT IN (${mgrPlaceholders})`,
      ).run(...args);
      removedRoutes = delInfo.changes || 0;

      // Ensure target manager actually has an entry if conflict came solely from historical message
      if (candidateMap.size > 0) {
        const remaining = db.prepare(
          `SELECT COUNT(*) AS cnt FROM volunteer_routes WHERE user_id_hash IN (${uidPlaceholders})`,
        ).get(...(uidV1 ? [uidV2, uidV1] : [uidV2]));
        if (Number(remaining?.cnt || 0) === 0) {
          const prevRoute = routing.routes?.find(
            (route) => usernameKey(route.managerUsername) === targetLower,
          ) || routing.routes?.[0];
          upsertVolunteerRouteCore(db, bundle, {
            userId: uid,
            volunteerName: prevRoute?.volunteerName || '',
            managerUsername: target,
            webhookTargetId: usernameKey(prevRoute?.managerUsername) === targetLower
              ? prevRoute.webhookTargetId || '' : '',
            note: prevRoute?.note || '',
            actor: viewer.username,
            validManagers,
          });
        }
      }
    }

    // Queue the explicit selection in this same transaction. A rejected
    // destination or stale message must leave every selected conflict intact.
    const queued = enqueue ? enqueue(selected, uid, target) : 0;
    return { updatedMessages, removedRoutes, resolvedManager: target, resolvedAt: now, queued };
  });
}

function renameRoutingOperatorUsername(db, oldUsername, newUsername) {
  const prev = String(oldUsername || '').trim();
  const next = String(newUsername || '').trim();
  if (!db || !prev || !next || prev.toLowerCase() === next.toLowerCase()) {
    return { routesUpdated: 0, messagesUpdated: 0 };
  }
  const bundle = deriveKeyBundle(ensureRoutingKey());
  const oldHashes = blindHashCandidates('mgr', prev, bundle);
  const newMgrHash = blindHash('mgr', next, bundle);
  const now = new Date().toISOString();

  return runInImmediateTx(db, () => {
    let routesUpdated = 0;
    const placeholders = oldHashes.map(() => '?').join(', ');
    const routeRows = db.prepare(
      `SELECT id, user_id_hash, encrypted_payload FROM volunteer_routes WHERE manager_hash IN (${placeholders})`,
    ).all(...oldHashes);
    const updateRoute = db.prepare(
      'UPDATE volunteer_routes SET manager_hash = ?, encrypted_payload = ?, key_version = 2, updated_at = ? WHERE id = ?',
    );
    for (const row of routeRows) {
      try {
        const payload = decryptRoutePayload(row.encrypted_payload, bundle);
        if (usernameKey(payload.managerUsername) !== usernameKey(prev)) continue;
        payload.managerUsername = next;
        const encrypted = encryptRoutePayload(payload, bundle);
        updateRoute.run(newMgrHash, encrypted, now, row.id);
        routesUpdated += 1;
      } catch {
        /* skip unreadable row */
      }
    }

    let messagesUpdated = 0;
    messagesUpdated += Number(db.prepare(
      "UPDATE received_messages SET routing_manager = ? WHERE lower(COALESCE(routing_manager, '')) = lower(?)",
    ).run(next, prev)?.changes || 0);
    messagesUpdated += Number(db.prepare(
      "UPDATE received_messages SET resolved_manager = ? WHERE lower(COALESCE(resolved_manager, '')) = lower(?)",
    ).run(next, prev)?.changes || 0);

    const conflictRows = db.prepare(
      "SELECT message_id, conflict_managers_json FROM received_messages WHERE conflict_managers_json != '[]'",
    ).all();
    const updateConflict = db.prepare(
      'UPDATE received_messages SET conflict_managers_json = ? WHERE message_id = ?',
    );
    for (const row of conflictRows) {
      try {
        const list = JSON.parse(row.conflict_managers_json || '[]');
        if (!Array.isArray(list)) continue;
        let touched = false;
        const mapped = list.map((name) => {
          if (usernameKey(name) === usernameKey(prev)) {
            touched = true;
            return next;
          }
          return name;
        });
        if (touched) {
          updateConflict.run(JSON.stringify(mapped), row.message_id);
          messagesUpdated += 1;
        }
      } catch {
        /* ignore malformed json */
      }
    }

    return { routesUpdated, messagesUpdated };
  });
}

module.exports = {
  CONFLICT_REASON,
  ROUTING_KEY_FILE,
  deriveKeyBundle,
  loadRoutingKey,
  ensureRoutingKey,
  resetRoutingKeyCache,
  blindHash,
  legacyBlindHash,
  blindHashCandidates,
  encryptRoutePayload,
  decryptRoutePayload,
  inspectZipSafety,
  cellText,
  MAX_XLSX_ROWS,
  WEBHOOK_TARGET_HEADERS,
  sanitizeSpreadsheetCell,
  isBoss,
  isManagerOrBoss,
  normalizeUserId,
  readAllRoutesDecrypted,
  listRoutesForViewer,
  lookupUserRouting,
  upsertVolunteerRoute,
  runImportTransaction,
  deleteVolunteerRoute,
  removeMissingRoutes,
  importXlsxBuffer,
  buildTemplateXlsxBuffer,
  resolveConflictForRouting,
  renameRoutingOperatorUsername,
  selectedMessageIds,
  runInImmediateTx,
};
