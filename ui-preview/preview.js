'use strict';

// This preview has no persistence, network requests or Electron bindings.
const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const accounts = [
  { id: 1, name: '木叶之风', server: 'S1 · 火之国', selected: true },
  { id: 2, name: '千山暮雪', server: 'S27 · 雪之国', selected: true },
  { id: 3, name: '风间一叶', server: 'S86 · 风之国', selected: false }
];
const news = [
  ['更新', '启动器 2.7.15 版本更新', '12/28', '主界面更新了薄荷色主题，并调整了按钮的悬停反馈。'],
  ['公告', '游戏大厅入口调整说明', '12/26', '游戏大厅连接失败时，请稍后重试。'],
  ['指南', '多账号一键启动指南', '12/22', '在账号管理中勾选需要的角色，点击「一键启动」即可同时打开多个标签。']
];
const settings = {
  theme: '朱砂红', channel: 'QQ 游戏大厅', quality: '低', resolution: '1792 × 1008',
  gpu: true, throttle: true, capture: false, shortcuts: true
};
let page = 'home', category = '外观', nextId = 4, toastTimer;
const read = new Set();
const icon = key => icons.createElement(icons[key]).outerHTML;
const esc = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const selected = () => accounts.filter(a => a.selected);
const account = id => accounts.find(a => a.id === id);

function button(action, glyph, label, cls = '', attrs = '') {
  return `<button type="button" class="${cls}" data-action="${action}" ${attrs}>
    ${glyph ? icon(glyph) : ''}${label}</button>`;
}
function tool(action, glyph, title, disabled = false) {
  return button(action, glyph, '', 'tool', `aria-label="${title}" title="${title}" ${disabled ? 'disabled' : ''}`);
}
function message(text) {
  toast.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 2200);
}
function modal(title, body) {
  dialog.innerHTML = `<header><h2 id="dialogTitle">${title}</h2>${tool('close', 'X', '关闭')}</header>${body}`;
  if (!dialog.open) dialog.showModal();
}
function nav() {
  const item = (key, glyph, name) => button(key, glyph, `<span>${name}</span>`, 'nav-item',
    `title="${name}" aria-label="${name}" ${page === key ? 'aria-current="page"' : ''}`);
  return `<aside>
    <div class="brand">${icon('Flame')}<strong>火影启动器</strong></div>
    <nav>
      ${item('home', 'House', '游戏主页')}
      ${item('accounts', 'Users', '账号管理')}
      ${item('news', 'Bell', '公告中心')}
      ${item('settings', 'Settings', '设置中心')}
      <hr>
      ${item('mini', 'Gamepad2', '4399 小游戏')}
    </nav>
    <div class="bottom">${item('classic', 'PanelsTopLeft', '经典版对照')}
    <small>v2.7.15　·　界面预览</small></div>
  </aside>`;
}
function quickLinks() {
  return `<footer>${button('group', 'MessagesSquare', '加入 QQ 群')}
    ${button('site', 'Globe', '官方网站')}${button('ban', 'ShieldCheck', '禁用 / 解禁')}
    ${button('debug', 'Wrench', '调试中心')}</footer>`;
}
function noticeRows() {
  return news.map(([tag, title, date], i) => button(`read:${i}`, '',
    `<span class="tag tag${i}">${tag}</span><span class="cut">${title}</span><time>${date}</time>`,
    `notice ${read.has(i) ? 'read' : ''}`)).join('');
}
function launchSelected() {
  const count = selected().length;
  return button('multi', 'Layers', `一键启动 (${count})`, 'multi', count ? '' : 'disabled');
}
function accountRows(edit) {
  return accounts.slice(0, edit ? accounts.length : 3).map(({ id, name, server, selected }, i) =>
    `<div class="account">
      ${edit ? `<input type="checkbox" aria-label="${esc(name)} 参与一键启动" data-id="${id}" ${selected ? 'checked' : ''}>` : ''}
      <span class="avatar a${id % 4}">${icon(['Sun', 'Leaf', 'Mountain', 'Wind'][id % 4])}</span>
      <div class="identity"><b class="cut">${esc(name)}</b><small class="cut">${esc(server)}</small></div>
      ${edit ? `<div class="actions">
        ${tool(`up:${id}`, 'ChevronUp', '上移', i === 0)}
        ${tool(`down:${id}`, 'ChevronDown', '下移', i === accounts.length - 1)}
        ${tool(`edit:${id}`, 'Pencil', '编辑账号')}
        ${tool(`remove:${id}`, 'Trash2', '删除账号')}</div>` : ''}
      ${button(`start:${id}`, 'Play', '进入', 'enter')}
    </div>`).join('') || button('edit', 'Plus', '添加账号', 'empty');
}
function home() {
  return `<div class="hero">
    <div class="hero-copy">
      <h1>火影忍者<em>Online</em></h1>
      <div class="meta"><span>1,286 人在线</span>
        ${button('channel', 'ChevronDown', settings.channel, 'channel')}</div>
      ${button('start', 'Play', '开始游戏', 'primary launch')}
    </div>
  </div>
  <div class="dashboard">
    <section><header><h2>常用账号</h2>${launchSelected()}</header>
      ${accountRows(false)}
      ${button('accounts', 'ArrowRight', '管理账号', 'link')}
    </section>
    <section><header><h2>最新公告</h2>${tool('news', 'ArrowRight', '全部公告')}</header>
      ${noticeRows()}
    </section>
  </div>${quickLinks()}`;
}
function accountsPage() {
  const count = selected().length;
  return `<header class="page-head"><h2>账号管理</h2>
    ${button('edit', 'Plus', '添加账号', 'outline')}${launchSelected()}</header>
    <label class="all"><input type="checkbox" id="all" ${!accounts.length ? 'disabled' : ''}
      ${count && count === accounts.length ? 'checked' : ''}>全选　·　已选 ${count} / ${accounts.length}</label>
    ${accountRows(true)}`;
}
function editor(id) {
  const a = account(id);
  modal(a ? '编辑账号' : '添加账号', `<form autocomplete="off">
    <label>角色昵称<input name="nickname" required maxlength="18" pattern=".*\\S.*" value="${a ? esc(a.name) : ''}"></label>
    <label>区服<input name="server" required maxlength="24" pattern=".*\\S.*" placeholder="例：S1 · 火之国" value="${a ? esc(a.server) : ''}"></label>
    <button class="primary">保存</button></form>`);
  dialog.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const form = e.target.elements;
    const data = { name: form.nickname.value.trim(), server: form.server.value.trim() };
    if (a) Object.assign(a, data);
    else accounts.push({ id: nextId++, selected: true, ...data });
    dialog.close();
    render('accounts');
  };
}

const themes = ['朱砂红', '薄荷绿', '湖水蓝'];
const channels = ['QQ 游戏大厅', '官方网站'];
function choice(key, values) {
  return `<select data-key="${key}">${values.map(v =>
    `<option ${settings[key] === v ? 'selected' : ''}>${v}</option>`).join('')}</select>`;
}
function toggle(key) {
  return `<input type="checkbox" class="toggle" data-key="${key}" ${settings[key] ? 'checked' : ''}>`;
}
function options() {
  const groups = {
    外观: [['主题色', themes.map((t, i) => button(`theme:${i}`, settings.theme === t ? 'Check' : '', '',
      `swatch color${i}`, `aria-label="${t}" title="${t}" aria-pressed="${settings.theme === t}"`)).join('')],
      ['首页布局', button('classic', 'PanelsTopLeft', '经典版对照', 'outline')]],
    游戏: [['启动入口', choice('channel', channels)]],
    画面: [['渲染分辨率', choice('resolution', ['1920 × 1080', '1792 × 1008', '1728 × 972', '1600 × 900'])],
      ['画质', choice('quality', ['低', '中', '高'])]],
    性能: [['GPU 加速', toggle('gpu')], ['后台标签限速', toggle('throttle')]],
    工具: [['启用快捷键', toggle('shortcuts')], ['抓包记录', toggle('capture')], ['诊断', button('debug', 'Wrench', '调试中心', 'outline')]],
    维护: [['资源缓存', button('clear', 'Trash2', '清理缓存', 'outline')]]
  };
  return `<h2>设置中心</h2><div class="categories">${Object.keys(groups).map(g =>
    button('category:' + g, '', g, '', `aria-pressed="${g === category}"`)).join('')}</div>
    ${groups[category].map(([name, field]) =>
      `<div class="setting"><b>${name}</b><div>${field}</div></div>`).join('')}`;
}

function classic() {
  return `<div class="classic">
    ${button('home', 'ArrowLeft', '返回新版', 'outline')}
    <section><header><b>火影忍者Online</b>${tool('debug', 'Wrench', '调试中心')}</header>
      ${button('start', 'Flame', '火影忍者Online <small>1,286 在线</small>', 'card')}
      ${button('mini', 'Gamepad2', '4399小游戏 <small>36 在线</small>', 'card')}
      <div class="grid">${button('group', 'MessagesSquare', '加入 QQ 群')}
        ${button('site', 'Globe', '官方网站')}${button('ban', 'ShieldCheck', '禁用 / 解禁')}
        ${button('news', 'Bell', '公告')}</div>
      <header>${button('settings', 'Settings', '设置')}<small>v2.7.15</small></header>
    </section>
  </div>`;
}

let tabs = [], current, back, focusMode = false;
function launch(list) {
  if (page !== 'game') back = page;
  tabs = list.map(a => ({ ...a, muted: false }));
  current = tabs[0];
  focusMode = false;
  render('game');
}
function game() {
  return `<div class="game ${focusMode ? 'focus' : ''}">
    <header>${tool('back', 'ArrowLeft', '返回启动器')}
      <div class="tabs">${tabs.map(t => button(`tab:${t.id}`, '', `<span class="cut">${esc(t.name)}</span>`, '',
        `aria-pressed="${current === t}"`)).join('')}</div>
      ${tool('picker', 'Plus', '打开账号')}${tool('mute', current.muted ? 'VolumeX' : 'Volume2', current.muted ? '恢复声音' : '静音')}
      ${tool('focus', focusMode ? 'Minimize' : 'Maximize', focusMode ? '退出专注模式' : '专注模式')}
    </header>
    <div class="scene"><div><small>${esc(current.server)}</small><h2>${esc(current.name)}</h2>
      <p>游戏窗口预览</p></div></div>
  </div>`;
}

function render(next = page) {
  const before = page;
  page = next;
  document.body.dataset.theme = themes.indexOf(settings.theme);
  app.className = page === 'classic' || page === 'game' ? 'standalone' : '';
  if (page === 'classic') app.innerHTML = classic();
  else if (page === 'game') app.innerHTML = game();
  else {
    const pages = { home, accounts: accountsPage, settings: options,
      news: () => `<h2>公告中心</h2>${noticeRows()}` };
    app.innerHTML = nav() + `<main class="${page}">${pages[page]()}</main>`;
  }
  if (before !== page) window.scrollTo(0, 0);
}
document.addEventListener('change', e => {
  const input = e.target;
  if (input.dataset.id) account(+input.dataset.id).selected = input.checked;
  else if (input.id === 'all') accounts.forEach(a => { a.selected = input.checked; });
  else if (input.dataset.key) {
    settings[input.dataset.key] = input.type === 'checkbox' ? input.checked : input.value;
    return;
  } else return;
  render();
});

document.addEventListener('click', e => {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const [action, value] = target.dataset.action.split(':');
  const id = Number(value);
  const a = account(id);
  if (dialog.open) dialog.close();
  switch (action) {
    case 'home': case 'news': case 'accounts': case 'settings': case 'classic':
      return render(action);
    case 'close': return;
    case 'edit': return editor(id);
    case 'remove':
      return modal('删除账号', `<p>删除「${esc(a.name)}」？</p>${button(`confirm:${id}`, 'Trash2', '确认删除', 'primary')}`);
    case 'confirm': accounts.splice(accounts.indexOf(a), 1); break;
    case 'up': case 'down': {
      const i = accounts.indexOf(a);
      const j = i + (action === 'up' ? -1 : 1);
      [accounts[i], accounts[j]] = [accounts[j], accounts[i]];
      break;
    }
    case 'read':
      read.add(id);
      render();
      return modal(news[id][1], `<p>${news[id][3]}</p>`);
    case 'category': category = value; break;
    case 'theme': settings.theme = themes[id]; break;
    case 'channel':
      return modal('启动入口', channels.map((c, i) =>
        button(`choose:${i}`, settings.channel === c ? 'Check' : '', c, 'option')).join(''));
    case 'choose': settings.channel = channels[id]; break;
    case 'start': return launch([a || {id: 0, name: '火影忍者Online', server: settings.channel}]);
    case 'multi': return launch(selected());
    case 'mini': return modal('4399 小游戏', '<p>36 人在线 · 独立浏览器窗口</p>');
    case 'back': return render(back);
    case 'mute': current.muted = !current.muted; break;
    case 'focus': focusMode = !focusMode; break;
    case 'picker':
      return modal('打开账号', accounts.map(t =>
        button(`tab:${t.id}`, t.id === current.id ? 'Check' : 'Users', esc(t.name), 'option')
      ).join('') || '<p>暂无账号</p>');
    case 'tab':
      if (!tabs.some(t => t.id === id)) tabs.push({ ...a, muted: false });
      current = tabs.find(t => t.id === id);
      break;
    case 'clear': return message('预览模式，未清理本地文件');
    default: return message(`${target.title || target.textContent.trim()} · 仅预览入口`);
  }
  render();
  if (action === 'tab') document.querySelector('.tabs [aria-pressed=true]').scrollIntoView({block: 'nearest'});
});
render();
