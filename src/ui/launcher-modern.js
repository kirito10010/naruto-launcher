// Loaded in the launcher's second script, sharing the original controls and IPC.
const byId = id => document.getElementById(id);
const root = document.createElement('div');
root.id = 'modern';
root.hidden = true;
const icon = name => icons.createElement(icons[name]).outerHTML;
function button(action, glyph, label, cls = '', title = '') {
  const hint = title ? `title="${title}" aria-label="${title}"` : '';
  return `<button class="${cls}" data-action="${action}" ${hint}>${glyph ? icon(glyph) : ''}${label}</button>`;
}
const nav = (action, glyph, label, extra = '') =>
  button(action, glyph, `<span>${label}</span>${extra}`, 'nav-item');
const multi = button('multi', 'Layers', '<span>一键启动</span>', 'multi', '启动账号管理中勾选的账号');
const add = button('add', 'Plus', '添加账号', 'outline');
root.innerHTML = `
  <aside>
    <nav aria-label="主导航">
      ${nav('home', 'House', '游戏主页')}
      ${nav('accounts', 'Users', '账号管理')}
      ${nav('news', 'Bell', '资讯中心', '<small class="unread"></small>')}
      ${nav('settings', 'Settings', '设置中心')}
      <hr>
      ${nav('mini', 'Gamepad2', '4399 小游戏', '<small id="miniCount"></small>')}
    </nav>
    <div class="rail-scene" aria-hidden="true"></div>
    <div class="bottom">${multi}${nav('classic', 'PanelsTopLeft', '切回经典版')}
      <small>${escapeHtml(document.querySelector('.bottombar .ver').textContent)}</small>
    </div>
  </aside>
  <div class="workspace">
    <div class="home">
      <div class="hero"><div class="hero-copy">
        <h1>火影忍者<em>Online</em></h1>
        <div class="meta"><span><b id="fireCount">--</b> 人在线</span>
          <span class="entry-label">游戏入口</span>
          <div class="channel">
            <select class="sel" hidden aria-label="游戏入口" id="homeEntry">
              <option value="qqgame">QQ 游戏大厅</option><option value="official">官方网站</option>
            </select>
          </div>
          ${button('entryHelp', '', '说明', 'entry-help', '游戏入口说明')}
        </div>
        ${button('start', 'Play', '开始游戏', 'primary launch')}
      </div></div>
      <div class="dashboard">
        <section><header><h2>常用账号</h2>${button('accounts', 'ArrowRight', '管理账号', 'link')}</header>
          <div id="commonAccounts"></div>
        </section>
        <section><header><h2>最新资讯</h2>${button('news', 'ArrowRight', '全部资讯', 'link')}</header>
          <div id="recentNews"><div class="empty">正在获取资讯…</div></div>
        </section>
      </div>
    </div>
    <div class="accounts" hidden>
      <header class="page-head"><h2>账号管理</h2>
        ${button('order','Layers','<span>调整顺序</span>','outline')}${add}</header>
      <div class="account-bar">
        <label class="all"><input type="checkbox" id="allAccounts"><span></span></label>
        ${button('foldAll', 'ChevronUp', '<span>全部折叠</span>', 'fold-all')}
      </div>
      <div class="list"></div>
    </div>
    <section class="mini" aria-labelledby="miniTitle" hidden>
      <div class="mini-copy">
        <h1 id="miniTitle"><b>4399</b> 小游戏</h1>
        <div class="meta"><span><b id="miniOnline">--</b> 人在线</span></div>
        ${button('startMini', 'Play', '启动 4399', 'primary launch')}
      </div>
    </section>
  </div>
  <footer>${button('group', 'MessagesSquare', '<span>加入 QQ 群</span>')}
    ${button('site', 'Globe', '官方网站')}${button('ban', 'ShieldCheck', '禁用 / 解禁')}
    ${button('debug', 'Wrench', '调试中心')}
  </footer>`;
document.querySelector('.titlebar').after(root);
const find = selector => root.querySelector(selector);
const workspace = find('.workspace');
let miniArtReady;
function loadMiniArt() {
  if (miniArtReady) return;
  miniArtReady = ipcRenderer.invoke('launcher-mini-art').then(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    find('.mini').style.setProperty('--mini-art', `url("${url}")`);
  }).catch(err => {
    miniArtReady = null;
    console.warn('4399 插画加载失败', err.message);
  });
}
function showPage(page) {
  closeSelectMenus();
  if (document.body.dataset.page === 'settings') closeSheet();
  document.body.dataset.page = page;
  for (const panel of workspace.children) panel.hidden = !panel.classList.contains(page);
  for (const item of root.querySelectorAll('nav [data-action]')) {
    if (page === item.dataset.action) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  if (page === 'settings') highlightSection();
  if (page === 'mini') loadMiniArt();
}
window.addEventListener('launcher-page', e => showPage(e.detail));

function mirror(source, target, format = text => text) {
  const sync = () => {
    target.textContent = format(source.textContent);
    if (target.closest('.meta')) target.parentElement.classList.toggle('pending', !/\d/.test(target.textContent));
  };
  new MutationObserver(sync).observe(source, {childList: true, subtree: true, characterData: true});
  sync();
}
mirror(byId('onlineFire').querySelector('b'), byId('fireCount'));
const miniSource = byId('onlineMini').querySelector('b');
mirror(miniSource, byId('miniCount'));
mirror(miniSource, byId('miniOnline'));
mirror(byId('noticeBadge'), find('.unread'));
mirror(byId('btnJoinGroup'), find('[data-action="group"] span'),
  text => text.includes('加入QQ群') ? '加入 QQ 群' : text);

function renderNews(data) {
  const list = data && Array.isArray(data.announcements) ? data.announcements.slice() : [];
  const recent = list.sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
  byId('recentNews').innerHTML = recent.map(item => {
    const title = escapeHtml(item.title || newsLabels.get(item.type) || '公告');
    const time = item.createdAt ? new Date(item.createdAt).toLocaleDateString('zh-CN', {month:'2-digit', day:'2-digit'}) : '';
    return button('news', '', `${newsTag(item.type)}<span class="cut" title="${title}">${title}</span><time>${time}</time>`, 'notice');
  }).join('') || `<div class="empty">${icon('Bell')}${!data || data.ok === false ? '暂时无法获取资讯' : '暂无新资讯'}</div>`;
}
window.addEventListener('launcher-notices', e => renderNews(e.detail));

let rows = [];
let ordering = false;
const foldedZones = new Set();
function syncZoneButtons() {
  const all = find('.fold-all');
  const zones = root.querySelectorAll('.zone');
  all.hidden = !zones.length;
  let expanded = false;
  for (const zone of zones) {
    const folded = foldedZones.has(zone.dataset.zone);
    zone.querySelector('.zone-toggle').setAttribute('aria-expanded', String(!folded));
    zone.querySelector('.zone-rows').hidden = folded;
    if (!folded) expanded = true;
  }
  all.querySelector('span').textContent = expanded ? '全部折叠' : '全部展开';
  all.classList.toggle('expand', !expanded);
}
function editAccount(account) {
  const dialog = document.createElement('dialog');
  dialog.id = 'accountEditor';
  dialog.setAttribute('aria-labelledby', 'editorTitle');
  dialog.innerHTML = `<form autocomplete="off">
    <header><h2 id="editorTitle">${account ? '编辑账号' : '添加账号'}</h2>
      <button type="button" aria-label="关闭" title="关闭">${icon('X')}</button></header>
    ${account ? `<p>QQ ${escapeHtml(account.maskedQQ)} · ${escapeHtml(account.zone)}</p>` : ''}
    <label>QQ 号或邮箱<input name="qq" ${account ? 'placeholder="留空保持原账号"' : 'required'}></label>
    <label>密码<input name="password" type="password" autocomplete="new-password"
      placeholder="${account ? '留空保持原密码' : '选填'}"></label>
    <label>账号备注<input name="windowName" placeholder="留空自动使用游戏角色名"></label>
    <small role="status"></small>
    <footer><button type="button">取消</button><button type="submit">保存</button></footer>
  </form>`;
  document.body.appendChild(dialog);
  const form = dialog.querySelector('form');
  const fields = form.elements;
  const status = form.querySelector('small');
  const submit = form.querySelector('[type=submit]');
  // A drag from an input can end on the backdrop and fire click on the dialog.
  function onBackdrop(e) {
    if (e.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return e.clientX < rect.left || e.clientX >= rect.right ||
      e.clientY < rect.top || e.clientY >= rect.bottom;
  }
  let outside = false;
  dialog.addEventListener('pointerdown', e => {
    outside = e.isPrimary && e.button === 0 && onBackdrop(e);
  });
  dialog.addEventListener('pointercancel', () => { outside = false; });
  dialog.addEventListener('click', e => {
    if (outside && onBackdrop(e) && !submit.disabled) dialog.close();
    outside = false;
  });
  fields.windowName.value = account ? account.name : '';
  if (account && account.roleName) fields.windowName.placeholder = '自动：' + account.roleName;
  fields.qq.oninput = () => {
    status.textContent = account && fields.qq.value.trim() ? '更换账号后原登录信息将清除，密码需重新填写。' : '';
  };
  form.querySelectorAll('[type=button]').forEach(btn => { btn.onclick = () => dialog.close(); });
  dialog.onclose = () => { form.reset(); dialog.remove(); };
  form.onsubmit = async e => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const error = await ipcRenderer.invoke('launcher-save-account', {
        id: account ? account.id : null, qq: fields.qq.value.trim(),
        password: fields.password.value, windowName: fields.windowName.value.trim()
      });
      if (error) status.textContent = error;
      else dialog.close();
    } catch (err) {
      status.textContent = '保存失败，请重试';
    } finally {
      submit.disabled = false;
    }
  };
  dialog.showModal();
  (account ? fields.windowName : fields.qq).focus();
}

function accountRow(a, index, manage) {
  const tool = (action, glyph, title) => button(action, glyph, '', 'tool', title);
  const qq = 'QQ ' + a.maskedQQ;
  const name = a.name || a.roleName;
  const title = name ? `${name} · ${qq}` : qq;
  const identity = name ? `<strong class="cut">${escapeHtml(name)}</strong><span>${escapeHtml(qq)}</span>` : escapeHtml(qq);
  return `<div class="account" data-index="${index}">
    ${manage ? `<input aria-label="参与一键启动" type="checkbox" ${a.selected ? 'checked' : ''}>` : ''}
    <span class="avatar a${index % 4}">${icon(['Leaf','Mountain','Wind','Sun'][index % 4])}</span>
    <div class="identity"><b class="cut" title="${escapeHtml(title)}">${identity}</b>
      ${manage && !ordering ? '' : `<small class="cut">${escapeHtml(a.zone)}</small>`}</div>
    ${manage ? `<div class="actions">
      ${ordering ? '<span class="grip" title="长按拖动，或按 Alt + ↑ / ↓ 移动" tabindex="0" aria-label="调整顺序，Alt 加上下方向键移动"></span>' : ''}
      ${tool('edit','Pencil','编辑账号')}${tool('remove','Trash2','删除账号')}</div>` : ''}
    ${button('enter', 'Play', '进入', 'enter')}
  </div>`;
}
function renderRows() {
  const count = rows.filter(a => a.selected).length;
  const all = byId('allAccounts');
  all.disabled = !rows.length;
  all.checked = count > 0 && count === rows.length;
  all.indeterminate = count > 0 && count < rows.length;
  all.nextElementSibling.textContent = `全选　·　已选 ${count} / ${rows.length}`;
  const launchSelected = find('.multi');
  launchSelected.disabled = !count;
  launchSelected.querySelector('span').textContent = `一键启动 (${count})`;
  launchSelected.setAttribute('aria-label', `一键启动，已选 ${count} 个账号`);
  const common = rows.map((a,i) => ({a,i})).filter(({a}) => a.commonRank >= 0)
    .sort((x,y) => x.a.commonRank - y.a.commonRank);
  byId('commonAccounts').innerHTML = common.map(({a,i}) => accountRow(a,i,false)).join('') ||
    button('add', 'Plus', '添加第一个账号', 'empty');
  const list = find('.list');
  if (rows.length < 2) ordering = false;
  const order = find('[data-action="order"]');
  order.disabled = rows.length < 2;
  order.title = '长按账号行，上下拖动调整顺序';
  order.setAttribute('aria-pressed', String(ordering));
  order.querySelector('span').textContent = ordering ? '完成排序' : '调整顺序';
  list.classList.toggle('ordering', ordering);
  if (!rows.length) {
    list.innerHTML = `<div class="empty">${icon('Users')}添加账号后，可以在首页快速进入游戏${add}</div>`;
  } else if (ordering) {
    list.innerHTML = rows.map((a,i) => accountRow(a,i,true)).join('');
  } else {
    const groups = new Map();
    rows.forEach((a,i) => {
      const key = a.zoneId || a.zone;
      if (!groups.has(key)) groups.set(key, {zone:a.zone, items:[], selected:0});
      if (a.selected) groups.get(key).selected++;
      groups.get(key).items.push(accountRow(a,i,true));
    });
    list.innerHTML = Array.from(groups, ([key, group], i) =>
      `<section class="zone" data-zone="${escapeHtml(key)}">
        <h3><button class="zone-toggle" data-action="fold" aria-controls="zoneRows${i}">
          ${icon('ChevronDown')}<span class="cut">${escapeHtml(group.zone)}</span>
          <small title="已选 ${group.selected} / ${group.items.length}">${group.items.length} 个账号</small>
        </button></h3>
        <div class="zone-rows" id="zoneRows${i}">${group.items.join('')}</div></section>`).join('');
  }
  syncZoneButtons();
}
const accountList = find('.accounts .list');
let drag = null;
function finishDrag(commit = false) {
  const d = drag;
  if (!d) return;
  drag = null;
  clearTimeout(d.timer);
  cancelAnimationFrame(d.frame);
  if (!d.active) return;
  if (accountList.hasPointerCapture(d.pointer)) accountList.releasePointerCapture(d.pointer);
  accountList.classList.remove('dragging');
  d.row.classList.remove('lifted');
  d.row.style.transform = '';
  for (const row of accountList.children) row.style.transform = '';
  if (commit && d.target !== d.from) manage('move', rows[d.from].id, rows[d.target].id);
}
function paintDrag() {
  const d = drag;
  if (!d || !d.active) return;
  const bounds = accountList.getBoundingClientRect();
  const y = Math.max(bounds.top, Math.min(bounds.bottom, d.y));
  const edge = Math.max(0, y - bounds.bottom + 36) - Math.max(0, bounds.top + 36 - y);
  const before = accountList.scrollTop;
  if (edge) accountList.scrollTop = Math.min(d.maxScroll, before + Math.sign(edge) * Math.ceil(Math.abs(edge) / 3));
  const delta = y - d.startY + d.offset + accountList.scrollTop - d.scroll;
  const target = Math.max(0, Math.min(rows.length - 1, d.from + Math.round(delta / d.height)));
  d.row.style.transform = `translateY(${delta}px)`;
  if (target !== d.target) {
    d.target = target;
    // Move siblings aside without modifying the underlying order until drop.
    for (let i = 0; i < accountList.children.length; i++) {
      if (i === d.from) continue;
      const shift = i > d.from && i <= target ? -1 : i < d.from && i >= target ? 1 : 0;
      accountList.children[i].style.transform = shift ? `translateY(${shift * d.height}px)` : '';
    }
  }
  if (accountList.scrollTop !== before) d.frame = requestAnimationFrame(paintDrag);
}
accountList.addEventListener('pointerdown', e => {
  const row = e.target.closest('.account');
  if (drag || !row || !e.isPrimary || e.button !== 0 || rows.length < 2 || e.target.closest('button,input')) return;
  const from = Number(row.dataset.index);
  const d = drag = {from, target:from, pointer:e.pointerId, x:e.clientX, startY:e.clientY, y:e.clientY};
  d.timer = setTimeout(() => {
    if (drag !== d || !row.isConnected || !row.offsetHeight) return finishDrag();
    // Capture on the persistent list: switching from grouped view rebuilds the rows.
    try { accountList.setPointerCapture(d.pointer); } catch (_) { return finishDrag(); }
    d.active = true;
    const top = row.getBoundingClientRect().top;
    if (!ordering) {
      ordering = true;
      renderRows();
    }
    d.row = accountList.children[from];
    const rect = d.row.getBoundingClientRect();
    d.height = rect.height;
    d.maxScroll = accountList.scrollHeight - accountList.clientHeight;
    accountList.scrollTop += rect.top - top;
    d.offset = top - d.row.getBoundingClientRect().top;
    d.scroll = accountList.scrollTop;
    accountList.classList.add('dragging');
    d.row.classList.add('lifted');
    paintDrag();
  }, 320);
});
window.addEventListener('pointermove', e => {
  if (!drag || drag.pointer !== e.pointerId) return;
  drag.y = e.clientY;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.x, drag.y - drag.startY) > 6) finishDrag();
    return;
  }
  cancelAnimationFrame(drag.frame);
  paintDrag();
});
window.addEventListener('pointerup', e => {
  if (!drag || drag.pointer !== e.pointerId) return;
  const r = accountList.getBoundingClientRect();
  finishDrag(e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
});
for (const type of ['pointercancel','lostpointercapture']) {
  accountList.addEventListener(type, e => { if (drag && e.pointerId === drag.pointer) finishDrag(); });
}
window.addEventListener('blur', () => finishDrag());
window.addEventListener('keydown', e => {
  if (drag && e.key === 'Escape') {
    e.preventDefault();
    e.stopImmediatePropagation();
    finishDrag();
  }
}, true);
accountList.addEventListener('keydown', e => {
  if (!ordering || drag || !e.altKey || !e.target.matches('.grip') || !['ArrowUp','ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const i = Number(e.target.closest('.account').dataset.index);
  const target = rows[i + (e.key === 'ArrowUp' ? -1 : 1)];
  if (target) manage('move', rows[i].id, target.id);
});

async function refreshAccounts() {
  if (root.hidden) return;
  const updated = await ipcRenderer.invoke('launcher-accounts');
  if (root.hidden) return;
  finishDrag();
  // Replacing the list should not reset keyboard navigation after a selection or reorder.
  const control = document.activeElement;
  const row = control.closest('#modern .list .account');
  const account = row && rows[row.dataset.index];
  rows = updated;
  renderRows();
  if (account) {
    const index = rows.findIndex(item => item.id === account.id);
    const current = find(`.list .account[data-index="${index}"]`);
    if (!current) return;
    const action = control.dataset.action;
    const next = current.querySelector(control.matches('.grip') ? '.grip' : action ? `[data-action="${action}"]` : 'input');
    if (next && !next.disabled) next.focus({preventScroll:true});
    else current.querySelector('input').focus({preventScroll:true});
    current.scrollIntoView({block:'nearest'});
  }
}
async function manage(action, id, enabled) {
  const ok = await ipcRenderer.invoke('launcher-manage', action, id, enabled);
  if (!ok) {
    await refreshAccounts();
    alert('账号列表不可修改，请检查账号存储状态。');
  }
}
ipcRenderer.on('accounts-changed', refreshAccounts);
find('.accounts').addEventListener('change', e => {
  const box = e.target;
  if (box.type !== 'checkbox') return;
  const row = box.closest('.account');
  manage('select', row ? rows[row.dataset.index].id : null, box.checked);
});

const settingsBody = sheet.querySelector('.sheet-body');
const shortcutOrigin = shortcutSheet.querySelector('.sheet-body');
const shortcutGroup = byId('secShortcuts').nextElementSibling;
const shortcutControls = Array.from(shortcutOrigin.children);
// Keep a single copy of the working editor, including its reset control.
function placeShortcuts(wide) {
  (wide ? shortcutGroup : shortcutOrigin).append(...shortcutControls);
}
document.addEventListener('mousedown', e => {
  if (!root.hidden && shortcutCaptureId && !e.target.closest('#shortcutList .editable')) cancelShortcut();
}, true);
settingsBody.addEventListener('scroll', () => {
  if (root.hidden || !shortcutCaptureId) return;
  const current = shortcutGroup.querySelector('.editable[data-sid="' + shortcutCaptureId + '"]');
  if (!current) return cancelShortcut();
  const rect = current.getBoundingClientRect();
  const viewport = settingsBody.getBoundingClientRect();
  if (rect.top >= viewport.bottom || rect.bottom <= viewport.top) cancelShortcut();
});
function railColor(theme) {
  return isDarkColor(theme.winBg) ? theme.winBg : mix(theme.winBg, '#f8f9fc', .56);
}
byId('activityChoice').style.setProperty('--fireworks', ornaments.celebration());
byId('activityChoice').style.setProperty('--lanterns', ornaments.lanterns());
for (const card of byId('themeGrid').children) {
  const theme = THEMES[card.dataset.theme];
  const dark = isDarkColor(theme.winBg);
  card.style.setProperty('--sample-bg', dark ? mix(theme.winBg, '#ffffff', .06) : '#fff');
  card.style.setProperty('--sample-rail', railColor(theme));
  card.style.setProperty('--sample-motif', ornaments.badge(card.dataset.theme));
  card.style.setProperty('--sample-ink', theme.sub);
  card.style.setProperty('--sample-accent', theme.accent);
}
for (const id of ['flashSelect', 'qualitySel', 'renderModeSel']) {
  byId(id).closest('.sheet-group').classList.add('display-options');
}
const sections = document.createElement('div');
sections.id = 'settingSections';
settingsBody.before(sections);
function jump(title) {
  stopSheetScroll();
  settingsBody.scrollTop = Math.max(0, title.offsetTop - 8);
}
const titles = Array.from(settingsBody.querySelectorAll('.sec-title'));
function highlightSection() {
  const atEnd = settingsBody.scrollTop + settingsBody.clientHeight >= settingsBody.scrollHeight - 1;
  let index = 0;
  titles.forEach((title, i) => {
    if (atEnd || title.offsetTop <= settingsBody.scrollTop + 12) index = i;
  });
  Array.from(sections.children).forEach((btn, i) => {
    if (i === index) btn.setAttribute('aria-current', 'location');
    else btn.removeAttribute('aria-current');
  });
}
settingsBody.addEventListener('scroll', highlightSection);
titles.forEach(title => {
  const btn = document.createElement('button');
  btn.textContent = title.textContent;
  btn.onclick = () => jump(title);
  sections.appendChild(btn);
});
const entry = byId('gameEntrySel');
const homeEntry = byId('homeEntry');
enhanceSelect(homeEntry);
function syncEntry() {
  homeEntry.value = entry.value;
  syncSelectLabels();
}
homeEntry.onchange = () => {
  entry.value = homeEntry.value;
  entry.dispatchEvent(new Event('change', {bubbles:true}));
};
syncEntry();
entry.addEventListener('change', syncEntry);
ipcRenderer.on('game-entry-state', syncEntry);
function syncPalette() {
  const theme = THEMES[curTheme] || THEMES.mint;
  const dark = isDarkColor(theme.winBg);
  root.classList.toggle('dark', dark);
  document.body.classList.toggle('dark-news', dark);
  const style = document.body.style;
  ornaments.apply(curTheme, style);
  const surface = dark ? mix(theme.winBg, '#ffffff', .06) : '#ffffff';
  style.setProperty('--surface', surface);
  style.setProperty('--wash', surface + 'ec');
  style.setProperty('--sidebar', railColor(theme));
  style.setProperty('--divider', dark ? '#ffffff20' : '#e6e9ee');
  style.setProperty('--field-border', dark ? '#ffffff47' : '#bdc6d2');
  style.setProperty('--field-hover', dark ? '#ffffff80' : '#8996a7');
  style.setProperty('--field-bg', dark ? '#ffffff0a' : '#ffffff');
  style.setProperty('--secondary', dark ? '#b7c2cf' : '#596677');
  const winter = curTheme === 'newyear';
  style.setProperty('--tint', winter ? '#eff5fc' : dark ? 'rgba(255,255,255,.075)' : mix(theme.winBg, '#ffffff', .52));
  style.setProperty('--action', winter ? '#254872' : dark ? theme.accent : mix(theme.accent, '#000000', 0.24));
  style.setProperty('--ink', winter ? '#25456e' : dark ? theme.accent : mix(theme.accent, '#000000', 0.38));
}
syncPalette();
ipcRenderer.on('theme-changed', syncPalette);

let bannerSequence = 0;
let pendingBanner = '';
const banner = find('.hero');
async function loadBanner(id, skipped = []) {
  if (id && id === pendingBanner) return;
  if (id && id === banner.dataset.bannerId) {
    if (pendingBanner) { ++bannerSequence; pendingBanner = ''; }
    return;
  }
  const sequence = ++bannerSequence;
  pendingBanner = id || '';
  let local;
  try {
    local = await ipcRenderer.invoke('launcher-banner', id, skipped);
    if (sequence !== bannerSequence) return;
    if (!local) {
      if (id && !banner.dataset.bannerId) return loadBanner();
      return;
    }
    const image = new Image();
    image.src = local.url;
    await image.decode();
    if (sequence !== bannerSequence) return;
    banner.style.setProperty('--launcher-art', `url("${local.url}")`);
    banner.dataset.bannerId = local.id;
    if (id) ipcRenderer.send('launcher-banner-ready', local.id);
  } catch (err) {
    console.warn('无法显示本地主图', err.message);
    if (local && sequence === bannerSequence && !banner.dataset.bannerId) {
      return loadBanner(null, skipped.concat(local.id));
    }
  } finally {
    if (sequence === bannerSequence) pendingBanner = '';
  }
}
let selectedBanner;
window.addEventListener('launcher-art', e => {
  selectedBanner = e.detail;
  if (root.hidden || !selectedBanner) return;
  // Finish the offline first paint even when the first push arrives during decoding.
  const ready = window.launcherArtReady || Promise.resolve();
  ready.then(() => {
    if (!root.hidden && e.detail === selectedBanner) loadBanner(selectedBanner);
  });
});
function layout(wide, persist) {
  closeSelectMenus();
  if (!wide) {
    closeSheet();
    delete document.body.dataset.page;
  }
  placeShortcuts(wide);
  root.hidden = !wide;
  document.body.classList.toggle('wide', wide);
  if (!wide) settingsBody.scrollTop = 0;
  byId('helpBody').tabIndex = wide ? 0 : -1;
  byId('useModern').hidden = false;
  if (persist) ipcRenderer.send('launcher-layout', wide ? 'modern' : 'classic');
  if (!wide) return;
  showPage('home');
  refreshAccounts();
  if (!pendingBanner && (selectedBanner || !banner.dataset.bannerId)) window.launcherArtReady = loadBanner(selectedBanner);
}
byId('useModern').innerHTML = icon('PanelsTopLeft');
byId('btnBanPanel').innerHTML = icon('ShieldCheck') + ' 禁用 / 解禁';
byId('btnBanClose').innerHTML = icon('X');
byId('useModern').onclick = () => layout(true, true);
root.addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const row = btn.closest('.account');
  const id = row ? rows[row.dataset.index].id : null;
  const action = btn.dataset.action;
  switch (action) {
    case 'home': case 'accounts': case 'mini': return showPage(action);
    case 'classic': return layout(false, true);
    case 'start': return document.querySelector('.game-card').click();
    case 'startMini': return byId('onlineMini').closest('.game-card').click();
    case 'news': return openAnnouncements(btn.classList.contains('notice')
      ? Array.from(btn.parentElement.children).indexOf(btn) : 0);
    case 'settings': return openSheet();
    case 'entryHelp': return openHelp('gameEntry');
    case 'debug': return byId('btnDebug').click();
    case 'site': return openSite();
    case 'group': return joinQQGroup();
    case 'ban': return openBanPanel();
    case 'order': ordering = !ordering; renderRows(); return;
    case 'fold': {
      const key = btn.closest('.zone').dataset.zone;
      if (foldedZones.has(key)) foldedZones.delete(key);
      else foldedZones.add(key);
      return syncZoneButtons();
    }
    case 'foldAll':
      for (const zone of root.querySelectorAll('.zone')) {
        if (btn.classList.contains('expand')) foldedZones.delete(zone.dataset.zone);
        else foldedZones.add(zone.dataset.zone);
      }
      return syncZoneButtons();
    case 'add': case 'edit': return editAccount(row ? rows[row.dataset.index] : null);
    case 'enter': case 'multi':
      return ipcRenderer.send('launcher-account-action', action, id);
    case 'remove': return manage(action, id);
  }
});
