'use strict'

const fs = require('fs')
const path = require('path')
const { ensureDir, escapeHtml, formatBytes, safeName } = require('./util')

function jsValue (value) {
  return JSON.stringify(value)
}

function writeJs (file, varName, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, 'window.' + varName + ' = ' + JSON.stringify(value) + ';\n', 'utf8')
}

function writeManifest (dataDir, manifest) {
  writeJs(path.join(dataDir, 'manifest.js'), 'NARUTO_DATA', manifest)
}

function writeProtocol (dataDir, protocol) {
  writeJs(path.join(dataDir, 'protocol.js'), 'NARUTO_PROTOCOL', protocol)
}

function writeRequests (dataDir, requests) {
  writeJs(path.join(dataDir, 'requests.js'), 'NARUTO_REQUESTS', requests)
}

function writeConfigs (dataDir, configs, tables) {
  writeJs(path.join(dataDir, 'configs.js'), 'NARUTO_CONFIGS', configs)
  const cfgDir = path.join(dataDir, 'cfg')
  ensureDir(cfgDir)
  for (const cfg of configs) {
    const table = tables[cfg.id]
    if (!table) continue
    const file = path.join(dataDir, cfg.dataFile.replace(/^data\//, ''))
    ensureDir(path.dirname(file))
    const payload = {
      table: cfg.table,
      fields: cfg.fields,
      file: cfg.file,
      textFile: cfg.textFile,
      total: cfg.rows,
      truncated: !!table.truncated,
      records: table.records
    }
    fs.writeFileSync(file,
      'window.NARUTO_CFG_TABLES = window.NARUTO_CFG_TABLES || {};\n' +
      'window.NARUTO_CFG_TABLES[' + JSON.stringify(cfg.id) + '] = ' + JSON.stringify(payload) + ';\n', 'utf8')
  }
}

const CSS = `
:root{
  --bg:#0b1118;--bg2:#0f1924;--panel:#121f2d;--panel2:#16283a;--line:#22384f;
  --text:#e6f0fa;--muted:#8fa9c2;--dim:#5f7c99;--accent:#3b9dff;--accent2:#25d0a4;
  --warn:#ffb347;--danger:#ff6b6b;--chip:#17293c;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:"Microsoft YaHei","PingFang SC",Arial,sans-serif}
body{min-height:100vh}
a{color:#8fc7ff;text-decoration:none}
a:hover{text-decoration:underline}
header{position:sticky;top:0;z-index:20;background:rgba(11,17,24,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.top{display:flex;gap:18px;align-items:flex-end;justify-content:space-between;padding:16px 22px 10px;flex-wrap:wrap}
h1{font-size:19px;margin:0;letter-spacing:.5px}
.sub{font-size:12px;color:var(--muted);margin-top:5px;line-height:1.7}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chip{border:1px solid var(--line);background:var(--chip);border-radius:999px;padding:4px 11px;font-size:12px;color:#b9cfe4;white-space:nowrap}
.chip b{color:#fff;font-weight:600}
nav{display:flex;gap:6px;padding:0 18px 10px;overflow-x:auto}
.tab{border:1px solid transparent;background:transparent;color:var(--muted);border-radius:9px;padding:8px 13px;cursor:pointer;font-size:13px;white-space:nowrap}
.tab:hover{background:var(--panel);color:var(--text)}
.tab.on{background:#17385a;border-color:#2d6da3;color:#fff}
main{padding:18px 22px 60px}
.pane{display:none}.pane.on{display:block}
.stat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(155px,1fr));gap:10px;margin-bottom:18px}
.stat{background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:12px;padding:13px 14px}
.stat .v{font-size:21px;font-weight:700;color:#fff;line-height:1.2}
.stat .k{font-size:12px;color:var(--muted);margin-top:5px}
.stat .s{font-size:11px;color:var(--dim);margin-top:3px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:14px}
.panel h2{font-size:14px;margin:0 0 10px;color:#cfe2f4;font-weight:600}
.panel h3{font-size:13px;margin:14px 0 8px;color:#cfe2f4}
.bars{display:flex;flex-direction:column;gap:7px}
.bar-row{display:grid;grid-template-columns:minmax(150px,260px) 1fr 78px;gap:10px;align-items:center;font-size:12px}
.bar-track{height:8px;background:#0c1723;border-radius:999px;overflow:hidden}
.bar-fill{height:100%;background:linear-gradient(90deg,#2d7cc9,#36c2a8);border-radius:999px}
.bar-name{color:#b9cfe4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar-val{color:var(--dim);text-align:right}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px}
input[type=text],input[type=search],select{background:#0a1624;border:1px solid var(--line);border-radius:8px;color:var(--text);padding:8px 10px;outline:none;font-size:12px}
input[type=text]:focus,input[type=search]:focus,select:focus{border-color:var(--accent)}
.btn{background:#17385a;border:1px solid #2d6da3;color:#dcecff;border-radius:8px;padding:7px 12px;cursor:pointer;font-size:12px}
.btn:hover{background:#1d4a75}
.btn.ghost{background:transparent;border-color:var(--line);color:var(--muted)}
.btn.ghost:hover{color:#fff;background:var(--panel2)}
.muted{color:var(--muted)}.dim{color:var(--dim)}.small{font-size:11px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(172px,1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:11px;overflow:hidden;cursor:pointer;transition:border-color .15s,transform .15s}
.card:hover{border-color:#3a76a8;transform:translateY(-1px)}
.card .thumb{width:100%;height:138px;object-fit:contain;background:repeating-conic-gradient(#122335 0% 25%,#0c1826 0% 50%) 50%/16px 16px;display:block}
.card .cap{padding:8px 9px 9px;font-size:11px;display:flex;flex-direction:column;gap:3px}
.card .name{color:#dbeaf8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.card .meta{color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.list{display:flex;flex-direction:column;gap:8px}
.row{display:flex;gap:10px;align-items:center;background:var(--panel);border:1px solid var(--line);border-radius:9px;padding:8px 10px;font-size:12px}
.row .grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row audio{height:32px}
.swf-card{background:var(--panel);border:1px solid var(--line);border-radius:11px;padding:12px 14px;margin-bottom:10px}
.swf-head{display:flex;gap:10px;justify-content:space-between;align-items:flex-start;flex-wrap:wrap}
.swf-name{font-size:13px;color:#e6f0fa;word-break:break-all}
.badges{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.badge{font-size:11px;border:1px solid var(--line);background:#0d1b29;color:#9db9d4;border-radius:999px;padding:2px 8px}
.badge.green{border-color:#1d6b57;color:#6fe3c2}
.badge.blue{border-color:#245f91;color:#8fc7ff}
.badge.warn{border-color:#7a5a22;color:#ffcf80}
.swf-assets{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:7px;margin-top:10px}
.swf-assets .card .thumb{height:82px}
.swf-assets .card .cap{font-size:10px;padding:5px 6px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{padding:8px 9px;border-bottom:1px solid #1a2c3e;text-align:left;vertical-align:top}
th{color:#9db9d4;font-weight:600;background:#0e1b28;position:sticky;top:0}
tr:hover td{background:#101f30}
.table-wrap{max-height:70vh;overflow:auto;border:1px solid var(--line);border-radius:10px}
.mono{font-family:Consolas,"Courier New",monospace}
.tag{display:inline-block;font-size:10px;padding:1px 6px;border-radius:5px;background:#17293c;color:#9db9d4;border:1px solid var(--line);margin-right:4px}
.tag.rx{background:#123528;color:#7ce0b8;border-color:#1d6b57}
.tag.tx{background:#1b2a4a;color:#9fb9ff;border-color:#2d4f91}
.tag.push{background:#3a2438;color:#ffb8ef;border-color:#7a3a66}
.tag.warn{background:#3a2a12;color:#ffcf80;border-color:#7a5a22}
.empty{color:var(--dim);padding:24px 4px;font-size:13px}
.load-more{display:flex;justify-content:center;margin:16px 0}
.modal{position:fixed;inset:0;z-index:100;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.72);padding:24px}
.modal.on{display:flex}
.modal-box{background:var(--bg2);border:1px solid #2b4a68;border-radius:14px;max-width:1120px;width:100%;max-height:92vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 70px rgba(0,0,0,.55)}
.modal-head{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line)}
.modal-title{font-size:14px;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.modal-body{padding:16px;overflow:auto}
.modal-close{background:transparent;border:0;color:#9db9d4;font-size:22px;cursor:pointer;line-height:1}
.lightbox-img{max-width:100%;max-height:66vh;object-fit:contain;display:block;margin:0 auto 14px;background:#0a121b;border-radius:8px}
pre{white-space:pre-wrap;word-break:break-word;background:#09131e;border:1px solid var(--line);border-radius:8px;padding:12px;font-size:11px;line-height:1.55;color:#cfe2f4;max-height:60vh;overflow:auto}
.kv{display:grid;grid-template-columns:140px 1fr;gap:6px 12px;font-size:12px;margin:8px 0}
.kv .k{color:var(--dim)}
.kv .v{color:#dbeaf8;word-break:break-all}
.hl{background:#7a5a22;color:#fff;border-radius:3px;padding:0 2px}
.text-result{border-bottom:1px solid #1a2c3e;padding:9px 2px}
.text-result .t{font-size:13px;color:#dbeaf8;line-height:1.6;word-break:break-word}
.text-result .s{font-size:11px;color:var(--dim);margin-top:3px;display:flex;gap:8px;flex-wrap:wrap}
.footer{color:var(--dim);font-size:11px;padding:18px 22px 40px;line-height:1.8}
@media(max-width:700px){
  .top{padding:12px 14px 8px}main{padding:14px}nav{padding:0 10px 8px}
  .bar-row{grid-template-columns:1fr 70px}.bar-track{display:none}
  .grid{grid-template-columns:repeat(auto-fill,minmax(136px,1fr))}
}
`

const APP_JS = `
(function () {
  'use strict';
  var D = window.NARUTO_DATA || {};
  var ASSETS = D.assets || [];
  var BY_ID = {};
  ASSETS.forEach(function (a) { BY_ID[a.id] = a; });
  var TABS = ['overview', 'images', 'audio', 'video', 'swf', 'config', 'protocol', 'requests', 'text'];
  var rendered = {};
  var currentTab = '';
  var modalEl = document.getElementById('modal');
  var modalTitle = document.getElementById('modalTitle');
  var modalBody = document.getElementById('modalBody');
  var animTimer = null;

  function loadScript(src, cb) {
    var s = document.createElement('script');
    s.src = src;
    s.onload = function () { cb(null); };
    s.onerror = function () { cb(new Error('load failed: ' + src)); };
    document.head.appendChild(s);
  }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(2) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function fmtNum(n) { return String(Number(n) || 0).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ','); }
  function fileUrl(f) {
    if (!f) return '';
    return String(f).split('/').map(function (s) { return encodeURIComponent(s); }).join('/');
  }
  function assetUrl(a) { return fileUrl(a && a.file); }
  function qs(sel, root) { return (root || document).querySelector(sel); }
  function qsa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function openModal(title, html) {
    if (animTimer) { clearInterval(animTimer); animTimer = null; }
    modalTitle.textContent = title || '';
    modalBody.innerHTML = html || '';
    modalEl.classList.add('on');
  }
  function closeModal() {
    if (animTimer) { clearInterval(animTimer); animTimer = null; }
    modalEl.classList.remove('on');
    modalBody.innerHTML = '';
  }
  function stat(v, k, s) {
    return '<div class="stat"><div class="v">' + esc(v) + '</div><div class="k">' + esc(k) + '</div>' + (s ? '<div class="s">' + esc(s) + '</div>' : '') + '</div>';
  }
  function bars(items, valueKey, total, nameKey) {
    var list = (items || []).slice().sort(function (a, b) { return (b[valueKey] || 0) - (a[valueKey] || 0); }).slice(0, 12);
    if (!list.length) return '<div class="empty">没有数据</div>';
    var max = Math.max.apply(null, list.map(function (x) { return x[valueKey] || 0; })) || 1;
    var html = '<div class="bars">';
    list.forEach(function (x) {
      var pct = Math.max(1, Math.round((x[valueKey] || 0) / max * 100));
      var name = x[nameKey || 'name'] || x.host || x.name || '';
      var val = valueKey === 'bytes' ? fmtBytes(x[valueKey]) : fmtNum(x[valueKey]);
      html += '<div class="bar-row"><div class="bar-name" title="' + esc(name) + '">' + esc(name) + '</div>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%"></div></div>' +
        '<div class="bar-val">' + esc(val) + '</div></div>';
    });
    return html + '</div>';
  }
  function empty(text) { return '<div class="empty">' + esc(text) + '</div>'; }
  function showTab(name) {
    if (TABS.indexOf(name) < 0) name = 'overview';
    currentTab = name;
    qsa('.tab').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === name); });
    qsa('.pane').forEach(function (p) { p.classList.toggle('on', p.id === 'tab-' + name); });
    if (!rendered[name]) { rendered[name] = true; renderTab(name); }
    try { if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name); } catch (e) { /* file:// 某些浏览器不允许 */ }
  }
  function renderTab(name) {
    if (name === 'overview') renderOverview();
    else if (name === 'images') renderImages();
    else if (name === 'audio') renderAudio();
    else if (name === 'video') renderVideo();
    else if (name === 'swf') renderSwf();
    else if (name === 'config') renderConfigs();
    else if (name === 'protocol') renderProtocol();
    else if (name === 'requests') renderRequests();
    else if (name === 'text') renderText();
  }

  function renderOverview() {
    var el = document.getElementById('tab-overview');
    var s = D.summary || {};
    var html = '<div class="stat-grid">' +
      stat(fmtNum(s.requests), 'HTTP 请求', fmtBytes(s.bodyBytes)) +
      stat(fmtNum(s.bodies), '恢复正文', fmtBytes(s.bodyBytes)) +
      stat(fmtNum(s.images), '图片', '含 SWF 内嵌') +
      stat(fmtNum(s.audio), '音频', 'MP3 / WAV') +
      stat(fmtNum(s.swf), 'SWF', 'FWS / 内嵌素材') +
      stat(fmtNum(s.configs), '配置表', 'CFG / XML / PKG') +
      stat(fmtNum(s.textEntries), '文本条目', '全文索引') +
      stat(fmtNum(s.frames), '游戏帧', (s.rxFrames || 0) + ' RX / ' + (s.txFrames || 0) + ' TX') +
      '</div>';
    html += '<div class="panel"><h2>抓包范围</h2><div class="kv">' +
      '<div class="k">会话</div><div class="v">' + esc(D.meta && D.meta.session || '') + '</div>' +
      '<div class="k">生成时间</div><div class="v">' + esc(D.meta && D.meta.generatedAt || '') + '</div>' +
      '<div class="k">netlog</div><div class="v">' + esc(D.meta && D.meta.netlogFile || '') + '</div>' +
      '<div class="k">http jsonl</div><div class="v">' + esc(D.meta && D.meta.httpFile || '') + '</div>' +
      '<div class="k">游戏连接</div><div class="v">' + esc(D.protocol && D.protocol.found ? ('socket ' + D.protocol.socketId + ' / ' + D.protocol.host + ' / ' + D.protocol.port) : '未找到 11096 连接') + '</div>' +
      '</div></div>';
    html += '<div class="panel"><h2>资源类别（按字节）</h2>' + bars(D.categories, 'bytes', s.assetBytes) + '</div>';
    html += '<div class="panel"><h2>Host 排行（按正文字节）</h2>' + bars(D.hosts, 'bytes', s.bodyBytes, 'host') + '</div>';
    if (D.protocol && D.protocol.commands && D.protocol.commands.length) {
      html += '<div class="panel"><h2>游戏命令号</h2><div class="chips">' +
        D.protocol.commands.slice(0, 24).map(function (c) {
          return '<span class="chip"><b>' + esc(c.cmd) + '</b> ' + esc(c.name) + ' · ' + (c.rx + c.tx) + '</span>';
        }).join('') + '</div></div>';
    }
    html += '<div class="panel"><h2>已知限制</h2><ul class="small muted" style="line-height:1.9;margin:0;padding-left:18px">' +
      (D.limits || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>';
    el.innerHTML = html;
  }

  function uniqueCategories(assets) {
    var m = {};
    assets.forEach(function (a) { if (a.category) m[a.category] = 1; });
    return Object.keys(m).sort();
  }
  function makeFilters(container, categories, state, onChange, countText) {
    var existing = qs('#f-q', container);
    if (existing) {
      var count = qs('#f-count', container);
      if (count) count.textContent = countText || '';
      return;
    }
    var html = '<div class="toolbar">' +
      '<input type="search" id="f-q" placeholder="搜索文件名 / 路径 / URL" value="' + esc(state.q) + '">' +
      '<select id="f-cat"><option value="">全部类别</option>' +
      categories.map(function (c) { return '<option value="' + esc(c) + '"' + (state.cat === c ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') +
      '</select>' +
      '<select id="f-src"><option value="">全部来源</option><option value="network"' + (state.src === 'network' ? ' selected' : '') + '>网络响应</option><option value="swf"' + (state.src === 'swf' ? ' selected' : '') + '>SWF 内嵌</option></select>' +
      '<span class="dim small" id="f-count">' + esc(countText || '') + '</span></div>';
    container.innerHTML = html;
    qs('#f-q', container).addEventListener('input', function (e) { state.q = e.target.value; state.limit = 200; onChange(); });
    qs('#f-cat', container).addEventListener('change', function (e) { state.cat = e.target.value; state.limit = 200; onChange(); });
    qs('#f-src', container).addEventListener('change', function (e) { state.src = e.target.value; state.limit = 200; onChange(); });
  }
  function matchAsset(a, state) {
    if (state.cat && a.category !== state.cat) return false;
    if (state.src) {
      var isSwf = String(a.source || '').indexOf('swf:') === 0;
      if (state.src === 'swf' && !isSwf) return false;
      if (state.src === 'network' && isSwf) return false;
    }
    if (state.q) {
      var q = state.q.toLowerCase();
      var hay = (a.file + ' ' + a.url + ' ' + a.realPath + ' ' + a.category + ' ' + a.source).toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  }
  function imageCard(a) {
    return '<figure class="card" data-asset="' + esc(a.id) + '">' +
      '<img class="thumb" loading="lazy" src="' + assetUrl(a) + '" alt="' + esc(a.file) + '">' +
      '<figcaption class="cap"><span class="name">' + esc(a.file.split('/').pop()) + '</span>' +
      '<span class="meta">' + fmtBytes(a.size) + (a.width ? ' · ' + a.width + '×' + a.height : '') + '</span>' +
      '<span class="meta">' + esc(a.category || a.source || '') + '</span></figcaption></figure>';
  }
  function renderImages() {
    var el = document.getElementById('tab-images');
    el.innerHTML = '<div id="img-filters"></div><div class="grid" id="img-grid"></div><div class="load-more" id="img-more"></div>';
    var state = { q: '', cat: '', src: '', limit: 200 };
    var list = ASSETS.filter(function (a) { return a.kind === 'image'; });
    function draw() {
      var items = list.filter(function (a) { return matchAsset(a, state); });
      makeFilters(qs('#img-filters'), uniqueCategories(list), state, draw, '共 ' + items.length + ' 张');
      var shown = items.slice(0, state.limit);
      var grid = qs('#img-grid');
      grid.innerHTML = shown.map(imageCard).join('') || empty('没有匹配的图片');
      qsa('img.thumb', grid).forEach(function (im) {
        im.addEventListener('error', function () { var card = im.closest('.card'); if (card) card.style.display = 'none'; });
      });
      var more = qs('#img-more');
      if (state.limit < items.length) {
        more.innerHTML = '<button class="btn" id="img-load">加载更多（' + (items.length - state.limit) + '）</button>';
        qs('#img-load').addEventListener('click', function () { state.limit += 200; draw(); });
      } else more.innerHTML = '';
    }
    qs('#img-grid').addEventListener('click', function (e) {
      var card = e.target.closest('[data-asset]');
      if (!card) return;
      var a = BY_ID[card.getAttribute('data-asset')];
      if (!a) return;
      openModal(a.file.split('/').pop(), '<img class="lightbox-img" src="' + assetUrl(a) + '">' +
        '<div class="kv"><div class="k">文件</div><div class="v">' + esc(a.file) + '</div>' +
        '<div class="k">大小</div><div class="v">' + fmtBytes(a.size) + '</div>' +
        (a.width ? '<div class="k">尺寸</div><div class="v">' + a.width + ' × ' + a.height + '</div>' : '') +
        '<div class="k">类别</div><div class="v">' + esc(a.category || '') + '</div>' +
        '<div class="k">来源</div><div class="v">' + esc(a.source || '') + '</div>' +
        '<div class="k">URL</div><div class="v mono">' + esc(a.url || '') + '</div></div>' +
        '<a class="btn" href="' + assetUrl(a) + '" download>下载原图</a>');
    });
    draw();
  }

  function renderAudio() {
    var el = document.getElementById('tab-audio');
    el.innerHTML = '<div id="aud-filters"></div><div class="list" id="aud-list"></div><div class="load-more" id="aud-more"></div>';
    var state = { q: '', cat: '', src: '', limit: 200 };
    var list = ASSETS.filter(function (a) { return a.kind === 'audio'; });
    function draw() {
      var items = list.filter(function (a) { return matchAsset(a, state); });
      makeFilters(qs('#aud-filters'), uniqueCategories(list), state, draw, '共 ' + items.length + ' 个');
      var shown = items.slice(0, state.limit);
      qs('#aud-list').innerHTML = shown.map(function (a) {
        return '<div class="row"><audio controls preload="none" src="' + assetUrl(a) + '"></audio>' +
          '<span class="grow"><a href="' + assetUrl(a) + '" target="_blank">' + esc(a.file.split('/').pop()) + '</a> ' +
          '<small class="dim">' + fmtBytes(a.size) + ' · ' + esc(a.category || a.source) + '</small></span></div>';
      }).join('') || empty('没有匹配的音频');
      var more = qs('#aud-more');
      if (state.limit < items.length) {
        more.innerHTML = '<button class="btn" id="aud-load">加载更多（' + (items.length - state.limit) + '）</button>';
        qs('#aud-load').addEventListener('click', function () { state.limit += 200; draw(); });
      } else more.innerHTML = '';
    }
    draw();
  }

  function renderVideo() {
    var el = document.getElementById('tab-video');
    var list = ASSETS.filter(function (a) { return a.kind === 'video'; });
    if (!list.length) { el.innerHTML = empty('本次抓包没有视频响应'); return; }
    el.innerHTML = '<div class="panel"><h2>视频（' + list.length + '）</h2><p class="small muted">浏览器原生不支持 FLV 容器；这里保留原始文件与元数据，可用本地播放器（或支持 FLV 的播放器）打开。</p></div>' +
      '<div class="list">' + list.map(function (a) {
        var v = a.video || {};
        return '<div class="row"><span class="grow"><b>' + esc(a.file.split('/').pop()) + '</b> ' +
          '<small class="dim">' + fmtBytes(a.size) + (v.width ? ' · ' + v.width + '×' + v.height : '') + (v.duration ? ' · ' + v.duration.toFixed(2) + 's' : '') + '</small></span>' +
          '<a class="btn ghost" href="' + assetUrl(a) + '" target="_blank">打开</a>' +
          '<a class="btn" href="' + assetUrl(a) + '" download>下载</a></div>';
      }).join('') + '</div>';
  }

  function renderSwf() {
    var el = document.getElementById('tab-swf');
    var list = D.swfs || [];
    el.innerHTML = '<div class="toolbar"><input type="search" id="swf-q" placeholder="搜索 SWF 名称 / 路径 / URL">' +
      '<select id="swf-filter"><option value="">全部 SWF</option><option value="anim">仅动画/特效</option><option value="assets">仅含内嵌素材</option><option value="empty">仅无位图（矢量）</option></select>' +
      '<span class="dim small" id="swf-count"></span></div><div id="swf-list"></div><div class="load-more" id="swf-more"></div>';
    var state = { q: '', filter: '', limit: 60 };
    function draw() {
      var items = list.filter(function (s) {
        if (state.q) {
          var q = state.q.toLowerCase();
          var hay = ((s.name || '') + ' ' + (s.url || '') + ' ' + (s.realPath || '') + ' ' + (s.category || '')).toLowerCase();
          if (hay.indexOf(q) < 0) return false;
        }
        if (state.filter === 'anim' && !(s.info && s.info.animation)) return false;
        if (state.filter === 'assets' && !((s.images || []).length || (s.audio || []).length)) return false;
        if (state.filter === 'empty' && ((s.images || []).length > 0)) return false;
        return true;
      });
      qs('#swf-count').textContent = '共 ' + items.length + ' 个';
      var shown = items.slice(0, state.limit);
      qs('#swf-list').innerHTML = shown.map(function (s) {
        var info = s.info || {};
        var imgs = (s.images || []).map(function (id) { return BY_ID[id]; }).filter(Boolean);
        var auds = (s.audio || []).map(function (id) { return BY_ID[id]; }).filter(Boolean);
        return '<div class="swf-card" data-swf="' + esc(s.id) + '">' +
          '<div class="swf-head"><div style="min-width:0"><div class="swf-name">' + esc(s.name) + '</div>' +
          '<div class="badges">' +
          '<span class="badge blue">v' + esc(info.version || '?') + '</span>' +
          '<span class="badge">' + fmtBytes(s.size) + '</span>' +
          '<span class="badge">帧 ' + esc(info.frameCount || 0) + '</span>' +
          '<span class="badge">Sprite ' + esc(info.spriteCount || 0) + '</span>' +
          (imgs.length ? '<span class="badge green">位图 ' + imgs.length + '</span>' : '') +
          (auds.length ? '<span class="badge green">声音 ' + auds.length + '</span>' : '') +
          (info.animation ? '<span class="badge warn">动画/特效</span>' : '') +
          (info.unsupported ? '<span class="badge warn">' + esc(info.unsupported) + '</span>' : '') +
          '</div><div class="small dim" style="margin-top:6px">' + esc(s.category || '') + '</div></div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          '<a class="btn ghost" href="' + fileUrl(s.file) + '" target="_blank">打开 SWF</a>' +
          '<button class="btn ghost" data-act="tags">标签统计</button>' +
          '</div></div>' +
          ((imgs.length || auds.length) ? '<div class="swf-assets">' + imgs.slice(0, 40).map(function (a) {
            return '<figure class="card" data-asset="' + esc(a.id) + '"><img class="thumb" loading="lazy" src="' + assetUrl(a) + '"><figcaption class="cap"><span class="name">' + esc(a.file.split('/').pop()) + '</span></figcaption></figure>';
          }).join('') + '</div>' : '<div class="small dim" style="margin-top:9px">没有可拆出的位图/声音（可能是纯矢量内容）。</div>') +
          ((imgs.length > 1) ? '<div style="margin-top:9px"><button class="btn ghost" data-act="play">播放内嵌位图序列（' + imgs.length + '）</button></div>' : '') +
          '</div>';
      }).join('') || empty('没有匹配的 SWF');
      var more = qs('#swf-more');
      if (state.limit < items.length) {
        more.innerHTML = '<button class="btn" id="swf-load">加载更多（' + (items.length - state.limit) + '）</button>';
        qs('#swf-load').addEventListener('click', function () { state.limit += 60; draw(); });
      } else more.innerHTML = '';
    }
    qs('#swf-list').addEventListener('click', function (e) {
      var card = e.target.closest('[data-swf]');
      if (!card) return;
      var s = list.filter(function (x) { return x.id === card.getAttribute('data-swf'); })[0];
      if (!s) return;
      var act = e.target.getAttribute('data-act');
      if (act === 'tags') {
        openModal(s.name + ' · 标签统计', '<pre>' + esc(JSON.stringify({
          info: s.info, tagCounts: (s.info && s.info.tagCounts) || {}, warnings: s.warnings || [], metadata: s.metadata || ''
        }, null, 2)) + '</pre>');
      } else if (act === 'play') {
        var ids = (s.images || []).map(function (id) { return BY_ID[id]; }).filter(Boolean);
        if (!ids.length) return;
        var i = 0;
        openModal(s.name + ' · 内嵌位图序列', '<img class="lightbox-img" id="animImg" src="' + assetUrl(ids[0]) + '"><div class="muted small" id="animMeta">1 / ' + ids.length + '</div>');
        animTimer = setInterval(function () {
          i = (i + 1) % ids.length;
          var im = document.getElementById('animImg');
          if (!im) { clearInterval(animTimer); animTimer = null; return; }
          im.src = assetUrl(ids[i]);
          var meta = document.getElementById('animMeta');
          if (meta) meta.textContent = (i + 1) + ' / ' + ids.length + ' · ' + ids[i].file.split('/').pop();
        }, 450);
      } else {
        var a = e.target.closest('[data-asset]');
        if (a) { var asset = BY_ID[a.getAttribute('data-asset')]; if (asset) openModal(asset.file.split('/').pop(), '<img class="lightbox-img" src="' + assetUrl(asset) + '">'); }
      }
    });
    qs('#swf-q').addEventListener('input', function (e) { state.q = e.target.value; draw(); });
    qs('#swf-filter').addEventListener('change', function (e) { state.filter = e.target.value; draw(); });
    draw();
  }

  function renderConfigs() {
    var el = document.getElementById('tab-config');
    var list = D.configs || [];
    el.innerHTML = '<div class="toolbar"><input type="search" id="cfg-q" placeholder="搜索表名 / 文件 / 字段"><select id="cfg-filter"><option value="">全部配置</option><option value="cfg">CFG 二进制</option><option value="xml">XML 明文</option><option value="pkg">PKG 内文件</option></select><span class="dim small" id="cfg-count"></span></div><div id="cfg-list" class="list"></div>';
    function draw() {
      var q = (qs('#cfg-q').value || '').toLowerCase();
      var f = qs('#cfg-filter').value;
      var items = list.filter(function (c) {
        if (f && c.kind !== f) return false;
        if (!q) return true;
        return ((c.table || '') + ' ' + (c.file || '') + ' ' + (c.fields || []).join(' ')).toLowerCase().indexOf(q) >= 0;
      });
      qs('#cfg-count').textContent = '共 ' + items.length + ' 个';
      qs('#cfg-list').innerHTML = items.map(function (c) {
        return '<div class="row"><span class="grow"><b>' + esc(c.table || c.name) + '</b> ' +
          '<small class="dim">' + esc(c.kind) + ' · ' + fmtNum(c.rows) + ' 行 · ' + esc((c.fields || []).slice(0, 6).join(', ')) + (c.fields && c.fields.length > 6 ? '…' : '') + '</small></span>' +
          '<button class="btn ghost" data-cfg="' + esc(c.id) + '">浏览</button>' +
          '<a class="btn ghost" href="' + fileUrl(c.file) + '" target="_blank">原文件</a></div>' +
          '<div id="cfg-view-' + esc(c.id) + '"></div>';
      }).join('') || empty('没有匹配的配置表');
    }
    qs('#cfg-q').addEventListener('input', draw);
    qs('#cfg-filter').addEventListener('change', draw);
    qs('#cfg-list').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cfg]');
      if (!btn) return;
      var id = btn.getAttribute('data-cfg');
      var cfg = list.filter(function (c) { return c.id === id; })[0];
      if (!cfg) return;
      var box = document.getElementById('cfg-view-' + id);
      if (box.getAttribute('data-loaded') === '1') { box.innerHTML = ''; box.setAttribute('data-loaded', '0'); return; }
      box.setAttribute('data-loaded', '1');
      if (!cfg.dataFile) {
        box.innerHTML = '<div class="panel small muted">该配置是 XML / PKG / JSON，没有结构化行数据。' +
          '<a href="' + fileUrl(cfg.file) + '" target="_blank">打开原文件</a>' +
          (cfg.textFile && cfg.textFile !== cfg.file ? ' · <a href="' + fileUrl(cfg.textFile) + '" target="_blank">可读文本</a>' : '') +
          '</div>';
        return;
      }
      box.innerHTML = '<div class="panel small muted">加载中…</div>';
      function show() {
        var t = window.NARUTO_CFG_TABLES && window.NARUTO_CFG_TABLES[id];
        if (!t) { box.innerHTML = '<div class="panel small muted">没有解析出记录，可打开原文件查看。</div>'; return; }
        renderCfgTable(box, cfg, t);
      }
      if (window.NARUTO_CFG_TABLES && window.NARUTO_CFG_TABLES[id]) show();
      else {
        var sc = document.createElement('script');
        sc.src = fileUrl(cfg.dataFile);
        sc.onload = show;
        sc.onerror = function () { box.innerHTML = '<div class="panel small muted">加载失败：' + esc(cfg.dataFile) + '</div>'; };
        document.head.appendChild(sc);
      }
    });
    draw();
  }

  function renderCfgTable(box, cfg, table) {
    var fields = table.fields || [];
    var records = table.records || [];
    var state = { q: '', limit: 200 };
    box.innerHTML = '<div class="panel"><div class="toolbar" style="margin-bottom:8px">' +
      '<input type="search" id="cfg-row-q" placeholder="在 ' + esc(cfg.table) + ' 中搜索 ID / 名称 / 说明">' +
      '<span class="dim small" id="cfg-row-count"></span>' +
      '<a class="btn ghost" href="' + fileUrl(cfg.file) + '" target="_blank">完整 JSON</a>' +
      (cfg.textFile ? '<a class="btn ghost" href="' + fileUrl(cfg.textFile) + '" target="_blank">可读 TXT</a>' : '') +
      '</div><div class="table-wrap"><table><thead><tr><th>ID</th><th>名称</th><th>说明</th><th>字段</th></tr></thead><tbody id="cfg-rows"></tbody></table></div><div class="load-more" id="cfg-more"></div></div>';
    function drawRows() {
      var q = (qs('#cfg-row-q', box).value || '').toLowerCase();
      var items = records.filter(function (r) {
        if (!q) return true;
        var hay = ((r.id || '') + ' ' + JSON.stringify(r.key || {}) + ' ' + JSON.stringify(r.named || {})).toLowerCase();
        return hay.indexOf(q) >= 0;
      });
      qs('#cfg-row-count', box).textContent = '共 ' + items.length + ' 行';
      var shown = items.slice(0, state.limit);
      qs('#cfg-rows', box).innerHTML = shown.map(function (r) {
        var k = r.key || {};
        var badges = Object.keys(r.named || {}).slice(0, 5).map(function (f) { return '<span class="tag">' + esc(f) + '</span>'; }).join('');
        return '<tr><td class="mono">' + esc(r.id || '') + '</td><td>' + esc(k.name || '') + '</td><td class="small">' + esc((k.desc || '').slice(0, 180)) + '</td><td>' + badges + '</td></tr>';
      }).join('') || '<tr><td colspan="4" class="dim">没有匹配的行</td></tr>';
      var more = qs('#cfg-more', box);
      if (state.limit < items.length) {
        more.innerHTML = '<button class="btn" id="cfg-load">加载更多（' + (items.length - state.limit) + '）</button>';
        qs('#cfg-load', box).addEventListener('click', function () { state.limit += 200; drawRows(); });
      } else more.innerHTML = '';
    }
    qs('#cfg-row-q', box).addEventListener('input', function () { state.limit = 200; drawRows(); });
    drawRows();
  }

  function renderProtocol() {
    var el = document.getElementById('tab-protocol');
    if (!window.NARUTO_PROTOCOL) {
      el.innerHTML = '<div class="empty">正在加载游戏协议数据（约 8 MB）…</div>';
      loadScript('data/protocol.js', function (err) {
        if (err) { el.innerHTML = empty('协议数据加载失败'); return; }
        renderProtocol();
      });
      return;
    }
    var P = window.NARUTO_PROTOCOL || {};
    if (!P.found || !P.frames || !P.frames.length) { el.innerHTML = empty('没有解析出 11096 游戏协议帧'); return; }
    var state = { q: '', dir: '', cmd: '', mode: '', limit: 200 };
    el.innerHTML = '<div class="stat-grid">' +
      stat(fmtNum(P.rxFrames), 'RX 帧', fmtBytes(P.rxBytes)) +
      stat(fmtNum(P.txFrames), 'TX 帧', fmtBytes(P.txBytes)) +
      stat(fmtNum(P.commands.length), '命令号', 'socket ' + P.socketId) +
      '</div>' +
      '<div class="panel"><h2>命令统计</h2><div class="chips">' + P.commands.map(function (c) {
        return '<span class="chip"><b>' + esc(c.cmd) + '</b> ' + esc(c.name) + ' · ' + (c.rx + c.tx) + '</span>';
      }).join('') + '</div></div>' +
      '<div class="toolbar"><input type="search" id="pr-q" placeholder="搜索 cmd / 名称 / 文本">' +
      '<select id="pr-dir"><option value="">全部方向</option><option value="rx">RX 下行</option><option value="tx">TX 上行</option></select>' +
      '<select id="pr-mode"><option value="">全部模式</option><option value="tea">TEA</option><option value="plain">明文</option><option value="tea-invalid-pb">TEA 但 PB 异常</option><option value="raw">原始</option></select>' +
      '<span class="dim small" id="pr-count"></span></div>' +
      '<div class="table-wrap"><table><thead><tr><th>#</th><th>方向</th><th>cmd</th><th>名称</th><th>类型</th><th>len</th><th>模式</th><th>文本预览</th></tr></thead><tbody id="pr-rows"></tbody></table></div><div class="load-more" id="pr-more"></div>';
    function draw() {
      var q = (qs('#pr-q').value || '').toLowerCase();
      var items = P.frames.filter(function (f) {
        if (state.dir && f.dir !== state.dir) return false;
        if (state.mode === 'tea-invalid-pb' && f.mode !== 'tea-invalid-pb') return false;
        if (state.mode && state.mode !== 'tea-invalid-pb' && f.mode !== state.mode) return false;
        if (!q) return true;
        return ((f.cmd + ' ' + f.cmdName + ' ' + f.text + ' ' + JSON.stringify(f.flat || [])).toLowerCase().indexOf(q) >= 0);
      });
      qs('#pr-count').textContent = '共 ' + items.length + ' 帧';
      qs('#pr-rows').innerHTML = items.slice(0, state.limit).map(function (f) {
        var tag = f.dir === 'rx' ? 'rx' : 'tx';
        var mode = f.mode === 'tea-invalid-pb' ? '<span class="tag warn">tea?</span>' : '<span class="tag">' + esc(f.mode) + '</span>';
        return '<tr data-frame="' + esc(f.seq) + '" style="cursor:pointer"><td>' + f.seq + '</td>' +
          '<td><span class="tag ' + tag + '">' + f.dir.toUpperCase() + '</span></td>' +
          '<td class="mono">' + f.cmd + '</td><td>' + esc(f.cmdName) + '</td>' +
          '<td>' + esc(f.typeName) + '</td><td>' + f.len + '</td><td>' + mode + '</td>' +
          '<td class="small">' + esc((f.text || '').slice(0, 120)) + '</td></tr>';
      }).join('') || '<tr><td colspan="8" class="dim">没有匹配的帧</td></tr>';
      var more = qs('#pr-more');
      if (state.limit < items.length) {
        more.innerHTML = '<button class="btn" id="pr-load">加载更多（' + (items.length - state.limit) + '）</button>';
        qs('#pr-load').addEventListener('click', function () { state.limit += 200; draw(); });
      } else more.innerHTML = '';
    }
    qs('#pr-q').addEventListener('input', function () { state.limit = 200; draw(); });
    qs('#pr-dir').addEventListener('change', function (e) { state.dir = e.target.value; state.limit = 200; draw(); });
    qs('#pr-mode').addEventListener('change', function (e) { state.mode = e.target.value; state.limit = 200; draw(); });
    qs('#pr-rows').addEventListener('click', function (e) {
      var tr = e.target.closest('[data-frame]');
      if (!tr) return;
      var seq = Number(tr.getAttribute('data-frame'));
      var f = P.frames.filter(function (x) { return x.seq === seq; })[0];
      if (!f) return;
      openModal('cmd ' + f.cmd + ' · ' + f.cmdName + ' · ' + f.dir.toUpperCase(), '<div class="kv">' +
        '<div class="k">命令号</div><div class="v mono">' + f.cmd + '</div>' +
        '<div class="k">名称</div><div class="v">' + esc(f.cmdName) + '</div>' +
        '<div class="k">方向/类型</div><div class="v">' + esc(f.dir + ' / ' + f.typeName) + '</div>' +
        '<div class="k">长度/模式</div><div class="v">' + f.len + ' B / ' + esc(f.mode) + '</div>' +
        '<div class="k">Protobuf</div><div class="v">' + (f.pbOk ? '解析成功' : '未完整解析') + '</div>' +
        (f.time ? '<div class="k">netlog time</div><div class="v mono">' + f.time + '</div>' : '') +
        '</div><h3 class="small muted">字符串</h3><pre>' + esc((f.strings || []).join('\\n')) + '</pre>' +
        '<h3 class="small muted">字段树</h3><pre>' + esc(JSON.stringify(f.decoded || [], null, 2)) + '</pre>' +
        (f.rawFile ? '<a class="btn ghost" href="' + fileUrl(f.rawFile) + '" target="_blank">原始载荷</a>' : ''));
    });
    draw();
  }

  function renderRequests() {
    var el = document.getElementById('tab-requests');
    if (!window.NARUTO_REQUESTS) {
      el.innerHTML = '<div class="empty">正在加载请求清单…</div>';
      loadScript('data/requests.js', function (err) {
        if (err) { el.innerHTML = empty('请求清单加载失败'); return; }
        renderRequests();
      });
      return;
    }
    var R = window.NARUTO_REQUESTS || [];
    var state = { q: '', page: 0, size: 100, host: '' };
    var hosts = {};
    R.forEach(function (r) { if (r.host) hosts[r.host] = 1; });
    el.innerHTML = '<div class="toolbar"><input type="search" id="rq-q" placeholder="搜索 URL / 文件名 / 类别">' +
      '<select id="rq-host"><option value="">全部 Host</option>' + Object.keys(hosts).sort().map(function (h) { return '<option value="' + esc(h) + '">' + esc(h) + '</option>'; }).join('') + '</select>' +
      '<span class="dim small" id="rq-count"></span></div><div class="table-wrap"><table><thead><tr><th>#</th><th>状态</th><th>Host</th><th>MIME</th><th>大小</th><th>类别</th><th>URL</th><th>正文</th></tr></thead><tbody id="rq-rows"></tbody></table></div><div class="toolbar" style="justify-content:center;margin-top:12px"><button class="btn ghost" id="rq-prev">上一页</button><span class="dim small" id="rq-page"></span><button class="btn ghost" id="rq-next">下一页</button></div>';
    function filter() {
      var q = (qs('#rq-q').value || '').toLowerCase();
      return R.filter(function (r) {
        if (state.host && r.host !== state.host) return false;
        if (!q) return true;
        return ((r.url || '') + ' ' + (r.realPath || '') + ' ' + (r.category || '') + ' ' + (r.mime || '')).toLowerCase().indexOf(q) >= 0;
      });
    }
    function draw() {
      var items = filter();
      var totalPages = Math.max(1, Math.ceil(items.length / state.size));
      if (state.page >= totalPages) state.page = totalPages - 1;
      var shown = items.slice(state.page * state.size, state.page * state.size + state.size);
      qs('#rq-count').textContent = '共 ' + items.length + ' 条';
      qs('#rq-page').textContent = (state.page + 1) + ' / ' + totalPages;
      qs('#rq-rows').innerHTML = shown.map(function (r, i) {
        var body = r.bodyFile ? '<a href="' + fileUrl(r.bodyFile) + '" target="_blank">' + esc(r.bodyKind || '文件') + '</a>' : '<span class="dim">无</span>';
        if (r.rawBodyFile) body += ' <a class="dim" href="' + fileUrl('../unpacked/' + r.rawBodyFile) + '" target="_blank" title="原始响应正文">原始</a>';
        return '<tr><td>' + (state.page * state.size + i + 1) + '</td><td>' + r.status + '</td><td class="small">' + esc(r.host) + '</td>' +
          '<td class="small">' + esc(r.mime) + '</td><td>' + fmtBytes(r.size) + '</td><td class="small">' + esc(r.category || '') + '</td>' +
          '<td class="small mono" title="' + esc(r.url) + '">' + esc((r.realPath || r.url || '').slice(0, 110)) + '</td><td>' + body + '</td></tr>';
      }).join('') || '<tr><td colspan="8" class="dim">没有匹配的请求</td></tr>';
    }
    qs('#rq-q').addEventListener('input', function () { state.page = 0; draw(); });
    qs('#rq-host').addEventListener('change', function (e) { state.host = e.target.value; state.page = 0; draw(); });
    qs('#rq-prev').addEventListener('click', function () { if (state.page > 0) { state.page--; draw(); } });
    qs('#rq-next').addEventListener('click', function () { var n = Math.ceil(filter().length / state.size); if (state.page + 1 < n) { state.page++; draw(); } });
    draw();
  }

  function renderText() {
    var el = document.getElementById('tab-text');
    el.innerHTML = '<div class="panel"><h2>全文搜索</h2><p class="small muted">索引来自配置表、XML、游戏协议、SWF 与网页文本。首次进入需要加载 ' + esc((D.summary && D.summary.textEntries) || 0) + ' 条索引。</p>' +
      '<div class="toolbar"><input type="search" id="tx-q" placeholder="输入关键词，例如：凯、招募、奥义、组织" style="min-width:320px">' +
      '<select id="tx-kind"><option value="">全部类型</option><option value="config">配置</option><option value="xml">XML</option><option value="protocol">协议</option><option value="swf">SWF</option><option value="web">网页</option></select>' +
      '<button class="btn" id="tx-go">搜索</button><span class="dim small" id="tx-status"></span></div></div>' +
      '<div id="tx-results" class="panel"></div>';
    function load() {
      if (window.NARUTO_TEXT) { qs('#tx-status').textContent = '索引已加载（' + window.NARUTO_TEXT.length + ' 条）'; return; }
      qs('#tx-status').textContent = '正在加载索引…';
      var sc = document.createElement('script');
      sc.src = 'data/text.js';
      sc.onload = function () { qs('#tx-status').textContent = '索引已加载（' + (window.NARUTO_TEXT || []).length + ' 条）'; };
      sc.onerror = function () { qs('#tx-status').textContent = '索引加载失败'; };
      document.head.appendChild(sc);
    }
    function escReg(s) { return String(s).replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'); }
    function search() {
      var q = (qs('#tx-q').value || '').trim();
      var kind = qs('#tx-kind').value;
      var box = qs('#tx-results');
      if (!window.NARUTO_TEXT) { box.innerHTML = empty('索引还没加载完，请稍候再试'); return; }
      if (!q) { box.innerHTML = empty('输入关键词开始搜索'); return; }
      var re = new RegExp(escReg(q), 'i');
      var out = [];
      for (var i = 0; i < window.NARUTO_TEXT.length && out.length < 300; i++) {
        var r = window.NARUTO_TEXT[i];
        if (kind && r.k !== kind) continue;
        if (!re.test(r.t)) continue;
        out.push(r);
      }
      qs('#tx-status').textContent = '命中 ' + out.length + ' 条' + (out.length >= 300 ? '（仅显示前 300）' : '');
      box.innerHTML = out.map(function (r) {
        var t = esc(r.t).replace(new RegExp(escReg(esc(q)), 'ig'), function (m) { return '<span class="hl">' + m + '</span>'; });
        var link = r.f ? '<a href="' + fileUrl(r.f) + '" target="_blank">' + esc(r.f) + '</a>' : '';
        return '<div class="text-result"><div class="t">' + t + '</div><div class="s"><span class="tag">' + esc(r.k) + '</span><span>' + esc(r.s) + '</span>' + link + (r.n > 1 ? '<span>出现 ' + r.n + ' 次</span>' : '') + '</div></div>';
      }).join('') || empty('没有命中');
    }
    qs('#tx-go').addEventListener('click', search);
    qs('#tx-q').addEventListener('keydown', function (e) { if (e.key === 'Enter') search(); });
    qs('#tx-kind').addEventListener('change', search);
    load();
  }

  document.addEventListener('click', function (e) {
    if (e.target.closest('[data-tab]')) showTab(e.target.closest('[data-tab]').getAttribute('data-tab'));
  });
  qs('#modalClose').addEventListener('click', closeModal);
  modalEl.addEventListener('click', function (e) { if (e.target === modalEl) closeModal(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });

  var initial = (location.hash || '').replace(/^#/, '') || 'overview';
  var S = D.summary || {};
  var chips = document.getElementById('topChips');
  if (chips) {
    chips.innerHTML = '<span class="chip">资源 <b>' + fmtNum(S.assets) + '</b> · ' + fmtBytes(S.assetBytes) + '</span>' +
      '<span class="chip">图片 <b>' + fmtNum(S.images) + '</b></span>' +
      '<span class="chip">音频 <b>' + fmtNum(S.audio) + '</b></span>' +
      '<span class="chip">SWF <b>' + fmtNum(S.swf) + '</b></span>' +
      '<span class="chip">配置 <b>' + fmtNum(S.configs) + '</b></span>' +
      '<span class="chip">协议帧 <b>' + fmtNum(S.frames) + '</b></span>';
  }
  var sub = document.getElementById('sub');
  if (sub) sub.textContent = (D.meta && D.meta.session ? D.meta.session + ' · ' : '') + '请求 ' + fmtNum(S.requests) + ' · 正文 ' + fmtBytes(S.bodyBytes) + ' · 文本索引 ' + fmtNum(S.textEntries) + ' 条';
  showTab(initial);
})();
`

const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>火影忍者 Online · 全量数据解包</title>
<link rel="stylesheet" href="app.css">
</head>
<body>
<header>
  <div class="top">
    <div>
      <h1>火影忍者 Online · 全量数据解包</h1>
      <div class="sub" id="sub">离线浏览 · 图片 / 音频 / 视频 / SWF / 配置 / 游戏协议</div>
    </div>
    <div class="chips" id="topChips"></div>
  </div>
  <nav>
    <button class="tab on" data-tab="overview">总览</button>
    <button class="tab" data-tab="images">图片</button>
    <button class="tab" data-tab="audio">音频</button>
    <button class="tab" data-tab="video">视频</button>
    <button class="tab" data-tab="swf">SWF · 动效</button>
    <button class="tab" data-tab="config">配置 · 文字</button>
    <button class="tab" data-tab="protocol">游戏协议</button>
    <button class="tab" data-tab="requests">请求清单</button>
    <button class="tab" data-tab="text">全文搜索</button>
  </nav>
</header>
<main>
  <section class="pane on" id="tab-overview"></section>
  <section class="pane" id="tab-images"></section>
  <section class="pane" id="tab-audio"></section>
  <section class="pane" id="tab-video"></section>
  <section class="pane" id="tab-swf"></section>
  <section class="pane" id="tab-config"></section>
  <section class="pane" id="tab-protocol"></section>
  <section class="pane" id="tab-requests"></section>
  <section class="pane" id="tab-text"></section>
</main>
<div class="footer">
  数据来自本地抓包，仅供个人离线查看。图片/音频/视频均为原始文件；FLV 需本地播放器。SWF 仅拆出内嵌位图/声音，矢量内容需 Flash 或 FFDec 查看。
</div>
<div class="modal" id="modal">
  <div class="modal-box">
    <div class="modal-head"><div class="modal-title" id="modalTitle"></div><button class="modal-close" id="modalClose">×</button></div>
    <div class="modal-body" id="modalBody"></div>
  </div>
</div>
<script src="data/manifest.js"></script>
<script src="app.js"></script>
</body>
</html>
`

function writeSite (assetsDir, dataDir, manifest, protocol, requests, configs, tables) {
  ensureDir(assetsDir)
  ensureDir(dataDir)
  writeManifest(dataDir, manifest)
  writeProtocol(dataDir, protocol)
  writeRequests(dataDir, requests)
  writeConfigs(dataDir, configs, tables)
  fs.writeFileSync(path.join(assetsDir, 'app.css'), CSS, 'utf8')
  fs.writeFileSync(path.join(assetsDir, 'app.js'), APP_JS, 'utf8')
  fs.writeFileSync(path.join(assetsDir, 'index.html'), HTML, 'utf8')
  return {
    index: 'index.html',
    css: 'app.css',
    js: 'app.js',
    data: ['data/manifest.js', 'data/protocol.js', 'data/requests.js', 'data/configs.js', 'data/text.js']
  }
}

module.exports = { writeSite, writeManifest, writeProtocol, writeRequests, writeConfigs }
