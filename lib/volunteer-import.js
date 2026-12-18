'use strict';
/**
 * Excel volunteer import with field mapping, member matching and preview.
 *
 * Flow (Lucas, 2026-12-15): the organization's Excel sheet defines who
 * manages whom. Names from the sheet are matched against the Bot-synced
 * member directory to fetch UserIDs. Exactly one candidate binds
 * automatically; multiple same-name candidates and zero matches go to a
 * pending list where the user picks the person, the manager and the
 * superior middle. Nothing is written until the preview is confirmed.
 * Identity is always the UserID; names are only a matching hint.
 */
const ExcelJS = require('exceljs');
const {
  inspectZipSafety,
  cellText,
  normalizeUserId,
  readAllRoutesDecrypted,
  runImportTransaction,
  removeMissingRoutes,
  MAX_XLSX_ROWS,
  WEBHOOK_TARGET_HEADERS,
} = require('./volunteer-routing');
const {
  normalizeNameKey,
  listPresentMembers,
  matchMembersByName,
  recallNameBinding,
  rememberNameBinding,
} = require('./member-directory');
const {
  normalizeRole,
  isFounderRole,
  isManagerRole,
  isOperatorRole,
  canAccessOperatorScope,
  usernameKey,
} = require('./access-policy');

const FIELD_CANDIDATES = {
  volunteerName: ['志愿者', '志愿者姓名', '志愿者昵称', '姓名', '昵称', '名字', '成员', 'volunteer', 'volunteername', 'nickname', 'name', 'member'],
  userId: ['userid', 'discordid', 'discorduserid', '志愿者id', '用户id', 'uid', 'id'],
  manager: ['operator', 'operatorusername', '负责operator', '管理者', '负责管理者', '负责管理员', '管理员', '直属管理者', 'managerusername', 'owner'],
  middle: ['中层', '上级', '上级中层', '负责中层', '上级manager', '负责manager', 'manager', 'middle', 'supervisor', 'supervisorusername'],
  webhookTargetId: WEBHOOK_TARGET_HEADERS,
  note: ['备注', '说明', 'note', 'remark'],
};

function normalizeHeader(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[\s_\-()（）/]+/g, '');
}

// Guess which column holds which field. Exact header matches win over
// substring matches, and each column is claimed by at most one field, so
// e.g. "中层" is not swallowed by the manager field via "管理员"-style
// overlap. Returns { field: columnIndex0Based | -1 }.
function detectFieldMapping(headers) {
  const norm = (headers || []).map(normalizeHeader);
  const mapping = {};
  const claimed = new Set();
  const fields = Object.keys(FIELD_CANDIDATES);
  for (const pass of ['exact', 'includes']) {
    for (const field of fields) {
      if (mapping[field] !== undefined && mapping[field] >= 0) continue;
      const candidates = FIELD_CANDIDATES[field].map(normalizeHeader);
      let found = -1;
      for (let i = 0; i < norm.length; i += 1) {
        if (claimed.has(i) || !norm[i]) continue;
        const hit = pass === 'exact'
          ? candidates.includes(norm[i])
          // A bare ID is an exact alias only. "Make Target ID" is not a UserID.
          : candidates.some((c) => c !== 'id' && c.length >= 2 && norm[i].includes(c));
        if (hit) { found = i; break; }
      }
      if (found >= 0) {
        mapping[field] = found;
        claimed.add(found);
      } else if (pass === 'includes') {
        mapping[field] = -1;
      }
    }
  }
  return mapping;
}

function sanitizeMapping(rawMapping, columnCount) {
  const mapping = {};
  for (const field of Object.keys(FIELD_CANDIDATES)) {
    const value = rawMapping?.[field];
    const idx = Number.isInteger(value) ? value : -1;
    mapping[field] = idx >= 0 && idx < columnCount ? idx : -1;
  }
  return mapping;
}

async function parseWorkbookRows(buffer) {
  inspectZipSafety(buffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) {
    const err = new Error('Excel 文件中没有可用的工作表');
    err.status = 400; err.expose = true;
    throw err;
  }
  if (sheet.rowCount > MAX_XLSX_ROWS) {
    const err = new Error(`Excel 行数超过 ${MAX_XLSX_ROWS} 行安全上限`);
    err.status = 400; err.expose = true;
    throw err;
  }
  const headerRow = sheet.getRow(1);
  const columnCount = Math.min(Math.max(headerRow.cellCount, 1), 50);
  const headers = [];
  for (let c = 1; c <= columnCount; c += 1) headers.push(cellText(headerRow.getCell(c).value));
  const rows = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const cells = [];
    let any = false;
    for (let c = 1; c <= columnCount; c += 1) {
      const value = cellText(row.getCell(c).value);
      cells.push(value);
      if (value) any = true;
    }
    if (any) rows.push({ rowNumber: r, cells });
  }
  return { headers, rows, sheetName: sheet.name || '' };
}

function accountByName(users, role, rawName) {
  const key = usernameKey(rawName);
  if (!key) return null;
  return (users || []).find(
    (u) => normalizeRole(u.role) === role && !u.hidden && usernameKey(u.username) === key,
  ) || null;
}

function publicCandidate(member) {
  return {
    userId: member.userId,
    username: member.username,
    nickname: member.nickname,
    displayName: member.displayName,
    avatarUrl: member.avatarUrl,
  };
}

/**
 * Build an import preview. Pure with respect to writes: reads routes,
 * members and remembered bindings, writes nothing.
 * refs: { users, validManagers(Map key->username), validWebhookIds, validWebhookOwners }
 */
function buildImportPreview(db, { headers, rows, mapping, viewer, refs, defaultManager = '' }) {
  const members = listPresentMembers(db);
  const scopedExisting = readAllRoutesDecrypted(db).filter(
    (route) => canAccessOperatorScope(viewer, route.managerUsername, refs.users),
  );
  const existingByUser = new Map();
  for (const route of scopedExisting) {
    if (!existingByUser.has(route.userId)) existingByUser.set(route.userId, []);
    existingByUser.get(route.userId).push(route);
  }

  const previewRows = [];
  const seenUserIds = new Map();

  for (const { rowNumber, cells } of rows) {
    const get = (field) => (mapping[field] >= 0 ? String(cells[mapping[field]] || '').trim() : '');
    const volunteerName = get('volunteerName').slice(0, 100);
    const sheetUserId = normalizeUserId(get('userId'));
    const managerCell = get('manager').slice(0, 100);
    const middleCell = get('middle').slice(0, 100);
    const webhookTargetId = get('webhookTargetId').slice(0, 64);
    const note = get('note').slice(0, 200);
    if (!volunteerName && !sheetUserId && !managerCell) continue;

    const row = {
      rowNumber,
      volunteerName,
      sheetUserId: sheetUserId || null,
      managerCell,
      middleCell,
      webhookTargetId,
      note,
      status: 'pending',
      reason: null,
      userId: null,
      matchedMember: null,
      candidates: [],
      managerUsername: null,
      supervisorUsername: null,
      needsManagerChoice: false,
      needsSupervisorChoice: false,
    };

    // --- Resolve the volunteer to a UserID -------------------------------
    if (sheetUserId) {
      row.userId = sheetUserId;
      row.status = 'matched';
      row.reason = 'sheet_user_id';
      const member = members.find((m) => m.userId === sheetUserId);
      row.matchedMember = member ? publicCandidate(member) : null;
    } else if (volunteerName) {
      const remembered = recallNameBinding(db, volunteerName);
      const candidates = matchMembersByName(members, volunteerName);
      if (remembered && candidates.some((m) => m.userId === remembered)) {
        row.userId = remembered;
        row.status = 'matched';
        row.reason = 'remembered_binding';
        row.matchedMember = publicCandidate(candidates.find((m) => m.userId === remembered));
      } else if (candidates.length === 1) {
        row.userId = candidates[0].userId;
        row.status = 'matched';
        row.reason = 'unique_name_match';
        row.matchedMember = publicCandidate(candidates[0]);
      } else if (candidates.length > 1) {
        row.status = 'ambiguous';
        row.reason = 'multiple_candidates';
        row.candidates = candidates.map(publicCandidate);
      } else {
        row.status = 'unmatched';
        row.reason = members.length ? 'no_member_match' : 'member_directory_empty';
      }
    } else {
      row.status = 'invalid';
      row.reason = 'missing_name_and_user_id';
    }

    // --- Resolve operator / manager against panel accounts ---------------
    if (isOperatorRole(viewer.role)) {
      row.managerUsername = viewer.username;
    } else {
      const operatorAccount = accountByName(refs.users, 'operator', managerCell)
        || (defaultManager ? accountByName(refs.users, 'operator', defaultManager) : null);
      if (operatorAccount && canAccessOperatorScope(viewer, operatorAccount.username, refs.users)) {
        row.managerUsername = operatorAccount.username;
      } else {
        row.needsManagerChoice = true;
        if (managerCell && operatorAccount) row.reason = row.reason || 'manager_out_of_scope';
      }
    }
    const managerAccount = accountByName(refs.users, 'manager', middleCell);
    if (managerAccount && !managerAccount.disabled) {
      row.supervisorUsername = managerAccount.username;
    } else if (middleCell) {
      row.needsSupervisorChoice = true;
    } else if (row.managerUsername) {
      const operatorAccount = accountByName(refs.users, 'operator', row.managerUsername);
      row.supervisorUsername = operatorAccount?.supervisorUsername || null;
    }

    if (row.userId) {
      if (seenUserIds.has(row.userId)) {
        row.duplicateOfRow = seenUserIds.get(row.userId);
      } else {
        seenUserIds.set(row.userId, rowNumber);
      }
    }
    previewRows.push(row);
  }

  // --- Diff against current roster (viewer scope only) -------------------
  const incomingByUser = new Map();
  for (const row of previewRows) {
    if (row.userId && row.managerUsername) incomingByUser.set(row.userId, row);
  }
  const diff = { added: [], managerChanged: [], targetChanged: 0, unchanged: 0, removed: [] };
  for (const row of incomingByUser.values()) {
    const current = existingByUser.get(row.userId) || [];
    const prior = current.find((r) => usernameKey(r.managerUsername) === usernameKey(row.managerUsername));
    if (!current.length) {
      diff.added.push({ userId: row.userId, volunteerName: row.volunteerName, managerUsername: row.managerUsername });
    } else if (!prior) {
      diff.managerChanged.push({
        userId: row.userId,
        volunteerName: row.volunteerName,
        fromManagers: current.map((r) => r.managerUsername),
        toManager: row.managerUsername,
      });
    } else if (row.webhookTargetId && row.webhookTargetId !== prior.webhookTargetId) {
      diff.targetChanged += 1;
    } else {
      diff.unchanged += 1;
    }
  }
  for (const route of scopedExisting) {
    if (!incomingByUser.has(route.userId)) {
      diff.removed.push({
        routeId: route.id,
        userId: route.userId,
        volunteerName: route.volunteerName,
        managerUsername: route.managerUsername,
      });
    }
  }

  const pending = previewRows.filter(
    (row) => row.status === 'ambiguous' || row.status === 'unmatched' || row.status === 'invalid'
      || row.needsManagerChoice || row.needsSupervisorChoice,
  );
  return {
    headers,
    mapping,
    memberDirectorySize: members.length,
    rows: previewRows,
    pendingRowNumbers: pending.map((row) => row.rowNumber),
    diff,
    summary: {
      total: previewRows.length,
      matched: previewRows.filter((row) => row.status === 'matched').length,
      ambiguous: previewRows.filter((row) => row.status === 'ambiguous').length,
      unmatched: previewRows.filter((row) => row.status === 'unmatched').length,
      invalid: previewRows.filter((row) => row.status === 'invalid').length,
      pending: pending.length,
    },
  };
}

/**
 * Apply a confirmed preview. resolutions: { [rowNumber]: { userId?,
 * managerUsername?, supervisorUsername?, skip? } }. Every pending row must
 * be resolved or explicitly skipped. Supervisor changes are applied only
 * by BOSS (returned for the route layer to persist via accounts-db).
 */
function applyImportPreview(db, { preview, resolutions = {}, viewer, refs, applyRemovals = false }) {
  const results = { imported: 0, skipped: 0, errors: [], supervisorChanges: [], removed: 0 };
  const finalRows = [];
  const keepUserIds = new Set();

  for (const row of preview.rows) {
    const resolution = resolutions[String(row.rowNumber)] || resolutions[row.rowNumber] || {};
    if (resolution.skip === true) {
      // Skipping an unresolved name must not implicitly delete its candidates.
      if (row.userId) keepUserIds.add(row.userId);
      for (const candidate of row.candidates) keepUserIds.add(candidate.userId);
      results.skipped += 1;
      continue;
    }
    const userId = normalizeUserId(resolution.userId || row.userId || '');
    const managerUsername = String(resolution.managerUsername || row.managerUsername || '').trim();
    const supervisorUsername = String(
      resolution.supervisorUsername !== undefined ? resolution.supervisorUsername : (row.supervisorUsername || ''),
    ).trim();

    if (row.status === 'invalid' && !userId) {
      results.errors.push(`第 ${row.rowNumber} 行：缺少志愿者姓名与 UserID，请补填 UserID 或跳过`);
      continue;
    }
    if (!userId) {
      results.errors.push(`第 ${row.rowNumber} 行：尚未确认是哪个人，请选择候选人/填写 UserID 或跳过`);
      continue;
    }
    if (!managerUsername || !canAccessOperatorScope(viewer, managerUsername, refs.users)) {
      results.errors.push(`第 ${row.rowNumber} 行：Operator 未确认或不在当前作用域内`);
      continue;
    }
    const operatorAccount = accountByName(refs.users, 'operator', managerUsername);
    if (!operatorAccount || operatorAccount.disabled) {
      results.errors.push(`第 ${row.rowNumber} 行：Operator 账号不存在或已停用`);
      continue;
    }
    if (row.needsSupervisorChoice && (typeof resolution.supervisorUsername !== 'string' || !supervisorUsername)) {
      results.errors.push(`第 ${row.rowNumber} 行：请选择上级 Manager 或跳过此行`);
      continue;
    }
    if (supervisorUsername) {
      const supervisorAccount = accountByName(refs.users, 'manager', supervisorUsername);
      if (!supervisorAccount || supervisorAccount.disabled) {
        results.errors.push(`第 ${row.rowNumber} 行：上级 Manager 账号不存在或已停用`);
        continue;
      }
      if (isManagerRole(viewer.role) && usernameKey(supervisorUsername) !== usernameKey(viewer.username)) {
        results.errors.push(`第 ${row.rowNumber} 行：Manager 只能把 Operator 归到自己名下`);
        continue;
      }
      if (usernameKey(operatorAccount.supervisorUsername || '') !== usernameKey(supervisorUsername)) {
        if (!isFounderRole(viewer.role) && !isManagerRole(viewer.role)) {
          results.errors.push(`第 ${row.rowNumber} 行：无权变更 Operator 的上级`);
          continue;
        }
        if (!results.supervisorChanges.some(
          (c) => usernameKey(c.managerUsername) === usernameKey(operatorAccount.username),
        )) {
          results.supervisorChanges.push({
            managerUsername: operatorAccount.username,
            fromSupervisor: operatorAccount.supervisorUsername || null,
            toSupervisor: supervisorAccount.username,
          });
        }
      }
    }
    finalRows.push({ row, userId, managerUsername: operatorAccount.username });
    keepUserIds.add(userId);
  }

  if (results.errors.length) {
    const err = new Error(results.errors[0]);
    err.status = 400;
    err.expose = true;
    err.errors = results.errors;
    throw err;
  }

  runImportTransaction(db, (saveRow) => {
    for (const { row, userId, managerUsername } of finalRows) {
      saveRow({
        userId,
        volunteerName: row.volunteerName,
        managerUsername,
        webhookTargetId: row.webhookTargetId,
        note: row.note || '',
        actor: viewer.username,
        validManagers: refs.validManagers,
        validWebhookIds: refs.validWebhookIds,
        validWebhookOwners: refs.validWebhookOwners,
      });
      if (row.volunteerName) rememberNameBinding(db, row.volunteerName, userId, viewer.username);
      results.imported += 1;
    }

    // The preview bounds what may be removed. A later identity choice can
    // only narrow that set, never add rows created since the preview.
    if (applyRemovals) {
      results.removed = removeMissingRoutes(db, {
        candidates: preview.diff.removed, keepUserIds, viewer, users: refs.users,
      });
    }
  });
  return results;
}

module.exports = {
  FIELD_CANDIDATES,
  detectFieldMapping,
  sanitizeMapping,
  parseWorkbookRows,
  buildImportPreview,
  applyImportPreview,
  normalizeNameKey,
};
