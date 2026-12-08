'use strict';

// 把 PPAPI 插件进程与游戏窗口做「保守映射」：
// 只有进程数等于窗口数、且创建时间与窗口首个 webview 挂载时间按顺序对得上时才返回映射；
// 否则返回 null，调用方应保持所有 PPAPI 为 HIGH。
function normalizeTime(value) {
  const n = Number(value) || 0;
  if (!n) return 0;
  // 兼容秒级时间戳（个别 Electron 版本 creationTime 单位不同）
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function pluginMetrics(metrics) {
  return (metrics || []).filter((m) => m && m.pid > 0 &&
    /^(pepper plugin|pepper plugin broker|ppapi plugin|plugin)$/i.test(String(m.type || '')));
}

function mapPpapiToWindows(windows, metrics) {
  const plugins = pluginMetrics(metrics)
    .filter((m) => !/broker/i.test(String(m.type || '')))
    .filter((m) => normalizeTime(m.creationTime) > 0)
    .sort((a, b) => normalizeTime(a.creationTime) - normalizeTime(b.creationTime));
  const list = (windows || []).filter((w) => w && w.id && normalizeTime(w.firstGuestAt) > 0);
  if (plugins.length < 2 || list.length < 2) return null;
  if (plugins.length !== list.length) return null;

  const sorted = list.slice().sort((a, b) => normalizeTime(a.firstGuestAt) - normalizeTime(b.firstGuestAt));
  const map = new Map();
  for (let i = 0; i < sorted.length; i++) {
    const delta = normalizeTime(plugins[i].creationTime) - normalizeTime(sorted[i].firstGuestAt);
    if (Math.abs(delta) > 5000) return null;
    map.set(sorted[i].id, plugins[i].pid);
  }
  return map;
}

module.exports = { mapPpapiToWindows, pluginMetrics, normalizeTime };
