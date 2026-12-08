// flash-tune-preload.js
// 统一 Flash 调优：画质 + wmode=direct。
// 必须在页面脚本创建 embed 之前改写，挂载后再改属性对 Flash 不保证生效。
(function () {
  var QUALITY = 'low';
  var WMODE = 'direct';
  try {
    var ipc = require('electron').ipcRenderer;
    var q = ipc.sendSync('flash-quality-sync');
    if (q === 'low' || q === 'medium' || q === 'high') QUALITY = q;
  } catch (e) { /* 非 Electron 环境忽略 */ }

  function fixHtml(html) {
    if (typeof html !== 'string') return html;
    try {
      if (/quality/i.test(html)) {
        html = html.replace(/quality\s*=\s*"(?:low|autolow|autohigh|medium|high|best)"/gi, 'quality="' + QUALITY + '"');
        html = html.replace(/quality\s*=\s*'(?:low|autolow|autohigh|medium|high|best)'/gi, "quality='" + QUALITY + "'");
        html = html.replace(/(<param\s+name=["']quality["']\s+value=["'])(?:low|autolow|autohigh|medium|high|best)(["'])/gi, '$1' + QUALITY + '$2');
      }
      if (/wmode/i.test(html)) {
        html = html.replace(/wmode\s*=\s*"(?:window|opaque|transparent|direct|gpu)"/gi, 'wmode="' + WMODE + '"');
        html = html.replace(/wmode\s*=\s*'(?:window|opaque|transparent|direct|gpu)'/gi, "wmode='" + WMODE + "'");
        html = html.replace(/(<param\s+name=["']wmode["']\s+value=["'])(?:window|opaque|transparent|direct|gpu)(["'])/gi, '$1' + WMODE + '$2');
      }
    } catch (e) { /* ignore */ }
    return html;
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
    var origSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        var tag = this.tagName;
        var key = String(name).toLowerCase();
        if ((tag === 'EMBED' || tag === 'OBJECT')) {
          if (key === 'quality') value = QUALITY;
          else if (key === 'wmode') value = WMODE;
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
      for (var i = 0; i < nodes.length; i++) {
        try {
          nodes[i].setAttribute('wmode', WMODE);
          nodes[i].setAttribute('quality', QUALITY);
        } catch (e) { /* ignore */ }
      }
      var params = document.querySelectorAll('param[name="wmode"],param[name="quality"]');
      for (var j = 0; j < params.length; j++) {
        try {
          params[j].setAttribute('value', String(params[j].getAttribute('name')).toLowerCase() === 'wmode' ? WMODE : QUALITY);
        } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  }
  document.addEventListener('DOMContentLoaded', scan);
  setTimeout(scan, 1500);
})();
