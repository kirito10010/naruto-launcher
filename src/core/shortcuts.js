'use strict';

// 游戏窗口可自定义快捷键：统一 chord 规范化、冲突校验与按键匹配。
// 保留键（F9 老板键 / F11 全屏 / Esc / Ctrl+方向键 / Alt+1..9 / Ctrl+Shift+B）不进入自定义列表。
const GROUP_ORDER = ['标签与账号', '窗口'];

const ACTIONS = [
  { id: 'refresh', label: '刷新当前标签', default: 'F5', group: '标签与账号' },
  { id: 'new-tab', label: '新建标签', default: 'Ctrl+T', group: '标签与账号' },
  { id: 'close-tab', label: '关闭当前标签', default: 'Ctrl+W', group: '标签与账号' },
  { id: 'prev-tab', label: '上一个标签', default: 'Ctrl+Shift+Tab', group: '标签与账号' },
  { id: 'next-tab', label: '下一个标签', default: 'Ctrl+Tab', group: '标签与账号' },
  { id: 'toggle-tabs', label: '显示/隐藏标签栏', default: 'Alt+L', group: '标签与账号' },
  { id: 'toggle-accounts', label: '显示/隐藏账号栏', default: 'Alt+A', group: '标签与账号' },
  { id: 'close-window', label: '关闭窗口', default: 'Ctrl+Alt+W', group: '窗口' },
  { id: 'mute', label: '静音/取消静音', default: 'Alt+M', group: '窗口' },
  { id: 'more', label: '打开更多侧栏', default: 'Alt+S', group: '窗口' }
];

// 固定快捷键：不可改键，但和可改动作一起在设置/操作说明里展示，保证两边清单一致
const FIXED = [
  { group: '标签与账号', keys: 'Alt+1 ~ 9', label: '切换到对应标签' },
  { group: '窗口', keys: 'Ctrl+R', label: '刷新当前标签（备用）' },
  { group: '窗口', keys: 'Ctrl+← / →', label: '降低 / 提高窗口透明度' },
  { group: '窗口', keys: 'Ctrl+↑ / ↓', label: '提高 / 降低变速档位' },
  { group: '窗口', keys: 'F11', label: '全屏 / 退出全屏' },
  { group: '窗口', keys: 'F9 / Ctrl+Shift+B', label: '老板键：隐藏 / 还原游戏窗口' },
  { group: '窗口', keys: 'Esc', label: '关闭弹层 / 菜单 / 侧栏，再按传给游戏' }
];

const ACTION_MAP = {};
for (const action of ACTIONS) ACTION_MAP[action.id] = action;

const KEY_ALIAS = {
  escape: 'Esc', esc: 'Esc', tab: 'Tab', space: 'Space', ' ': 'Space',
  enter: 'Enter', return: 'Enter', backspace: 'Backspace', delete: 'Delete',
  del: 'Delete', insert: 'Insert', ins: 'Insert', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight'
};

function normalizeKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (KEY_ALIAS[lower]) return KEY_ALIAS[lower];
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(text)) return text.toUpperCase();
  if (/^[a-z]$/i.test(text)) return text.toUpperCase();
  if (/^[0-9]$/.test(text)) return text;
  if (text.length === 1) return text;
  // 未知按键名：首字母大写后保留（如 MediaPlayPause）
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// 统一大小写与顺序：Ctrl+Alt+Shift+Key
function normalizeChord(value) {
  if (typeof value !== 'string') return '';
  const tokens = value.split('+').map(function (t) { return t.trim(); }).filter(Boolean);
  if (!tokens.length) return '';
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = '';
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmdorctrl') { ctrl = true; continue; }
    if (lower === 'alt' || lower === 'option') { alt = true; continue; }
    if (lower === 'shift') { shift = true; continue; }
    // 多个非修饰键视为非法
    if (key) return '';
    key = normalizeKey(token);
  }
  if (!key) return '';
  const parts = [];
  if (ctrl) parts.push('Ctrl');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

function isReserved(chord) {
  if (!chord) return true;
  if (chord === 'F9' || chord === 'F11' || chord === 'Esc') return true;
  if (chord === 'Ctrl+Shift+B') return true;
  if (/^Ctrl\+Arrow(Left|Right|Up|Down)$/.test(chord)) return true;
  if (/^Alt\+[1-9]$/.test(chord)) return true;
  return false;
}

// 纯字母/数字（无修饰键）会吞掉游戏输入；F1..F24 是功能键，不算
function isPlainAlnum(chord) {
  return /^[A-Z0-9]$/.test(chord);
}

function defaults() {
  const out = {};
  for (const action of ACTIONS) out[action.id] = action.default;
  return out;
}

// 配置合并：非法/冲突/保留键逐项回退默认，保证始终可用的完整映射。
function merge(saved) {
  const source = saved && typeof saved === 'object' ? saved : {};
  const candidates = {};
  for (const action of ACTIONS) {
    let chord = normalizeChord(source[action.id]);
    if (!chord || isReserved(chord) || isPlainAlnum(chord)) chord = action.default;
    candidates[action.id] = chord;
  }
  // 不能抢占「仍在使用默认键」的其它动作的默认键
  for (const action of ACTIONS) {
    const chord = candidates[action.id];
    if (chord === action.default) continue;
    const owner = ACTIONS.find(function (other) {
      return other.id !== action.id && other.default === chord && candidates[other.id] === other.default;
    });
    if (owner) candidates[action.id] = action.default;
  }
  const out = {};
  const used = new Set();
  for (const action of ACTIONS) {
    let chord = candidates[action.id];
    if (used.has(chord)) chord = action.default;
    if (used.has(chord)) {
      const free = ACTIONS.map(function (a) { return a.default; })
        .find(function (d) { return !used.has(d); });
      if (free) chord = free;
    }
    out[action.id] = chord;
    used.add(chord);
  }
  return out;
}

// 全量校验（设置面板保存前用）：返回 { ok, map } 或 { ok:false, error }
function validate(map) {
  const merged = merge(map);
  const resolved = map && typeof map === 'object' ? map : {};
  for (const action of ACTIONS) {
    if (resolved[action.id] === undefined) continue;
    const chord = normalizeChord(resolved[action.id]);
    if (!chord) return { ok: false, error: action.label + '：按键无效' };
    if (isReserved(chord)) return { ok: false, error: action.label + '：' + chord + ' 是保留键' };
    if (isPlainAlnum(chord)) return { ok: false, error: action.label + '：' + chord + ' 需搭配 Ctrl/Alt/Shift' };
    if (merged[action.id] !== chord) {
      const other = ACTIONS.find(function (a) { return a.id !== action.id && merged[a.id] === chord; });
      return { ok: false, error: action.label + '：与「' + (other ? other.label : '其它动作') + '」重复（' + chord + '）' };
    }
  }
  return { ok: true, map: merged };
}

// 单个动作改键：校验后返回完整新映射
function set(map, id, chord) {
  const action = ACTION_MAP[id];
  if (!action) return { ok: false, error: '未知动作' };
  const normalized = normalizeChord(chord);
  if (!normalized) return { ok: false, error: '按键无效' };
  if (isReserved(normalized)) return { ok: false, error: normalized + ' 是保留键，不可用' };
  if (isPlainAlnum(normalized)) return { ok: false, error: normalized + ' 需搭配 Ctrl/Alt/Shift' };
  const next = merge(map);
  for (const other of ACTIONS) {
    if (other.id === id) continue;
    if (next[other.id] === normalized) {
      return { ok: false, error: '与「' + other.label + '」重复（' + normalized + '）' };
    }
  }
  next[id] = normalized;
  return { ok: true, map: next };
}

function chordFromInput(input) {
  if (!input) return '';
  const key = normalizeKey(input.key);
  if (!key) return '';
  const parts = [];
  if (input.control) parts.push('Ctrl');
  if (input.alt) parts.push('Alt');
  if (input.shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

// 把 before-input-event 的 {key,control,alt,shift} 转成 chord 查表
function match(input, map) {
  const chord = chordFromInput(input);
  if (!chord) return '';
  const current = map && typeof map === 'object' ? map : defaults();
  for (const action of ACTIONS) {
    if (current[action.id] === chord) return action.id;
  }
  return '';
}

function getList(map) {
  const current = merge(map);
  return ACTIONS.map(function (action) {
    return { id: action.id, label: action.label, default: action.default, chord: current[action.id], group: action.group };
  });
}

function fixed() {
  return FIXED.map(function (item) { return { group: item.group, keys: item.keys, label: item.label }; });
}

module.exports = {
  ACTIONS,
  FIXED,
  GROUP_ORDER,
  DEFAULT_MAP: defaults(),
  normalizeChord,
  isReserved,
  defaults,
  merge,
  validate,
  set,
  match,
  getList,
  fixed
};
