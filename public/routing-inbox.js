'use strict';

// Shared notices are available on every page. Only the routing page asks
// for message text, and the server restricts unassigned rows to BOSS/Root.
const routingInbox = (() => {
  const el = (tag, className = '', value = null) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== null) node.textContent = value;
    return node;
  };
  const verbatim = (tag, cls, value) => {
    const node = el(tag, cls, value);
    node.dataset.noI18n = '';
    return node;
  };
  const button = (text, style = 'secondary') => {
    const btn = el('button', 'button ' + style, text);
    btn.type = 'button';
    return btn;
  };
  const checkbox = () => {
    const node = el('input', 'inbox-check');
    node.type = 'checkbox';
    return node;
  };
  const key = (value) => String(value || '').toLowerCase();
  const notify = (message, type = 'success') => showToast(message, { title: TOAST_SOURCE.routing, type });
  let mode = 'pending';
  let data = null;
  let timer;
  let currentRequest = 0;
  let lastNotice = null;
  let pendingAction = false;
  let renderedNotice = '';

  function stop() {
    clearInterval(timer);
    currentRequest++;
    data = null;
    mode = 'pending';
    lastNotice = null;
    renderedNotice = '';
    document.querySelector('#resend-confirmation[open]')?.close('cancel');
    document.querySelector('#resend-preview')?.replaceChildren();
    document.querySelector('#resend-summary')?.replaceChildren();
    document.querySelector('#routing-notice-list')?.replaceChildren();
    const box = document.querySelector('#routing-notices');
    if (box) box.hidden = true;
  }

  function start(isBoss) {
    stop();
    if (!isBoss) return;
    try { lastNotice = sessionStorage.getItem('routing-notice-' + currentUser.username); } catch {}
    checkNotices();
    timer = setInterval(checkNotices, 20000);
  }

  async function checkNotices() {
    if (!currentUser || !isBossUser() || document.hidden) return;
    const request = ++currentRequest;
    try {
      const summary = await api('/api/routing/notices');
      if (currentRequest !== request || !isBossUser()) return;
      if (summary.latest && summary.latest !== lastNotice) {
        lastNotice = summary.latest;
        try { sessionStorage.setItem('routing-notice-' + currentUser.username, lastNotice); } catch {}
        showToast('未匹配到人员路由。已配置多个 Webhook，Bot 无法确定接收目标，消息未转发。', {
          title: TOAST_SOURCE.routing, type: 'neutral', routingNotice: true, duration: 8500,
        });
      }
      if (!$('#routing-notices') || renderedNotice === summary.latest + '/' + summary.count) return;
      const result = summary.count ? await api('/api/routing/notices?details=1') : summary;
      if (request === currentRequest && isBossUser()) renderNotices(result);
    } catch {
      // No repeated error popups during a network interruption.
    }
  }

  function renderNotices(result) {
    const box = $('#routing-notices');
    if (!box || !isBossUser()) return;
    const root = $('#routing-notice-list');
    renderedNotice = result.latest + '/' + result.count;
    box.hidden = !result.count;
    $('#routing-notice-count').textContent = result.count;
    root.replaceChildren();
    for (const msg of result.items) {
      const item = el('article', 'unmatched-item');
      const head = el('div', 'inbox-person');
      head.append(verbatim('strong', '', msg.displayName), verbatim('span', 'inbox-id', 'UserID ' + msg.userId),
        el('time', 'message-time', formatAuditTime(msg.timestamp)));
      const add = button('添加路由');
      const read = button('标为已读', 'subtle');
      add.onclick = () => {
        $('[data-intake-tab="single"]').click();
        $('#route-user-id').value = msg.userId;
        $('#route-volunteer-name').value = msg.displayName === msg.userId ? '' : msg.displayName;
        $('#route-manager-select').value = '';
        $('#route-webhook-select').value = '';
        $('#route-manager-select').focus();
      };
      read.onclick = async () => {
        read.disabled = true;
        try {
          const actor = currentUser;
          const result = await api('/api/routing/notices/read', {
            method: 'POST', body: JSON.stringify({ messageId: msg.id }),
          });
          if (currentUser !== actor || !isBossUser()) return;
          currentRequest++;
          lastNotice = result.latest;
          try { sessionStorage.setItem('routing-notice-' + currentUser.username, lastNotice || ''); } catch {}
          renderNotices(result);
        } catch (err) { read.disabled = false; notify(err.message, 'error'); }
      };
      const actions = el('div', 'inbox-actions');
      actions.append(read, add);
      item.append(head, verbatim('p', 'inbox-body', msg.contentDisplay || msg.content), actions);
      root.append(item);
    }
    if (result.count && location.hash === '#routing-notices') box.scrollIntoView({ block: 'nearest' });
  }

  function confirmDelivery(messages, manager, target, sync) {
    const dialog = $('#resend-confirmation');
    const summary = $('#resend-summary');
    const preview = $('#resend-preview');
    summary.replaceChildren();
    for (const [name, value] of [
      ['消息数量', messages.length], ['负责 Operator', manager], ['补发目标', target.name],
    ]) summary.append(el('dt', '', name), verbatim('dd', '', value));
    preview.replaceChildren(...messages.map((m) => verbatim('p', 'inbox-body', m.contentDisplay || m.content)));
    if (sync) summary.append(el('dt', '', '路由名单'), el('dd', '', '同步清理重复路由'));
    dialog.returnValue = 'cancel';
    dialog.showModal();
    return new Promise((resolve) => dialog.addEventListener('close', () => {
      const send = dialog.returnValue === 'send';
      summary.replaceChildren();
      preview.replaceChildren();
      resolve(send);
    }, { once: true }));
  }

  function allowedTargets(roster, manager) {
    if (!manager) return [];
    const match = roster.find((route) => key(route.managerUsername) === key(manager));
    if (!match) return [];
    return data.webhookTargets.filter((target) => target.enabled
      && (!match?.webhookTargetId || target.id === match.webhookTargetId)
      && (key(target.ownerUsername) === key(manager)
        || (data.isBoss && !target.ownerUsername && data.webhookTargets.length === 1)));
  }

  function renderGroup(messages, resolved) {
    const first = messages[0];
    const group = el('article', 'inbox-group');
    const scope = new Set(data.managers.map((m) => key(m.username)));
    const peers = first.conflictManagers || [];
    const roster = data.routes.filter((route) => route.userId === first.userId);
    const managerView = data.viewerRole === 'operator';
    const candidates = resolved ? [first.resolvedManager] : peers.filter((name) =>
      managerView ? key(name) !== key(data.viewerUsername) : scope.has(key(name)));
    const allowed = resolved || data.isBoss || (managerView ? candidates.length > 0
      : peers.length && peers.every((name) => scope.has(key(name))));
    const heading = el('div', 'inbox-person');
    const all = checkbox();
    all.disabled = !allowed;
    const pick = el('label', 'inbox-pick');
    pick.append(all, el('span', '', '全选本组'));
    heading.append(verbatim('strong', '', first.displayName),
      verbatim('span', 'inbox-id', 'UserID ' + first.userId), pick);
    group.append(heading);
    const members = el('div', 'inbox-owners');
    members.append(el('span', '', resolved ? '负责 Operator' : '涉及 Operator'),
      verbatim('span', '', resolved ? first.resolvedManager : peers.join(' / ')));
    group.append(members);
    const rows = el('div', 'inbox-messages');
    const selected = new Set();
    const checks = messages.map((msg) => {
      const row = el('label', 'inbox-row');
      const check = checkbox();
      check.disabled = !allowed;
      check.value = msg.id;
      const copy = el('span', 'inbox-copy');
      const content = verbatim('span', 'inbox-body', msg.contentDisplay || msg.content || '—');
      const meta = el('span', 'inbox-msg-meta');
      const channel = el('span');
      channel.append(el('span', '', '频道'), document.createTextNode(' ' + msg.channelId));
      meta.append(el('span', '', 'ID ' + msg.id), channel);
      if (!msg.eligible) meta.append(el('span', '', '仅可确认归属'));
      if (msg.makeStatus === 'resend_blocked') meta.append(el('span', '', '补发已拦截'));
      if (msg.makeStatus === 'resend_failed') meta.append(el('span', '', '补发失败'));
      copy.append(content, meta);
      const time = el('time', 'message-time', formatAuditTime(msg.timestamp));
      time.dateTime = msg.timestamp;
      row.append(check, copy, time);
      rows.append(row);
      check.onchange = () => {
        if (check.checked) selected.add(msg); else selected.delete(msg);
        update();
      };
      return check;
    });
    group.append(rows);
    if (!allowed) {
      group.append(el('p', 'inbox-note', '当前账户仅可查看这组消息'));
      return group;
    }

    const owner = el('select', 'inbox-select');
    owner.setAttribute('aria-label', '选择 Operator');
    if (!resolved) owner.append(new Option('选择 Operator', ''));
    for (const name of candidates) owner.append(new Option(name, name));
    const sync = checkbox();
    sync.checked = !resolved;
    const syncLabel = el('label', 'inbox-pick');
    syncLabel.append(sync, el('span', '', '同步清理重复路由'));
    const target = el('select', 'inbox-select');
    target.setAttribute('aria-label', '补发目标');
    const assignment = el('div', 'inbox-assignment');
    if (!resolved) assignment.append(owner, syncLabel);
    assignment.append(target);
    const reason = el('p', 'inbox-note inbox-reason');
    const actions = el('div', 'inbox-actions');
    const count = el('span', 'inbox-total');
    const number = el('strong');
    count.append(el('span', '', '已选'), number, el('span', '', '/ ' + messages.length));
    const assign = button('仅确认归属');
    const resend = button(resolved ? '补发所选' : '确认并补发', 'primary');
    actions.append(count);
    if (!resolved) actions.append(assign);
    if (!managerView || resolved) actions.append(resend);
    group.append(assignment, reason, actions);
    let targets = [];
    function updateTargets() {
      targets = allowedTargets(roster, owner.value);
      target.replaceChildren();
      if (targets.length !== 1) target.append(new Option('选择补发目标', ''));
      for (const candidate of targets) target.append(new Option(candidate.name, candidate.id));
      target.hidden = !targets.length || (managerView && !resolved);
      assignment.hidden = resolved && target.hidden;
      update();
    }
    function update() {
      const num = selected.size;
      number.textContent = num;
      all.checked = num === messages.length;
      all.indeterminate = num > 0 && !all.checked;
      const stale = !resolved && sync.checked && owner.value && (
        !roster.some((route) => key(route.managerUsername) === key(owner.value))
        || roster.some((route) => !peers.some((name) => key(name) === key(route.managerUsername)))
      );
      const blocked = stale ? '当前名单归属已变化，请刷新核对，或取消同步后仅确认消息归属'
        : !resolved && managerView ? 'Operator 只能让渡归属，不能代对方补发。'
        : data.dryRun ? '安全拦截已开启，可确认归属，暂不能补发。'
        : [...selected].some((m) => !m.eligible) ? '所选消息中有未提及 Bot 或没有正文的消息，只能确认归属。'
        : resolved && (roster.length !== 1 || key(roster[0].managerUsername) !== key(owner.value)) ? '请先确认唯一的路由归属'
        : !resolved && !sync.checked ? '仅处理所选消息。补发前请先确认唯一的路由归属。'
        : owner.value && !targets.length ? '没有可用的对应 Webhook，请检查归属和启用状态'
        : '';
      reason.textContent = blocked;
      reason.hidden = !blocked;
      assign.disabled = pendingAction || !num || !owner.value || Boolean(stale);
      resend.disabled = assign.disabled || Boolean(blocked) || !target.value;
    }
    all.onchange = () => {
      selected.clear();
      checks.forEach((c, i) => {
        c.checked = all.checked;
        if (c.checked) selected.add(messages[i]);
      });
      update();
    };
    owner.onchange = updateTargets;
    target.onchange = update;
    sync.onchange = update;
    async function apply(send) {
      if (pendingAction || (send ? resend : assign).disabled) return;
      const chosen = messages.filter((m) => selected.has(m));
      const manager = owner.value;
      const destination = targets.find((t) => t.id === target.value);
      const clean = sync.checked;
      pendingAction = true;
      update();
      try {
        if (send && (!destination || !await confirmDelivery(chosen, manager, destination, clean))) return;
        if (!group.isConnected || !currentUser) return;
        const result = await api(resolved ? '/api/routing/resend' : '/api/routing/resolve', {
          method: 'POST',
          body: JSON.stringify({
            userId: first.userId, messageIds: chosen.map((m) => m.id), targetManager: manager,
            resolveRouting: clean, resend: send, confirmResend: send, webhookTargetId: send ? destination.id : undefined,
          }),
        });
        notify(result.queued ? '已提交补发，请在消息历史查看结果。' : '已确认所选消息的归属，没有补发。');
        pendingAction = false;
        await loadRouting();
      } catch (error) { notify(error.message, 'error'); }
      finally { pendingAction = false; if (group.isConnected && data) update(); }
    }
    assign.onclick = () => apply(false);
    resend.onclick = () => apply(true);
    updateTargets();
    return group;
  }

  function listUrl(page) {
    const params = new URLSearchParams();
    for (const name of ['pending', 'resolved']) {
      const n = mode === name && page ? page : data?.inboxPages[name].page;
      if (n > 1) params.set(name, n);
    }
    return '/api/routing' + (params.size ? '?' + params : '');
  }

  function renderPager(root) {
    const { page, pages } = data.inboxPages[mode];
    if (pages < 2) return;
    const pager = el('div', 'inbox-actions');
    const prev = button('上一页');
    const next = button('下一页');
    prev.disabled = page === 1;
    next.disabled = page === pages;
    const move = (n) => {
      if (pendingAction) return;
      if (root.querySelector('.inbox-row input:checked')) {
        const prompt = '翻页会清除本页勾选，继续吗？';
        if (!window.confirm(window.panelI18n?.text(prompt) || prompt)) return;
      }
      loadRouting(n);
    };
    prev.onclick = () => move(page - 1);
    next.onclick = () => move(page + 1);
    pager.append(el('span', 'inbox-total', page + ' / ' + pages), prev, next);
    root.append(pager);
  }

  function render(next) {
    data = next;
    const resolved = mode === 'resolved';
    const root = $('#conflict-message-list');
    if (!root) return;
    const messages = resolved ? data.resolvedMessages : data.conflictMessages;
    $('#pending-count').textContent = data.inboxPages.pending.count;
    $('#resolved-count').textContent = data.inboxPages.resolved.count;
    for (const tab of $$('[data-inbox-tab]')) {
      const active = tab.dataset.inboxTab === mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-pressed', String(active));
      tab.onclick = () => {
        if (pendingAction || tab.dataset.inboxTab === mode) return;
        mode = tab.dataset.inboxTab;
        render(data);
      };
    }
    const groups = new Map();
    for (const msg of messages) {
      const recipients = resolved ? [msg.resolvedManager] : msg.conflictManagers;
      const id = JSON.stringify([msg.userId, recipients.map(key).sort()]);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(msg);
    }
    $('#conflict-messages-card').classList.toggle('is-clear', !messages.length);
    root.replaceChildren(...Array.from(groups.values(), (group) => renderGroup(group, resolved)));
    if (!messages.length) {
      root.append(el('div', 'routing-clear-state', resolved ? '暂无已确认且可补发的消息' : '暂无待处理冲突消息'));
    }
    renderPager(root);
    root.scrollTop = 0;
  }

  return { start, stop, render, checkNotices, listUrl };
})();
