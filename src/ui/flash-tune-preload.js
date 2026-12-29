// flash-tune-preload.js
// 统一 Flash 调优：画质 + wmode=direct。
// 必须在页面脚本创建 embed 之前改写，挂载后再改属性对 Flash 不保证生效。
// 覆盖范围：主 frame（preload）+ 每个 iframe（由主进程 will-attach-webview 打开 nodeIntegrationInSubFrames）
//          + 4399/纯网页窗口（browser.html 也挂了这份 preload）+ CDP 注入兜底。
(function () {
  var QUALITY = 'low';
  var WMODE = 'direct';

  var ipcRenderer = null;
  try {
    ipcRenderer = require('electron').ipcRenderer;
    var q = ipcRenderer.sendSync('flash-quality-sync');
    if (q === 'low' || q === 'medium' || q === 'high') QUALITY = q;
  } catch (e) { /* 非 Electron 环境忽略 */ }

  // The game's own support panel receives the display name. Don't open it
  // ourselves, and preserve the original callback's arguments and return value.
  if (ipcRenderer && location.origin === 'https://game.huoying.qq.com' && location.pathname === '/main.html') {
    function observeRole() {
      var original = window.showBangBang;
      if (typeof original !== 'function' || original.__reportsRole) return;
      function showPanel(qq, serverId, name) {
        try {
          if (typeof name === 'string' && name.length <= 240 &&
              String(serverId) === new URL(location.href).searchParams.get('sServerID')) {
            var display = /%[0-9a-f]{2}/i.test(name) ? decodeURIComponent(name) : name;
            ipcRenderer.send('game-role-display', {uin:String(qq), serId:String(serverId), roleName:display});
          }
        } catch (_) { /* failure to report must not prevent the panel opening */ }
        return original.apply(this, arguments);
      }
      showPanel.__reportsRole = true;
      window.showBangBang = showPanel;
    }
    document.addEventListener('DOMContentLoaded', observeRole, {once:true});
    window.addEventListener('load', observeRole, {once:true});
  }

  var sentReasons = {};
  // 给自动化测试 / 现场排查留的探针：这个 frame 的 preload 有没有跑、跑的是哪个画质
  try { window.__flashTuneQuality = QUALITY; } catch (e0) { /* ignore */ }
  function report(reason, extra) {
    if (!ipcRenderer || sentReasons[reason]) return;
    sentReasons[reason] = true;
    try {
      var where = 'top';
      try { where = (window.top === window) ? 'top' : 'iframe'; } catch (e2) { where = 'cross'; }
      var info = {
        quality: QUALITY,
        reason: reason,
        frame: where,
        url: String(location.href || '').slice(0, 300)
      };
      if (extra) for (var k in extra) info[k] = extra[k];
      ipcRenderer.send('flash-quality-applied', info);
    } catch (e3) { /* ignore */ }
  }


  // 只处理 Flash 容器，别碰页面里其它 embed/object（输入法、PDF 之类）
  function isFlash(node) {
    try {
      var tag = String(node.tagName || '').toUpperCase();
      if (tag !== 'EMBED' && tag !== 'OBJECT') return false;
      var alt = node.getAttribute('type') || node.getAttribute('src') || node.getAttribute('data') || '';
      if (/shockwave-flash/i.test(alt) || /\.swf(\?|$)/i.test(alt)) return true;
      if (node.getAttribute('quality') || node.getAttribute('wmode')) return true;
      if (tag === 'OBJECT') {
        var movie = node.querySelector('param[name="movie" i],param[name="src" i]');
        if (movie && /\.swf(\?|$)/i.test(String(movie.getAttribute('value') || ''))) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function fixHtml(html) {
    if (typeof html !== 'string') return html;
    try {
      if (/quality/i.test(html)) {
        html = html.replace(/quality\s*=\s*"(?:low|autolow|autohigh|medium|high|best)"/gi, 'quality="' + QUALITY + '"');
        html = html.replace(/quality\s*=\s*'(?:low|autolow|autohigh|medium|high|best)'/gi, "quality='" + QUALITY + "'");
        html = html.replace(/(<param\s+name=["']quality["']\s+value=["'])(?:low|autolow|autohigh|medium|high|best)(["'])/gi, '$1' + QUALITY + '$2');
      }
      // 关键：<object> 的插件参数只认 <param>，属性 quality 会被 Chromium 忽略。
      // swfobject 建出来的对象通常**没有 quality 这个 param**（它只把 quality="high" 写在 <embed> 上），
      // 于是 Flash 按默认「高」实例化 —— 火影主入口就是这样。这里给它补一个。
      if (/<object\b/i.test(html) && !/name=["']quality["']/i.test(html) &&
          /(shockwave-flash|\.swf)/i.test(html)) {
        html = html.replace(/(<object\b[^>]*>)/i, '$1<param name="quality" value="' + QUALITY + '" />');
      }
      if (/wmode/i.test(html)) {
        html = html.replace(/wmode\s*=\s*"(?:window|opaque|transparent|direct|gpu)"/gi, 'wmode="' + WMODE + '"');
        html = html.replace(/wmode\s*=\s*'(?:window|opaque|transparent|direct|gpu)'/gi, "wmode='" + WMODE + "'");
        html = html.replace(/(<param\s+name=["']wmode["']\s+value=["'])(?:window|opaque|transparent|direct|gpu)(["'])/gi, '$1' + WMODE + '$2');
      }
    } catch (e) { /* ignore */ }
    return html;
  }


  var origSetAttribute = Element.prototype.setAttribute;
  var origGetAttribute = Element.prototype.getAttribute;

  // 直接改属性（不经过被包装的 setAttribute，避免递归）
  // <object> 的插件参数只认 <param>：缺 quality / wmode 就补一个，值不对就改
  function ensureObjectParams(node) {
    try {
      if (!node || String(node.tagName).toUpperCase() !== 'OBJECT') return false;
      var doc = node.ownerDocument || document;
      var want = { quality: QUALITY, wmode: WMODE };
      var changed = false;
      for (var name in want) {
        var params = node.querySelectorAll('param');
        var found = null;
        for (var i = 0; i < params.length; i++) {
          if (String(origGetAttribute.call(params[i], 'name') || '').toLowerCase() === name) { found = params[i]; break; }
        }
        if (!found) {
          var p = doc.createElement('param');
          origSetAttribute.call(p, 'name', name);
          origSetAttribute.call(p, 'value', want[name]);
          if (node.firstChild) node.insertBefore(p, node.firstChild);
          else node.appendChild(p);
          changed = true;
        } else if (origGetAttribute.call(found, 'value') !== want[name]) {
          origSetAttribute.call(found, 'value', want[name]);
          changed = true;
        }
      }
      return changed;
    } catch (e) { return false; }
  }

  function forceAttrs(node) {
    try {
      if (!node || node.nodeType !== 1 || !isFlash(node)) return false;
      var changed = false;
      if (origGetAttribute.call(node, 'quality') !== QUALITY) {
        origSetAttribute.call(node, 'quality', QUALITY);
        changed = true;
      }
      if (origGetAttribute.call(node, 'wmode') !== WMODE) {
        origSetAttribute.call(node, 'wmode', WMODE);
        changed = true;
      }
      // <object> 的插件参数主要在 <param> 子里，光改 object 自己的属性不够
      if (String(node.tagName).toUpperCase() === 'OBJECT' && ensureObjectParams(node)) changed = true;
      if (changed) report('attrs');
      return changed;
    } catch (e) { return false; }
  }

  // 这个节点是否已经「合规」：<object> 看 param，<embed> 看属性
  function isSatisfied(node) {
    try {
      if (String(node.tagName).toUpperCase() === 'OBJECT') {
        var params = node.querySelectorAll('param');
        for (var i = 0; i < params.length; i++) {
          if (String(origGetAttribute.call(params[i], 'name') || '').toLowerCase() === 'quality') {
            return origGetAttribute.call(params[i], 'value') === QUALITY;
          }
        }
        return false;   // 没有 quality param → Flash 会按默认「高」跑
      }
      return origGetAttribute.call(node, 'quality') === QUALITY;
    } catch (e) { return true; }
  }



  // 子树里所有 Flash 容器（只在确实可能有 Flash 时才扫，避免每次 append 都查询 DOM）
  function forceTree(node) {
    try {
      if (!node || node.nodeType !== 1) return;
      if (node.tagName !== 'EMBED' && node.tagName !== 'OBJECT') return;
      forceAttrs(node);
    } catch (e) { /* ignore */ }
  }

  // ---------- 兜底：重建已实例化的 Flash 容器 ----------
  // Flash 只在**实例化那一刻**读 quality。页面把 <embed quality="high"> 写死在 HTML 里时，
  // 解析器建节点时补丁还没法介入，之后改属性对已经跑起来的插件无效 —— 只有把节点重建一次，
  // 让 Chromium 重新实例化插件，新属性才会生效。
  var reinstated = 0;
  function percentOf(node) {
    try {
      if (typeof node.PercentLoaded === 'function') {
        var p = Number(node.PercentLoaded());
        return isFinite(p) ? p : null;
      }
    } catch (e) { /* ignore */ }
    return null;
  }
  function reinstate(node) {
    try {
      var parent = node.parentNode;
      if (!parent) return false;
      var clone = node.cloneNode(true);
      origSetAttribute.call(clone, 'quality', QUALITY);
      origSetAttribute.call(clone, 'wmode', WMODE);
      // 关键：<object> 必须有 quality 这个 param，否则重建后 Flash 还是按默认「高」跑
      ensureObjectParams(clone);
      parent.replaceChild(clone, node);
      return true;
    } catch (e) { return false; }
  }
  function fixup() {
    if (reinstated >= 2) return;
    try {
      var nodes = document.querySelectorAll('embed,object');
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (!isFlash(n)) continue;
        // 必须先判断原始状态：forceAttrs 会把属性/param 改成目标值，
        // 改完再判断 isSatisfied 恒为 true，重建逻辑永远走不到
        var satisfiedBefore = isSatisfied(n);
        // 先尽量原地补属性/param（<object> 补上 param 后仍可能要重建才生效）
        forceAttrs(n);
        if (satisfiedBefore) continue;
        var p = percentOf(n);
        // 只在「基本还没跑起来」时重建，避免打断已经在跑的游戏；加载到 90% 以上就放弃，只留日志
        if (p != null && p > 90) { report('skip-loaded', { percent: Math.round(p) }); continue; }


        if (reinstate(n)) {
          reinstated++;
          report('reinstate', { percent: p == null ? -1 : Math.round(p) });
        }
      }
    } catch (e) { /* ignore */ }
  }
  // 诊断：把页面上见到的 Flash 容器记一条，端口不同 / 页面不同就能看出哪个入口没覆盖
  function reportScene() {
    try {
      var nodes = document.querySelectorAll('embed,object');
      var list = [];
      for (var i = 0; i < nodes.length && list.length < 6; i++) {
        var n = nodes[i];
        if (!isFlash(n)) continue;
        var tag = String(n.tagName).toLowerCase();
        var q = origGetAttribute.call(n, 'quality');
        if (tag === 'object') {
          var params = n.querySelectorAll('param');
          q = '-';
          for (var j = 0; j < params.length; j++) {
            if (String(origGetAttribute.call(params[j], 'name') || '').toLowerCase() === 'quality') {
              q = 'param:' + origGetAttribute.call(params[j], 'value');
              break;
            }
          }
          q = 'paramQ=' + q;
        }
        list.push(tag + '#' + (n.id || '-') + ' ' + q + ' ok=' + isSatisfied(n));
      }
      if (list.length) report('scene', { nodes: list.join(' | ') });
    } catch (e) { /* ignore */ }
  }




  function patchHtmlSetter(proto, prop) {
    try {
      var desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || !desc.set) return;
      Object.defineProperty(proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (value) {
          return desc.set.call(this, fixHtml(value));
        }
      });
    } catch (e) { /* ignore */ }
  }

  patchHtmlSetter(Element.prototype, 'innerHTML');
  patchHtmlSetter(Element.prototype, 'outerHTML');

  // 有些页面用 DOM API 创建 embed 后 setAttribute('quality' / 'wmode', ...)
  try {
    Element.prototype.setAttribute = function (name, value) {
      try {
        var tag = this.tagName;
        var key = String(name).toLowerCase();
        if ((tag === 'EMBED' || tag === 'OBJECT') && isFlash(this)) {
          if (key === 'quality') { value = QUALITY; report('setAttribute'); }
          else if (key === 'wmode') value = WMODE;
          origSetAttribute.call(this, name, value);
          // <object> 光靠属性不生效，得补 <param>
          if (String(tag).toUpperCase() === 'OBJECT') ensureObjectParams(this);
          return;
        }
        if (tag === 'PARAM' && key === 'value') {
          var pname = String(this.getAttribute('name') || '').toLowerCase();
          if (pname === 'quality') value = QUALITY;
          else if (pname === 'wmode') value = WMODE;
        }
      } catch (e) { /* ignore */ }
      return origSetAttribute.call(this, name, value);
    };
  } catch (e) { /* ignore */ }

  // 属性赋值：embed.quality = 'high' / object.wmode = 'window'
  // 未知属性在 DOM 里只是 expando，但只要页面这么写，就顺手改成属性确保 Flash 读到目标值
  ['HTMLEmbedElement', 'HTMLObjectElement'].forEach(function (name) {
    var proto = window[name] && window[name].prototype;
    if (!proto) return;
    ['quality', 'wmode'].forEach(function (prop) {
      try {
        Object.defineProperty(proto, prop, {
          configurable: true,
          enumerable: true,
          get: function () { return prop === 'quality' ? QUALITY : WMODE; },
          set: function () {
            try {
              if (isFlash(this)) {
                origSetAttribute.call(this, prop, prop === 'quality' ? QUALITY : WMODE);
                if (String(this.tagName).toUpperCase() === 'OBJECT') ensureObjectParams(this);
                report('prop');
              }
            } catch (e) { /* ignore */ }
          }
        });
      } catch (e) { /* ignore */ }
    });
  });

  // 插入前改写：createElement → 设属性（或属性赋值）→ appendChild 这条路径
  // 插件是在元素进入文档时才实例化，所以在插入前把属性改好依然有效。
  ['appendChild', 'insertBefore', 'replaceChild'].forEach(function (fn) {
    try {
      var orig = Node.prototype[fn];
      if (typeof orig !== 'function') return;
      Node.prototype[fn] = function (node) {
        forceTree(node);
        return orig.apply(this, arguments);
      };
    } catch (e) { /* ignore */ }
  });

  // 兼容 document.write / insertAdjacentHTML
  try {
    var origWrite = Document.prototype.write;
    var origWriteln = Document.prototype.writeln;
    Document.prototype.write = function () {
      var args = Array.prototype.slice.call(arguments).map(fixHtml);
      return origWrite.apply(this, args);
    };
    Document.prototype.writeln = function () {
      var args = Array.prototype.slice.call(arguments).map(fixHtml);
      return origWriteln.apply(this, args);
    };
  } catch (e) { /* ignore */ }

  try {
    var origInsert = Element.prototype.insertAdjacentHTML;
    Element.prototype.insertAdjacentHTML = function (position, html) {
      return origInsert.call(this, position, fixHtml(html));
    };
  } catch (e) { /* ignore */ }

  // 页面加载后补扫一次已存在的 embed/object（创建后再改不一定生效，但能覆盖动态插入）
  function scan() {
    try {
      var nodes = document.querySelectorAll('embed,object');
      for (var i = 0; i < nodes.length; i++) forceAttrs(nodes[i]);
    } catch (e) { /* ignore */ }
  }

  document.addEventListener('DOMContentLoaded', function () {
    scan();
    // 越早重建越好：这时 swf 还没跑起来，重建的代价最小
    fixup();
    reportScene();
  });
  setTimeout(function () { scan(); reportScene(); }, 1500);
  // 解析期就写死的 embed/object 只能靠重建；给页面脚本留出创建/替换的时间后再动手
  setTimeout(fixup, 800);
  setTimeout(fixup, 2500);
  setTimeout(function () { reportScene(); }, 6000);


})();
