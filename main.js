const { app, BrowserWindow, ipcMain, screen, Tray, nativeImage, dialog, webContents, globalShortcut, shell, powerMonitor } = require('electron');
const updater = require('./src/core/updater');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const os = require('os');
const capture = require('./src/capture/capture');
const online = require('./src/core/online');
const videoCache = require('./src/core/video-cache');
const aoyiStore = require('./src/core/aoyi-store');
const assetCache = require('./src/core/asset-cache');
const battlePrefetch = require('./src/core/battle-prefetch');
const memoryTrim = require('./src/core/memory-trim');
const processScheduler = require('./src/core/process-scheduler');
const credentialCookies = require('./src/core/credential-cookies');
const audioVolume = require('./src/core/audio-volume');
const debugCenter = require('./src/core/debug-center');
const urlTool = require('./src/core/url-tool');
const maintenance = require('./src/core/maintenance');
const shortcuts = require('./src/core/shortcuts');
const accountUsage = require('./src/core/account-usage');
const qqgameEntry = require('./src/core/qqgame-entry');
const blocklist = require('./src/core/blocklist');

































// ========== 单实例锁（主实例） ==========
// 必须在数据目录迁移 / 删除旧目录之前拿到：否则启动器运行中再双击图标时，
// 第二个实例也会执行 resolveStartup（复制/删目录），和正在用数据的第一个实例撞车。
// 导出子进程（--export 等）不建窗口、要能独立运行，不能被锁拦掉。
const IS_EXPORT_CHILD = ['--export', '--dump-capture', '--export-quiz', '--export-miao',
  '--export-shop', '--export-goal', '--export-caiqi', '--export-battlefield', '--export-carnival', '--export-carnival-lucky', '--export-muye-shopping']
  .some((a) => process.argv.includes(a));
if (!IS_EXPORT_CHILD) {
  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    // 重复启动时，把已有窗口唤到前台（启动器已关闭则重建）
    showLauncherWindow();
  });
}

// ========== 数据目录（设置里可更改） ==========
// **必须在所有分支之前**：下面 --export / --export-goal 等导出子进程会提前 return，
// 如果数据目录解析放在它们后面，子进程就会用默认的 %APPDATA%\naruto-online-launcher
// 去找 captures（换了数据目录后那里是空的）→ 抓包导出全部失效，连错误日志都写不出来。
// 指针存在注册表 HKCU\Software\NarutoOnlineLauncher（老版本是 data-dir.json），
// 迁移也在这步完成（此时 Chromium 还没打开这些文件）。
const dataDirCore = require('./src/core/data-dir');
const DEFAULT_USER_DATA_DIR = app.getPath('userData');
const DATA_DIR_STARTUP = (() => {
  try {
    return dataDirCore.resolveStartup(DEFAULT_USER_DATA_DIR);
  } catch (e) {
    return { dir: DEFAULT_USER_DATA_DIR, migrated: false, notice: '', error: '数据目录处理失败：' + ((e && e.message) || e) };
  }
})();
try {
  fs.mkdirSync(DATA_DIR_STARTUP.dir, { recursive: true });
  app.setPath('userData', DATA_DIR_STARTUP.dir);
  // 已经搬走的话，旧目录（默认位置）不该再留任何东西
  if (!dataDirCore.samePath(DATA_DIR_STARTUP.dir, DEFAULT_USER_DATA_DIR)) {
    try { dataDirCore.removeTree(DEFAULT_USER_DATA_DIR); } catch (e) { /* ignore */ }
  }
} catch (e) { /* 保持默认位置 */ }

// 导出模式：由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口

if (process.argv.includes('--export')) {
  const _idx = process.argv.indexOf('--export');
  const _mainPid = parseInt(process.argv[_idx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/export').runExport({ mainPid: _mainPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 注意：不能用 app.quit()/app.exit()。等待过程里用过 setTimeout，
    // 走 Electron 的退出流程会在 teardown 阶段崩溃（0xC0000005）；process.exit 直接退出。
    // 延迟 200ms 是为了让 shell.openPath 的打开请求先派发出去。
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [全量抓包] 全量抓包导出：由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 与组织统计导出（--export）完全独立；删除本功能时连同 capture-dump.js 一起删掉即可
if (process.argv.includes('--dump-capture')) {
  const _dIdx = process.argv.indexOf('--dump-capture');
  const _dPid = parseInt(process.argv[_dIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/capture/capture-dump').runDump({ mainPid: _dPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'capture-dump-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [题库抓包] 题库导出：由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析「考官红豆 · 忍者检测」的题目，导出 JSON（题目 / 四个选项 / 正确选项）
if (process.argv.includes('--export-quiz')) {
  const _qIdx = process.argv.indexOf('--export-quiz');
  const _qPid = parseInt(process.argv[_qIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/quiz-export').runQuizExport({ mainPid: _qPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'quiz-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [题库抓包] 喵问答导出：由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析「喵问答」的 20 道题 + 配图，导出 JSON 与 images 文件夹
if (process.argv.includes('--export-miao')) {
  const _mIdx = process.argv.indexOf('--export-miao');
  const _mPid = parseInt(process.argv[_mIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/miao-export').runMiaoExport({ mainPid: _mPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'miao-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [商城特惠抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析商城商品列表（限购 / 折扣价 / 活动时间 / 每个商品当日窗口）+ 从 CDP jsonl 取商品图标
if (process.argv.includes('--export-shop')) {
  const _sIdx = process.argv.indexOf('--export-shop');
  const _sPid = parseInt(process.argv[_sIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/shop-export').runShopExport({ mainPid: _sPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'shop-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [目标测算抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析玩家信息（196610）、战力（655362 榜）、背包（196644）、注册时间（196608）→ 只采集数据，不做预测
if (process.argv.includes('--export-goal')) {
  const _gIdx = process.argv.indexOf('--export-goal');
  const _gPid = parseInt(process.argv[_gIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/goal-export').runGoalExport({ mainPid: _gPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'goal-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [彩旗献礼抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口

// 解析纪念商店商品列表（价格 / 限购 / 掉落 / 忍者技能 / 通灵兽属性）+ 从 CDP jsonl 取图标
if (process.argv.includes('--export-caiqi')) {
  const _cIdx = process.argv.indexOf('--export-caiqi');
  const _cPid = parseInt(process.argv[_cIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/caiqi-export').runCaiqiExport({ mainPid: _cPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'caiqi-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [战场的召唤抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析兑换商店两阵营商品（价格 / 限购 / 掉落）+ 从 CDP jsonl 取图标
if (process.argv.includes('--export-battlefield')) {
  const _bIdx = process.argv.indexOf('--export-battlefield');
  const _bPid = parseInt(process.argv[_bIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/battlefield-export').runBattlefieldExport({ mainPid: _bPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'battlefield-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [超级嘉年华抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析精选集市 / 超级专享两个商店的商品（价格 / 限购 / 数量）+ 从 CDP jsonl 取图标
if (process.argv.includes('--export-carnival')) {
  const _caIdx = process.argv.indexOf('--export-carnival');
  const _caPid = parseInt(process.argv[_caIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/carnival-export').runCarnivalExport({ mainPid: _caPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'carnival-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [超级嘉年华·幸运抽奖抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析 1050359 棋盘奖励（11 条随机奖励 + 累计开抽奖励）+ 刷新周期 + 从 CDP jsonl 取图标
if (process.argv.includes('--export-carnival-lucky')) {
  const _clIdx = process.argv.indexOf('--export-carnival-lucky');
  const _clPid = parseInt(process.argv[_clIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/carnival-lucky-export').runCarnivalLuckyExport({ mainPid: _clPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'carnival-lucky-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// [木叶购物节抓包] 由主进程退出时 spawn 的子进程执行（见 before-quit），不建任何窗口
// 解析 4 期商店商品 + 集字兑换 + 消费回馈 + 商品图 / 忍者技能图 / 头像
if (process.argv.includes('--export-muye-shopping')) {
  const _msIdx = process.argv.indexOf('--export-muye-shopping');
  const _msPid = parseInt(process.argv[_msIdx + 1], 10) || 0;
  app.whenReady()
    .then(() => require('./src/export/muye-shopping-export').runMuyeShoppingExport({ mainPid: _msPid }))
    .catch((e) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'muye-shopping-export-error.log'),
          '[' + new Date().toISOString() + '] ' + (e && e.stack || String(e)) + '\n');
      } catch (_) {}
    })
    // 同 --export：避免 Electron 退出流程在 teardown 阶段崩溃
    .finally(() => setTimeout(() => process.exit(0), 200));
  return;
}

// 单实例锁已在数据目录解析前获取（见文件顶部）

const DEFAULT_URL = 'https://huoying.qq.com/';

const LOG_FILE = path.join(app.getPath('userData'), 'launcher.log');
const AOYI_ROOT = path.join(app.getPath('userData'), 'aoyi');
const AOYI_VIDEO_DIR = path.join(AOYI_ROOT, 'videos');
const AOYI_MANIFEST = path.join(AOYI_ROOT, 'manifest.json');
let aoyiStartupReady = false;
const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');
const RUN_STATE_FILE = path.join(app.getPath('userData'), 'run-state.json');
const CURRENT_VERSION = app.getVersion();

// Flash 默认版本迁移标记：
// 1.12.1 起默认改成「内置国际版 32」（部分机器用国内版 34 会卡在进游戏）。
// 升级到 1.12.1 时会把所有用户的 flashChoice 强制重置为国际版一次，之后不再强制。
// 注意：这个值不要再改（改成新版本号会导致下次升级又强制重置一次）。
const FLASH_MIGRATION_ID = '1.12.1';
// 2.6.1 起安装包只内置 34.0.0.376；需要 32.0.0.344 的用户在隐藏设置里「导入 Flash」。
// 取值：system = 内置 34；imported = 用户导入的 DLL；bundled 是 2.6.0 之前的旧值（当时内置 32）。
const FLASH_DEFAULT_CHOICE = 'system';
const BUILTIN_FLASH_VERSION = '34.0.0.376';

// 导入的 Flash 插件存放在 userData/flash 下，配置里记 { version, file, importedAt }
function importedFlashDir() {
  return path.join(app.getPath('userData'), 'flash');
}

function importedFlashPath(info) {
  if (!info || !info.file) return '';
  return path.join(importedFlashDir(), String(info.file));
}

// pepflashplayer64_32_0_0_344.dll → { arch, version }
function parseFlashDllName(name) {
  const m = /^pepflashplayer(32|64)_(\d+)_(\d+)_(\d+)_(\d+)\.dll$/i.exec(String(name || ''));
  if (!m) return null;
  return { arch: m[1], version: [m[2], m[3], m[4], m[5]].join('.') };
}

// 校验是不是可用的 64 位 Flash 插件（启动器是 x64，加载 32 位 DLL 会直接崩）
function validateFlashDll(file) {
  const name = path.basename(String(file || ''));
  const info = parseFlashDllName(name);
  if (!info) return { ok: false, error: '文件名不符合 pepflashplayer64_<主>_<次>_<修订>_<构建>.dll' };
  let stat;
  try { stat = fs.statSync(file); } catch (e) { return { ok: false, error: '读不到文件：' + e.message }; }
  if (!stat.isFile()) return { ok: false, error: '不是文件' };
  if (stat.size < 5 * 1024 * 1024) return { ok: false, error: '文件太小（' + (stat.size / 1048576).toFixed(1) + ' MB），不像是 Flash 插件' };
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(4096);
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
  } catch (e) {
    return { ok: false, error: '读取文件头失败：' + e.message };
  }
  if (buf[0] !== 0x4D || buf[1] !== 0x5A) return { ok: false, error: '不是有效的 Windows DLL（缺少 MZ 头）' };
  const peOff = buf.readUInt32LE(0x3C);
  if (peOff <= 0 || peOff + 6 > buf.length) return { ok: false, error: 'PE 头位置异常' };
  if (buf.toString('latin1', peOff, peOff + 4) !== 'PE\u0000\u0000') return { ok: false, error: '不是有效的 PE 文件' };
  const machine = buf.readUInt16LE(peOff + 4);
  if (machine !== 0x8664) return { ok: false, error: '这是 32 位插件（PE machine=0x' + machine.toString(16) + '），启动器只能加载 64 位 DLL' };
  return { ok: true, version: info.version, file: name, size: stat.size };
}

// 1.14.0 一次性重置用户设置：升级后旧设置全部恢复默认，仅此一次。
// 注意：以后发版不要再改这个值，否则会再次强制重置。
const SETTINGS_RESET_ID = '1.14.0';
// 2.4.2：旧版「异常退出自动降级」把大量用户的「强制启用 GPU」误关掉了。
// 升级后强制恢复一次，之后仍允许用户手动关闭（不要再改这个值）。
const FORCE_GPU_RESTORE_ID = '2.4.2';
const DEFAULT_SETTINGS = {
  theme: 'mint',
  tabDisplayMode: 'sidebar',
  lastSpeed: 1,
  diskCache: true,
  flashChoice: FLASH_DEFAULT_CHOICE,
  flashMigrated: FLASH_MIGRATION_ID,
  captureEnabled: false,
  captureMode: 'off',
  forceGpu: true,
  softwareRender: false,
  highPriority: true,
  flashQuality: 'low',
  // 渲染分辨率（固定 16:9）：只决定游戏渲染像素，窗口大小与之无关；默认 1792×1008
  renderWidth: 1792,
  renderSizeMigrated: '2.3.1',
  gameOpacity: 1,
  renderDefault: '2.3.2',
  flashQualityDefault: '2.3.2',
  gameEntry: 'qqgame',
  // 自动清理档位：standard（默认）/ aggressive / off
  storageProfile: 'standard',
  uiScale: 0,
  // 高性能电源计划（启动切换，退出恢复）
  boostPower: true,
  // 游戏静态资源本地缓存（跨账号共享，默认开启）
  assetCache: true,
  // 旧配置兼容字段：产品不加载第三方 SWF 补丁，始终停用
  fixedTimestep: false,
  // 用户停用的 SWF 补丁 id（清单 patches[].id）
  patchDisabled: [],
  trimBackgroundMemory: true,
  battlePrefetch: true,
  // 静音状态跨启动保持
  muted: false,
  // 游戏音量（0~100，独立于静音开关）
  audioVolume: 100,
  // 黑屏/白屏检测（调试中心环境页开关，默认关闭）
  blankWatch: false,
  // 变速控件位置：panel = 更多侧栏按钮组，toolbar = 顶栏下拉框
  speedUi: 'panel',
  // 游戏窗口快捷键（动作 id → chord，缺省用 src/core/shortcuts.js 默认值）
  shortcuts: {},
  // 各启动项独立偏好（按 launcherId 命名空间，火影不读取）
  launcherPrefs: {},
  settingsResetId: SETTINGS_RESET_ID
};

// 主题单一数据源：启动器界面 + 游戏窗口 + 4399 窗口共用
// bg/panel/... 供启动器 CSS 变量；winBg 供窗口 backgroundColor；
// toolbarBg1/2 + toolbar* 供游戏窗口/4399 窗口工具栏（由 getThemeColors() 统一下发）
const THEMES = {
  spring: {
    name: '新年 · 木叶灯市', event: true, bannerId: 'spring-01',
    bg: 'linear-gradient(145deg,#ffefd8,#fffaf2 52%,#f5e2c9)',
    winBg: '#fff5e7', panel: '#fffdf8', panelBorder: '#ebd6b5',
    text: '#39262a', sub: '#785955', accent: '#b52629', accent2: '#cf4228',
    accentText: '#fffaf1', hover: 'rgba(183,42,36,.09)', shadow: 'rgba(107,27,27,.16)',
    toolbarBg1: '#fff8e9', toolbarBg2: '#ffe7ce', toolbarBorder: '#d29b58',
    toolbarBtn: '#fffdf6', toolbarBtnBorder: '#e3bc91', toolbarSep: '#d6ae82'
  },
  newyear: {
    name: '元旦 · 木叶迎新', event: true, bannerId: 'new-year-01',
    bg: 'linear-gradient(145deg,#fff1db,#fffaf4 50%,#dfedfa)',
    winBg: '#fff6ea', panel: 'rgba(255,253,249,0.97)',
    panelBorder: '#e7d3b9', text: '#232f48', sub: '#695e62',
    accent: '#b73430', accent2: '#bd5426', accentText: '#ffffff',
    hover: 'rgba(185,52,43,0.09)', shadow: 'rgba(109,54,37,0.14)',
    toolbarBg1: '#fff9ee', toolbarBg2: '#f6e5cd', toolbarBorder: '#c8944d',
    toolbarBtn: '#fffdf8', toolbarBtnBorder: '#dcbd93', toolbarSep: '#d9bb90'
  },
  mint: {
    name: '薄荷',
    bg: 'linear-gradient(155deg,#c8f0e4 0%,#dcf7ee 52%,#c2ecdf 100%)',
    winBg: '#d2f0e6',
    panel: 'rgba(255,255,255,0.82)',
    panelBorder: 'rgba(16,152,137,0.22)',
    text: '#1b2b29',
    sub: '#6d827e',
    accent: '#10a898',
    accent2: '#5adbc9',
    accentText: '#ffffff',
    hover: 'rgba(16,168,152,0.12)',
    shadow: 'rgba(16,140,126,0.18)',
    toolbarBg1: '#f5fcfa',
    toolbarBg2: '#e1f7f0',
    toolbarBorder: '#c4e7de',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#bbe0d5',
    toolbarSep: '#cde8e1'
  },
  sky: {
    name: '天空',
    bg: 'linear-gradient(160deg,#d8e6ff 0%,#eaf2ff 100%)',
    winBg: '#dbe8ff',
    panel: 'rgba(255,255,255,0.88)',
    panelBorder: 'rgba(37,99,235,0.20)',
    text: '#17233a',
    sub: '#7a8699',
    accent: '#3b82f6',
    accent2: '#93c5fd',
    accentText: '#ffffff',
    hover: 'rgba(37,99,235,0.12)',
    shadow: 'rgba(37,99,235,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#eef4ff',
    toolbarBorder: '#d3e3fb',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#c6dbf7',
    toolbarSep: '#d8e4f7'
  },
  violet: {
    name: '紫罗兰',
    bg: 'linear-gradient(160deg,#e9e0ff 0%,#f4ecff 100%)',
    winBg: '#eae1ff',
    panel: 'rgba(255,255,255,0.88)',
    panelBorder: 'rgba(109,40,217,0.20)',
    text: '#281c3a',
    sub: '#887a99',
    accent: '#8b5cf6',
    accent2: '#c4b5fd',
    accentText: '#ffffff',
    hover: 'rgba(109,40,217,0.12)',
    shadow: 'rgba(109,40,217,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#f5f0ff',
    toolbarBorder: '#e0d5f8',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#d5c8f5',
    toolbarSep: '#e2d9f7'
  },
  sakura: {
    name: '樱花',
    bg: 'linear-gradient(160deg,#ffdcec 0%,#ffeaf6 100%)',
    winBg: '#ffdfee',
    panel: 'rgba(255,255,255,0.88)',
    panelBorder: 'rgba(219,39,119,0.20)',
    text: '#3a1e2c',
    sub: '#997d8c',
    accent: '#ec4899',
    accent2: '#f9a8d4',
    accentText: '#ffffff',
    hover: 'rgba(219,39,119,0.12)',
    shadow: 'rgba(219,39,119,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#fff0f7',
    toolbarBorder: '#f7d3e4',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#efc9dc',
    toolbarSep: '#f3d7e6'
  },
  crimson: {
    name: '绯红',
    bg: 'linear-gradient(160deg,#ffd9d9 0%,#ffe9e6 100%)',
    winBg: '#ffdcdc',
    panel: 'rgba(255,255,255,0.90)',
    panelBorder: 'rgba(220,38,38,0.20)',
    text: '#3a1c1c',
    sub: '#9b7c7c',
    accent: '#f43f5e',
    accent2: '#fda4af',
    accentText: '#ffffff',
    hover: 'rgba(220,38,38,0.12)',
    shadow: 'rgba(220,38,38,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#fff1ef',
    toolbarBorder: '#f8d2cf',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#f1c7c4',
    toolbarSep: '#f5d8d4'
  },
  amber: {
    name: '暖阳',
    bg: 'linear-gradient(160deg,#fff1c9 0%,#fff6da 100%)',
    winBg: '#fdf0cd',
    panel: 'rgba(255,255,255,0.90)',
    panelBorder: 'rgba(217,119,6,0.22)',
    text: '#3a2c14',
    sub: '#9a8a6d',
    accent: '#f59e0b',
    accent2: '#fcd34d',
    accentText: '#ffffff',
    hover: 'rgba(217,119,6,0.12)',
    shadow: 'rgba(217,119,6,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#fff8e6',
    toolbarBorder: '#f7e2b8',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#efd6a6',
    toolbarSep: '#f3e3c4'
  },
  forest: {
    name: '森野',
    bg: 'linear-gradient(160deg,#d9f7e0 0%,#eafbe9 100%)',
    winBg: '#dcf7e1',
    panel: 'rgba(255,255,255,0.88)',
    panelBorder: 'rgba(22,163,74,0.20)',
    text: '#1c3323',
    sub: '#7b8f80',
    accent: '#22c55e',
    accent2: '#86efac',
    accentText: '#ffffff',
    hover: 'rgba(22,163,74,0.12)',
    shadow: 'rgba(22,163,74,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#f1fcf3',
    toolbarBorder: '#d3ecd7',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#c6e6cb',
    toolbarSep: '#d9ecd9'
  },
  mocha: {
    name: '摩卡',
    bg: 'linear-gradient(160deg,#f1e2cd 0%,#f8efe1 100%)',
    winBg: '#f1e4d0',
    panel: 'rgba(255,255,255,0.90)',
    panelBorder: 'rgba(120,53,15,0.22)',
    text: '#372a1c',
    sub: '#94836f',
    accent: '#c2410c',
    accent2: '#fdba74',
    accentText: '#ffffff',
    hover: 'rgba(120,53,15,0.12)',
    shadow: 'rgba(120,53,15,0.25)',
    toolbarBg1: '#ffffff',
    toolbarBg2: '#faf3e8',
    toolbarBorder: '#e9d9bf',
    toolbarBtn: '#ffffff',
    toolbarBtnBorder: '#ddc9a8',
    toolbarSep: '#ebdcc6'
  },
  night: {
    name: '暗夜',
    bg: 'linear-gradient(160deg,#0b1220 0%,#0e1a2e 100%)',
    winBg: '#0b1220',
    panel: 'rgba(255,255,255,0.06)',
    panelBorder: 'rgba(56,189,248,0.18)',
    text: '#e6edf3',
    sub: '#8b97a6',
    accent: '#38bdf8',
    accent2: '#67e8f9',
    accentText: '#04231f',
    hover: 'rgba(56,189,248,0.14)',
    shadow: 'rgba(0,0,0,0.5)',
    toolbarBg1: '#101a2b',
    toolbarBg2: '#0c1424',
    toolbarBorder: '#1d2c44',
    toolbarBtn: '#152238',
    toolbarBtnBorder: '#24354f',
    toolbarSep: '#1d2c44'
  },
  graphite: {
    name: '石墨',
    bg: 'linear-gradient(160deg,#191919 0%,#131313 100%)',
    winBg: '#191919',
    panel: 'rgba(255,255,255,0.06)',
    panelBorder: 'rgba(255,255,255,0.12)',
    text: '#e5e5e5',
    sub: '#9a9a9a',
    accent: '#d4d4d8',
    accent2: '#e4e4e7',
    accentText: '#111111',
    hover: 'rgba(212,212,216,0.14)',
    shadow: 'rgba(0,0,0,0.5)',
    toolbarBg1: '#202020',
    toolbarBg2: '#171717',
    toolbarBorder: '#333333',
    toolbarBtn: '#252525',
    toolbarBtnBorder: '#3a3a3a',
    toolbarSep: '#333333'
  }
};
// 旧主题 key 迁移
const THEME_ALIAS = { light: 'mint', blue: 'sky', orange: 'amber', dark: 'night' };
function normalizeTheme(t) {
  t = THEME_ALIAS[t] || t;
  return Object.prototype.hasOwnProperty.call(THEMES, t) ? t : 'mint';
}

// One persisted delivery key doubles as a receipt. A heartbeat must never
// override a manual choice, even after the launcher restarts.
function themeDelivery(key) {
  const match = typeof key === 'string' && /^([a-z]+):([0-9]{1,16})$/.exec(key);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
  if (match[1] !== 'none' && !(THEMES[match[1]] && THEMES[match[1]].event)) return null;
  return { theme: match[1] === 'none' ? '' : match[1], revision: Number(match[2]) };
}
function availableTheme() {
  const delivery = themeDelivery(config.eventKey);
  return delivery ? delivery.theme : '';
}
function regularTheme(value) {
  const theme = normalizeTheme(value);
  return THEMES[theme].event ? 'mint' : theme;
}
function receiveTheme(key) {
  const next = themeDelivery(key);
  const last = themeDelivery(config.eventKey);
  if (!next || next.revision <= (last ? last.revision : 0)) return;
  if (!THEMES[currentTheme].event) config.regularTheme = currentTheme;
  config.eventKey = key;
  changeTheme(next.theme || regularTheme(config.regularTheme));
}

// 抓包开关：必须在 app ready 之前判定（net-log 需提前设置命令行开关）
function readConfigSync() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      // 1.14.0 一次性重置：旧设置不参与本次启动的抓包 / GPU / 软件渲染判定
      if (cfg.settingsResetId !== SETTINGS_RESET_ID) return {};
      // 2.4.2 一次性恢复「强制启用 GPU」：旧版的异常退出误判会自动把它关掉，
      // 这里在读取早期配置时就恢复，保证本次启动的命令行 GPU 开关也是开启的。
      // 同时清掉遗留的 gpuCrashAt/gpuCrashReason，避免升级后再弹一次降级提示。
      if (cfg.forceGpuRestoreId !== FORCE_GPU_RESTORE_ID) {
        cfg.forceGpu = true;
        cfg.forceGpuRestoreId = FORCE_GPU_RESTORE_ID;
        delete cfg.gpuCrashAt;
        delete cfg.gpuCrashReason;
        try { writeConfigAtomic(JSON.stringify(cfg, null, 2)); } catch (e) { /* ignore */ }
      }
      return cfg;
    }
  } catch (e) {
    // 忽略，使用默认
  }
  return {};
}
const EARLY_CONFIG = readConfigSync();

// 抓包模式：off（关闭）/ stats（组织统计 → 生成 Excel）/ full（全量抓包 → 导出原始文件）
//           / quiz（题库抓包 → 解析「考官红豆·忍者检测」题目，导出 JSON）
//           / miao（题库抓包 → 解析「喵问答」题目 + 配图，导出 JSON）
//           / shop（商城特惠抓包 → 商品/限购/折扣价/时间范围 + 商品图片，导出 JSON）
//           / caiqi（彩旗献礼纪念商店 → 商品/价格/限购/掉落/忍者技能 + 图片，导出 JSON）
//           / battlefield（战场的召唤兑换商店 → 两阵营商品/价格/限购/掉落 + 图片，导出 JSON）
//           / carnival（超级嘉年华 → 精选集市 / 超级专享商品/价格/限购/数量 + 图片，导出 JSON）
//           / carnival-lucky（超级嘉年华 → 幸运抽奖棋盘奖励 + 刷新周期 + 图标，导出 JSON）
//           / muye-shopping（木叶购物节 → 4 期商品 / 集字兑换 / 消费回馈 / 图片 / 忍者技能，导出 JSON）
function normalizeCaptureMode(v) {
  if (v === 'off' || v === 'stats' || v === 'full' || v === 'quiz' || v === 'miao' || v === 'shop' || v === 'caiqi' || v === 'battlefield' || v === 'carnival' || v === 'carnival-lucky' || v === 'muye-shopping' || v === 'goal') return v;
  return v === true ? 'stats' : 'off';   // 兼容老的 captureEnabled: true
}


// 自动清理档位：界面上已经不给选了，一律按「标准」执行
// （资源缓存 2GB / 配置表 512MB / 抓包 1 份 3 天 500MB）。
// 历史配置里的 off / aggressive 也按标准处理，避免静默关掉自动清理把磁盘撑爆。
function normalizeStorageProfile() {
  return 'standard';
}


// 游戏画面画质：low（默认，关闭抗锯齿，最省性能）/ medium / high（抗锯齿，最清晰）
function normalizeFlashQuality(v) {
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  return 'low';
}

// preload 只能保证主 frame；QQ 游戏大厅入口把游戏放在 iframe 里，
// 这里用 CDP 把同一份补丁注入 guest 的每个新文档（含子 frame）。
function flashQualityPatchSource(quality) {
  try {
    const src = fs.readFileSync(path.join(__dirname, 'src', 'ui', 'flash-tune-preload.js'), 'utf8');
    // 注入到子 frame 时没有 require，取不到同步 IPC，这里直接烘焙当前画质
    return src.replace("var QUALITY = 'low';", "var QUALITY = '" + normalizeFlashQuality(quality) + "';");
  } catch (e) {
    return '';
  }
}

// preload 通过同步 IPC 取当前画质（Flash preload 执行时 config 已加载完成）
ipcMain.on('flash-quality-sync', (event) => {
  event.returnValue = normalizeFlashQuality(config.flashQuality);
});

// preload 真的改写了一次画质时上报：主 frame / iframe 各记一条，
// 排查「某个登录入口画质不生效」时直接看 launcher.log 里的 [quality]
// 画质诊断单独落盘：log() 只把 WARN/ERROR 写进 launcher.log，
// 画质链路是 INFO 级别，必须另开一个文件才能在现场看到到底改没改、卡在哪一步。
function logQuality(info) {
  try {
    const d = info || {};
    const line = '[' + new Date().toISOString() + '] ' + (d.reason || '?') +
      ' q=' + (d.quality || '?') +
      ' frame=' + (d.frame || '?') +
      (d.percent != null ? ' percent=' + d.percent : '') +
      (d.nodes ? ' nodes[' + d.nodes + ']' : '') +
      ' url=' + String(d.url || '') + '\n';
    fs.appendFileSync(path.join(app.getPath('userData'), 'quality.log'), line);
  } catch (e) { /* ignore */ }
}
// 这条链路是 INFO 级别，单独落一份，现场排查才有据可依
function logQualityRaw(text) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'quality.log'),
      '[' + new Date().toISOString() + '] ' + text + '\n');
  } catch (e) { /* ignore */ }
}

ipcMain.on('flash-quality-applied', (event, info) => {
  logQuality(info);
});


// 主进程兜底：页面加载完直接在 guest 主 frame 里跑一遍补丁源码（预加载没生效时也能救）。
// 每个 webContents 最多跑 2 次，避免重复打补丁拖慢页面。
const qualityFixupState = new Map();
function injectQualityFixup(wc) {
  if (!wc || wc.isDestroyed()) return;
  const id = wc.id;
  const st = qualityFixupState.get(id) || { count: 0 };
  if (st.count >= 2) return;
  const source = flashQualityPatchSource(config.flashQuality);
  if (!source) return;
  st.count++;
  qualityFixupState.set(id, st);
  try {
    const p = wc.executeJavaScript(source);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (e) { /* ignore */ }
}



function attachFlashQualityPatch(wc) {
  if (!wc || wc.isDestroyed()) return;
  const quality = normalizeFlashQuality(config.flashQuality);
  const source = flashQualityPatchSource(quality);
  if (!source) return;
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    const pending = wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (e) {
    log('[quality] CDP 注入失败: ' + e.message, 'WARN');
  }
}

// 游戏入口：official（官网）/ qqgame（QQ 游戏大厅 app_frame）
function normalizeGameEntry(v) {
  return v === 'qqgame' ? 'qqgame' : 'official';
}

// 渲染分辨率配置（固定 16:9）
// 分辨率只决定游戏渲染像素（越低越省性能），渲染层再缩放到窗口铺满。
// 游戏本身最大只到 1920×1080；只保留 5 个常用档位，从高到低排列。
const RENDER_WIDTHS = [1920, 1792, 1728, 1600];
const RENDER_MIGRATION_ID = '2.3.1';

function normalizeRenderWidth(v) {
  const n = parseInt(v, 10);
  return RENDER_WIDTHS.indexOf(n) >= 0 ? n : 1792;
}

// 游戏窗口透明度：0.1 ~ 1（100% = 不透明）
function normalizeGameOpacity(v) {
  const n = Number(v);
  if (!isFinite(n)) return 1;
  return Math.max(0.1, Math.min(1, n));
}

// 游戏音量：0~100（独立于静音开关）
function normalizeAudioVolume(v) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) return 100;
  return Math.max(0, Math.min(100, n));
}

// 统一设置所有游戏窗口透明度（滑杆 / Ctrl+←→ 都走这里）
function applyGameOpacity(pct) {
  const op = normalizeGameOpacity(Number(pct) / 100);
  config.gameOpacity = op;
  saveConfig();
  const pctRound = Math.round(op * 100);
  gameWindows.forEach((gw) => {
    if (!gw || !gameWinAlive(gw.win)) return;
    try { gw.win.setOpacity(op); } catch (e) { /* ignore */ }
    try { gw.win.webContents.send('opacity-state', pctRound); } catch (e) { /* ignore */ }
  });
  return op;
}

function renderHeightOf(w) {
  return Math.round((Number(w) || 1920) * 9 / 16);
}

function getRenderConfig() {
  const w = normalizeRenderWidth(config.renderWidth);
  return {
    width: w,
    height: renderHeightOf(w),
    options: RENDER_WIDTHS.map(function (x) { return { w: x, h: renderHeightOf(x) }; })
  };
}
const CAPTURE_MODE =
  process.argv.includes('--capture-full') ? 'full' :
  process.argv.includes('--capture-miao') ? 'miao' :
  process.argv.includes('--capture-caiqi') ? 'caiqi' :
  process.argv.includes('--capture-battlefield') ? 'battlefield' :
  process.argv.includes('--capture-carnival') ? 'carnival' :
  process.argv.includes('--capture-carnival-lucky') ? 'carnival-lucky' :
  process.argv.includes('--capture-muye-shopping') ? 'muye-shopping' :
  process.argv.includes('--capture-goal') ? 'goal' :
  (process.argv.includes('--capture-traffic') || process.env.NARUTO_CAPTURE === '1') ? 'stats' :
  normalizeCaptureMode(
    EARLY_CONFIG.captureMode !== undefined ? EARLY_CONFIG.captureMode : EARLY_CONFIG.captureEnabled
  );


// 本次运行实际使用的抓包模式（用于 UI 展示）。
// 配置里的 captureMode 在启动时消费一次后立即复位为 off，避免下次启动继续抓包。
let captureModeForUi = CAPTURE_MODE;
function consumeCaptureModeOnce() {
  if (CAPTURE_MODE === 'off') return;
  captureModeForUi = CAPTURE_MODE;
  config.captureMode = 'off';
  config.captureEnabled = false;
  saveConfig();
  log('[capture] 本次以 ' + CAPTURE_MODE + ' 模式启动，已复位为关闭（下次启动不再抓包）');
}

let launcherWindow = null;
let aoyiManagerWindow = null;
let gameWindows = [];
let lastGameWin = null;
const bossHiddenWindows = new Set();

function gameWinAlive(w) {
  return !!(w && !w.isDestroyed());
}

// QQ 游戏大厅入口：关键资源 403/429/5xx 上报给宿主窗口，由 game.html 决定是否退避重试
function routeHallHttpError(info) {
  if (!info || !info.webContentsId) return;
  let host = null;
  try {
    const wc = webContents.fromId(info.webContentsId);
    host = wc && !wc.isDestroyed() ? wc.hostWebContents : null;
  } catch (e) { /* ignore */ }
  if (!host) {
    for (const g of gameWindows) {
      if (gameWinAlive(g.win) && g.guests.some((x) => x.id === info.webContentsId)) {
        host = g.win.webContents;
        break;
      }
    }
  }
  if (!host || host.isDestroyed()) return;
  try { host.send('hall-http-error', info); } catch (e) { /* ignore */ }
}

// 老板键：先还原被隐藏的游戏窗口；没有隐藏窗口时，隐藏当前 / 最后一个游戏窗口
function toggleBossKey(explicitWin) {
  for (const g of gameWindows) {
    if (gameWinAlive(g.win) && bossHiddenWindows.has(g.win.id)) {
      bossHiddenWindows.delete(g.win.id);
      try { g.win.show(); g.win.focus(); } catch (e) { /* ignore */ }
      return;
    }
  }
  let target = gameWinAlive(explicitWin) ? explicitWin : null;
  if (!target) {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && gameWindows.some((g) => g.win === focused)) target = focused;
  }
  if (!target && gameWinAlive(lastGameWin)) target = lastGameWin;
  if (!target) target = gameWindows.map((g) => g.win).find(gameWinAlive) || null;
  if (!target) return;
  try {
    bossHiddenWindows.add(target.id);
    target.hide();
    lastGameWin = target;
  } catch (e) { /* ignore */ }
}
// 窗口槽位：本次运行内按窗口创建顺序单调递增（1 起），用于生成互不冲突的会话分区名
let gameWindowSlotCounter = 0;
let tray = null;
let isQuitting = false;
// 与退出意图分开：托盘/重启 IPC 会提前设置 isQuitting，不能据此跳过持久化。
let quitCleanupStarted = false;
// 系统关机/重启中：此时子进程被系统结束属于正常现象，不能当成显卡崩溃处理
let shutdownInProgress = false;

let logBuffer = [];
const MAX_LOG_BUFFER = 10;
const MAX_LOG_FILE_SIZE = 1024 * 1024 * 5;

let speedctlPath = '';
let speedhookPath = '';
let currentSpeedRate = 1;
let injectedPids = new Set();
// 游戏页面（webview guest / BrowserView）的 webContents，切倍率时按需补注
const gameContents = new Set();

let currentTheme = 'mint';
let isAudioMuted = false;

let config = Object.assign({}, DEFAULT_SETTINGS);

// ---------- Flash 版本状态（主设置下拉 / 隐藏设置导入共用） ----------
function flashStatusPayload() {
  const info = config.importedFlash || null;
  const exists = !!(info && fs.existsSync(importedFlashPath(info)));
  const current = (config.flashChoice === 'imported' && !exists)
    ? FLASH_DEFAULT_CHOICE
    : (config.flashChoice || FLASH_DEFAULT_CHOICE);
  return {
    ok: true,
    current: current,
    builtinVersion: BUILTIN_FLASH_VERSION,
    imported: exists ? { version: info.version, file: info.file, importedAt: info.importedAt || '' } : null,
    importedStale: !!(info && !exists),
    flashPath: FLASH_PATH || ''
  };
}

function broadcastFlashOptions() {
  const payload = flashStatusPayload();
  for (const win of [launcherWindow, aoyiManagerWindow]) {
    try {
      if (win && !win.isDestroyed()) win.webContents.send('flash-options', payload);
    } catch (e) { /* ignore */ }
  }
  return payload;
}


// ---------- 高性能电源计划 ----------
const HIGH_PERFORMANCE_SCHEME = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
const POWER_PLAN_FILE = path.join(app.getPath('userData'), 'power-plan.json');

function readActivePowerScheme() {
  try {
    const r = spawnSync('powercfg.exe', ['/getactivescheme'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.error || r.status !== 0) return '';
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(r.stdout || ''));
    return m ? m[1].toLowerCase() : '';
  } catch (e) {
    return '';
  }
}

function setActivePowerScheme(guid) {
  if (!guid) return false;
  try {
    const r = spawnSync('powercfg.exe', ['/setactive', guid], { windowsHide: true, timeout: 5000 });
    return !r.error && r.status === 0;
  } catch (e) {
    return false;
  }
}

function readSavedPowerScheme() {
  try {
    const data = JSON.parse(fs.readFileSync(POWER_PLAN_FILE, 'utf8'));
    return data && data.scheme ? String(data.scheme) : '';
  } catch (e) {
    return '';
  }
}

function applyPowerPlan() {
  if (process.platform !== 'win32') return;
  if (config.boostPower === false) {
    restorePowerPlan();
    return;
  }
  const active = readActivePowerScheme();
  if (!active) return;
  if (active === HIGH_PERFORMANCE_SCHEME) return;
  // 第一次切换时记录原方案；上次异常退出遗留的记录不要覆盖
  if (!readSavedPowerScheme()) {
    try { fs.writeFileSync(POWER_PLAN_FILE, JSON.stringify({ scheme: active }), 'utf8'); } catch (e) { /* ignore */ }
  }
  if (setActivePowerScheme(HIGH_PERFORMANCE_SCHEME)) {
    log('已切换到高性能电源计划（退出时恢复）');
  } else {
    log('切换高性能电源计划失败（可能无权限）', 'WARN');
  }
}

function restorePowerPlan() {
  if (process.platform !== 'win32') return;
  const saved = readSavedPowerScheme();
  if (!saved) {
    if (fs.existsSync(POWER_PLAN_FILE)) log('读取原电源计划失败，保留记录以便下次恢复', 'WARN');
    return;
  }
  const active = readActivePowerScheme();
  if (!active) {
    log('查询当前电源计划失败，保留记录以便下次恢复', 'WARN');
    return;
  }
  // 只在实际仍为高性能时恢复，避免覆盖用户手动切换的方案
  if (active === HIGH_PERFORMANCE_SCHEME) {
    if (!setActivePowerScheme(saved)) {
      log('恢复原电源计划失败，保留记录以便下次恢复', 'WARN');
      return;
    }
    log('已恢复原电源计划');
  } else {
    log('当前电源计划已被手动切换，不覆盖用户选择，清除恢复记录', 'WARN');
  }
  try {
    fs.unlinkSync(POWER_PLAN_FILE);
  } catch (e) {
    log('删除电源计划恢复记录失败: ' + e.message, 'WARN');
  }
}

// 游戏优先：基础 ABOVE_NORMAL；Flash PPAPI / GPU 单独 HIGH；后台标签渲染进程 NORMAL。
const PRIORITY_HIGH = (os.constants.priority && os.constants.priority.PRIORITY_HIGH) || -14;
const PRIORITY_ACTIVE = (os.constants.priority && os.constants.priority.PRIORITY_ABOVE_NORMAL) || -7;
const PRIORITY_IDLE = (os.constants.priority && os.constants.priority.PRIORITY_NORMAL) || 0;
const PRIORITY_PARKED = (os.constants.priority && os.constants.priority.PRIORITY_BELOW_NORMAL) || 10;
let ppapiWindowMap = new Map(); // win.id -> ppapi pid（仅在可安全映射时非空）

function setProcessPriority(pid, level) {
  try { os.setPriority(pid, level); } catch (e) { /* 进程可能已退出/无权限 */ }
}

function activeGameWindow() {
  try {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && gameWindows.some((e) => e && e.win === focused)) return focused;
  } catch (e) { /* ignore */ }
  return null;
}

function ownedTabGuest(event, data) {
  if (!event || !event.sender || event.sender.isDestroyed() || !data ||
      !Number.isInteger(data.webContentsId) || data.webContentsId <= 0) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const entry = gameWindows.find((e) => e && e.win === win);
  if (!entry || !win || win.isDestroyed() || win.webContents !== event.sender) return null;
  const wc = webContents.fromId(data.webContentsId);
  if (!wc || wc.isDestroyed() || wc.hostWebContents !== event.sender ||
      (entry.guests || []).indexOf(wc) < 0) return null;
  return { entry, wc };
}

function collectBackgroundTrimPids() {
  const activeWin = activeGameWindow();
  const candidates = new Set(), protectedPids = new Set();
  for (const entry of gameWindows) {
    if (!entry || !entry.win || entry.win.isDestroyed()) continue;
    try { protectedPids.add(entry.win.webContents.getOSProcessId()); } catch (e) {}
    const focused = entry.win === activeWin;
    const guests = (entry.guests || []).filter((g) => g && !g.isDestroyed());
    const knownActive = guests.some((g) => g.id === entry.activeGuestId);
    for (const guest of guests) {
      try {
        const pid = guest.getOSProcessId();
        if (!pid) continue;
        // 活跃 ID 尚未同步时保护整个前台窗口；共享 PID 以保护方为准。
        if (focused && (!knownActive || guest.id === entry.activeGuestId || guest.__tabStateKnown !== true)) {
          protectedPids.add(pid);
        } else candidates.add(pid);
      } catch (e) {}
    }
    const ppapiPid = ppapiWindowMap.get(entry.win.id);
    if (ppapiPid) (focused ? protectedPids : candidates).add(ppapiPid);
  }
  return Array.from(candidates).filter((pid) => !protectedPids.has(pid));
}

function applyProcessPriority() {
  if (process.platform !== 'win32' || typeof os.setPriority !== 'function') return;
  const boost = config.highPriority !== false;
  const base = boost ? PRIORITY_ACTIVE : PRIORITY_IDLE;
  const activeWin = activeGameWindow();
  let metrics = [];
  try { metrics = app.getAppMetrics() || []; } catch (e) { metrics = []; }

  // 同一 OS PID 可能被多个宿主/guest 共享：聚合后一次设定，前台保护优先。
  const rendererLevels = new Map();
  const offer = (pid, level) => {
    if (pid) rendererLevels.set(pid, rendererLevels.has(pid) ? Math.min(rendererLevels.get(pid), level) : level);
  };
  // 宿主窗口：当前窗口稍高，其余普通
  for (const entry of gameWindows) {
    if (!entry || !entry.win || entry.win.isDestroyed()) continue;
    let pid = 0;
    try { pid = entry.win.webContents.getOSProcessId(); } catch (e) { pid = 0; }
    if (!pid) continue;
    offer(pid, entry.win === activeWin ? base : PRIORITY_IDLE);
  }

  // 游戏标签渲染进程：当前窗口的当前标签优先，其余让路
  for (const entry of gameWindows) {
    if (!entry || !entry.win || entry.win.isDestroyed()) continue;
    const guests = entry.guests || [];
    const knownActive = guests.some((g) => g && !g.isDestroyed() && g.id === entry.activeGuestId);
    for (const guest of guests) {
      if (!guest || guest.isDestroyed()) continue;
      let pid = 0;
      try { pid = guest.getOSProcessId(); } catch (e) { pid = 0; }
      if (!pid) continue;
      const isActiveGuest = entry.win === activeWin &&
        (!knownActive || guest.id === entry.activeGuestId || guest.__tabStateKnown !== true);
      offer(pid, isActiveGuest ? base : PRIORITY_IDLE);
    }
  }
  rendererLevels.forEach((level, pid) => setProcessPriority(pid, level));

  // GPU：Flash 合成依赖它
  for (const m of metrics) {
    if (m && m.pid > 0 && String(m.type || '') === 'GPU') {
      setProcessPriority(m.pid, boost ? PRIORITY_HIGH : PRIORITY_IDLE);
    }
  }

  // PPAPI：只有能可靠映射到窗口时才拆前后台，否则全部保持 HIGH
  const windows = gameWindows
    .filter((e) => e && e.win && !e.win.isDestroyed() && e.firstGuestAt)
    .map((e) => ({ id: e.win.id, firstGuestAt: e.firstGuestAt }));
  const map = boost ? processScheduler.mapPpapiToWindows(windows, metrics) : null;
  ppapiWindowMap = map || new Map();
  const activeWinId = activeWin ? activeWin.id : 0;
  const activePid = activeWinId && map ? map.get(activeWinId) : 0;
  for (const m of processScheduler.pluginMetrics(metrics)) {
    if (!m || !m.pid) continue;
    let level = boost ? PRIORITY_HIGH : PRIORITY_IDLE;
    if (boost && map && activePid && !/broker/i.test(String(m.type || ''))) {
      level = m.pid === activePid ? PRIORITY_HIGH : PRIORITY_PARKED;
    }
    setProcessPriority(m.pid, level);
  }
}

const ACCOUNTS_FILE = path.join(app.getPath('userData'), 'accounts.json');
const ACCOUNTS_ENC_FILE = path.join(app.getPath('userData'), 'accounts.dat');
const ACCOUNTS_MAGIC = 'HYOL-ACC-1:';
let accounts = [];
let accountsLoaded = false;
// 与“已尝试加载/是否允许写入”分开；未知账号集合不能授权清理分区。
let accountsTrusted = false;
// 解密失败时锁住写入：避免用空列表覆盖掉原文件（可能只是系统组件临时不可用）
let accountsStorageLocked = false;
let accountStorageErrorShown = false;
// DPAPI 明确不可用（PowerShell 被拦 / 系统组件缺失）：本次运行直接写明文，不再反复起进程
let accountsEncUnavailable = false;
// 启动器窗口还没创建完时的轻提示队列（账号存储异常不能再用系统弹窗打断用户）
const pendingLauncherToasts = [];

// 异步保存：合并连续写入，避免每次登录抓取都同步阻塞主进程
let accountSaveTimer = null;
let accountSaveRunning = false;
let accountSavePending = null;

// ========== 账号加密存储（Windows DPAPI） ==========
// 具体实现见 src/core/accounts-crypto.js（Win7 / PowerShell 2.0 兼容 + 空输出判失败）。
const accountsCrypto = require('./src/core/accounts-crypto');
const dpapiProtect = accountsCrypto.protect;
const dpapiUnprotect = accountsCrypto.unprotect;
const dpapiProtectAsync = accountsCrypto.protectAsync;

// 启动期不再用系统弹窗打断用户：写日志 + 启动器内轻提示，只提示一次
function notifyAccountStorageIssue(text) {
  if (accountStorageErrorShown) return;
  accountStorageErrorShown = true;
  log('[accounts] ' + text, 'ERROR');
  pendingLauncherToasts.push({ text, error: true });
  flushLauncherToasts();
}

function flushLauncherToasts() {
  if (!launcherWindow || launcherWindow.isDestroyed()) return;
  while (pendingLauncherToasts.length) {
    const item = pendingLauncherToasts.shift();
    try { launcherWindow.webContents.send('launcher-toast', item); } catch (e) { /* ignore */ }
  }
}



function readEncryptedFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  if (raw.indexOf(ACCOUNTS_MAGIC) !== 0) throw new Error('账号文件格式不正确');
  const payload = raw.slice(ACCOUNTS_MAGIC.length).trim();
  // 只有文件头、没有密文：旧版本在 DPAPI 不可用（典型是 Win7）时写坏的产物。
  // 这里面不可能有用户数据，按「空账号表」处理并由调用方改名自愈，绝不能锁死账号存储。
  if (!payload) {
    const e = new Error('账号文件没有数据（只有文件头）');
    e.emptyPayload = true;
    throw e;
  }
  const list = JSON.parse(dpapiUnprotect(payload));
  if (!Array.isArray(list)) throw new Error('账号文件内容不是数组');
  return list;
}

function readEncryptedAccounts() {
  return readEncryptedFile(ACCOUNTS_ENC_FILE);
}

// 主账号文件解不开（写坏 / 被截断）时，尝试从覆盖前留下的 .bak 或明文回退时的 .stale 恢复
function tryRecoverEncryptedBackup() {
  const candidates = [ACCOUNTS_ENC_FILE + '.bak', ACCOUNTS_ENC_FILE + '.stale'];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const list = readEncryptedFile(file);
      if (!Array.isArray(list)) continue;
      log('[accounts] 主账号文件不可用，已从备份恢复: ' + path.basename(file) + '（' + list.length + ' 个）', 'WARN');
      try { fs.copyFileSync(file, ACCOUNTS_ENC_FILE); } catch (e) { /* 下次启动再试 */ }
      return list;
    } catch (e) { /* 尝试下一个备份 */ }
  }
  return null;
}

function writeEncryptedRaw(base64) {
  const data = ACCOUNTS_MAGIC + base64;
  const tmp = ACCOUNTS_ENC_FILE + '.tmp';
  fs.writeFileSync(tmp, data, 'utf8');
  // 覆盖前把上一份可用文件留作 .bak，万一新文件写坏 / DPAPI 后续不可用还能自动恢复
  try {
    if (fs.existsSync(ACCOUNTS_ENC_FILE) && fs.statSync(ACCOUNTS_ENC_FILE).size > ACCOUNTS_MAGIC.length) {
      fs.copyFileSync(ACCOUNTS_ENC_FILE, ACCOUNTS_ENC_FILE + '.bak');
    }
  } catch (e) { /* 备份失败不阻塞保存 */ }
  fs.renameSync(tmp, ACCOUNTS_ENC_FILE);
}

function writeEncryptedAccounts() {
  writeEncryptedRaw(dpapiProtect(JSON.stringify(accounts, null, 2)));
}

function removePlaintextAccounts() {
  [ACCOUNTS_FILE, ACCOUNTS_FILE + '.bak'].forEach((file) => {
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        log('已删除明文账号文件: ' + path.basename(file));
      }
    } catch (e) {
      log('删除明文账号文件失败: ' + e.message, 'WARN');
    }
  });
}

function loadAccounts(force) {
  if (accountsLoaded && !force) return;
  accountsLoaded = false;
  accountsTrusted = false;
  // 强制重读时复位保护状态：用户可能已经删掉损坏的 accounts.dat
  accountsStorageLocked = false;
  accountsEncUnavailable = false;

  // existsSync 会把 EACCES 等错误当成不存在；只有可靠的 ENOENT 才是首次空集合。
  function accountFileExists(file) {
    try {
      if (!fs.statSync(file).isFile()) throw new Error('账号路径不是文件');
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
  }
  try {
    try {
      if (accountFileExists(ACCOUNTS_ENC_FILE)) {
        accounts = readEncryptedAccounts();
        accountsLoaded = true;
        migrateAccountsByZone();
        sanitizeCredentials();
        // 加密文件已经可用，顺手清掉历史遗留的明文文件
        removePlaintextAccounts();
        accountsTrusted = true;
        log(`账号已加载: ${accounts.length} 个（加密文件）`);
        return;
      }
    } catch (e) {
      log('解密账号文件失败: ' + e.message, 'ERROR');
      // 先尝试备份恢复（.bak / .stale），成功就继续正常用，不把账号列表清空
      const recovered = tryRecoverEncryptedBackup();
      if (recovered) {
        accounts = recovered;
        accountsLoaded = true;
        migrateAccountsByZone();
        sanitizeCredentials();
        removePlaintextAccounts();
        accountsTrusted = true;
        return;
      }
      if (e.emptyPayload) {
        // 自愈：只有文件头的坏文件（旧版 Win7 写坏）直接改名留档，
        // 按「没有账号」正常启动，允许马上重新保存，不再锁死。
        try { fs.renameSync(ACCOUNTS_ENC_FILE, ACCOUNTS_ENC_FILE + '.corrupt-empty'); } catch (_) { /* ignore */ }
        log('[accounts] accounts.dat 只有文件头没有密文，已改名为 accounts.dat.corrupt-empty');
        accounts = [];
        accountsLoaded = true;
        accountsTrusted = true;
        return;
      }
      accountsStorageLocked = true;
      accountsLoaded = false;
      accountsTrusted = false;
      accounts = [];
      // 保留原文件，另存一份现场用于排查，绝不覆盖
      try { fs.copyFileSync(ACCOUNTS_ENC_FILE, ACCOUNTS_ENC_FILE + '.corrupt'); } catch (_) { /* ignore */ }
      notifyAccountStorageIssue('账号文件无法解密（本次不写入账号文件，详情见 launcher.log）');
    }
    if (accountFileExists(ACCOUNTS_FILE)) {
      const data = fs.readFileSync(ACCOUNTS_FILE, 'utf8');
      const parsed = JSON.parse(data);
      if (!Array.isArray(parsed)) throw new Error('账号文件内容不是数组');
      accounts = parsed;
      migrateAccountsByZone();
      sanitizeCredentials();
      accountsLoaded = true;
      accountsTrusted = true;
      // 加密迁移失败不能把已解析出来的账号丢掉：继续用明文文件跑，只提示一次
      try {
        writeEncryptedAccounts();
        const verify = readEncryptedAccounts();
        if (JSON.stringify(verify) !== JSON.stringify(accounts)) {
          throw new Error('加密文件回读校验不一致');
        }
        removePlaintextAccounts();
        log(`账号已迁移到加密存储: ${accounts.length} 个`);
      } catch (e) {
        accountsEncUnavailable = true;
        log('迁移到加密存储失败，继续使用明文账号文件: ' + e.message, 'ERROR');
        notifyAccountStorageIssue('账号加密保存失败（已退回明文保存，安全性降低；详情见 launcher.log）');
      }
      return;
    }

    accounts = [];
    accountsTrusted = !accountsStorageLocked;
    if (accountsTrusted) log('账号文件不存在，使用空列表');
    accountsLoaded = true;
  } catch (e) {
    log('加载账号失败: ' + e.message, 'WARN');
    accounts = [];
    accountsLoaded = false;
    accountsTrusted = false;
    accountsStorageLocked = true;
  }
}

// 账号按「QQ + 区服」拆分保存：
// 老数据里一个 QQ 的多个区在 credentials 映射里，这里拆成多条账号，
// 每条只保留一个 credential。拆分后没有 credentials，重复启动不会再次拆分。
function migrateAccountsByZone() {
  let changed = false;
  const before = accounts.length;
  const seenIds = Object.create(null);
  const nextId = (base, zoneKey, primary) => {
    let id = primary ? String(base || '') : (String(base || '') + '-z-' + String(zoneKey || 'default'));
    if (!id) id = 'account-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    let unique = id;
    let n = 2;
    while (seenIds[unique]) { unique = id + '-' + n; n++; }
    seenIds[unique] = true;
    return unique;
  };

  const out = [];
  for (const a of accounts) {
    if (!a || !a.qq) { if (a) { if (a.id) seenIds[String(a.id)] = true; out.push(a); } continue; }
    const map = (a.credentials && typeof a.credentials === 'object' && !Array.isArray(a.credentials))
      ? a.credentials : null;
    const byZone = Object.create(null);
    if (map) {
      Object.keys(map).forEach((k) => {
        const c = map[k];
        if (!c || !(c.login_url || c.zone_id || c.zone_name)) return;
        const zk = String(c.zone_id || k || 'default');
        const old = byZone[zk];
        // 同区同时有“已清空占位”和真实凭证时，优先保留真实凭证
        if (!old || (!old.login_url && c.login_url)) byZone[zk] = c;
      });
    }
    const legacy = a.credential;
    if (legacy && (legacy.login_url || legacy.zone_id || legacy.zone_name)) {
      const zk = String(legacy.zone_id || 'default');
      const old = byZone[zk];
      if (!old || (!old.login_url && legacy.login_url)) byZone[zk] = legacy;
    }
    const zones = Object.keys(byZone).map((k) => byZone[k]);

    if (zones.length <= 1) {
      const entry = Object.assign({}, a);
      delete entry.credentials;
      if (zones.length === 1) {
        entry.credential = zones[0];
        entry.lastZoneId = String(zones[0].zone_id || 'default');
      } else {
        delete entry.credential;
        entry.lastZoneId = '';
      }
      entry.id = nextId(a.id, entry.lastZoneId || 'default', true);
      // 历史数据里可能存在重复 id（早期用 Date.now 生成），这里顺带修正并落盘
      if (entry.id !== String(a.id || '')) changed = true;
      out.push(entry);
      if (map) changed = true;
      continue;
    }

    // 多区：原 ID 留给第一个区，其余区生成独立 ID
    zones.forEach((cred, idx) => {
      const zk = String(cred.zone_id || 'default');
      const entry = Object.assign({}, a, { credential: cred, lastZoneId: zk });
      delete entry.credentials;
      entry.id = nextId(a.id, zk, idx === 0);
      out.push(entry);
    });
    changed = true;
  }

  if (out.length !== accounts.length) changed = true;
  accounts = out;
  if (changed) {
    try {
      if (fs.existsSync(ACCOUNTS_ENC_FILE)) fs.copyFileSync(ACCOUNTS_ENC_FILE, ACCOUNTS_ENC_FILE + '.bak');
    } catch (e) { /* ignore */ }
    saveAccounts();
    log('账号多区整理: ' + before + ' -> ' + accounts.length);
  }
}

// 清理历史串号凭证：只有凭证里的 uin 明确属于别的 QQ 才清空；
// 不能按 skey 重复就清空整个凭证（多账号可能共用同一个 skey，否则只留下最后一个账号）
function sanitizeCredentials() {
  let changed = false;
  const skeyOwners = new Map();
  accounts.forEach((a) => {
    const c = a && a.credential;
    const accountQq = normalizeUinValue(a && a.qq);
    const credUin = normalizeUinValue(c && c.uin);
    if (!c || !c.skey || !credUin) return;
    if (accountQq && credUin !== accountQq) return;
    const key = String(c.skey);
    if (!skeyOwners.has(key)) skeyOwners.set(key, new Set());
    skeyOwners.get(key).add(String(credUin));
  });
  accounts.forEach((a) => {
    const c = a && a.credential;
    if (!c || !c.login_url) return;
    const accountQq = normalizeUinValue(a.qq);
    const credUin = normalizeUinValue(c.uin);
    if (accountQq && credUin && credUin !== accountQq) {
      log('[credential] 清理串号凭证: ' + a.qq + ' 区服=' + (c.zone_id || '-') + '（凭证 uin=' + credUin + '）', 'WARN');
      a.credential = {
        zone_id: c.zone_id || '',
        zone_name: c.zone_name || '',
        login_url: '',
        skey: '',
        cookies: [],
        expires_at: '',
        captured_at: ''
      };
      a.lastZoneId = String(c.zone_id || 'default');
      changed = true;
      return;
    }
    const expected = credUin || accountQq;
    const list = Array.isArray(c.cookies) ? c.cookies : [];
    const kept = list.filter((k) => {
      if (!k || !k.name || !k.value) return false;
      if (/^(uin|p_uin|ptui_loginuin|luin|pt2gguin)$/i.test(k.name)) {
        const v = normalizeUinValue(k.value);
        if (v && expected && v !== expected) return false;
      }
      if ((k.name === 'skey' || k.name === 'p_skey') && k.value !== c.skey) {
        const owners = skeyOwners.get(String(k.value));
        if (owners && expected && !owners.has(String(expected))) return false;
      }
      return true;
    });
    if (kept.length !== list.length) {
      c.cookies = kept;
      changed = true;
    }
    const skeyCookie = (c.cookies || []).find((k) => k && k.name === 'skey' && /huoying\.qq\.com$/i.test(k.domain || ''));
    if (c.skey && skeyCookie && skeyCookie.value !== c.skey) {
      skeyCookie.value = c.skey;
      changed = true;
    }
  });
  if (changed) saveAccounts();
}

function saveAccounts() {
  if (accountsStorageLocked) {
    log('账号文件处于保护状态（解密失败），本次不写入', 'WARN');
    return;
  }
  accountSavePending = JSON.stringify(accounts, null, 2);
  if (accountSaveTimer) clearTimeout(accountSaveTimer);
  accountSaveTimer = setTimeout(() => {
    accountSaveTimer = null;
    drainAccountSave();
  }, 250);
}

function fallbackPlaintextSave() {
  // 加密不可用时宁可降级明文，也不能让用户的账号改动凭空消失。
  // 先把旧加密文件挪开，否则下次启动仍会优先读它，导致这次改动丢失。
  try {
    if (fs.existsSync(ACCOUNTS_ENC_FILE)) {
      fs.renameSync(ACCOUNTS_ENC_FILE, ACCOUNTS_ENC_FILE + '.stale');
    }
  } catch (e) { /* ignore */ }
  try {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2), 'utf8');
    accountsLoaded = true;
    log('账号已明文保存: ' + ACCOUNTS_FILE, 'WARN');
  } catch (e2) {
    log('明文保存账号也失败: ' + e2.message, 'ERROR');
  }
}

function drainAccountSave() {
  if (accountSaveRunning || accountSavePending == null) return;
  const plain = accountSavePending;
  accountSavePending = null;
  // DPAPI 已确认不可用：直接明文，不再反复起 PowerShell（每次 0.3~0.6 秒，还会刷日志）
  if (accountsEncUnavailable) {
    fallbackPlaintextSave();
    return;
  }
  accountSaveRunning = true;
  dpapiProtectAsync(plain).then((base64) => {
    // 退出流程会走同步落盘，异步结果直接丢弃，避免覆盖更新的数据
    if (isQuitting) return;
    writeEncryptedRaw(base64);
    // 写完立刻回读：只有能解回同样的内容才算真的存好了（空密文在这里就会被拦住）
    // 必须和「加密前的快照」比：加密期间 accounts 可能又被改过，拿实时 accounts 比会误判失败并永久降级明文
    const verify = readEncryptedAccounts();
    if (JSON.stringify(verify) !== JSON.stringify(JSON.parse(plain))) {
      throw new Error('加密文件回读校验不一致');
    }
    accountsLoaded = true;
    log(`账号已加密保存: ${accounts.length} 个`);
  }).catch((e) => {
    if (isQuitting) return;
    accountsEncUnavailable = true;
    log('加密保存账号失败，退回明文保存: ' + e.message, 'ERROR');
    fallbackPlaintextSave();
    notifyAccountStorageIssue('账号加密保存失败（已退回明文保存，安全性降低；详情见 launcher.log）');
  }).then(() => {
    accountSaveRunning = false;
    if (accountSavePending != null) drainAccountSave();
  });
}

// 退出前必须同步落盘，异步 PowerShell 可能来不及完成
function flushAccountSaveSync() {
  if (accountSaveTimer) {
    clearTimeout(accountSaveTimer);
    accountSaveTimer = null;
  }
  const hadPending = accountSavePending != null || accountSaveRunning;
  accountSavePending = null;
  if (!hadPending) return;
  if (accountsEncUnavailable) {
    fallbackPlaintextSave();
    return;
  }
  try {
    writeEncryptedAccounts();
    accountsLoaded = true;
    log(`账号已加密保存（退出前）: ${accounts.length} 个`);
  } catch (e) {
    accountsEncUnavailable = true;
    log('退出前加密保存失败，退回明文: ' + e.message, 'WARN');
    fallbackPlaintextSave();
  }
}

// 账号 id 必须全局唯一：同一毫秒连续添加时仅用 Date.now 会撞车，
// 撞车后按 id 查找/拖动排序都会命中错误账号（表现为进入别的账号、QQ 校验失败）。
let accountIdSeq = 0;
function nextAccountId() {
  const existing = new Set(accounts.map((a) => String(a.id)));
  let id = 'account-' + Date.now();
  while (existing.has(id)) {
    accountIdSeq++;
    id = 'account-' + Date.now() + '-' + accountIdSeq;
  }
  return id;
}

function addAccount(qq, password, windowName) {
  const account = {
    id: nextAccountId(),
    qq: qq,
    qqPwd: password || '',
    windowName: windowName || '',
    launchAll: true
  };
  accounts.push(account);
  saveAccounts();
  return account;
}

function removeAccount(accountId) {
  accounts = accounts.filter((a) => String(a.id) !== String(accountId));
  saveAccounts();
}

function updateAccount(accountId, qq, password, windowName, launchAll) {
  const account = accounts.find((a) => String(a.id) === String(accountId));
  if (account) {
    if (qq && String(account.qq) !== String(qq)) {
      delete account.credential;
      delete account.credentials;
      account.lastZoneId = '';
      delete account.launchCount;
      delete account.roleName;
      delete account.roleZone;
    }
    if (qq) account.qq = qq;
    if (password !== undefined) account.qqPwd = password;
    if (windowName !== undefined) account.windowName = windowName;
    if (launchAll !== undefined) account.launchAll = !!launchAll;
    saveAccounts();
    return true;
  }
  return false;
}

// ========== 账号凭证（skey 直连） ==========
const QQGAME_ENTRY_URL = 'https://minigame.qq.com/plat/social_hall/app_frame/?appid=10190';
const CREDENTIAL_COOKIE_NAMES = [
  'skey', 'uin', 'p_uin', 'p_skey', 'pt2gguin', 'luin', 'ptui_loginuin',
  'pt4_token', 'openid', 'access_token', 'openkey', 'pf', 'pfkey'
];

function normalizeUinValue(raw) {
  if (!raw) return 0;
  const s = String(raw).replace(/^o0*/, '').replace(/\D/g, '');
  const n = parseInt(s, 10);
  return isNaN(n) ? 0 : n;
}

function parseZoneFromUrl(url) {
  let zoneId = '';
  let zoneName = '';
  try {
    const q = String(url || '');
    const idm = /[?&]sServerID=(\d+)/i.exec(q);
    if (idm) zoneId = idm[1];
    const nm = /[?&]sServerName=([^&]*)/i.exec(q);
    if (nm) {
      try { zoneName = decodeURIComponent(nm[1].replace(/\+/g, ' ')); } catch (e) { zoneName = nm[1]; }
    }
  } catch (e) { /* ignore */ }
  return { zone_id: zoneId, zone_name: zoneName };
}

function isCredentialUsable(cred) {
  // 软过期：expires_at 只用于展示，不阻止注入；实际失效由 expired_at 标记
  return !!(cred && cred.skey && cred.login_url);
}


// 多区服凭证：一个 QQ 可保存多个区的 credential
function getAccountZones(account) {
  if (!account) return [];
  const map = account.credentials && typeof account.credentials === 'object' ? account.credentials : {};
  const list = Object.keys(map).map((k) => map[k]).filter((c) => c && (c.login_url || c.zone_id || c.zone_name));
  if (!list.length && account.credential && account.credential.login_url) list.push(account.credential);
  return list;
}

function resolveAccountZoneId(account, zoneId) {
  if (!account) return '';
  const map = account.credentials && typeof account.credentials === 'object' ? account.credentials : {};
  if (zoneId && map[String(zoneId)]) return String(zoneId);
  if (account.lastZoneId && map[String(account.lastZoneId)]) return String(account.lastZoneId);
  if (account.credential) {
    const z = account.credential.zone_id ? String(account.credential.zone_id) : '';
    if (z && map[z]) return z;
    if (!z && map.default) return 'default';
  }
  const keys = Object.keys(map);
  if (keys.length) return keys[0];
  // 拆分后的账号没有 credentials 映射，直接取单凭证的区服
  if (account.credential) return account.credential.zone_id ? String(account.credential.zone_id) : 'default';
  return '';
}

function pickAccountCredential(account, zoneId) {
  if (!account) return null;
  const map = account.credentials && typeof account.credentials === 'object' ? account.credentials : {};
  const key = resolveAccountZoneId(account, zoneId);
  // 软过期：只要还有 skey / login_url 就交给服务器判断，cookie 到期不代表会话一定失效
  const usable = (c) => (c && c.login_url && c.skey) ? c : null;
  if (key && map[key]) return usable(map[key]);
  if (account.credential) return usable(account.credential);
  const zones = getAccountZones(account);
  return zones.length ? usable(zones[0]) : null;
}

function pickAccountForZone(account, zoneId) {
  if (!account) return null;
  const key = resolveAccountZoneId(account, zoneId);
  const copy = Object.assign({}, account, { credential: pickAccountCredential(account, key) });
  if (key) copy._selectedZoneId = key;
  return copy;
}

function accountLabelForZone(account, zoneId) {
  if (!account) return '窗口';
  const base = account.windowName || accountUsage.roleFor(account, zoneId) || account.qq;
  const cred = pickAccountCredential(account, zoneId);
  const zoneName = cred && (cred.zone_name || cred.zone_id);
  return zoneName ? (base + ' · ' + zoneName) : base;
}

function syncDisplayName(guest, data) {
  const game = getGameWindowForGuest(guest);
  if (isQuitting || accountsStorageLocked || !game || game.plain || !game.guests.includes(guest)) return;
  if (accountUsage.fromPage(guest, accounts, data, roleHud.stop)) {
    saveAccounts();
    broadcastAccountsChanged();
  }
}
ipcMain.on('game-role-display', (event, data) => syncDisplayName(event.sender, data));

// Normal logins do not call the game's help panel. Read the visible player
// label after the actual account and zone are known, regardless of capture mode.
const roleHud = require('./src/core/role-hud').createMonitor({
  onNavigate: accountUsage.beginNavigation,
  onStop: guest => { if (roleReader) roleReader.stop(guest); },
  current: (guest, account) => !isQuitting && !accountsStorageLocked && accounts.includes(account) &&
    accountUsage.isCurrent(guest, account),
  save: syncDisplayName,
  warn: reason => log('[角色备注] ' + reason, 'WARN')
});

function broadcastAccountsChanged() {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('accounts-changed');
  }
  for (const gw of gameWindows) {
    try {
      if (gw && gw.win && !gw.win.isDestroyed()) gw.win.webContents.send('accounts-changed');
    } catch (e) { /* ignore */ }
  }
}

function broadcastGameWindows(channel, payload) {
  for (const gw of gameWindows) {
    try {
      if (gw && gw.win && !gw.win.isDestroyed()) gw.win.webContents.send(channel, payload);
    } catch (e) { /* ignore */ }
  }
}

function broadcastBlocklist() {
  broadcastGameWindows('blocklist-update', blocklist.getEntries());
}

const purgeInFlight = new Set();

async function purgeCredentialsForUin(uin) {
  const key = normalizeUinValue(uin);
  if (!key) return false;
  const matched = accounts.filter((account) => {
    if (normalizeUinValue(account.qq) === key) return true;
    return !!(account.credential && normalizeUinValue(account.credential.uin) === key);
  });
  if (!matched.length) return false;

  let changed = false;
  let touchedSession = false;
  for (const account of matched) {
    const old = account.credential || {};
    const hasCredential = !!(old.login_url || old.skey || (Array.isArray(old.cookies) && old.cookies.length));
    if (hasCredential || account.credentials) {
      account.credential = {
        zone_id: old.zone_id || account.lastZoneId || 'default',
        zone_name: old.zone_name || '',
        login_url: '',
        skey: '',
        cookies: [],
        expires_at: '',
        captured_at: ''
      };
      account.lastZoneId = account.credential.zone_id;
      delete account.credentials;
      changed = true;
    }
    try {
      const ses = require('electron').session.fromPartition('persist:qq-' + account.qq);
      try {
        const cookies = await ses.cookies.get({});
        if (cookies && cookies.length) touchedSession = true;
      } catch (e) { /* ignore */ }
      await ses.clearStorageData();
      try { await ses.clearCache(); } catch (e) { /* ignore */ }
    } catch (e) {
      log('[blocklist] 清理账号分区失败: ' + e.message, 'WARN');
    }
  }

  if (changed) {
    saveAccounts();
    broadcastAccountsChanged();
    log('[blocklist] 已清除封禁账号凭证: ' + key);
  }
  return changed || touchedSession;
}

async function applyCredentialPurge() {
  const entries = blocklist.getEntries().filter((entry) => entry.purgeCredential);
  for (const entry of entries) {
    if (purgeInFlight.has(entry.uin)) continue;
    purgeInFlight.add(entry.uin);
    try {
      const purged = await purgeCredentialsForUin(entry.uin);
      if (purged) {
        online.postJson('/api/credential-purged', {
          uin: entry.uin,
          clientId: ensureClientId()
        }).then((result) => {
          if (result && result.ok) {
            log('[blocklist] 凭证清除设备计数: ' + result.count);
          }
        }).catch(() => {});
      }
    } catch (e) {
      log('[blocklist] 清除凭证失败: ' + e.message, 'WARN');
    } finally {
      purgeInFlight.delete(entry.uin);
    }
  }
}

// 进入 main.html?sServerID= 之后，从该窗口分区里抓 skey 存成账号凭证
async function captureCredentialFromGuest(guest, url) {
  const loginDocument = accountUsage.documentFor(guest);
  try {
    if (!guest || guest.isDestroyed()) return;
    const ses = guest.session;
    const cookies = await ses.cookies.get({});
    const skey = cookies.find((c) => c.name === 'skey' && c.value);
    if (!skey) return;
    const uinCookie = cookies.find((c) => ['uin', 'p_uin', 'ptui_loginuin', 'luin'].indexOf(c.name) >= 0 && c.value);
    const uin = normalizeUinValue(uinCookie && uinCookie.value);
    if (!uin) return;

    // skey 经常是会话型 cookie（没有 expirationDate），此时不编造到期时间，
    // 只记录“已保存”，由下次进区自动续期覆盖。
    const hasExpiry = !!skey.expirationDate;
    const expiresAt = hasExpiry ? Math.round(skey.expirationDate * 1000) : 0;
    const keep = cookies
      .filter((c) => CREDENTIAL_COOKIE_NAMES.indexOf(c.name) >= 0 && c.value &&
        /(^|\.)(qq|huoying\.qq|ptlogin2\.qq)\.com$/i.test(c.domain || ''))
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        expirationDate: c.expirationDate || 0
      }));
    // uin 类 cookie 与本次抓到的 QQ 不一致 → 分区里残留了别的账号，丢弃
    try {
      for (let i = keep.length - 1; i >= 0; i--) {
        const c = keep[i];
        if (/^(uin|p_uin|ptui_loginuin|luin|pt2gguin)$/i.test(c.name)) {
          const v = normalizeUinValue(c.value);
          if (v && uin && v !== uin) {
            log('[credential] 丢弃不匹配的 uin cookie: ' + c.name + '=' + c.value, 'WARN');
            keep.splice(i, 1);
          }
        }
      }
    } catch (e) { /* ignore */ }
    // 防跨账号污染：同一个分区先后登过 A、B 时，A 的票据会残留在 cookie 里，
    // 被当成 B 的凭证存下来。skey / p_skey 只要值属于其他账号、又不是本次抓到的 skey，就丢弃。
    try {
      const foreignTickets = new Set();
      accounts.forEach((a) => {
        if (!a || String(a.qq || '').replace(/\D/g, '') === String(uin)) return;
        const c = a.credential;
        if (c && c.skey) foreignTickets.add(c.skey);
      });
      if (foreignTickets.size) {
        for (let i = keep.length - 1; i >= 0; i--) {
          const c = keep[i];
          const isTicket = c.name === 'skey' || c.name === 'p_skey';
          if (isTicket && c.value !== skey.value && foreignTickets.has(c.value)) {
            log('[credential] 丢弃跨账号票据: ' + c.name + '@' + c.domain, 'WARN');
            keep.splice(i, 1);
          }
        }
      }
    } catch (e) { /* ignore */ }
    if (guest.isDestroyed() || loginDocument !== accountUsage.documentFor(guest)) return;
    const zone = parseZoneFromUrl(url);
    const now = new Date().toISOString();
    const credential = {
      uin: uin,
      skey: skey.value,
      cookies: keep,
      login_url: url,
      zone_id: zone.zone_id,
      zone_name: zone.zone_name,
      expires_at: hasExpiry ? new Date(expiresAt).toISOString() : '',
      expires_source: hasExpiry ? 'cookie' : 'unknown',
      captured_at: now,
      last_ok_at: now,
      expired_at: ''
    };
    const zoneKey = String(zone.zone_id || 'default');

    // 账号按「QQ + 区服」拆分保存：同 QQ 不同区各占一条，一键启动才能全部拉起
    const qqKey = String(uin);
    const sameQQ = (a) => a && String(a.qq || '').replace(/\D/g, '') === qqKey;
    let account = accounts.find((a) => sameQQ(a) && a.credential &&
      String(a.credential.zone_id || 'default') === zoneKey);
    let autoCreated = false;
    if (!account) {
      // 只复用完全空白的手动账号；已清空凭证的占位条目属于它自己的区，不能被别的区覆盖
      account = accounts.find((a) => sameQQ(a) && !a.credential);
    }
    if (!account) {
      account = {
        id: 'account-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        qq: qqKey,
        qqPwd: '',
        windowName: '',
        launchAll: true,
        autoSaved: true
      };
      accounts.push(account);
      autoCreated = true;
    }
    account.credential = credential;
    account.lastZoneId = zoneKey;
    const needsName = accountUsage.enter(guest, account);
    if (needsName && !accountsStorageLocked && !account.windowName) {
      if (process.platform === 'win32') roleHud.start(guest, account);
      if (roleReader) roleReader.watchLogin(guest, account);
    }
    delete account.credentials;
    // 同一 QQ 的其它区服共用最新 skey/cookies，避免旧区票据覆盖新会话；
    // 各自保留 login_url / zone_id / zone_name。
    const shared = credentialCookies.shareCredential(accounts, account, credential, normalizeUinValue);
    saveAccounts();
    broadcastAccountsChanged();
    if (shared > 0) {
      log('[credential] 已同步最新凭证到同 QQ 的 ' + shared + ' 个区服');
    }
    log('[credential] ' + (autoCreated ? '已自动保存新账号: ' : '已保存账号凭证: ') + account.qq + ' 区服=' + (zone.zone_name || zone.zone_id || '-'));
  } catch (e) {
    log('[credential] 抓取失败: ' + e.message, 'WARN');
  }
}

function attachCredentialCapture(guest) {
  if (!guest || guest.isDestroyed()) return;
  let lastUrl = '';
  let lastDocument;
  const onUrl = (url) => {
    const document = accountUsage.documentFor(guest);
    if (!url || (url === lastUrl && document === lastDocument)) return;
    if (/^https:\/\/game\.huoying\.qq\.com\/main\.html/i.test(url) && /sServerID=\d+/i.test(url)) {
      lastUrl = url;
      lastDocument = document;
      // 等 cookie 落盘后再抓
      setTimeout(() => {
        if (!guest.isDestroyed() && document === accountUsage.documentFor(guest) && url === lastUrl) {
          captureCredentialFromGuest(guest, url);
        }
      }, 1500);
    }
  };
  guest.on('did-navigate', (e, url) => onUrl(url));
  guest.on('did-navigate-in-page', (e, url, isMainFrame) => { if (isMainFrame !== false) onUrl(url); });
  guest.on('did-frame-navigate', (e, url) => onUrl(url));
}

// 分区已有存活游戏页时，不再写入旧凭证，避免覆盖新 skey
function partitionHasLiveGuest(ses) {
  try {
    return require('electron').webContents.getAllWebContents().some(function (wc) {
      if (!wc || wc.isDestroyed()) return false;
      const type = wc.getType();
      if (type !== 'webview' && type !== 'browserView') return false;
      return wc.session === ses;
    });
  } catch (e) {
    return false;
  }
}

// 把凭证里的 cookie 原样写回指定分区
ipcMain.handle('apply-credential', async (event, partition, cred) => {
  if (!partition || !cred || !cred.login_url) return false;
  const blocked = cred.uin ? blocklist.isBlocked(cred.uin) : null;
  if (blocked) {
    log('[blocklist] 拒绝注入封禁账号: ' + blocked.uin);
    return false;
  }
  const ses = require('electron').session.fromPartition(partition);
  if (partitionHasLiveGuest(ses)) {
    log('[credential] 分区正在使用，跳过凭证覆盖 → ' + partition);
    return false;
  }
  // 没有真实到期时间就写成会话 cookie，不再伪造 7 天
  const expSec = cred.expires_at ? Math.round(new Date(cred.expires_at).getTime() / 1000) : 0;
  const nowSec = Math.floor(Date.now() / 1000);
  // 已过期的 cookie 不再写 expirationDate，按会话 cookie 注入：
  // 客户端不会提前丢弃，是否真正有效交给服务器判断（软过期）
  const validExpSec = expSec > nowSec ? expSec : 0;
  const expectedUin = normalizeUinValue(cred.uin);
  const list = Array.isArray(cred.cookies) ? cred.cookies : [];
  let written = 0;
  let hasSkeyOnHuoying = false;
  let hasUin = false;
  let hasPt2gguin = false;
  for (const c of list) {
    if (!c || !c.name || !c.value) continue;
    // 分区可能残留别的账号：skey/uin 只认凭证自己的值，不把旧票据写回去
    if (c.name === 'skey' && cred.skey && c.value !== cred.skey) continue;
    if (/^(uin|p_uin|ptui_loginuin|luin|pt2gguin)$/i.test(c.name)) {
      const v = normalizeUinValue(c.value);
      if (expectedUin && v && v !== expectedUin) continue;
    }
    const details = credentialCookies.cookieSetDetails(c, nowSec, expSec);
    if (!details) {
      log('[credential] 跳过非法 cookie: ' + c.name + '@' + (c.domain || '-'));
      continue;
    }
    try {
      await ses.cookies.set(details);
      written++;
      const host = (details.domain || new URL(details.url).hostname).replace(/^\./, '').toLowerCase();
      if (c.name === 'skey' && /(^|\.)huoying\.qq\.com$/i.test(host) &&
        (!cred.skey || c.value === cred.skey)) hasSkeyOnHuoying = true;
      if (c.name === 'uin' && /(^|\.)huoying\.qq\.com$/i.test(host)) {
        hasUin = !expectedUin || normalizeUinValue(c.value) === expectedUin;
      }
      if (c.name === 'pt2gguin' && /(^|\.)ptlogin2\.qq\.com$/i.test(host)) hasPt2gguin = true;
    } catch (e) { /* ignore */ }
  }

  // 兜底：无论 cookie 列表是否完整，都保证游戏域名上有 skey / uin；
  // 再补 pt2gguin（充值页走 xui.ptlogin2.qq.com，缺它会被要求重新登录）。
  const setCookie = async (domain, name, value) => {
    const details = credentialCookies.cookieSetDetails({
      domain: domain,
      name: name,
      value: value,
      path: '/',
      secure: false,
      httpOnly: false,
      expirationDate: validExpSec
    }, nowSec, validExpSec);
    if (!details) return false;
    try {
      await ses.cookies.set(details);
      written++;
      return true;
    } catch (e) {
      return false;
    }
  };
  if (cred.skey && !hasSkeyOnHuoying) {
    await setCookie('.huoying.qq.com', 'skey', cred.skey);
  }
  if (cred.uin && !hasUin) {
    await setCookie('.huoying.qq.com', 'uin', 'o0' + String(cred.uin).padStart(10, '0'));
  }
  if (cred.uin && !hasPt2gguin) {
    await setCookie('.ptlogin2.qq.com', 'pt2gguin', 'o' + String(cred.uin).padStart(10, '0'));
  }
  // 充值/支付页 SSO：游戏域名的 skey 不一定会带到 .qq.com，
  // 补一份 .qq.com 的登录标记，减少 pay.qq.com 要求重新登录
  if (cred.uin) {
    const padded = String(cred.uin).padStart(10, '0');
    const pick = (name) => {
      const c = list.find((x) => x && x.name === name && x.value);
      return c ? c.value : '';
    };
    const hasQq = (name) => list.some((x) => x && x.name === name && /(^|\.)qq\.com$/i.test(x.domain || ''));
    if (!hasQq('pt2gguin')) await setCookie('.qq.com', 'pt2gguin', pick('pt2gguin') || ('o' + padded));
    if (!hasQq('uin')) await setCookie('.qq.com', 'uin', pick('uin') || ('o0' + padded));
    if (!hasQq('p_uin')) await setCookie('.qq.com', 'p_uin', pick('p_uin') || ('o' + padded));
    if (cred.skey && !hasQq('skey')) await setCookie('.qq.com', 'skey', cred.skey);
    const pSkey = pick('p_skey');
    if (pSkey && !hasQq('p_skey')) await setCookie('.qq.com', 'p_skey', pSkey);
  }
  log('[credential] 注入 cookie: ' + written + ' 条 → ' + partition);
  return written > 0;
});

ipcMain.handle('clear-credential', (event, accountId, zoneId) => {
  const account = accounts.find((a) => String(a.id) === String(accountId));
  if (!account) return false;
  const old = account.credential || {};
  const key = String(zoneId || old.zone_id || 'default');
  // 账号已按区拆分，清除只作用于当前这一条；保留区服占位，卡片不消失
  account.credential = {
    zone_id: old.zone_id || key,
    zone_name: old.zone_name || '',
    login_url: '',
    skey: '',
    cookies: [],
    expires_at: '',
    captured_at: ''
  };
  account.lastZoneId = key;
  delete account.credentials;
  saveAccounts();
  broadcastAccountsChanged();
  log('[credential] 已清除账号凭证: ' + account.qq + ' 区服=' + key);
  return true;
});

// 重新登录：清空当前分区的站点数据（cookie / localStorage / IndexedDB / 缓存）。
// 健康系统的「未检测到最新登录状态」标记可能落在 localStorage 里，只清 cookie 清不干净，
// 用户会被迫删掉整个数据目录；这里做等价于重建该账号分区的深度重置，但不影响其它账号与配置。
ipcMain.handle('clear-login-cookies', async (event, partition) => {
  if (!partition) return false;
  try {
    const ses = require('electron').session.fromPartition(partition);
    await ses.clearStorageData();
    try { await ses.clearCache(); } catch (e) { /* 缓存清不掉不影响登录态 */ }
    log('[credential] 已清空分区站点数据（cookie/存储/缓存）→ ' + partition);
    return true;
  } catch (e) {
    log('[credential] 清空分区站点数据失败: ' + e.message, 'WARN');
    return false;
  }
});

ipcMain.on('set-account-zone', (event, accountId, zoneId) => {
  const account = accounts.find((a) => String(a.id) === String(accountId));
  if (!account) return;
  const key = String(zoneId || '');
  if (!key) return;
  // 拆分后的账号只有自己这一区，切区不再改凭证，只记录当前区
  if (account.credential && String(account.credential.zone_id || 'default') === key) {
    account.lastZoneId = key;
    saveAccounts();
    broadcastAccountsChanged();
    log('[credential] 账号 ' + account.qq + ' 当前区服: ' + key);
  }
});

// 凭证被判定失效：保留 login_url / cookie / 区服，只打标记，重新登录后抓取会自动清掉
ipcMain.handle('mark-credential-expired', (event, accountId, zoneId) => {
  const account = accounts.find((a) => String(a.id) === String(accountId));
  if (!account || !account.credential || !account.credential.login_url) return false;
  const key = String(zoneId || account.credential.zone_id || 'default');
  if (String(account.credential.zone_id || 'default') !== key) return false;
  if (account.credential.expired_at) return true;
  account.credential.expired_at = new Date().toISOString();
  saveAccounts();
  broadcastAccountsChanged();
  log('[credential] 标记失效: ' + account.qq + ' 区服=' + key);
  return true;
});

// 1.14.0 一次性重置：把旧配置改写成默认值（保留 clientId，账号/凭证在加密的 accounts.dat）
function resetSettingsIfNeeded() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (parsed.settingsResetId === SETTINGS_RESET_ID) return;
    const fresh = Object.assign({}, DEFAULT_SETTINGS, { settingsResetId: SETTINGS_RESET_ID });
    if (parsed.clientId) fresh.clientId = parsed.clientId;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(fresh, null, 2), 'utf8');
    log(SETTINGS_RESET_ID + ' 一次性重置用户设置');
  } catch (e) {
    log('重置用户设置失败: ' + e.message, 'WARN');
  }
}

function loadConfig() {
  let needSave = false;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const data = fs.readFileSync(CONFIG_FILE, 'utf8');
      config = JSON.parse(data);
      currentTheme = normalizeTheme(config.theme);
      if (THEMES[currentTheme].event && currentTheme !== availableTheme()) {
        currentTheme = regularTheme(config.regularTheme);
      }
      currentSpeedRate = normalizeSpeedChoice(config.lastSpeed);
      config.lastSpeed = currentSpeedRate;
      if (config.diskCache === undefined) config.diskCache = true;
      if (config.flashChoice === undefined) config.flashChoice = FLASH_DEFAULT_CHOICE;
      // 2.6.1 起不再内置 32 版：旧值 'bundled' 统一归一化；
      // 导入的 DLL 被删掉时回落到内置 34，避免启动时找不到插件。
      if (config.flashChoice === 'bundled') {
        config.flashChoice = (config.importedFlash && fs.existsSync(importedFlashPath(config.importedFlash)))
          ? 'imported' : FLASH_DEFAULT_CHOICE;
        needSave = true;
      }
      if (config.flashChoice === 'imported' && !fs.existsSync(importedFlashPath(config.importedFlash))) {
        config.flashChoice = FLASH_DEFAULT_CHOICE;
        needSave = true;
        log('导入的 Flash 插件不存在，已回落到内置 34.0.0.376', 'WARN');
      }

      if (config.tabDisplayMode !== 'taskbar') config.tabDisplayMode = 'sidebar';
      if (config.speedUi !== 'toolbar') config.speedUi = 'panel';
      isAudioMuted = config.muted === true;
      // 1.12.1 一次性迁移：所有用户（包括手动选过国内版 34 的）统一重置为国际版 32
      if (config.flashMigrated !== FLASH_MIGRATION_ID) {
        config.flashChoice = FLASH_DEFAULT_CHOICE;
        config.flashMigrated = FLASH_MIGRATION_ID;
        needSave = true;
        log('Flash 默认版本已迁移为国际版 32（一次性重置）');
      }
      log('配置已加载: theme=' + currentTheme + ', lastSpeed=' + currentSpeedRate + ', flash=' + config.flashChoice);
    } else {
      config.flashChoice = FLASH_DEFAULT_CHOICE;
      config.flashMigrated = FLASH_MIGRATION_ID;
      needSave = true;
      log('配置文件不存在，使用默认配置（Flash = 国际版 32）');
    }
  } catch (e) {
    log('加载配置失败: ' + e.message, 'WARN');
    // 配置损坏：回退默认值，并把 Flash 迁移标记写进去，避免每次启动都重复重置
    config = Object.assign({}, config, { flashChoice: FLASH_DEFAULT_CHOICE, flashMigrated: FLASH_MIGRATION_ID });
    needSave = true;
  }
  // 2.3.1 渲染配置迁移：老的 renderSize 语义已废弃
  if (config.renderSizeMigrated !== RENDER_MIGRATION_ID) {
    const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(config.renderSize || ''));
    if (m) config.renderWidth = normalizeRenderWidth(parseInt(m[1], 10));
    config.renderSizeMigrated = RENDER_MIGRATION_ID;
    needSave = true;
    log('渲染配置已迁移为「16:9 固定分辨率」');
  }
  // 2.3.2 默认值调整：渲染分辨率改为 1792×1008，画质默认低
  // 只迁移仍停留在旧默认值（1920 / 1600 / 高）的配置，用户手动选过的其他档位不动
  if (config.renderDefault !== '2.3.2') {
    if (config.renderWidth === 1920 || config.renderWidth === 1600) config.renderWidth = 1792;
    config.renderDefault = '2.3.2';
    needSave = true;
  }
  if (config.flashQualityDefault !== '2.3.2') {
    if (config.flashQuality === 'high') config.flashQuality = 'low';
    config.flashQualityDefault = '2.3.2';
    needSave = true;
  }
  config.renderWidth = normalizeRenderWidth(config.renderWidth);
  config.gameOpacity = normalizeGameOpacity(config.gameOpacity);
  config.audioVolume = normalizeAudioVolume(config.audioVolume);
  // 界面缩放固定跟随系统 DPI（设置项已移除，不再读取旧的手动倍率）
  config.uiScale = 0;
  config.boostPower = config.boostPower !== false;
  for (const k of ['trimBackgroundMemory', 'battlePrefetch']) {
    config[k] = config[k] !== false;
  }
  if (config.fixedTimestep !== false) {
    config.fixedTimestep = false;
    needSave = true;
  }
  if (!Array.isArray(config.patchDisabled)) config.patchDisabled = [];
  config.patchDisabled = config.patchDisabled.filter(function (id) { return typeof id === 'string' && id; });
  config.shortcuts = shortcuts.merge(config.shortcuts);
  if (!config.launcherPrefs || typeof config.launcherPrefs !== 'object' || Array.isArray(config.launcherPrefs)) {
    config.launcherPrefs = {};
  }
  delete config.renderMode;
  delete config.renderRatio;
  delete config.renderSize;
  delete config.fitLargeScreen;
  delete config.renderAutoPick;

  // 固定策略：游戏优先常开
  config.highPriority = true;
  config.uiScale = normalizeUiScale(config.uiScale);
  if (needSave) saveConfig();
}

function writeConfigAtomic(text) {
  const tmp = CONFIG_FILE + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      const fd = fs.openSync(tmp, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (e) { /* fsync 失败不影响内容 */ }
    fs.renameSync(tmp, CONFIG_FILE);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    // 回退：直接写，保证设置保存不被原子写失败阻断
    fs.writeFileSync(CONFIG_FILE, text, 'utf8');
    return false;
  }
}

function saveConfig() {
  try {
    config.theme = currentTheme;
    config.lastSpeed = currentSpeedRate;
    const text = JSON.stringify(config, null, 2);
    const atomic = writeConfigAtomic(text);
    log('配置已保存: theme=' + currentTheme + ', lastSpeed=' + currentSpeedRate + (atomic ? '' : '（原子写回退）'));
  } catch (e) {
    log('保存配置失败: ' + e.message, 'WARN');
  }
}

function applySwfPatchConfig() {
  try {
    // 产品策略：普通与抓包模式均使用官方 SWF，旧配置/残留清单不能恢复替换
    assetCache.setPatchEnabled({
      entry: false,
      core: false,
      battle: false
    });
    assetCache.setPatchDisabled(config.patchDisabled);
  } catch (e) { /* ignore */ }
}

// ========== 异常退出标记 ==========
// 正常退出会删除；如果下次启动还能读到，说明上次主进程没有走完 before-quit：
// 可能是 GPU/Flash 导致的白屏后退出、OOM、驱动重置或用户强杀。
function writeRunState() {
  try {
    fs.writeFileSync(RUN_STATE_FILE, JSON.stringify({
      startedAt: new Date().toISOString(),
      version: CURRENT_VERSION,
      forceGpu: config.forceGpu !== false,
      softwareRender: config.softwareRender === true,
      speed: Number(currentSpeedRate) || 1
    }, null, 2), 'utf8');
  } catch (e) {
    log('写入运行状态失败: ' + e.message, 'WARN');
  }
}

function readRunState() {
  try {
    if (!fs.existsSync(RUN_STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(RUN_STATE_FILE, 'utf8'));
  } catch (e) {
    clearRunState();
    return null;
  }
}

function clearRunState() {
  try { if (fs.existsSync(RUN_STATE_FILE)) fs.unlinkSync(RUN_STATE_FILE); } catch (e) { /* ignore */ }
}

function formatLocalTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso || '');
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// 开过游戏后打标：只有进过游戏，才把残留的 run-state 视作异常退出
function markRunStateGame() {
  try {
    const prev = readRunState();
    if (!prev) return;
    prev.gameOpened = true;
    prev.gameOpenedAt = new Date().toISOString();
    fs.writeFileSync(RUN_STATE_FILE, JSON.stringify(prev, null, 2), 'utf8');
  } catch (e) { /* ignore */ }
}

// 说明（2.4.2 起）：这里不再根据残留标记自动关闭「强制启用 GPU」或重置变速。
// 安装新版本、关机/重启、任务管理器结束进程等都会留下 run-state，
// 旧逻辑会误判为白屏/闪退并弹窗，还会把 GPU 加速关掉；这些场景用户无法区分，也不该被打扰。
// 现在只清理标记，真正的显卡进程崩溃由 child-process-gone 单独处理。
function checkAbnormalExit() {
  const prev = readRunState();
  if (!prev) return null;
  clearRunState();
  log('[run-state] 已清理上次运行标记（不弹窗、不修改设置）', 'INFO');
  return null;
}


// ========== 卡死治理 / 诊断 ==========

// 逐进程性能快照（调试控制台 / 卡死日志共用）
function collectPerf() {
  try {
    const metrics = app.getAppMetrics();
    let rss = 0;
    const types = {};
    const per = [];
    for (const m of metrics) {
      const mb = Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024);
      rss += mb;
      const t = String(m.type || '?');
      types[t] = (types[t] || 0) + 1;
      const cpu = (m.cpu && typeof m.cpu.percentCPUUsage === 'number')
        ? Math.round(m.cpu.percentCPUUsage * 10) / 10 : 0;
      per.push(t + '#' + m.pid + ' ' + mb + 'MB cpu=' + cpu + '%');
    }
    return { count: metrics.length, rss: rss, types: types, per: per };
  } catch (e) {
    return { count: 0, rss: 0, types: {}, per: [], error: e.message };
  }
}

function perfSummary() {
  const p = collectPerf();
  const render = SOFTWARE_RENDER ? 'software' : (EARLY_CONFIG.forceGpu !== false ? 'gpu-forced' : 'gpu-auto');
  const osTotal = Math.round(os.totalmem() / 1024 / 1024);
  const osFree = Math.round(os.freemem() / 1024 / 1024);
  let gpu = '';
  try {
    const gs = app.getGPUFeatureStatus();
    gpu = ' gpu=' + String(gs.gpu_compositing || '?') + '/' +
      String(gs['2d_canvas'] || '?') + '/' + String(gs.rasterization || '?');
  } catch (e) { /* ignore */ }
  return 'procs=' + p.count + ' rss=' + p.rss + 'MB ' + JSON.stringify(p.types) +
    ' render=' + render +
    ' speed=' + currentSpeedRate + 'x' +
    ' osmem=' + osFree + '/' + osTotal + 'MB' + gpu +
    ' uptime=' + Math.round(process.uptime()) + 's' +
    ' flash=' + (FLASH_VERSION || '?') +
    ' gameWindows=' + gameWindows.length +
    ' launcher=' + ((launcherWindow && !launcherWindow.isDestroyed()) ? 1 : 0) +
    (p.error ? ' metricsError=' + p.error : '');
}

// 卡死/恢复/崩溃事件：写入调试控制台（由控制台决定是否落盘）；
// level 有值时同时写 launcher.log。
function logPerfEvent(tag, detail, level) {
  try { debugCenter.write('perf', level || 'INFO', '[' + tag + '] ' + detail); } catch (e) { /* ignore */ }
  if (level) log('[' + tag + '] ' + detail, level);
}

let freezePromptOpen = false;   // 同一时间只弹一个「无响应」框
let freezePromptMuted = false;  // 用户选了「本次不再提示」
let gpuRecoveryPromptOpen = false;
let lastMemoryWarnAt = 0;
let memoryWarnedThisSession = false;

// 无响应看门狗：渲染层卡住时主进程仍然可用，可以弹框并提供重载
function attachFreezeWatch(wc, label) {
  if (!wc || wc.isDestroyed()) return;
  let hangStart = 0;

  wc.on('unresponsive', () => {
    hangStart = Date.now();
    const snap = perfSummary();
    const p = collectPerf();
    logPerfEvent('HANG', label + ' unresponsive speed=' + currentSpeedRate + 'x capture=' + CAPTURE_MODE +
      ' ' + snap + ' [' + p.per.join(' | ') + ']');

    if (freezePromptOpen || freezePromptMuted) return;
    freezePromptOpen = true;
    dialog.showMessageBox({
      type: 'warning',
      title: '游戏窗口无响应',
      message: '游戏窗口暂时没有响应。',
      detail: '可能只是正在加载战斗资源，也可能已经卡死。\n选择「重新加载页面」会重进游戏（通常不会丢进度）。',
      buttons: ['继续等待', '重新加载页面', '本次不再提示'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }).then((r) => {
      freezePromptOpen = false;
      if (r.response === 1) {
        try { wc.reload(); } catch (e) { /* ignore */ }
      } else if (r.response === 2) {
        freezePromptMuted = true;
      }
    }).catch(() => { freezePromptOpen = false; });
  });

  wc.on('responsive', () => {
    const secs = hangStart ? Math.round((Date.now() - hangStart) / 1000) : 0;
    hangStart = 0;
    logPerfEvent('RECOVER', label + ' responsive after ' + secs + 's');
  });
}

// 渲染进程崩溃：记录原因，crashed/oom 自动恢复一次
function attachCrashRecovery(wc, label) {
  if (!wc || wc.isDestroyed()) return;
  let lastReload = 0;

  wc.on('render-process-gone', (event, details) => {
    const reason = (details && details.reason) || 'unknown';
    const exitCode = details && details.exitCode;
    let url = '';
    try { url = wc.getURL() || ''; } catch (e) { /* ignore */ }
    logPerfEvent('CRASH', label + ' renderer gone reason=' + reason + ' exitCode=' + exitCode +
      ' url=' + url + ' speed=' + currentSpeedRate + 'x ' + perfSummary(), 'ERROR');
    resetSpeedAfterCrash('renderer-gone');

    if (reason !== 'crashed' && reason !== 'oom') return;
    const now = Date.now();
    if (now - lastReload < 60000) {
      dialog.showMessageBox({
        type: 'error',
        title: '游戏页面反复崩溃',
        message: '游戏页面连续崩溃，已停止自动恢复。',
        detail: '请关闭其他多开窗口 / 标签页后重试；若仍崩溃，建议用兼容模式重启。',
        buttons: ['知道了', '重启到兼容模式'],
        defaultId: 1,
        cancelId: 0,
        noLink: true
      }).then((r) => {
        if (r.response === 1) restartToSafeMode('renderer-crash');
      }).catch(() => {});
      return;
    }
    lastReload = now;
    logPerfEvent('CRASH', label + ' 自动重新加载', 'WARN');
    try { wc.reload(); } catch (e) { /* ignore */ }
  });
}

function attachWindowWatch(wc, label) {
  attachFreezeWatch(wc, label);
  attachCrashRecovery(wc, label);
}

// ---------- 游戏窗口快捷键 ----------
// 返回动作名（未命中返回空字符串）。在 before-input-event 里拦截，
// 所以焦点在游戏画面（Flash）里时也能生效。
// Esc 固定兜底；其余动作查 config.shortcuts（默认值见 src/core/shortcuts.js，刷新默认 F5 也可改）。
function matchShortcut(input) {
  if (!input || input.type !== 'keyDown') return '';
  const key = String(input.key || '');

  if (key === 'Escape') return 'escape';
  // F11 由 web-contents-created 里的全局监听统一处理，这里不要再返回，否则会切两次

  const action = shortcuts.match(input, config.shortcuts);
  if (action) return action;

  // 纯网页启动器：Alt+←/→ 后退/前进；火影页对未知动作不处理
  if (input.alt && !input.control && key === 'ArrowLeft') return 'back';
  if (input.alt && !input.control && key === 'ArrowRight') return 'forward';

  // Alt+1..9 切标签固定保留，不进入自定义列表
  if (input.alt && !input.control && /^[1-9]$/.test(key)) return 'switch-tab:' + key;

  // 保留旧习惯：Ctrl+R 刷新
  if (input.control && !input.alt && String(input.key || '').toLowerCase() === 'r') return 'refresh';
  return '';
}

// 挂到宿主页 + 每个 webview 客进程：哪个有焦点，快捷键就从哪里触发
const escapeInjectedUntil = new Map();

function attachShortcuts(wc, win) {
  if (!wc || wc.isDestroyed()) return;
  wc.on('before-input-event', (event, input) => {
    // Ctrl+方向键：←→ 调透明度，↑↓ 调变速（游戏内也生效）
    if (input && input.type === 'keyDown' && input.control && !input.alt && !input.shift) {
      const key = String(input.key || '');
      if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
        if (!win || win.isDestroyed()) return;
        if (!gameWindows.some((g) => g && g.win === win)) return;
        try { event.preventDefault(); } catch (e) { /* ignore */ }
        if (key === 'ArrowLeft' || key === 'ArrowRight') {
          const cur = Math.round(normalizeGameOpacity(config.gameOpacity) * 100);
          applyGameOpacity(cur + (key === 'ArrowRight' ? 5 : -5));
        } else {
          stepSpeed(key === 'ArrowUp' ? 1 : -1);
        }
        return;
      }
    }
    const action = matchShortcut(input);
    if (!action) return;
    // 主动注入给游戏页的 Esc 不再拦截，否则会无限转发
    if (action === 'escape' && (escapeInjectedUntil.get(wc.id) || 0) > Date.now()) return;
    try { event.preventDefault(); } catch (e) { /* ignore */ }
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('shortcut', action); } catch (e) { /* ignore */ }
  });
}

// 启动器侧边栏/弹窗都关闭时，把 Esc 真正送进当前游戏页（Flash），让游戏关掉内部窗口
ipcMain.on('send-escape-to-guest', (event, wcId) => {
  const wc = webContents.fromId(wcId);
  if (!wc || wc.isDestroyed()) return;
  const targetId = wc.id;
  escapeInjectedUntil.set(targetId, Date.now() + 200);
  try { wc.focus(); } catch (e) { /* ignore */ }
  try {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  } catch (e) { /* ignore */ }
  setTimeout(() => {
    if ((escapeInjectedUntil.get(targetId) || 0) <= Date.now()) escapeInjectedUntil.delete(targetId);
  }, 500);
});

// ========== 在线人数 ==========

// 本机当前打开的标签页数（火影 / 4399 分开）
function getOnlineCounts() {
  let fire = 0, mini = 0;
  for (const gw of gameWindows) {
    if (!gw || !gw.win || gw.win.isDestroyed()) continue;
    const n = gw.tabs || 0;
    if (gw.plain) mini += n; else fire += n;
  }
  return { fire, mini };
}

// 客户端标识：纯随机串，仅用于服务端去重，不含任何个人信息
function ensureClientId() {
  if (config.clientId) return config.clientId;
  try {
    config.clientId = require('crypto').randomBytes(12).toString('hex');
  } catch (e) {
    config.clientId = 'c' + Date.now().toString(36);
  }
  saveConfig();
  return config.clientId;
}

// GPU 进程崩溃/被 OOM 杀掉，最常见的表现就是「游戏窗口突然卡死」。
// 这里自动把「强制启用 GPU」关掉，下次启动不再无视驱动黑名单，避免反复踩坑。
app.on('child-process-gone', (event, details) => {
  const type = (details && details.type) || 'unknown';
  const reason = (details && details.reason) || 'unknown';
  const exitCode = details && details.exitCode;
  const isGpu = String(type).toUpperCase() === 'GPU';
  // reason=killed 通常是我们主动清理 Flash 插件，不应打成崩溃吓人
  const tag = reason === 'killed' ? 'EXIT' : 'CRASH';

  logPerfEvent(tag, type + ' 进程退出 reason=' + reason + ' exitCode=' + exitCode +
    ' speed=' + currentSpeedRate + 'x ' + perfSummary(),
    isGpu && reason !== 'killed' ? 'ERROR' : undefined);

  if (!isGpu) return;
  if (isQuitting || shutdownInProgress) return;
  if (reason === 'crashed' || reason === 'oom') {
    try {
      config.forceGpu = false;
      config.gpuCrashAt = new Date().toISOString();
      config.gpuCrashReason = 'gpu-process-gone';
      saveConfig();
      log('[crash] 已自动关闭「强制启用 GPU」，下次启动生效', 'ERROR');
    } catch (e) {
      log('[crash] 写入 GPU 降级配置失败: ' + e.message, 'WARN');
    }
    resetSpeedAfterCrash('gpu-crash');
    if (!gpuRecoveryPromptOpen) {
      gpuRecoveryPromptOpen = true;
      dialog.showMessageBox({
        type: 'warning',
        title: '显卡进程崩溃',
        message: '显卡进程已崩溃，游戏可能白屏。',
        detail: '已自动关闭「强制启用 GPU」，并先把变速降回 1x。\n可以稍后重启，或立即用兼容模式（软件渲染）重启。',
        buttons: ['稍后重启', '立即重启到兼容模式'],
        defaultId: 1,
        cancelId: 0,
        noLink: true
      }).then((r) => {
        gpuRecoveryPromptOpen = false;
        if (r.response === 1) restartToSafeMode('gpu-crash');
      }).catch(() => { gpuRecoveryPromptOpen = false; });
    }
  }
});



// 下发给游戏窗口 / 4399 窗口的主题颜色（单一来源，两处不再各自维护主题表）
function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return 'rgba(0,0,0,' + alpha + ')';
  const n = parseInt(m[1], 16);
  return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
}

// 与白色混合，ratio 越大越浅：用于降低主题色饱和度，避免按钮过于浓重
function mixWhite(hex, ratio) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = Math.round(((n >> 16) & 255) * (1 - ratio) + 255 * ratio);
  const g = Math.round(((n >> 8) & 255) * (1 - ratio) + 255 * ratio);
  const b = Math.round((n & 255) * (1 - ratio) + 255 * ratio);
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

// 判断颜色是否为浅色（用于决定菜单/控件用深色还是浅色方案）
function isLightHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150;
}

function changeTheme(theme) {
  currentTheme = theme;
  saveConfig();
  log('主题已切换为: ' + theme);
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    launcherWindow.webContents.send('theme-changed', theme, availableTheme());
    try { launcherWindow.webContents.invalidate(); } catch (e) {}
  }
  const themeColors = getThemeColors();
  gameWindows.forEach(gw => {
    if (gw && gw.win && !gw.win.isDestroyed()) gw.win.webContents.send('theme-update', themeColors);
  });
  const uiTheme = getUiTheme();
  if (aoyiManagerWindow && !aoyiManagerWindow.isDestroyed()) {
    try { aoyiManagerWindow.webContents.send('aoyi-theme', uiTheme); } catch (e) {}
  }
  try { debugCenter.refreshTheme(uiTheme); } catch (e) {}
}
function getThemeColors() {
  const t = THEMES[currentTheme] || THEMES.mint;
  return {
    newyear: currentTheme === 'newyear',
    spring: currentTheme === 'spring',
    bg1: t.toolbarBg1,
    bg2: t.toolbarBg2,
    border: t.toolbarBorder,
    text: t.text,
    sub: t.sub,
    btnBg: t.toolbarBtn,
    btnHover: t.hover,
    btnBorder: t.toolbarBtnBorder,
    separator: t.toolbarSep,
    accent: t.accent,
    accent2: t.accent2,
    accentText: t.accentText,
    accentSoft: hexToRgba(t.accent, 0.10),
    accentSoft2: hexToRgba(t.accent, 0.18),
    accentGrad: 'linear-gradient(135deg,' + mixWhite(t.accent, 0.10) + ',' + mixWhite(t.accent2, 0.06) + ')',
    shadowColor: hexToRgba(t.accent, 0.16),
    panelBg: t.panel,
    // 下拉菜单等需要实色背景，避免暗色主题下白底白字
    menuBg: isLightHex(t.text) ? mixWhite(t.winBg, 0.06) : '#ffffff',
    menuText: t.text,
    isDark: isLightHex(t.text),
    hover: t.hover,
    gradient: t.bg
  };
}

function getUiTheme() {
  const T = THEMES[currentTheme] || THEMES.mint;
  return {
    name: T.name,
    bg: T.bg,
    winBg: T.winBg,
    panel: T.panel,
    border: T.panelBorder,
    text: T.text,
    sub: T.sub,
    accent: T.accent,
    accent2: T.accent2,
    accentText: T.accentText,
    hover: T.hover,
    shadow: T.shadow
  };
}

// ========== 界面缩放（启动器/账号窗口，不影响游戏渲染） ==========
// 0 = 自动（跟随系统 DPI / 屏宽）；其余为固定倍率。高分屏上选 100% 可完全避开系统放大。
const UI_SCALE_STEPS = [1, 1.25, 1.5, 1.75, 2];
const UI_SCALE_OPTIONS = [0, 1, 1.25, 1.5, 1.75, 2];
let systemDpiCache = 0;

function normalizeUiScale(v) {
  const n = Number(v);
  if (!isFinite(n)) return 0;
  if (n === 0) return 0;
  return UI_SCALE_OPTIONS.indexOf(n) >= 0 ? n : 0;
}

function readSystemDpi() {
  if (systemDpiCache) return systemDpiCache;
  systemDpiCache = 96;
  if (process.platform !== 'win32') return systemDpiCache;
  try {
    const r = spawnSync('reg', ['query', 'HKCU\\Control Panel\\Desktop\\WindowMetrics', '/v', 'AppliedDPI'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const m = /AppliedDPI\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.stdout || '');
    if (m) systemDpiCache = parseInt(m[1], 16) || 96;
  } catch (e) { /* ignore */ }
  return systemDpiCache;
}


function getUiScale() {
  const fixed = normalizeUiScale(config.uiScale);
  if (fixed >= 1) return fixed;
  const d = screen.getPrimaryDisplay();
  const width = (d.size && d.size.width) || (d.bounds && d.bounds.width) || 1920;
  const raw = Math.max(1, readSystemDpi() / 96, width / 1920);
  return UI_SCALE_STEPS.find((s) => s >= raw - 0.01) || 2;
}

function applyUiScaleToWindow(win, baseW, baseH) {
  if (!win || win.isDestroyed()) return;
  const scale = getUiScale();
  let effective = scale;
  try {
    const d = screen.getDisplayMatching(win.getBounds());
    const maxH = Math.max(1, d.workAreaSize.height - 40);
    const maxW = Math.max(1, d.workAreaSize.width - 40);
    effective = Math.min(scale, maxH / baseH, maxW / baseW);
    effective = Math.max(win === launcherWindow ? 0.25 : 1, Math.floor(effective * 20) / 20);
  } catch (e) {
    effective = scale;
  }
  win.__uiEffectiveScale = effective;
  try { win.webContents.setZoomFactor(effective); } catch (e) { /* ignore */ }
  // 导航完成后 zoomFactor 可能被重置，窗口加载完再补一次
  if (!win.__uiZoomBound) {
    win.__uiZoomBound = true;
    try {
      win.webContents.on('did-finish-load', () => {
        if (!win.isDestroyed()) {
          try { win.webContents.setZoomFactor(win.__uiEffectiveScale || getUiScale()); } catch (e) { /* ignore */ }
        }
      });
    } catch (e) { /* ignore */ }
  }
  try { win.setContentSize(Math.round(baseW * effective), Math.round(baseH * effective)); } catch (e) { /* ignore */ }
  // 放大后如果窗口跑出工作区，往回收一点
  try {
    const b = win.getBounds();
    const d = screen.getDisplayMatching(b);
    const wa = d.workArea;
    const nx = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - b.width);
    const ny = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - b.height);
    if (nx !== b.x || ny !== b.y) win.setPosition(nx, ny);
  } catch (e) { /* ignore */ }
}


function getResourcePath(...segments) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, ...segments);
  }
  return path.join(__dirname, 'resources', ...segments);
}

// ---------- 奥义视频外置 ----------
function aoyiLog(message, level) {
  const lv = level || 'INFO';
  try { debugCenter.write('main', lv, message); } catch (e) { /* ignore */ }
  try {
    fs.appendFileSync(LOG_FILE, '[' + new Date().toISOString() + '] [AOYI] ' + message + '\n', 'utf8');
  } catch (e) { /* ignore */ }
}

function initAoyiStore() {
  let mapping = { hyolToAsset: {}, assets: [] };
  try {
    mapping = require('./src/core/aoyi-mapping.json');
  } catch (e) {
    aoyiLog('内置映射读取失败: ' + e.message, 'WARN');
  }
  aoyiStore.init({ rootDir: AOYI_ROOT, mapping: mapping, log: aoyiLog });
  aoyiLog('外部视频库: ' + AOYI_VIDEO_DIR);
}

function openAoyiManagerWindow() {
  if (aoyiManagerWindow && !aoyiManagerWindow.isDestroyed()) {
    try {
      aoyiManagerWindow.webContents.send('aoyi-theme', getUiTheme());
      aoyiManagerWindow.show();
      aoyiManagerWindow.focus();
    } catch (e) { /* ignore */ }
    return;
  }

  const parent = launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : undefined;
  const theme = getUiTheme();
  aoyiManagerWindow = new BrowserWindow({
    width: 560,
    height: 440,
    resizable: false,
    frame: false,
    minimizable: true,
    maximizable: false,
    show: false,
    title: '隐藏设置',
    autoHideMenuBar: true,
    parent: parent,
    backgroundColor: theme.winBg,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      enableRemoteModule: true
    }
  });
  try { aoyiManagerWindow.setMenu(null); } catch (e) { /* ignore */ }
  aoyiManagerWindow.loadFile(path.join(__dirname, 'src', 'ui', 'aoyi-manager.html'));
  aoyiManagerWindow.webContents.on('did-finish-load', function () {
    try { aoyiManagerWindow.webContents.send('aoyi-theme', getUiTheme()); } catch (e) { /* ignore */ }
  });
  aoyiManagerWindow.once('ready-to-show', function () {
    try { aoyiManagerWindow.show(); aoyiManagerWindow.focus(); } catch (e) { /* ignore */ }
  });
  aoyiManagerWindow.on('closed', function () { aoyiManagerWindow = null; });
  aoyiLog('已打开隐藏设置');
}

ipcMain.on('aoyi-window-minimize', function () {
  if (aoyiManagerWindow && !aoyiManagerWindow.isDestroyed()) aoyiManagerWindow.minimize();
});

ipcMain.on('aoyi-window-close', function () {
  if (aoyiManagerWindow && !aoyiManagerWindow.isDestroyed()) aoyiManagerWindow.close();
});

function getFlashPath() {
  const arch = process.arch === 'x64' ? '64' : '32';
  const sysDir = process.arch === 'x64' ? 'System32' : 'SysWOW64';

  // 读取 Flash 选择。此函数在 config 加载前执行，故直接读文件。
  // 2.6.1 起安装包只内置 34.0.0.376；flashChoice = 'imported' 表示用用户在隐藏设置里导入的 DLL。
  let flashChoice = FLASH_DEFAULT_CHOICE;
  let importedInfo = null;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      flashChoice = (cfg.flashMigrated === FLASH_MIGRATION_ID)
        ? (cfg.flashChoice || FLASH_DEFAULT_CHOICE)
        : FLASH_DEFAULT_CHOICE;
      importedInfo = cfg.importedFlash || null;
    }
  } catch (e) {}

  const bundled34 = getResourcePath('flash', `pepflashplayer${arch}_34_0_0_376.dll`);
  const system32 = `C:\\Windows\\${sysDir}\\Macromed\\Flash\\pepflashplayer${arch}_32_0_0_344.dll`;
  const system34 = `C:\\Windows\\${sysDir}\\Macromed\\Flash\\pepflashplayer${arch}_34_0_0_376.dll`;
  const generic = getResourcePath('flash', 'pepflashplayer.dll');
  const devFlash = path.join(__dirname, 'flash', 'pepflashplayer.dll');
  const imported = arch === '64' ? importedFlashPath(importedInfo) : '';

  let paths;
  if (flashChoice === 'imported' || flashChoice === 'bundled') {
    // 导入的国际版 / 老配置的「内置国际版 32」：优先用户导入的 DLL，其次系统 32，最后内置 34

    paths = [imported, system32, bundled34, generic, devFlash];
  } else {
    // 默认：内置 34（已打包，别人电脑也能用），其次系统 34
    paths = [bundled34, system34, generic, devFlash];
  }

  for (const p of paths) {
    if (p && fs.existsSync(p)) {
      log('找到Flash插件: ' + p);
      return p;
    }
  }
  return null;
}


function flushLogBuffer() {
  if (logBuffer.length === 0) return;
  
  const content = logBuffer.join('');
  logBuffer = [];
  
  fs.stat(LOG_FILE, (err, stats) => {
    if (!err && stats.size > MAX_LOG_FILE_SIZE) {
      fs.writeFile(LOG_FILE, content, (writeErr) => {
        if (writeErr) console.error('Failed to write log:', writeErr);
      });
    } else {
      fs.writeFile(LOG_FILE, content, { flag: 'a' }, (writeErr) => {
        if (writeErr) console.error('Failed to write log:', writeErr);
      });
    }
  });
}

function log(message, level = 'INFO') {
  try { debugCenter.write('main', level, message); } catch (e) { /* ignore */ }
  if (level !== 'ERROR' && level !== 'WARN') return;

  const timestamp = new Date().toISOString();
  const logEntry = `[${timestamp}] [${level}] ${message}\n`;

  logBuffer.push(logEntry);

  if (logBuffer.length >= MAX_LOG_BUFFER) {
    flushLogBuffer();
  }
}

// 主进程异常不能“无声消失”：写入调试控制台和 launcher.log，保留现场。
process.on('uncaughtException', (err) => {
  const msg = 'uncaughtException: ' + ((err && err.stack) || err);
  try { debugCenter.write('app', 'ERROR', msg); } catch (e) { /* ignore */ }
  try { log(msg, 'ERROR'); } catch (e) { /* ignore */ }
});

process.on('unhandledRejection', (reason) => {
  const msg = 'unhandledRejection: ' + ((reason && reason.stack) || reason);
  try { debugCenter.write('app', 'ERROR', msg); } catch (e) { /* ignore */ }
  try { log(msg, 'ERROR'); } catch (e) { /* ignore */ }
});


// ========== 自动清理功能 ==========

const CLEANUP_CONFIG = {
  // 日志文件最大大小（5MB）
  maxLogSize: 1024 * 1024 * 5,
  // 日志保留天数
  logRetainDays: 7,
  // 辅助日志（quality.log / goal-export.log / 各类 export-error.log）单文件上限
  auxLogMaxSize: 1024 * 1024
};


/**
 * 安全的删除文件
 */

function safeRemoveFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (e) {}
}

/**
 * 检查文件/目录是否过期
 */
function isExpired(filePath, retainDays) {
  try {
    const stat = fs.statSync(filePath);
    const now = Date.now();
    const age = now - stat.mtimeMs;
    return age > retainDays * 24 * 60 * 60 * 1000;
  } catch (e) {
    return false;
  }
}

// ---------- 抓包缓存（captures/） ----------
const CAPTURE_FILE_RE = /^(netlog|http)-.*\.(json|jsonl)$/;

// 列出抓包目录里的 netlog / jsonl，按修改时间倒序（新 → 旧）
function listCaptureFiles() {
  const dir = path.join(app.getPath('userData'), 'captures');
  const out = [];
  try {
    if (!fs.existsSync(dir)) return out;
    for (const name of fs.readdirSync(dir)) {
      if (!CAPTURE_FILE_RE.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) out.push({ path: full, name, size: st.size, mtime: st.mtimeMs });
      } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function captureStorageInfo() {
  const files = listCaptureFiles();
  return { files: files.length, bytes: files.reduce((s, f) => s + f.size, 0) };
}

function cleanupCaptures() { return { removed: 0, freed: 0 }; }

// 辅助日志（画质诊断 / 各类导出错误）：只按体积截断，不删文件，便于现场排查又不撑爆磁盘
function cleanupAuxLogs() {
  const names = [
    'quality.log', 'goal-export.log', 'goal-export-error.log',
    'export-error.log', 'capture-dump-error.log', 'quiz-export-error.log',
    'miao-export-error.log', 'shop-export-error.log', 'caiqi-export-error.log',
    'battlefield-export-error.log', 'carnival-export-error.log', 'carnival-lucky-export-error.log', 'muye-shopping-export-error.log'
  ];
  let trimmed = 0;
  for (const name of names) {
    const file = path.join(app.getPath('userData'), name);
    try {
      if (!fs.existsSync(file)) continue;
      if (fs.statSync(file).size <= CLEANUP_CONFIG.auxLogMaxSize) continue;
      fs.truncateSync(file, 0);
      trimmed++;
    } catch (e) { /* 被占用就下次再说 */ }
  }
  if (trimmed) log('辅助日志超过 1MB，已清空: ' + trimmed + ' 个', 'WARN');
}


/**
 * 清理日志文件 - 限制大小并轮转
 */
function cleanupLogFile() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;

    const stats = fs.statSync(LOG_FILE);
    if (stats.size > CLEANUP_CONFIG.maxLogSize) {
      // 超过限制，备份旧日志并创建新日志
      const backupPath = LOG_FILE + '.old';
      safeRemoveFile(backupPath);
      fs.renameSync(LOG_FILE, backupPath);
      log('日志文件超过限制已轮转', 'INFO');
    }

    // 删除超过保留期的旧日志备份
    const oldLogPath = LOG_FILE + '.old';
    if (fs.existsSync(oldLogPath) && isExpired(oldLogPath, CLEANUP_CONFIG.logRetainDays)) {
      safeRemoveFile(oldLogPath);
      log('删除过期日志备份', 'INFO');
    }
  } catch (e) {
    console.error('清理日志失败:', e);
  }
}

// 已保存账号的 QQ 集合（用于保护对应分区，避免清理把登录态删掉）
function savedAccountQqSet() {

  const set = new Set();
  (Array.isArray(accounts) ? accounts : []).forEach((a) => {
    const qq = String((a && a.qq) || '').replace(/\D/g, '');
    if (/^\d{5,12}$/.test(qq)) set.add(qq);
  });
  return set;
}

function getAccountProtection() {
  return { trusted: accountsTrusted && Array.isArray(accounts), savedQqs: Array.from(savedAccountQqSet()) };
}

/**
 * 清理更新下载的临时文件
 * 只处理 pending 目录内过期的安装包，不碰 userData 根目录
 */
function cleanupUpdateTempFiles() {


  const pendingUpdateDir = path.join(app.getPath('userData'), 'pending');
  if (!fs.existsSync(pendingUpdateDir)) return;

  let removed = 0;
  try {
    for (const entry of fs.readdirSync(pendingUpdateDir)) {
      if (!/\.(exe|zip|7z)$/i.test(entry)) continue;
      const filePath = path.join(pendingUpdateDir, entry);
      try {
        if (!fs.statSync(filePath).isFile()) continue;
        if (!isExpired(filePath, 7)) continue;
        fs.unlinkSync(filePath);
        removed++;
      } catch (e) { /* 被占用等情况，跳过 */ }
    }
  } catch (e) { /* ignore */ }

  if (removed > 0) log('清理更新临时文件: ' + removed + ' 个', 'INFO');
}

/**
 * 清理 Local Storage 中过期的游戏数据（保留 config）
 */
/**
 * 主清理函数 - 应用启动时调用
 */
function performStartupCleanup() {
  log('开始启动清理...', 'INFO');

  // 只做**绝不会影响登录态 / 游戏设置**的清理：
  //   · 日志滚动与过期删除
  //   · 更新临时文件（pending 里的旧安装包）
  // 抓包 / 资源缓存 / 配置表缓存由 maintenance.trim 按体积上限淘汰。
  // 明确不做：Partitions（登录凭证）、Cookies、Local Storage（游戏设置）、Cache/GPUCache/Code Cache
  //           —— 前者是用户数据，后者删了只会让游戏重新编译/下载，更慢。
  const steps = [
    cleanupLogFile,
    cleanupAuxLogs,
    cleanupUpdateTempFiles
  ];
  let i = 0;
  const next = () => {
    if (i >= steps.length) {
      log('启动清理完成', 'INFO');
      return;
    }
    try { steps[i++](); } catch (e) {}
    setTimeout(next, 50);
  };
  next();
}

/**
 * 退出时清理 - 清理临时数据
 */
function performExitCleanup() {
  try {
    // 不再在退出时清 HTTP 缓存：清掉只会让下次进游戏重新下载静态资源（用户反馈「缓存太少」）。
    // 缓存体积由 maintenance.trim 按上限淘汰，不需要每次退出都清空。
    flushLogBuffer();
  } catch (e) {}
}

// ========== 自动清理结束 ==========

function detectWindowsVersion() {
  try {
    const release = os.release();
    const version = os.version();
    log(`系统信息: release=${release}, version=${version}`);
    return release;
  } catch (e) {
    log(`检测系统版本失败: ${e.message}`, 'WARN');
    return 'unknown';
  }
}

function initSpeedControl() {
  speedctlPath = getResourcePath('native', 'speedctl.exe');
  speedhookPath = getResourcePath('native', 'speedhook.dll');
  
  log(`变速组件路径: speedctl=${speedctlPath}, speedhook=${speedhookPath}`);
  log(`检查组件是否存在: speedctl=${fs.existsSync(speedctlPath)}, speedhook=${fs.existsSync(speedhookPath)}`);
  
  if (fs.existsSync(speedctlPath) && fs.existsSync(speedhookPath)) {
    log('原生变速组件已就绪');
  } else {
    log('原生变速组件未找到！', 'ERROR');
    log('加速功能将不可用，请确保 speedctl.exe 和 speedhook.dll 存在于 resources/native/ 目录中');
  }
}

function injectSpeedHook(pid) {
  if (injectedPids.has(pid)) return;
  
  if (!fs.existsSync(speedctlPath) || !fs.existsSync(speedhookPath)) {
    log('原生变速组件未找到，跳过DLL注入', 'WARN');
    return;
  }

  injectedPids.add(pid);
  log(`尝试注入DLL到 PID ${pid}`);
  
  const args = ['inject', String(pid), speedhookPath];
  
  const child = spawn(speedctlPath, args, {
    windowsHide: true,
    env: {
      ...process.env,
      PATH: process.env.PATH + ';' + path.dirname(speedctlPath)
    }
  });
  
  let stdoutData = '';
  let stderrData = '';
  
  child.stdout.on('data', (data) => {
    stdoutData += data.toString();
  });
  
  child.stderr.on('data', (data) => {
    stderrData += data.toString();
  });
  
  child.on('error', (err) => {
    log(`DLL注入进程启动失败 PID ${pid}: ${err.message}`, 'ERROR');
    injectedPids.delete(pid);
  });
  
  child.on('close', (code) => {
    if (code === 0) {
      log(`DLL注入成功 PID ${pid}${stdoutData.trim() ? ' - ' + stdoutData.trim() : ''}`);
      if (currentSpeedRate !== 1) {
        updateNativeRate(currentSpeedRate);
      }
    } else {
      log(`DLL注入失败 PID ${pid}, 退出码=${code}, stderr=${stderrData.trim()}`, 'WARN');
      injectedPids.delete(pid);
    }
  });
}

function updateNativeRate(rate) {
  if (!fs.existsSync(speedctlPath)) {
    log('speedctl.exe不存在，无法更新原生变速率', 'WARN');
    return;
  }
  
  log(`尝试设置原生变速率为 ${rate}x`);
  const child = spawn(speedctlPath, ['rate', String(rate)], {
    windowsHide: true,
    env: {
      ...process.env,
      PATH: process.env.PATH + ';' + path.dirname(speedctlPath)
    }
  });
  
  let stdoutData = '';
  let stderrData = '';
  
  child.stdout.on('data', (data) => {
    stdoutData += data.toString();
  });
  
  child.stderr.on('data', (data) => {
    stderrData += data.toString();
  });
  
  child.on('error', (err) => {
    log(`设置变速率进程启动失败: ${err.message}`, 'ERROR');
  });
  
  child.on('close', (code) => {
    if (code === 0) {
      log(`原生变速率设置成功${stdoutData.trim() ? ' - ' + stdoutData.trim() : ''}`);
    } else {
      log(`设置变速率失败，退出码=${code}, stderr=${stderrData.trim()}`, 'WARN');
    }
  });
}

function setSpeedRate(rate) {
  if (typeof rate !== 'number' || isNaN(rate)) {
    log(`无效的变速率: ${rate}`, 'WARN');
    return;
  }
  if (rate < 0.01 || rate > 100) {
    log(`变速率超出范围 (0.01~100): ${rate}`, 'WARN');
    return;
  }
  
  currentSpeedRate = rate;
  config.lastSpeed = rate;
  saveConfig();
  log(`开始设置变速率为: ${rate}x`);
  
  if (fs.existsSync(speedctlPath)) {
    updateNativeRate(rate);
    injectIntoGameContents();
    injectAllChildProcesses();
    scheduleSpeedRescan();
  }
  
  log(`变速率已设置为: ${rate}x`);
}

// 崩溃后先把倍率降回 1x：原生 hook 是高风险项，别让下一次 reload 继续带着它。
function resetSpeedAfterCrash(reason) {
  try {
    if (Math.abs(Number(currentSpeedRate) - 1) < 1e-6) return;
    currentSpeedRate = 1;
    config.lastSpeed = 1;
    saveConfig();
    try { updateNativeRate(1); } catch (e) { /* ignore */ }
    gameWindows.forEach((gw) => {
      if (!gw || !gw.win || gw.win.isDestroyed()) return;
      try { gw.win.webContents.send('speed-update', 1); } catch (e) { /* ignore */ }
    });
    logPerfEvent('RECOVER', '崩溃后已自动降回 1x（' + reason + '）', 'WARN');
  } catch (e) {
    log('崩溃后降速失败: ' + e.message, 'WARN');
  }
}

// 兼容模式：关闭强制 GPU、软件渲染、1x，然后重启启动器。
function restartToSafeMode(reason) {
  if (isQuitting) return;
  try {
    config.forceGpu = false;
    config.softwareRender = true;
    config.lastSpeed = 1;
    currentSpeedRate = 1;
    config.lastSafeModeAt = new Date().toISOString();
    config.lastSafeModeReason = reason || 'manual';
    delete config.gpuCrashAt;
    saveConfig();
    logPerfEvent('RECOVER', '准备以兼容模式重启（' + (reason || 'manual') + '）', 'WARN');
    // 防重入且放行窗口 close；安排重启失败时撤销退出意图，不停止服务。
    isQuitting = true;
    try { app.relaunch(); } catch (e) { isQuitting = false; throw e; }
    // before-quit 同步 flush 账号并统一收尾，不能用延迟或 app.exit 代替。
    app.quit();
  } catch (e) {
    log('兼容模式重启失败: ' + e.message, 'ERROR');
    try { dialog.showErrorBox('兼容模式重启失败', '未能完成兼容模式重启，请稍后手动重启。\n' + e.message); } catch (e2) { /* ignore */ }
  }
}


// 变速档位：只保留 UI 提供的 6 档（旧的 20x 归到 10x）
const SPEED_STEPS = [0.5, 1, 2, 4, 6, 10];
function normalizeSpeedChoice(v) {
  const n = Number(v);
  if (SPEED_STEPS.indexOf(n) >= 0) return n;
  return n > 10 ? 10 : 1;
}
function stepSpeed(dir) {
  const cur = Number(currentSpeedRate) || 1;
  let idx = SPEED_STEPS.findIndex((x) => Math.abs(x - cur) < 1e-6);
  if (idx < 0) {
    idx = SPEED_STEPS.findIndex((x) => x >= cur);
    if (idx < 0) idx = SPEED_STEPS.length - 1;
  }
  const next = SPEED_STEPS[Math.max(0, Math.min(SPEED_STEPS.length - 1, idx + dir))];
  if (Math.abs(next - cur) < 1e-6) return;
  setSpeedRate(next);
  gameWindows.forEach((gw) => {
    if (!gw || !gameWinAlive(gw.win)) return;
    try { gw.win.webContents.send('speed-update', next); } catch (e) { /* ignore */ }
  });
}

function getAllRelevantChildPids() {
  try {
    // 只扫描 Flash 插件进程。游戏渲染进程在各自 dom-ready 时按 PID 直注，
    // 避免把启动器/账号窗口的渲染进程也挂上 hook。
    const metrics = app.getAppMetrics();
    const relevantTypes = new Set(['ppapi plugin', 'pepper plugin']);
    return metrics
      .filter(m => m.pid && m.pid !== process.pid)
      .filter(m => relevantTypes.has(String(m.type || '').toLowerCase()))
      .map(m => m.pid);
  } catch (e) {
    log('获取进程列表失败: ' + e.message, 'WARN');
    return [];
  }
}

// 进程退出后 pid 可能被系统复用，注入记录必须及时清理
function pruneInjectedPids() {
  try {
    const alive = new Set(app.getAppMetrics().map(m => m.pid));
    injectedPids.forEach((pid) => {
      if (!alive.has(pid)) injectedPids.delete(pid);
    });
  } catch (e) { /* ignore */ }
}

function trackGameContents(wc) {
  if (!wc) return;
  gameContents.add(wc);
  try {
    wc.once('destroyed', () => gameContents.delete(wc));
  } catch (e) { /* ignore */ }
}

// 用户切倍率时，已经打开的游戏页面也要补注（dom-ready 时倍率可能还是 1x）
function injectIntoGameContents() {
  if (Math.abs(currentSpeedRate - 1) < 1e-6) return;
  gameContents.forEach((wc) => {
    try {
      if (wc.isDestroyed()) {
        gameContents.delete(wc);
        return;
      }
      const pid = wc.getOSProcessId();
      if (pid) injectSpeedHook(pid);
    } catch (e) { /* ignore */ }
  });
}

async function injectAllChildProcesses() {
  pruneInjectedPids();
  // 1x（还原）时只需清理注入记录：hook 常驻进程会带来额外开销。
  // 之后用户把倍率改成非 1 时，setSpeedRate 会重新调用本函数完成注入。
  if (Math.abs(currentSpeedRate - 1) < 1e-6) {
    return;
  }

  try {
    const childPids = getAllRelevantChildPids();

    for (const pid of childPids) {
      if (!injectedPids.has(pid)) {
        injectSpeedHook(pid);
      }
    }
  } catch (e) {
    log('扫描子进程失败: ' + e.message, 'WARN');
  }
}

// Flash 插件进程可能晚于 dom-ready / 切换倍率才创建，延迟补几次扫描
function scheduleSpeedRescan() {
  if (Math.abs(currentSpeedRate - 1) < 1e-6) return;
  [3000, 8000, 15000].forEach((ms) => {
    setTimeout(() => { injectAllChildProcesses(); }, ms);
  });
}

const FLASH_PATH = getFlashPath();

function detectFlashVersion(flashPath) {
  if (!flashPath) return '34.0.0.376';
  const match = flashPath.match(/(\d+_\d+_\d+_\d+)/);
  if (match) {
    return match[1].replace(/_/g, '.');
  }
  return '34.0.0.376';
}

const FLASH_VERSION = detectFlashVersion(FLASH_PATH);

if (FLASH_PATH) {
  app.commandLine.appendSwitch('ppapi-flash-path', FLASH_PATH);
  app.commandLine.appendSwitch('ppapi-flash-version', FLASH_VERSION);
  log('Flash插件已配置: ' + FLASH_PATH + ' (' + FLASH_VERSION + ')');
} else {
  log('Flash插件未找到！', 'ERROR');
}

// 确保 Flash 对所有页面可用
app.commandLine.appendSwitch('ppapi-flash-Allow-Windows-Sandbox', 'true');

app.commandLine.appendSwitch('allow-running-insecure-content');

// 证书校验：不再全局忽略（ignore-certificate-errors 会连更新源一起放开，
// 攻击者可自签证书冒充 S4/COS/GitHub → 替换安装包）。只对游戏必需的域名放行。
// 调试控制台出现 [cert] 拒绝 <host> 时，确认后把域名加进 CERT_ALLOWED_HOSTS。
const CERT_ALLOWED_HOSTS = ['.qq.com', '.gtimg.cn', '.qpic.cn'];
const certRejectedHosts = new Set();
function isCertAllowedHost(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  return CERT_ALLOWED_HOSTS.some((suffix) => h === suffix.slice(1) || h.endsWith(suffix));
}
app.on('certificate-error', (event, wc, url, error, certificate, callback) => {
  let host = '';
  try { host = new URL(url).hostname; } catch (e) { /* ignore */ }
  if (isCertAllowedHost(host)) {
    event.preventDefault();
    callback(true);
    return;
  }
  if (host && !certRejectedHosts.has(host)) {
    certRejectedHosts.add(host);
    log('[cert] 拒绝 ' + host + ' (' + error + ')', 'WARN');
    try { debugCenter.write('cert', 'WARN', '拒绝 ' + host + ' (' + error + ')'); } catch (e) { /* ignore */ }
  }
  callback(false);
});

// 去掉 UA 里的 Electron 标记：QQ 的 qqgame app_frame 入口会对「带 Electron 且无 Referer」的请求直接 403。
// 内核仍是 Chromium 87，所以 UA 里的版本号保持一致，不影响页面特性判断。
try {
  app.userAgentFallback = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.141 Safari/537.36';
} catch (e) { /* ignore */ }
// 软件渲染（兼容模式）：显卡驱动本身有问题的机器最后的兜底（走 CPU 渲染）
const SOFTWARE_RENDER = EARLY_CONFIG.softwareRender === true;
// 强制启用 GPU（无视驱动黑名单）：默认开启以保持原有行为，可在「设置」里关闭
// 注意：GPU 进程崩溃后会被自动写回 forceGpu=false（见 child-process-gone）
if (SOFTWARE_RENDER) {
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
} else if (EARLY_CONFIG.forceGpu !== false) {
  // GPU 加速开关：双显卡机器优先独显，并显式打开光栅化/合成/视频硬解。
  // 关掉「强制启用 GPU」时这一组整体不生效，保留给驱动有问题的机器作退路。
  app.commandLine.appendSwitch('ignore-gpu-blacklist');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('use-angle', 'd3d11');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
  app.commandLine.appendSwitch('enable-accelerated-video');
  app.commandLine.appendSwitch('enable-gpu-compositing');
  // 避免 Flash 的 3D 内容回退到软件渲染
  app.commandLine.appendSwitch('disable-flash-3d-software-renderer');
  if (process.platform === 'win32') {
    // Windows：请求高性能 GPU（独显），混合显卡笔记本上影响明显
    app.commandLine.appendSwitch('force_high_performance_gpu');
  }
}
app.commandLine.appendSwitch('no-sandbox');

// 关掉与游戏无关的后台维护任务，减少持续 CPU / IO / 网络噪声
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-default-apps');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('metrics-recording-only');
app.commandLine.appendSwitch('no-first-run');

// 性能：禁止后台节流（保证多开时后台游戏照常运行）
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding');
// 窗口最小化/被遮挡时 Chromium 会暂停渲染（Flash 插件会因此卡住，恢复后一动不动）
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// 注：已移除 disable-frame-rate-limit / disable-gpu-vsync
//     这两个会让合成器不锁帧、不等垂直同步，CPU/GPU 持续满转 → 发热降频 → 越玩越卡

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('disable-features', 'RendererCodeIntegrity,CalculateNativeWinOcclusion');

// 磁盘缓存上限 1GB（1073741824 字节）
app.commandLine.appendSwitch('disk-cache-size', '1073741824');

// 流量抓包：net-log 记录网络栈全量事件（含 socket 层）
// 两种抓包模式（stats / full）都需要它，所以这里是共用部分
let CAPTURE_FILE_STAMP = '';
let roleReader = null;
if (CAPTURE_MODE !== 'off') {
  const capDir = path.join(app.getPath('userData'), 'captures');
  try {
    fs.mkdirSync(capDir, { recursive: true });
  } catch (e) {
    // 忽略
  }
  const capStamp = new Date().toISOString().replace(/[:.]/g, '-');
  CAPTURE_FILE_STAMP = capStamp;
  const captureFile = path.join(capDir, `netlog-${capStamp}.json`);
  app.commandLine.appendSwitch('log-net-log', captureFile);
  roleReader = require('./src/export/role-reader').createRoleReader(captureFile,
    (info, guest) => syncDisplayName(guest, info));
  // IncludeSocketBytes 才能记录 socket 上实际收发的原始字节（原始 TCP 协议必需）
  app.commandLine.appendSwitch('net-log-capture-mode', 'IncludeSocketBytes');
}

function applyLauncherSize(modern) {
  launcherWindow.__modern = modern;
  applyUiScaleToWindow(launcherWindow, modern ? 1120 : 360, modern ? 724 : 640);
}

function isLauncher(event) {
  return launcherWindow && !launcherWindow.isDestroyed() && event.sender === launcherWindow.webContents;
}

ipcMain.on('launcher-layout', (event, layout) => {
  if (!isLauncher(event) || !['modern', 'classic', 'fallback'].includes(layout)) return;
  applyLauncherSize(layout === 'modern');
  if (layout !== 'fallback') {
    config.launcherLayout = layout;
    saveConfig();
  }
});

// Only IDs from the installed catalogue can select local artwork.
const launcherGallery = require(path.join(__dirname, 'images', 'banners.json'));
const launcherBanners = new Map(launcherGallery.items.map(item => [item.id, item.file]));
const regularBanners = new Set(launcherGallery.items.filter(item => !item.eventId).map(item => item.id));
ipcMain.handle('launcher-mini-art', async event => {
  if (!isLauncher(event)) return '';
  const image = await fs.promises.readFile(path.join(__dirname, 'images', 'mini-arcade-v1.png'));
  return 'data:image/png;base64,' + image.toString('base64');
});
ipcMain.handle('launcher-banner', async (event, requested, skipped = []) => {
  if (!isLauncher(event)) return null;
  if (requested && !launcherBanners.has(requested)) return null;
  const active = THEMES[currentTheme].bannerId;
  const candidates = requested ? [requested] : new Set([active, config.bannerId, launcherGallery.defaultId, ...regularBanners]);
  for (const id of candidates) {
    if (id !== active && !regularBanners.has(id)) continue;
    if (!launcherBanners.has(id) || skipped.includes(id)) continue;
    try {
      const image = await fs.promises.readFile(path.join(__dirname, 'images', launcherBanners.get(id)));
      return { id, url: 'data:image/png;base64,' + image.toString('base64') };
    } catch (err) { log('主图不可用: ' + id, 'WARN'); }
  }
  return null;
});
ipcMain.on('launcher-banner-ready', (event, id) => {
  if (!isLauncher(event) || THEMES[currentTheme].event || !regularBanners.has(id) || config.bannerId === id) return;
  config.bannerId = id;
  saveConfig();
});

function maskedLauncherQQ(value) {
  const text = String(value);
  const head = Math.min(3, Math.max(1, Math.floor((text.length - 2) / 2)));
  const tail = Math.min(4, Math.max(1, text.length - head - 2));
  return text.length < 3 ? '**' : text.slice(0, head) + '**' + text.slice(-tail);
}

ipcMain.handle('launcher-accounts', event => {
  if (!isLauncher(event)) return [];
  const visible = accounts.filter(a => a.qq);
  const common = accountUsage.favorites(visible);
  return visible.map(a => {
    const zone = getAccountZones(a).find(z => String(z.zone_id) === String(a.lastZoneId));
    return {
      id: a.id,
      name: a.windowName || '',
      roleName: accountUsage.roleFor(a, a.lastZoneId),
      commonRank: common.indexOf(a),
      maskedQQ: maskedLauncherQQ(a.qq),
      zoneId: String(a.lastZoneId || ''),
      zone: (zone && zone.zone_name) || a.lastZoneId || '未选择区服',
      selected: a.launchAll !== false
    };
  });
});

ipcMain.handle('launcher-save-account', (event, data) => {
  if (!isLauncher(event) || accountsStorageLocked) return '账号存储不可用，暂时无法保存';
  const { id, qq, windowName, password } = data;
  const existing = id === null ? null : accounts.find(item => item.id === id);
  if (id !== null && !existing) return '账号已不存在，请重新打开列表';
  if ((!existing || qq) && !/^(\d{5,12}|[^@\s]+@[^@\s]+\.[^@\s]+)$/.test(qq)) return '请输入正确的 QQ 号或邮箱';
  if (existing) {
    const changed = qq && qq !== String(existing.qq);
    updateAccount(id, qq || undefined, password || (changed ? '' : undefined), windowName);
  } else {
    addAccount(qq, password, windowName);
  }
  broadcastAccountsChanged();
  return '';
});

ipcMain.handle('launcher-manage', async (event, action, id, enabled) => {
  if (!isLauncher(event) || accountsStorageLocked) return false;
  const a = accounts.find(item => item.id === id);
  if (action === 'select' && typeof enabled === 'boolean') {
    if (id !== null && !a) return false;
    for (const item of accounts) {
      if (item.qq && (id === null || item === a)) item.launchAll = enabled;
    }
    saveAccounts();
  } else if (action === 'remove' && a) {
    const result = await dialog.showMessageBox(launcherWindow, {
      type: 'warning', buttons: ['取消', '删除'], cancelId: 0, defaultId: 0,
      message: '确定删除账号「' + accountLabelForZone(a, a.lastZoneId) + '」？'
    });
    if (result.response !== 1) return true;
    if (accountsStorageLocked || !accounts.includes(a)) return false;
    removeAccount(id);
  } else if (action === 'move' && a && a.qq) {
    const target = accounts.findIndex(item => item.qq && item.id === enabled);
    if (target < 0 || accounts[target] === a) return false;
    accounts.splice(accounts.indexOf(a), 1);
    accounts.splice(target, 0, a);
    saveAccounts();
  } else return false;
  broadcastAccountsChanged();
  return true;
});

ipcMain.on('launcher-account-action', (event, action, id) => {
  if (!isLauncher(event) || !['enter', 'multi'].includes(action)) return;
  if (action === 'enter' && !accounts.some(a => a.id === id && a.qq)) return;
  const win = createGameWindow('https://huoying.qq.com/', '火影忍者Online', null, {
    launcherId: 'huoying', homeAction: { action, id }
  });
  if (win) launcherWindow.hide();
});

function createLauncherWindow() {
  const T = THEMES[currentTheme] || THEMES.mint;
  let festivalCss = '';
  try { festivalCss = fs.readFileSync(path.join(__dirname, 'src/ui/launcher-festival.css'), 'utf8'); }
  catch (err) { log('活动主题样式不可用: ' + err.message, 'WARN'); }
  let classicCss = '';
  try { classicCss = fs.readFileSync(path.join(__dirname, 'src/ui/launcher-classic.css'), 'utf8'); }
  catch (err) { log('经典版样式不可用: ' + err.message, 'WARN'); }

  const { nativeImage } = require('electron');

  let modernAssets = null;
  try {
    const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
    modernAssets = {
      css: read('src/ui/launcher-modern.css'),
      icons: read('ui-preview/lucide.js'),
      script: read('src/ui/launcher-ornaments.js') + '\n' + read('src/ui/launcher-modern.js')
    };
  } catch (err) {
    log('新版界面资源不可用，使用经典版: ' + err.message, 'WARN');
  }
  const modern = !!modernAssets && config.launcherLayout !== 'classic';
  const baseWidth = modern ? 1120 : 360;
  const baseHeight = modern ? 724 : 640;

  const uiScale = getUiScale();
  const scaledWidth = Math.round(baseWidth * uiScale);
  const scaledHeight = Math.round(baseHeight * uiScale);

  // 标题栏 logo（小尺寸 base64；失败则留空，页面会隐藏该 img）
  let logoDataUrl = '';
  try {
    const iconPath = getResourcePath('icons', 'Naruto.png');
    if (fs.existsSync(iconPath)) {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) {
        logoDataUrl = img.resize({ width: 34, height: 34, quality: 'best' }).toDataURL();
      }
    }
  } catch (e) {
    log('生成标题栏 logo 失败: ' + e.message, 'WARN');
  }

  launcherWindow = new BrowserWindow({
    show: false,
    width: scaledWidth,
    height: scaledHeight,
    title: '火影忍者启动器',
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: true,
    backgroundColor: T.winBg,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      enableRemoteModule: true
    }
  });

  launcherWindow.setMenu(null);
  applyLauncherSize(modern);

  const launcherHtml = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; scrollbar-width:none; -ms-overflow-style:none; }
  *::-webkit-scrollbar { width:0 !important; height:0 !important; display:none !important; }
  /* 去掉 Chromium 默认焦点环（跟随系统强调色，会残留成黄框） */
  button:focus, button:focus-visible { outline:none; }
  :root {
    --bg: ${T.bg};
    --panel: ${T.panel};
    --border: ${T.panelBorder};
    --text: ${T.text};
    --sub: ${T.sub};
    --accent: ${T.accent};
    --accent2: ${T.accent2};
    --accentText: ${T.accentText};
    --accentSoft: ${hexToRgba(T.accent, 0.10)};
    --accentSoft2: ${hexToRgba(T.accent, 0.18)};
    --shadowColor: ${hexToRgba(T.accent, 0.16)};
    --menuBg: ${isLightHex(T.text) ? mixWhite(T.winBg, 0.06) : '#ffffff'};
    --menuText: ${T.text};
    color-scheme: ${isLightHex(T.text) ? 'dark' : 'light'};
    --hover: ${T.hover};
    --shadow: ${T.shadow};
    /* iOS Glass 材质变量：亮色主题为低饱和半透明玻璃，暗色主题为轻透深色玻璃 */
    --glass: ${isLightHex(T.text) ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.68)'};
    --glassStrong: ${isLightHex(T.text) ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.86)'};
    --glassBorder: ${isLightHex(T.text) ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.82)'};
    --glassHi: ${isLightHex(T.text) ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.92)'};
    --glassShadow: ${isLightHex(T.text) ? 'rgba(0,0,0,0.36)' : 'rgba(52,89,83,0.10)'};
    --sheet: ${isLightHex(T.text) ? 'rgba(22,28,35,0.94)' : 'rgba(250,253,252,0.94)'};
    --sheetShadow: ${isLightHex(T.text) ? 'rgba(0,0,0,0.50)' : 'rgba(36,66,61,0.16)'};
    --mask: ${isLightHex(T.text) ? 'rgba(0,0,0,0.45)' : 'rgba(25,45,42,0.16)'};
    --chip: ${isLightHex(T.text) ? 'rgba(255,255,255,0.09)' : 'rgba(84,116,110,0.08)'};
    --chipHover: ${isLightHex(T.text) ? 'rgba(255,255,255,0.15)' : 'rgba(84,116,110,0.14)'};
    --track: ${isLightHex(T.text) ? 'rgba(255,255,255,0.16)' : 'rgba(84,116,110,0.14)'};
    --glow1: ${isLightHex(T.text) ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.78)'};
    --glow2: ${isLightHex(T.text) ? 'rgba(120,200,185,0.10)' : 'rgba(166,218,207,0.28)'};
    --glow3: ${isLightHex(T.text) ? 'rgba(150,190,220,0.09)' : 'rgba(190,225,232,0.24)'};
  }
  html, body { height:100%; overflow:hidden; }
  body {
    font-family:'Microsoft YaHei', sans-serif;
    color:var(--text);
    background:var(--bg);
    display:flex;
    flex-direction:column;
  }
  /* 自绘标题栏 */
  .titlebar {
    height:44px; flex:0 0 44px;
    display:flex; align-items:center; justify-content:space-between;
    padding:0 6px 0 14px;
    -webkit-app-region:drag; user-select:none;
  }
  /* 设置面板打开时取消标题栏拖拽，否则点击标题栏会被系统当成拖窗口，收不到点击事件 */
  body.sheet-open .titlebar { -webkit-app-region:no-drag; }
  .tb-left { display:flex; align-items:center; gap:9px; }
  .tb-logo { width:24px; height:24px; border-radius:6px; display:block; }
  .tb-title { font-size:13.5px; font-weight:600; letter-spacing:.3px; }
  .tb-actions { display:flex; -webkit-app-region:no-drag; }
  .tb-btn {
    width:34px; height:30px; border:none; background:transparent;
    color:var(--sub); font-size:13px; border-radius:8px; cursor:pointer;
    transition:background .18s, color .18s;
  }
  .tb-btn:hover { background:var(--hover); color:var(--text); }
  .tb-close:hover { background:#ef4444; color:#fff; }
  /* 内容 */
  .content { flex:1; display:flex; flex-direction:column; padding:4px 16px 0; gap:14px; overflow:hidden; }
  .game-list { display:flex; flex-direction:column; gap:12px; }
  .game-card {
    display:flex; align-items:center; gap:13px; padding:15px 16px;
    background:var(--panel); border:1px solid var(--border); border-radius:15px;
    cursor:pointer; box-shadow:0 4px 14px var(--shadow);
    transition:transform .18s, box-shadow .18s;
  }
  .game-card:hover { transform:translateY(-2px); box-shadow:0 9px 24px var(--shadow); }
  .gc-emoji {
    font-size:22px; width:42px; height:42px; flex:0 0 42px;
    display:flex; align-items:center; justify-content:center;
    background:var(--hover); border-radius:12px;
  }
  .gc-body { flex:1; min-width:0; }
  .gc-title { font-size:15px; font-weight:600; }
  .gc-sub { font-size:11.5px; color:var(--sub); margin-top:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .gc-go { font-size:20px; color:var(--sub); }
  /* 在线人数胶囊 */
  .gc-online {
    flex:0 0 auto; display:flex; align-items:center; gap:5px;
    padding:3px 8px; border-radius:20px;
    font-size:10.5px; color:var(--sub); background:var(--hover);
  }
  .gc-online .dot { width:5px; height:5px; border-radius:50%; background:var(--accent); }
  .gc-online b { font-weight:600; color:var(--text); }
  .quick { margin-top:auto; display:grid; grid-template-columns:1fr 1fr; gap:10px; padding-bottom:8px; }
  .pill {
    width:100%; padding:11px; border:1px solid var(--accentSoft2); border-radius:12px; cursor:pointer;
    font-size:12.5px; font-weight:600; color:var(--accent);
    background:var(--panel);
    box-shadow:0 2px 8px var(--shadowColor);
    transition:background .16s, transform .16s, border-color .16s;
    position:relative;
  }
  .pill:hover { background:var(--accentSoft); transform:translateY(-1px); }
  .pill:active { transform:translateY(0); }
  /* 公告未读数角标 */
  .pill-badge {
    position:absolute; top:-6px; right:-6px;
    min-width:16px; height:16px; padding:0 4px;
    border-radius:8px; background:#ef4444; color:#fff;
    font-size:10.5px; font-weight:600; line-height:16px; text-align:center;
    box-shadow:0 0 0 2px var(--bg);
    display:none; pointer-events:none;
  }
  .pill-badge.show { display:block; }

  /* 底栏 */
  .bottombar {
    flex:0 0 48px; height:48px; display:flex; align-items:center;
    justify-content:space-between; padding:0 16px;
    border-top:1px solid var(--border); background:var(--panel);
  }
  .settings-btn {
    border:none; background:transparent; color:var(--text);
    font-size:13px; font-weight:600; cursor:pointer;
    padding:8px 12px; border-radius:10px; transition:background .18s, color .18s;
  }
  .settings-btn:hover { background:var(--hover); color:var(--accent); }
  .ver { font-size:11px; color:var(--sub); }
  .about-link { color:var(--accent); cursor:pointer; text-decoration:underline; font-size:11px; }
  .about-link:hover { opacity:.75; }
  /* 设置面板 */
  .sheet-mask {
    position:fixed; inset:0; z-index:30; background:rgba(0,0,0,.28);
    opacity:0; pointer-events:none; transition:opacity .24s;
  }
  .sheet-mask.open { opacity:1; pointer-events:auto; }
  .sheet {
    position:fixed; left:0; right:0; bottom:0; z-index:40;
    max-height:90vh;
    display:flex; flex-direction:column;
    background:var(--panel);
    border-top-left-radius:20px; border-top-right-radius:20px;
    padding:14px 16px 18px;
    box-shadow:0 -8px 30px rgba(0,0,0,.20);
    transform:translateY(110%);
    transition:transform .28s cubic-bezier(.2,.8,.2,1);
  }
  .sheet.open { transform:translateY(0); }
  .sheet-head { flex:0 0 auto; display:flex; align-items:center; justify-content:space-between; margin-bottom:10px; }
  .sheet-title { display:flex; align-items:center; gap:9px; font-size:14px; font-weight:700; }
  .sheet-ico {
    width:26px; height:26px; border-radius:8px; flex:0 0 26px;
    display:flex; align-items:center; justify-content:center;
    background:var(--accentSoft); color:var(--accent); font-size:13px;
  }
  .sheet-close {
    border:none; background:transparent; color:var(--sub);
    font-size:14px; cursor:pointer; width:28px; height:28px; border-radius:8px;
  }
  .sheet-close:hover { background:var(--hover); color:var(--text); }
  .sheet-body {
    flex:1 1 auto;
    min-height:0;
    /* 面板总高不超过 90vh：减去头部与上下内边距，避免底部溢出一截被窗口裁掉 */
    max-height:calc(90vh - 74px);
    overflow-y:auto;
    overscroll-behavior:contain;
    -webkit-overflow-scrolling:touch;
    padding-right:4px;
    padding-bottom:18px;   /* 滚到底时最后一个按钮下面留出余量，不被圆角/边距遮住 */
    scrollbar-width:none;
  }
  /* 隐藏滚动条外观，保留滚轮/触控板滚动 */
  .sheet-body::-webkit-scrollbar { width:0; height:0; }
  .sec-title {
    display:flex; align-items:center; gap:6px;
    font-size:11px; color:var(--sub); margin:14px 2px 7px; font-weight:600;
    letter-spacing:.4px;
  }
  .sec-title::before {
    content:''; width:4px; height:4px; border-radius:50%; background:var(--accent);
    flex:0 0 4px;
  }
  .sec-title:first-child { margin-top:0; }
  .sheet-group {
    background:var(--panel);
    border:1px solid var(--border);
    border-radius:14px;
    padding:10px 12px;
  }
  .field-label { font-size:11.5px; font-weight:600; color:var(--sub); margin:10px 2px 6px; }
  .sheet-group .field-label:first-child { margin-top:0; }
  .theme-grid { display:grid; grid-template-columns:repeat(5, 1fr); gap:8px; }
  .theme-card {
    height:46px; border-radius:12px; cursor:pointer; position:relative;
    padding:0; font:inherit;
    border:2px solid transparent; transition:border-color .18s, box-shadow .18s;
  }
  .theme-card.active { border-color:var(--accent); box-shadow:0 0 0 3px var(--shadow); }
  .theme-card.active::after {
    content:'\\2713';
    position:absolute; top:4px; right:6px;
    width:14px; height:14px; border-radius:50%;
    display:flex; align-items:center; justify-content:center;
    font-size:9px; font-weight:700;
    background:var(--accent); color:var(--accentText);
  }
  .theme-card span {
    position:absolute; left:0; right:0; bottom:4px; text-align:center;
    font-size:10px; color:#333; text-shadow:0 1px 2px rgba(255,255,255,.7);
  }
  /* 暗色主题卡片：标签改用浅色，否则看不见 */
  .theme-card.dark span { color:#e9eef5; text-shadow:0 1px 2px rgba(0,0,0,.65); }
  /* 原生 select 仅作为数据源，界面用下面自绘控件 */
  .sel { display:none; }
  .sel-wrap { position:relative; flex:1; min-width:0; }
  .sel-btn {
    width:100%; min-height:38px; padding:0 12px;
    display:flex; align-items:center; justify-content:space-between; gap:8px;
    font-size:12.5px; cursor:pointer; text-align:left;
    color:var(--text); background:var(--hover);
    border:1px solid var(--border); border-radius:10px; outline:none;
    transition:border-color .18s, background .18s;
  }
  .sel-btn:hover { border-color:var(--accentSoft2); }
  .sel-wrap.open .sel-btn { border-color:var(--accent); }
  .sel-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .sel-arrow {
    flex:0 0 auto; width:0; height:0;
    border-left:4px solid transparent; border-right:4px solid transparent;
    border-top:5px solid var(--sub);
    transition:transform .18s;
  }
  .sel-wrap.open .sel-arrow { transform:rotate(180deg); }
  .sel-menu {
    position:fixed; left:0; top:0; width:200px;
    background:var(--menuBg); color:var(--menuText);
    border:1px solid var(--border); border-radius:12px;
    padding:4px; display:none; z-index:9999;
    max-height:210px; overflow-y:auto;
    box-shadow:0 12px 28px rgba(0,0,0,.28);
  }
  .sel-menu.open { display:block; }
  .sel-group {
    padding:6px 8px 3px; font-size:10px; color:var(--sub); font-weight:600;
  }
  .sel-opt {
    padding:8px 9px; border-radius:8px; font-size:12.5px;
    color:var(--menuText); cursor:pointer; white-space:nowrap;
    overflow:hidden; text-overflow:ellipsis;
  }
  .sel-opt:hover { background:var(--hover); }
  .sel-opt.active { background:var(--accentSoft); color:var(--accent); font-weight:600; }
  /* 下拉框 + 右侧「说明」入口 */
  .sel-row { display:flex; gap:8px; align-items:stretch; }
  .sel-row .sel-wrap { flex:1; min-width:0; }
  .info-btn {
    flex:0 0 auto; min-height:28px; padding:4px 12px; border-radius:999px; cursor:pointer;
    font-size:11.5px; font-weight:600; white-space:nowrap;
    color:var(--accent); background:var(--accentSoft);
    border:1px solid var(--accentSoft2);
    transition:background .18s, color .18s, border-color .18s;
  }
  .info-btn:hover { background:var(--accentSoft2); color:var(--text); border-color:var(--accentSoft2); }
  .row { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:14px; }
  .row-label { font-size:12.5px; flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
  .row-hint { font-size:10.5px; color:var(--sub); }
  .chk { width:16px; height:16px; flex:0 0 auto; accent-color:var(--accent); cursor:pointer; }
  .chk:disabled { opacity:.45; cursor:not-allowed; }
  /* 快捷键设置面板：盖在设置之上、说明弹层之下 */
  .shortcut-mask { z-index:42; }
  .shortcut-sheet { z-index:44; }
  .shortcut-sheet .sheet-body { max-height:calc(90vh - 74px); }
  .shortcut-group + .shortcut-group { margin-top:10px; }
  .shortcut-group-title {
    font-size:11px; font-weight:600; color:var(--sub);
    margin:12px 2px 4px; letter-spacing:.3px;
  }
  .shortcut-group-title:first-child { margin-top:0; }
  .shortcut-row {
    display:flex; align-items:center; justify-content:space-between; gap:10px;
    padding:7px 0; border-top:1px solid var(--border);
  }
  .shortcut-group-title + .shortcut-row { border-top:none; }
  .shortcut-row-label { flex:1; min-width:0; font-size:12.5px; color:var(--text); }
  .shortcut-fixed-tag {
    font-size:10px; color:var(--sub); font-weight:400;
    border:1px solid var(--border); border-radius:999px;
    padding:0 5px; margin-left:6px; white-space:nowrap;
  }
  .sc-key {
    flex:0 0 auto; min-width:96px; text-align:center;
    font-family:Consolas, 'Microsoft YaHei', monospace; font-size:11.5px;
    padding:4px 10px; border-radius:8px; white-space:nowrap;
  }
  .sc-key.editable {
    cursor:pointer; color:var(--text); background:var(--hover);
    border:1px solid var(--border); transition:border-color .15s, background .15s;
  }
  .sc-key.editable:hover { border-color:var(--accentSoft2); background:var(--accentSoft); }
  .sc-key.fixed { color:var(--sub); border:1px dashed var(--border); }
  .switch { position:relative; display:inline-block; width:44px; height:24px; flex:0 0 44px; }
  .switch input { opacity:0; width:0; height:0; }
  .switch .track {
    position:absolute; inset:0; background:var(--hover);
    border:1px solid var(--border); border-radius:24px; transition:.2s;
  }
  .switch .track::before {
    content:''; position:absolute; width:18px; height:18px; left:2px; top:2px;
    background:#fff; border-radius:50%; box-shadow:0 1px 3px rgba(0,0,0,.25); transition:.2s;
  }
  .switch input:checked + .track { background:var(--accent); border-color:transparent; }
  .switch input:checked + .track::before { transform:translateX(20px); }
  .guide { font-size:11.5px; color:var(--sub); line-height:1.75; }
  .guide ol { margin:6px 0 0 16px; padding:0; }
  .guide li { margin-bottom:5px; }
  .guide .step-name { color:var(--text); font-weight:600; }
  .guide .done { margin-top:8px; }
  /* 说明弹层（盖在设置面板之上） */
  .help-mask {
    position:fixed; inset:0; z-index:50; background:rgba(0,0,0,.34);
    opacity:0; pointer-events:none; transition:opacity .22s;
  }
  .help-mask.open { opacity:1; pointer-events:auto; }
  /* 设置面板打开时，盖住标题栏的点击层：标题栏是系统拖拽区，只能靠独立元素接管点击 */
  .sheet-top-catch {
    position:fixed; top:0; left:0; right:0; height:44px;
    z-index:45; display:none; -webkit-app-region:no-drag;
  }
  body.sheet-open .sheet-top-catch { display:block; }
  body.sheet-open .tb-actions { position:relative; z-index:46; }
  .help-card {
    position:fixed; z-index:60; inset:0; margin:auto;
    width:min(320px, 88vw); height:max-content; max-height:70vh;
    display:flex; flex-direction:column; padding:14px 16px 16px;
    background:var(--menuBg);
    border:1px solid var(--border); border-radius:16px;
    box-shadow:0 12px 36px rgba(0,0,0,.28);
    opacity:0; pointer-events:none;
    transition:opacity .18s;
  }
  .help-card.open { opacity:1; pointer-events:auto; }
  .help-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:8px; }
  .help-head span { font-size:13.5px; font-weight:700; }
  .help-body { overflow-y:auto; padding-right:4px; scrollbar-width:none; color:var(--text); }
  /* 关于/说明正文：提高字号与对比度，避免半透明底导致发虚 */
  .help-body.guide, .help-body .guide {
    font-size:12.5px; color:var(--text); line-height:1.75; text-rendering:geometricPrecision;
  }
  .help-body::-webkit-scrollbar { width:0; height:0; display:none; }
  .help-body .h { display:block; margin-top:10px; color:var(--text); font-weight:700; }
  .help-body .h:first-child { margin-top:0; }
  .help-body p { margin:3px 0 0; }
  .help-body code {
    font-family:inherit; font-size:11px; color:var(--text);
    background:var(--hover); padding:1px 4px; border-radius:4px;
  }
  .notice-item { padding:10px 0; border-bottom:1px dashed var(--border); }
  .notice-item:first-child { padding-top:0; }
  .notice-item:last-child { border-bottom:none; padding-bottom:0; }
  .notice-title { font-size:13px; font-weight:700; color:var(--text); }
  .news-type {
    display:inline-block; vertical-align:middle; margin-right:8px; padding:2px 7px;
    font-size:12px; font-weight:600; line-height:1.6; border-radius:4px;
    white-space:nowrap; background:var(--accentSoft); color:var(--text);
  }
  .news-type.update { background:#e5efff; color:#265ba6 }
  .news-type.event { background:#ffeedc; color:#9a450c }
  .news-type.guide { background:#def5ea; color:#13664e }
  .news-type.other { background:var(--chip); color:var(--sub) }
  body.wide .news-type.type-notice { color:var(--ink) }
  body.wide.dark-news .news-type.update { background:#213953; color:#a5ceff }
  body.wide.dark-news .news-type.event { background:#492e1c; color:#ffbf8e }
  body.wide.dark-news .news-type.guide { background:#163e34; color:#91e9ce }
  .notice-time { font-size:11px; color:var(--sub); margin-top:3px; }
  .notice-content { margin-top:7px; font-size:12.5px; line-height:1.7; color:var(--text); white-space:pre-wrap; word-break:break-word; }

  /* 账号禁用 / 解禁申请弹窗 */
  .ban-card { width:min(350px, 92vw); max-height:82vh; overflow-y:auto; }
  .ban-tabs { display:flex; gap:8px; margin-bottom:10px; }
  .ban-tab {
    flex:1; padding:8px 6px; border:1px solid var(--border); border-radius:10px;
    background:var(--panel); color:var(--sub); font-size:12px; font-weight:600;
    cursor:pointer; transition:background .16s, color .16s, border-color .16s;
  }
  .ban-tab.active { background:var(--accent); color:#fff; border-color:transparent; }
  .ban-hint { font-size:11.5px; color:var(--sub); line-height:1.65; margin-bottom:4px; }
  .ban-field { margin-top:9px; }
  .ban-field label { display:block; font-size:11.5px; color:var(--sub); margin-bottom:4px; }
  .ban-input {
    width:100%; border:1px solid var(--border); border-radius:9px;
    background:var(--panel); color:var(--text); padding:8px 10px;
    font-size:12.5px; outline:none; font-family:inherit;
  }
  .ban-input:focus { border-color:var(--accent); }
  .ban-contact-row { display:flex; gap:6px; }
  .ban-contact-row .ban-contact-type { width:92px; flex:0 0 92px; }
  .ban-submit {
    width:100%; margin-top:13px; padding:10px; border:none; border-radius:10px;
    background:var(--accent); color:#fff; font-size:12.5px; font-weight:600;
    cursor:pointer; font-family:inherit;
  }
  .ban-submit:disabled { opacity:.55; cursor:default; }
  .ban-msg { min-height:20px; margin-top:8px; font-size:12px; line-height:1.6; color:var(--sub); word-break:break-word; }
  .ban-msg.ok { color:#0f766e; }
  .ban-msg.err { color:#b91c1c; }

  /* ================= iOS Glass 视觉（低饱和薄荷 / 轻盈 / 零后期） ================= */
  html, body {
    font-family:-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'SF Pro Text', 'PingFang SC', 'Microsoft YaHei UI', 'Segoe UI', sans-serif;
    -webkit-font-smoothing:antialiased;
    text-rendering:optimizeLegibility;
  }
  body {
    background:
      radial-gradient(120% 78% at 4% -12%, var(--glow1) 0%, transparent 60%),
      radial-gradient(86% 60% at 102% 10%, var(--glow2) 0%, transparent 62%),
      radial-gradient(92% 64% at 46% 112%, var(--glow3) 0%, transparent 64%),
      var(--bg);
  }
  .titlebar { height:46px; flex-basis:46px; padding:0 10px 0 16px; background:transparent; }
  .tb-left { gap:10px; }
  .tb-logo { width:26px; height:26px; border-radius:8px; box-shadow:0 3px 9px rgba(45,82,76,.15), 0 0 0 1px rgba(255,255,255,.55) inset; }
  .tb-title { font-size:14px; font-weight:650; letter-spacing:.2px; }
  .tb-btn { width:32px; height:32px; border-radius:50%; font-size:12.5px; transition:background .16s ease, color .16s ease, transform .16s ease; }
  .tb-btn:hover { background:var(--glass); color:var(--text); transform:scale(1.03); }
  .tb-close:hover { background:#ff5f57; color:#fff; }
  .content { padding:8px 16px 4px; gap:18px; }
  .game-list { gap:14px; }
  .game-card {
    position:relative; padding:18px; gap:14px; border-radius:24px;
    background:linear-gradient(150deg, var(--glassStrong), var(--glass));
    border:1px solid var(--glassBorder);
    box-shadow:0 10px 28px var(--glassShadow), 0 1px 0 var(--glassHi) inset, 0 -1px 0 rgba(80,118,110,.05) inset;
    transition:transform .2s cubic-bezier(.22,.8,.28,1), box-shadow .2s ease, border-color .2s ease;
  }
  .game-card:hover {
    transform:translateY(-2px);
    border-color:var(--glassHi);
    box-shadow:0 14px 34px var(--glassShadow), 0 1px 0 var(--glassHi) inset, 0 -1px 0 rgba(80,118,110,.05) inset;
  }
  .game-card:active { transform:scale(.99); }
  .gc-emoji {
    width:50px; height:50px; flex-basis:50px; border-radius:16px; font-size:25px;
    background:linear-gradient(155deg, var(--glassStrong), var(--glass));
    box-shadow:0 4px 12px var(--glassShadow), 0 1px 0 var(--glassHi) inset, 0 0 0 1px rgba(255,255,255,.28) inset;
  }
  .gc-title { font-size:15.5px; font-weight:650; letter-spacing:.1px; color:var(--text); }
  .gc-sub { font-size:11.5px; margin-top:3px; color:var(--sub); opacity:.92; }
  .gc-online {
    padding:4px 10px; border-radius:999px;
    background:var(--glass);
    border:1px solid var(--glassBorder);
    box-shadow:0 2px 7px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
    color:var(--sub); font-size:11px;
  }
  .gc-online .dot { width:6px; height:6px; box-shadow:0 0 0 3px var(--accentSoft); }
  .gc-online b { font-weight:650; color:var(--text); }
  .gc-go { font-size:21px; color:var(--sub); opacity:.6; transition:transform .18s ease, opacity .18s ease; }
  .game-card:hover .gc-go { transform:translateX(2px); opacity:.85; }
  .quick { gap:12px; padding-bottom:10px; }
  .pill {
    padding:13px 12px; border-radius:18px; font-size:13px; font-weight:600; color:var(--text);
    background:linear-gradient(150deg, var(--glassStrong), var(--glass));
    border:1px solid var(--glassBorder);
    box-shadow:0 6px 18px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
    transition:transform .16s cubic-bezier(.22,.8,.28,1), box-shadow .16s ease, border-color .16s ease;
  }
  .pill:hover {
    transform:translateY(-1px);
    border-color:var(--glassHi);
    box-shadow:0 10px 24px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
  }
  .pill:active { transform:scale(.985); }
  .pill-badge { box-shadow:0 0 0 2px var(--glassHi); }
  .bottombar {
    flex-basis:52px; height:52px; padding:0 18px;
    background:linear-gradient(180deg, transparent, var(--glass));
    border-top:1px solid var(--glassBorder);
    box-shadow:0 -6px 18px rgba(60,96,90,.04);
  }
  .settings-btn {
    padding:8px 14px; border-radius:999px; font-weight:600;
    background:var(--glass); border:1px solid var(--glassBorder);
    box-shadow:0 2px 8px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
    transition:background .16s ease, transform .16s ease, box-shadow .16s ease;
  }
  .settings-btn:hover {
    background:var(--glassStrong); color:var(--text); transform:translateY(-1px);
    box-shadow:0 4px 12px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
  }
  .ver { font-size:11px; letter-spacing:.3px; color:var(--sub); opacity:.9; }
  .sheet-mask { background:var(--mask); -webkit-backdrop-filter:none; backdrop-filter:none; }
  .sheet {
    background:var(--sheet);
    -webkit-backdrop-filter:none; backdrop-filter:none;
    border:1px solid var(--glassBorder); border-bottom:none;
    border-radius:28px 28px 0 0;
    box-shadow:0 -18px 50px var(--sheetShadow), 0 1px 0 var(--glassHi) inset;
    padding:16px 18px 20px;
  }
  .sheet-head { margin-bottom:12px; }
  .sheet-title { font-size:15px; font-weight:700; }
  .sheet-ico {
    width:28px; height:28px; border-radius:10px;
    background:var(--glass); border:1px solid var(--glassBorder);
    box-shadow:0 2px 6px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
  }
  .sheet-close {
    width:30px; height:30px; border-radius:50%;
    background:var(--chip); color:var(--sub);
    transition:background .16s ease, color .16s ease, transform .16s ease;
  }
  .sheet-close:hover { background:var(--chipHover); color:var(--text); transform:scale(1.03); }
  .sheet-body { padding-bottom:20px; }
  .sec-title { font-size:11.5px; letter-spacing:.3px; margin:16px 4px 8px; }
  .sheet-group {
    background:var(--glass);
    border:1px solid var(--glassBorder);
    border-radius:20px;
    padding:12px 14px;
    box-shadow:0 4px 14px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
    -webkit-backdrop-filter:none; backdrop-filter:none;
  }
  .sheet-group .row:first-child { margin-top:0; }
  .sel-btn {
    background:var(--glass); border:1px solid var(--glassBorder); border-radius:12px;
    box-shadow:0 1px 0 var(--glassHi) inset;
  }
  .sel-btn:hover { background:var(--glassStrong); border-color:var(--glassBorder); }
  .sel-menu {
    background:var(--menuBg); border:1px solid var(--glassBorder); border-radius:14px;
    box-shadow:0 16px 38px var(--sheetShadow);
  }
  .info-btn {
    background:var(--glass); color:var(--text);
    border:1px solid var(--glassBorder);
    box-shadow:0 1px 4px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
    transition:background .16s ease, transform .16s ease, box-shadow .16s ease;
  }
  .info-btn:hover {
    background:var(--glassStrong); color:var(--text); transform:translateY(-1px);
    box-shadow:0 3px 8px var(--glassShadow), 0 1px 0 var(--glassHi) inset;
  }
  .theme-card { border-radius:14px; box-shadow:0 2px 8px var(--glassShadow); }
  .switch .track { background:var(--track); border-color:transparent; }
  .sc-key.editable { background:var(--glass); border-color:var(--glassBorder); }
  .sc-key.editable:hover { background:var(--glassStrong); border-color:var(--glassBorder); }
  .help-card {
    border-radius:24px; background:var(--menuBg);
    border:1px solid var(--glassBorder);
    box-shadow:0 24px 70px var(--sheetShadow), 0 1px 0 var(--glassHi) inset;
  }
  #launcherToast {
    position:fixed; z-index:9999; display:none; left:50%; bottom:18px; transform:translateX(-50%);
    width:max-content; max-width:min(520px,92vw); padding:9px 14px; border-radius:8px;
    background:#12222e; color:#a8d8ff; border:1px solid #2a4a63; font-size:12px; line-height:1.6;
    white-space:pre-wrap; overflow-wrap:anywhere; box-shadow:0 6px 18px rgba(0,0,0,.45); pointer-events:none;
  }
  #launcherToast.error { background:#2a1414; color:#ffb4b4; border-color:#7a2a2a; }
  ${modernAssets ? modernAssets.css : ''}
  #useModern[hidden], body.wide #useModern { display:none }
  #useModern svg { width:16px; height:16px; vertical-align:middle }
  body.wide > .content, body.wide > .bottombar { display:none }
  body.wide .shortcut-sheet { max-width:680px; margin:auto; background:var(--menuBg); border-radius:8px 8px 0 0 }
  body.wide .sheet-group { border-radius:8px; box-shadow:none; border-color:var(--border) }
  #settingSections { display:none }
  body.wide #settingSections { display:flex; gap:6px; padding:0 0 12px }
  ${festivalCss}
  ${classicCss}
  #settingSections button { flex:1; border:0; border-radius:6px; padding:8px 0; cursor:pointer; color:var(--text); background:var(--chip) }
  #settingSections button:hover { background:var(--accentSoft2) }
</style>
</head>
<body>
  <header class="titlebar">
    <div class="tb-left">
      <img class="tb-logo" src="${logoDataUrl}" onerror="this.style.display='none'">
      <span class="tb-title">火影忍者启动器</span>
    </div>
    <div class="tb-actions">
      <button class="tb-btn" id="useModern" hidden title="切换到新版横版" aria-label="切换到新版横版"></button>
      <button class="tb-btn" id="btnDebug" title="调试控制台">🐞</button>
      <button class="tb-btn" id="btnMin" title="最小化">&#8211;</button>
      <button class="tb-btn tb-close" id="btnClose" title="关闭">&#10005;</button>
    </div>
  </header>

  <main class="content">
    <div class="game-list">
      <div class="game-card" onclick="launchGame('https://huoying.qq.com/', '火影忍者Online')">
        <div class="gc-emoji">&#128293;</div>
        <div class="gc-body">
          <div class="gc-title">火影忍者Online</div>
          <div class="gc-sub">huoying.qq.com</div>
        </div>
        <span class="gc-online" id="onlineFire"><i class="dot"></i><b>--</b></span>
        <div class="gc-go">&#8250;</div>
      </div>
      <div class="game-card" onclick="launchGame('https://www.4399.com/', '4399小游戏', '4399')">
        <div class="gc-emoji">&#127918;</div>
        <div class="gc-body">
          <div class="gc-title">4399小游戏</div>
          <div class="gc-sub">www.4399.com</div>
        </div>
        <span class="gc-online" id="onlineMini"><i class="dot"></i><b>--</b></span>
        <div class="gc-go">&#8250;</div>
      </div>
    </div>

    <div class="classic-scene" aria-hidden="true"></div>
    <div class="quick">
      <button class="pill" id="btnJoinGroup" onclick="joinQQGroup()">&#128172; 加入QQ群</button>
      <button class="pill" onclick="openSite()">&#127760; 官方网站</button>
      <button class="pill" id="btnBanPanel" onclick="openBanPanel()">&#128737; 禁用 / 解禁</button>
      <button class="pill" id="btnAnnouncement" onclick="openAnnouncements()">&#128227; 资讯<span class="pill-badge" id="noticeBadge"></span></button>

    </div>
  </main>

  <footer class="bottombar">
    <button class="settings-btn" id="btnSettings">&#9881; 设置</button>
    <span class="ver">v${CURRENT_VERSION}</span>
  </footer>

  <div class="sheet-top-catch" id="sheetTopCatch"></div>
  <div class="sheet-mask" id="sheetMask"></div>
  <section class="sheet" id="sheet">
    <div class="sheet-head">
      <div class="sheet-title"><span class="sheet-ico">&#9881;</span><span>设置</span></div>
      <button class="sheet-close" id="btnSheetClose">&#10005;</button>
    </div>
    <div class="sheet-body">
      <div class="sec-title">主题</div>
      <div class="sheet-group">
        <button type="button" id="activityChoice" hidden onclick="setTheme(this.dataset.theme)">
          <span>活动主题</span><strong></strong>
        </button>
        <div class="theme-grid" id="themeGrid"></div>
      </div>

      <div class="sec-title">游戏</div>
      <div class="sheet-group">
        <div class="field-label">Flash 版本</div>
        <div class="sel-row">
          <select class="sel" id="flashSelect" onchange="changeFlash(this.value)">
            <option value="system">国内版 34.0.0.376（默认）</option>
          </select>

          <button class="info-btn" onclick="openHelp('flash')" title="Flash 版本说明">说明</button>
        </div>
        <div class="field-label classic-entry">游戏入口</div>
        <div class="sel-row classic-entry">
          <select class="sel" id="gameEntrySel" onchange="changeGameEntry(this.value)">
            <option value="qqgame">QQ游戏大厅（默认）</option>
            <option value="official">官网</option>
          </select>
          <button class="info-btn" onclick="openHelp('gameEntry')" title="游戏入口说明">说明</button>
        </div>
      </div>

      <div class="sec-title">画面</div>
      <div class="sheet-group">
        <div class="field-label">画面画质</div>
        <div class="sel-row">
          <select class="sel" id="qualitySel" onchange="changeFlashQuality(this.value)">
            <option value="low">低（默认）</option>
            <option value="medium">中</option>
            <option value="high">高</option>
          </select>
          <button class="info-btn" onclick="openHelp('quality')" title="游戏画面画质说明">说明</button>
        </div>
        <div class="field-label">渲染分辨率</div>
        <div class="sel-row">
          <select class="sel" id="renderModeSel" onchange="changeRenderMode(this.value)"></select>
          <button class="info-btn" onclick="openHelp('render')" title="渲染分辨率说明">说明</button>
        </div>
      </div>

      <div class="sec-title">性能</div>
      <div class="sheet-group">
        <div class="row" style="margin-top:0">
          <span class="row-label">强制启用 GPU</span>
          <button class="info-btn" onclick="openHelp('gpu')" title="强制启用 GPU 说明">说明</button>
          <label class="switch">
            <input type="checkbox" id="gpuChk" onchange="toggleForceGpu(this.checked)">
            <span class="track"></span>
          </label>
        </div>
        <div class="row">
          <span class="row-label">高性能电源计划</span>
          <button class="info-btn" onclick="openHelp('power')" title="高性能电源计划说明">说明</button>
          <label class="switch">
            <input type="checkbox" id="powerChk" onchange="toggleBoostPower(this.checked)">
            <span class="track"></span>
          </label>
        </div>
        <div class="row">
          <span class="row-label">资源本地缓存</span>
          <button class="info-btn" onclick="openHelp('cache')" title="资源本地缓存说明">说明</button>
          <label class="switch">
            <input type="checkbox" id="cacheChk" onchange="toggleAssetCache(this.checked)">
            <span class="track"></span>
          </label>
        </div>
        <div class="row">
          <span class="row-label">后台内存裁剪</span>
          <button class="info-btn" onclick="openHelp('trimMemory')" title="后台内存裁剪说明">说明</button>
          <label class="switch">
            <input type="checkbox" id="trimChk" onchange="toggleTrimMemory(this.checked)">
            <span class="track"></span>
          </label>
        </div>
        <div class="row">
          <span class="row-label">兼容模式</span>
          <button class="info-btn" onclick="openHelp('software')" title="兼容模式说明">说明</button>
          <label class="switch">
            <input type="checkbox" id="swChk" onchange="toggleSoftwareRender(this.checked)">
            <span class="track"></span>
          </label>
        </div>
      </div>

      <div class="sec-title">抓包</div>
      <div class="sheet-group">
        <div class="sel-row">
          <select class="sel" id="captureModeSel" onchange="changeCaptureMode(this.value)">
            <option value="off">关闭</option>
            <option value="stats">组织积分统计（Excel）</option>
            <option value="quiz">火影题库收集（忍者测验）</option>
            <option value="miao">火影题库收集（喵问答）</option>
            <option value="shop">活动收集（商城特惠）</option>
            <option value="caiqi">活动收集（彩旗献礼）</option>
            <option value="battlefield">活动收集（战场的召唤）</option>
            <option value="carnival">活动收集（超级嘉年华）</option>
            <option value="carnival-lucky">活动收集（超级嘉年华·幸运抽奖）</option>
            <option value="muye-shopping">活动收集（木叶购物节）</option>
            <option value="goal">资源采集（战力、体力、封印之卷）</option>
            <option value="full">游戏全量捕获（开发分析）</option>

          </select>
          <button class="info-btn" onclick="openHelp('capture')" title="抓包模式说明">说明</button>
        </div>
        <div class="row">
          <span class="row-label">抓包缓存<span class="row-hint" id="capInfo">统计中…</span></span>
          <button class="info-btn" onclick="clearCaptures()" title="删除已抓取的 netlog 文件">清理</button>
        </div>
      </div>

      <div class="sec-title" id="secMaintenance">清理与维护</div>
      <div class="sheet-group">
        <div class="row" style="margin-top:0">
          <span class="row-label">数据目录</span>
          <button class="info-btn" onclick="openHelp('dataDir')" title="数据目录说明">说明</button>
          <button class="info-btn" onclick="changeDataDir()" title="更改 / 放到安装目录旁 / 恢复默认 / 打开目录">更改</button>
        </div>
        <div class="row" style="margin-top:-4px">
          <span class="row-hint" id="dataDirPath" style="display:block;width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">读取中…</span>
        </div>
        <div class="row">
          <span class="row-label">磁盘占用<span class="row-hint" id="maintSummary">点击「扫描」查看各项占用</span></span>
          <button class="info-btn" onclick="scanMaintenance()" id="maintScanBtn">扫描</button>
        </div>
        <div id="maintList"></div>
        <div class="row" id="maintActions" style="display:none">
          <span class="row-label">可释放<span class="row-hint" id="maintFree">0 B</span></span>
          <button class="info-btn" onclick="runMaintenance()" id="maintRunBtn">清理选中</button>
        </div>
      </div>


      <div class="sec-title" id="secShortcuts">快捷键</div>
      <div class="sheet-group">
        <div class="row" style="margin-top:0">
          <span class="row-label">游戏窗口快捷键</span>
          <button class="info-btn" onclick="openHelp('shortcuts')" title="快捷键说明">说明</button>
          <button class="info-btn classic-entry" onclick="openShortcutSheet()">设置</button>
        </div>
      </div>
    </div>
  </section>

  <!-- 快捷键设置：盖在设置面板之上，关闭后回到设置，关闭设置才回到启动器 -->
  <div class="sheet-mask shortcut-mask" id="shortcutMask"></div>
  <section class="sheet shortcut-sheet" id="shortcutSheet">
    <div class="sheet-head">
      <div class="sheet-title"><span class="sheet-ico">&#9000;</span><span>快捷键设置</span></div>
      <button class="sheet-close" id="btnShortcutClose">&#10005;</button>
    </div>
    <div class="sheet-body">
      <div class="row-hint" id="shortcutHint" style="margin:0 2px 8px;">点击按键后按下新组合；Esc 取消。灰色「固定」不可修改。</div>
      <div id="shortcutList" class="shortcut-list"></div>
      <div class="row" style="margin-top:14px">
        <span class="row-label">恢复全部默认键位</span>
        <button class="info-btn" onclick="resetShortcuts()">恢复默认</button>
      </div>
    </div>
  </section>

  <div class="help-mask" id="helpMask"></div>
  <section class="help-card" id="helpCard" role="dialog" aria-modal="true" aria-labelledby="helpTitle">
    <div class="help-head">
      <span id="helpTitle"></span>
      <button class="sheet-close" id="btnHelpClose" aria-label="关闭说明">&#10005;</button>
    </div>
    <div class="help-body guide" id="helpBody"></div>
  </section>

  <div class="help-mask" id="noticeMask"></div>
  <section class="help-card" id="noticeCard">
    <div class="help-head">
      <span>资讯中心</span>
      <button class="sheet-close" id="btnNoticeClose">&#10005;</button>
    </div>
    <div class="help-body" id="noticeBody"></div>
  </section>

  <div class="help-mask" id="banMask"></div>
  <section class="help-card ban-card" id="banCard" role="dialog" aria-modal="true" aria-labelledby="banTitle" aria-describedby="banHint">
    <div class="help-head">
      <span id="banTitle">账号禁用申请</span>
      <button class="sheet-close" id="btnBanClose" aria-label="关闭申请" title="关闭申请">&#10005;</button>
    </div>
    <div class="ban-tabs">
      <button class="ban-tab active" id="banTabBan" type="button">申请禁用</button>
      <button class="ban-tab" id="banTabUnban" type="button">申请解禁</button>
    </div>
    <div class="ban-hint" id="banHint"></div>
    <div class="ban-field">
      <label for="banTarget">QQ 账号</label>
      <input class="ban-input" id="banTarget" inputmode="numeric" placeholder="要禁用 / 解禁的 QQ 号" autocomplete="off">
    </div>
    <div class="ban-field">
      <label id="banReasonLabel" for="banReason">禁用原因</label>
      <input class="ban-input" id="banReason" maxlength="200" placeholder="请填写禁用原因" autocomplete="off">
    </div>
    <div class="ban-field">
      <label for="banContactValue">本人联系方式<span class="ban-contact-note">（QQ 和电话二选一）</span></label>
      <div class="ban-contact-row">
        <select class="ban-input ban-contact-type" id="banContactType" aria-label="联系方式类型">
          <option value="qq">联系QQ</option>
          <option value="phone">联系电话</option>
        </select>
        <input class="ban-input" id="banContactValue" placeholder="请输入联系QQ" autocomplete="off">
      </div>
    </div>
    <button class="ban-submit" id="banSubmit" type="button">提交禁用申请</button>
    <div class="ban-msg" id="banMsg" role="status"></div>
  </section>

  <script>
    const { ipcRenderer, shell } = require('electron');

    // 隐藏入口：启动器空白处输入触发词，打开隐藏设置（触发词不写明文）
    const hiddenWord = String.fromCharCode(107, 105, 114, 105, 116, 111);
    let hiddenBuf = '';
    let hiddenTimer = null;
    window.addEventListener('keydown', function (e) {
      const el = document.activeElement;
      const tag = el && el.tagName ? String(el.tagName).toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el && el.isContentEditable)) {
        hiddenBuf = '';
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) { hiddenBuf = ''; return; }
      if (e.key && e.key.length === 1) {
        hiddenBuf = (hiddenBuf + e.key.toLowerCase()).slice(-8);
        if (hiddenBuf.slice(-hiddenWord.length) === hiddenWord) {
          hiddenBuf = '';
          ipcRenderer.send('open-hidden-settings');
        }
      }
      clearTimeout(hiddenTimer);
      hiddenTimer = setTimeout(function () { hiddenBuf = ''; }, 3000);
    });
    const THEMES = ${JSON.stringify(THEMES)};
    const SHORTCUT_GROUP_ORDER = ${JSON.stringify(shortcuts.GROUP_ORDER)};
    const SHORTCUT_FIXED = ${JSON.stringify(shortcuts.fixed())};
    let curTheme = '${currentTheme}';
    let offeredTheme = ${JSON.stringify(availableTheme())};
    const regularIds = new Set(${JSON.stringify([...regularBanners])});
    let regularBanner = ${JSON.stringify(regularBanners.has(config.bannerId) ? config.bannerId : launcherGallery.defaultId)};

    function launchGame(url, name, launcherId) { ipcRenderer.send('launch-game', { url: url, name: name, launcherId: launcherId }); }
    function joinQQGroup() {
      const btn = document.getElementById('btnJoinGroup');
      if (btn && btn.dataset.busy === '1') return;
      const label = btn ? btn.textContent : '';
      if (btn) {
        btn.dataset.busy = '1';
        btn.disabled = true;
        btn.textContent = '正在查找可加入的群…';
      }
      const restore = function (text) {
        if (!btn) return;
        btn.disabled = false;
        delete btn.dataset.busy;
        btn.textContent = text || label;
      };
      ipcRenderer.invoke('join-qq-group').then(function (r) {
        if (r && r.busy) return restore(label);
        if (r && r.url) shell.openExternal(r.url);
        if (r && r.full) return restore('群都满了，稍后再试');
        restore(label);
      }).catch(function () {
        shell.openExternal('https://qm.qq.com/q/kHOKaFZRqo');
        restore(label);
      });
    }
    function openSite() { shell.openExternal('http://49.235.142.253/'); }
    function openBanPanel() { openBanModal(); }
    function changeFlash(choice) { ipcRenderer.send('set-flash-choice', choice); }
    function changeCaptureMode(mode) { ipcRenderer.send('set-capture-mode', mode); }
    function toggleForceGpu(on) { ipcRenderer.send('set-force-gpu', on); }
    function toggleBoostPower(on) { ipcRenderer.send('set-boost-power', on); }
    function toggleAssetCache(on) { ipcRenderer.send('set-asset-cache', on); }
    function toggleTrimMemory(on) { ipcRenderer.send('set-trim-memory', on); }
    function changeGameEntry(v) { ipcRenderer.send('set-game-entry', v); }
    function changeFlashQuality(v) { ipcRenderer.send('set-flash-quality', v); }
    function changeRenderMode(v) { ipcRenderer.send('set-render-config', v); }
    function changeUiScale(v) { ipcRenderer.send('set-ui-scale', v); }
    function toggleSoftwareRender(on) { ipcRenderer.send('set-software-render', on); }
    function refreshStorageInfo() { ipcRenderer.send('get-storage-info'); }
    function clearCaptures() { ipcRenderer.send('clear-captures'); }

    function escapeHtml(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    var maintItems = [];
    var maintViews = [];

    // 把同类未使用的会话分区合并成一条，并隐藏空项，避免列表被几十行碎片撑长
    function buildMaintViews(list) {
      var views = [];
      var group = null;
      var emptyCount = 0;
      (list || []).forEach(function (item) {
        if (!item) return;
        var isPartition = String(item.id || '').indexOf('partition:') === 0;
        if (isPartition && !item.locked) {
          if (!group) {
            group = { kind: 'group', label: '未使用会话分区', desc: '开过但没登录的窗口留下的，可整组清理',
              bytes: 0, count: 0, ids: [], locked: false, confirm: false };
            views.push(group);
          }
          group.bytes += item.bytes || 0;
          group.count += item.count || 0;
          group.ids.push(item.id);
          return;
        }
        if (!item.locked && !(item.bytes > 0) && !(item.count > 0)) { emptyCount++; return; }
        views.push({ kind: 'item', label: item.label, desc: item.desc, bytes: item.bytes || 0,
          count: item.count || 0, ids: [item.id], locked: !!item.locked, confirm: !!item.confirm });
      });
      if (group) group.label = '未使用会话分区（' + group.ids.length + ' 个）';
      return { views: views, emptyCount: emptyCount };
    }

    function renderMaintenance(list) {
      maintItems = list || [];
      var built = buildMaintViews(maintItems);
      maintViews = built.views;
      var box = document.getElementById('maintList');
      var actions = document.getElementById('maintActions');
      if (!box) return;
      if (!maintViews.length) {
        box.innerHTML = '<div class="row"><span class="row-label">没有可清理的项目</span></div>';
        if (actions) actions.style.display = 'none';
        return;
      }
      var html = maintViews.map(function (view, idx) {
        var checked = !view.locked && !view.confirm && view.bytes > 0;
        var meta = fmtBytes(view.bytes) + (view.count ? ' · ' + view.count + ' 个文件' : '');
        var lock = view.locked ? ' <span class="row-hint">已锁定：账号登录态，保留</span>' : '';
        return '<div class="row">' +
          '<span class="row-label">' + escapeHtml(view.label) + lock +
          '<span class="row-hint">' + escapeHtml(view.desc || '') + '</span>' +
          '<span class="row-hint">' + meta + '</span></span>' +
          '<input type="checkbox" class="chk" data-idx="' + idx + '"' +
          (checked ? ' checked' : '') + (view.locked || !(view.bytes > 0) ? ' disabled' : '') +
          ' onchange="updateMaintSummary()">' +
          '</div>';
      }).join('');
      if (built.emptyCount) {
        html += '<div class="row"><span class="row-label">' +
          '<span class="row-hint">另有 ' + built.emptyCount + ' 项为空，无需清理</span></span></div>';
      }
      box.innerHTML = html;
      if (actions) actions.style.display = '';
      updateMaintSummary();
    }

    function updateMaintSummary() {
      var total = 0;
      var boxes = document.querySelectorAll('#maintList .chk');
      for (var i = 0; i < boxes.length; i++) {
        if (!boxes[i].checked) continue;
        var view = maintViews[Number(boxes[i].dataset.idx)];
        if (view) total += view.bytes || 0;
      }
      var free = document.getElementById('maintFree');
      if (free) free.textContent = fmtBytes(total);
    }

    function scanMaintenance(keepSummary) {
      var btn = document.getElementById('maintScanBtn');
      var summary = document.getElementById('maintSummary');
      if (btn) { btn.disabled = true; btn.textContent = '扫描中…'; }
      if (!keepSummary && summary) summary.textContent = '扫描中…';
      ipcRenderer.invoke('maintenance-scan').then(function (list) {
        renderMaintenance(list);
        if (!keepSummary && summary) {
          var total = (list || []).reduce(function (s, x) { return s + (x.bytes || 0); }, 0);
          summary.textContent = '共 ' + fmtBytes(total) + '，勾选后清理';
        }
      }).catch(function () {
        if (summary) summary.textContent = '扫描失败';
      }).finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = '扫描'; }
      });
    }

    function runMaintenance() {
      var ids = [];
      var boxes = document.querySelectorAll('#maintList .chk');
      for (var i = 0; i < boxes.length; i++) {
        if (!boxes[i].checked) continue;
        var view = maintViews[Number(boxes[i].dataset.idx)];
        if (view && !view.locked) ids = ids.concat(view.ids || []);
      }
      if (!ids.length) return;
      if (!window.confirm('确认清理选中的 ' + ids.length + ' 项？此操作不可撤销。')) return;
      var btn = document.getElementById('maintRunBtn');
      if (btn) { btn.disabled = true; btn.textContent = '清理中…'; }
      ipcRenderer.invoke('maintenance-run', ids).then(function (res) {
        var failed = ((res && res.results) || []).filter(function (r) { return !r.ok; }).length;
        scanMaintenance(true);
        var summary = document.getElementById('maintSummary');
        if (summary) {
          summary.textContent = '已释放 ' + fmtBytes((res && res.freed) || 0) +
            (failed ? '，' + failed + ' 项失败（可能被占用）' : '');
        }
      }).catch(function () {
        var summary = document.getElementById('maintSummary');
        if (summary) summary.textContent = '清理失败';
      }).finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = '清理选中'; }
      });
    }

    // ---------- 数据目录（一个「更改」按钮收下所有选项） ----------
    // 路径太长时中间省略（保留盘符和末尾目录名），悬停看全路径
    function shortPath(p, max) {
      var LIMIT = max || 40;
      if (!p || p.length <= LIMIT) return p;
      var tail = 20;
      var head = Math.max(6, LIMIT - tail - 1);
      return p.slice(0, head) + '…' + p.slice(-tail);
    }
    function renderDataDir(info) {
      var el = document.getElementById('dataDirPath');
      if (!el) return;
      if (!info || !info.current) { el.textContent = '读取失败'; return; }
      var text = info.current;
      if (info.migrating) text += '（重启后迁移到 ' + info.pending + '）';
      el.textContent = shortPath(text, 40);
      el.title = text;
    }

    function refreshDataDir() {
      ipcRenderer.invoke('data-dir-info').then(renderDataDir).catch(function () {});
    }
    function handleDataDirResult(r) {
      if (!r || r.canceled) return;
      if (!r.ok) { window.alert('切换失败：' + (r.error || '未知原因')); return; }
      refreshDataDir();
      if (r.opened) return;
      if (r.needRestart &&
          window.confirm('数据目录已登记为：' + r.target +
            '。需要重启启动器完成迁移：会把数据复制到新位置，并清空原位置的数据。现在重启？')) {
        ipcRenderer.invoke('data-dir-restart');
      } else if (r.needRestart) {
        window.alert('已记录，下次启动启动器时自动迁移。');
      }
    }
    function changeDataDir() {
      ipcRenderer.invoke('data-dir-menu').then(handleDataDirResult).catch(function () {});
    }
    refreshDataDir();



    var shortcutList = [];
    var shortcutCaptureId = '';
    var shortcutKeyHandler = null;
    var SC_HINT = '点击按键后按下新组合；Esc 取消';

    function renderShortcuts(list) {
      if (!list) {
        ipcRenderer.invoke('get-shortcuts').then(function (data) {
          renderShortcuts(data || []);
        }).catch(function () { /* ignore */ });
        return;
      }
      shortcutList = list;
      var box = document.getElementById('shortcutList');
      if (!box) return;
      var groups = SHORTCUT_GROUP_ORDER || ['标签与账号', '窗口'];
      var html = '';
      groups.forEach(function (g) {
        var acts = (shortcutList || []).filter(function (item) { return (item.group || '窗口') === g; });
        var fixes = (SHORTCUT_FIXED || []).filter(function (item) { return item.group === g; });
        if (!acts.length && !fixes.length) return;
        html += '<div class="shortcut-group"><div class="shortcut-group-title">' + escapeHtml(g) + '</div>';
        acts.forEach(function (item) {
          html += '<div class="shortcut-row">' +
            '<span class="shortcut-row-label">' + escapeHtml(item.label) + '</span>' +
            '<button class="sc-key editable" data-sid="' + escapeHtml(item.id) + '" onclick="captureShortcut(this)">' +
            escapeHtml(item.chord) + '</button>' +
            '</div>';
        });
        fixes.forEach(function (item) {
          html += '<div class="shortcut-row">' +
            '<span class="shortcut-row-label">' + escapeHtml(item.label) +
            '<span class="shortcut-fixed-tag">固定</span></span>' +
            '<span class="sc-key fixed">' + escapeHtml(item.keys) + '</span>' +
            '</div>';
        });
        html += '</div>';
      });
      box.innerHTML = html;
    }

    function setShortcutHint(text) {
      var el = document.getElementById('shortcutHint');
      if (el) el.textContent = text || SC_HINT;
    }

    function removeShortcutHandler() {
      if (shortcutKeyHandler) {
        window.removeEventListener('keydown', shortcutKeyHandler, true);
        shortcutKeyHandler = null;
      }
    }

    function cancelShortcut() {
      removeShortcutHandler();
      shortcutCaptureId = '';
      setShortcutHint(SC_HINT);
      renderShortcuts(shortcutList);
    }

    function shortcutKeyName(e) {
      var key = e.key || '';
      if (!key) return '';
      if (key === ' ' || key === 'Spacebar') return 'Space';
      if (key === 'Esc') return 'Esc';
      if (key.length === 1) return key.toUpperCase();
      return key;
    }

    function chordFromEvent(e) {
      var key = shortcutKeyName(e);
      if (!key) return '';
      var parts = [];
      if (e.ctrlKey) parts.push('Ctrl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      parts.push(key);
      return parts.join('+');
    }

    function captureShortcut(btn) {
      var id = btn && btn.dataset ? btn.dataset.sid : '';
      if (!id) return;
      if (shortcutCaptureId === id) { cancelShortcut(); return; }
      if (shortcutCaptureId) {
        cancelShortcut();
        btn = Array.from(document.querySelectorAll('#shortcutList .sc-key.editable')).find(function (el) {
          return el.dataset.sid === id;
        });
        if (!btn) return;
      }
      shortcutCaptureId = id;
      btn.textContent = '按下新组合…';
      setShortcutHint('按下新组合…（Esc 取消）');
      shortcutKeyHandler = function (e) {
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation();
          cancelShortcut();
          return;
        }
        if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta') {
          e.preventDefault(); e.stopPropagation();
          return;
        }
        e.preventDefault(); e.stopPropagation();
        var chord = chordFromEvent(e);
        if (!chord) return;
        ipcRenderer.invoke('set-shortcut', shortcutCaptureId, chord).then(function (res) {
          if (res && res.ok) {
            removeShortcutHandler();
            shortcutCaptureId = '';
            setShortcutHint('已保存：' + chord);
            renderShortcuts(res.list);
          } else {
            setShortcutHint('不可用：' + ((res && res.error) || '未知错误'));
            var cur = document.querySelector('#shortcutList .sc-key[data-sid="' + shortcutCaptureId + '"]');
            if (cur) cur.textContent = '按下新组合…';
          }
        }).catch(function () {
          setShortcutHint('保存失败');
        });
      };
      window.addEventListener('keydown', shortcutKeyHandler, true);
    }

    function resetShortcuts() {
      cancelShortcut();
      ipcRenderer.invoke('reset-shortcuts').then(function (list) {
        setShortcutHint('已恢复默认');
        renderShortcuts(list || []);
      }).catch(function () { setShortcutHint('恢复默认失败'); });
    }

    function fmtBytes(n) {
      n = n || 0;
      if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
      if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
      if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
      return n + ' B';
    }
    function setTheme(t) { ipcRenderer.send('set-theme', t); }

    function applyTheme(t, offered) {
      if (offered !== undefined) offeredTheme = offered;
      document.body.dataset.theme = t;
      const activity = document.getElementById('activityChoice');
      activity.hidden = !offeredTheme;
      activity.dataset.theme = offeredTheme;
      activity.querySelector('strong').textContent = offeredTheme ? THEMES[offeredTheme].name : '';
      const previousBanner = THEMES[curTheme].bannerId;
      const th = THEMES[t] || THEMES.mint;
      const r = document.documentElement.style;
      r.setProperty('--bg', th.bg);
      r.setProperty('--panel', th.panel);
      r.setProperty('--border', th.panelBorder);
      r.setProperty('--text', th.text);
      r.setProperty('--sub', th.sub);
      r.setProperty('--accent', th.accent);
      r.setProperty('--accent2', th.accent2);
      r.setProperty('--accentText', th.accentText);
      var toRgba = function (hex, a) {
        var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
        if (!m) return 'rgba(0,0,0,' + a + ')';
        var n = parseInt(m[1], 16);
        return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
      };
      r.setProperty('--accentSoft', toRgba(th.accent, 0.10));
      r.setProperty('--accentSoft2', toRgba(th.accent, 0.18));
      r.setProperty('--shadowColor', toRgba(th.accent, 0.16));
      var isLight = function (hex) {
        var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
        if (!m) return true;
        var n = parseInt(m[1], 16);
        return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) > 150;
      };
      var darkTheme = isLight(th.text);
      r.setProperty('color-scheme', darkTheme ? 'dark' : 'light');
      r.setProperty('--menuBg', darkTheme ? mix(th.winBg, '#ffffff', 0.06) : '#ffffff');
      r.setProperty('--menuText', th.text);
      r.setProperty('--hover', th.hover);
      r.setProperty('--shadow', th.shadow);
      // 切换主题时同步更新 iOS Glass 材质变量（避免暗色主题沿用浅色玻璃）
      r.setProperty('--glass', darkTheme ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.68)');
      r.setProperty('--glassStrong', darkTheme ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.86)');
      r.setProperty('--glassBorder', darkTheme ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.82)');
      r.setProperty('--glassHi', darkTheme ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.92)');
      r.setProperty('--glassShadow', darkTheme ? 'rgba(0,0,0,0.36)' : 'rgba(52,89,83,0.10)');
      r.setProperty('--sheet', darkTheme ? 'rgba(22,28,35,0.94)' : 'rgba(250,253,252,0.94)');
      r.setProperty('--sheetShadow', darkTheme ? 'rgba(0,0,0,0.50)' : 'rgba(36,66,61,0.16)');
      r.setProperty('--mask', darkTheme ? 'rgba(0,0,0,0.45)' : 'rgba(25,45,42,0.16)');
      r.setProperty('--chip', darkTheme ? 'rgba(255,255,255,0.09)' : 'rgba(84,116,110,0.08)');
      r.setProperty('--chipHover', darkTheme ? 'rgba(255,255,255,0.15)' : 'rgba(84,116,110,0.14)');
      r.setProperty('--track', darkTheme ? 'rgba(255,255,255,0.16)' : 'rgba(84,116,110,0.14)');
      r.setProperty('--glow1', darkTheme ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.78)');
      r.setProperty('--glow2', darkTheme ? 'rgba(120,200,185,0.10)' : 'rgba(166,218,207,0.28)');
      r.setProperty('--glow3', darkTheme ? 'rgba(150,190,220,0.09)' : 'rgba(190,225,232,0.24)');
      closeSelectMenus();
      const cards = document.querySelectorAll('#themeGrid .theme-card, #activityChoice');
      for (let i = 0; i < cards.length; i++) {
        const activeCard = cards[i].dataset.theme === t;
        cards[i].classList.toggle('active', activeCard);
        cards[i].setAttribute('aria-pressed', String(activeCard));
      }
      curTheme = t;
      if (previousBanner !== th.bannerId) syncBanner();
    }

    // 底色相对亮度判断：暗色主题的卡片标签要用浅色字
    function isDarkColor(hex) {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
      if (!m) return false;
      const n = parseInt(m[1], 16);
      const r = (n >> 16) & 255, g2 = (n >> 8) & 255, b = n & 255;
      return (0.299 * r + 0.587 * g2 + 0.114 * b) < 140;
    }

    // 与指定颜色混合，用于从主题色派生实色菜单背景
    function mix(hex, target, ratio) {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
      const t = /^#?([0-9a-f]{6})$/i.exec(String(target || ''));
      if (!m || !t) return hex;
      const a = parseInt(m[1], 16), b = parseInt(t[1], 16);
      const ch = function (shift) {
        const x = (a >> shift) & 255, y = (b >> shift) & 255;
        return Math.round(x * (1 - ratio) + y * ratio);
      };
      return '#' + [ch(16), ch(8), ch(0)].map(function (v) { return v.toString(16).padStart(2, '0'); }).join('');
    }

    (function buildThemeGrid() {
      const g = document.getElementById('themeGrid');
      Object.keys(THEMES).forEach(function (k) {
        const th = THEMES[k];
        if (th.event) return;
        const c = document.createElement('button');
        c.type = 'button';
        c.className = 'theme-card';
        c.dataset.theme = k;
        c.style.background = th.bg;
        if (isDarkColor(th.winBg)) c.classList.add('dark');
        c.setAttribute('aria-label', '切换主题：' + th.name);
        c.setAttribute('aria-pressed', 'false');
        c.innerHTML = '<span>' + th.name + '</span>';
        c.onclick = function () { setTheme(k); };
        g.appendChild(c);
      });
    })();

    const sheet = document.getElementById('sheet');
    const mask = document.getElementById('sheetMask');
    const shortcutMask = document.getElementById('shortcutMask');
    const shortcutSheet = document.getElementById('shortcutSheet');
    function openSheet() {
      if (document.body.classList.contains('wide')) {
        window.dispatchEvent(new CustomEvent('launcher-page', { detail: 'settings' }));
      } else {
        sheet.classList.add('open');
        mask.classList.add('open');
        document.body.classList.add('sheet-open');
      }
      refreshStorageInfo();
      renderShortcuts();
      syncSelectLabels();
    }
    function closeSheet() {
      closeShortcutSheet();
      stopSheetScroll();
      sheet.classList.remove('open');
      mask.classList.remove('open');
      document.body.classList.remove('sheet-open');
      cancelShortcut();
      closeSelectMenus();
    }
    function openShortcutSheet() {
      cancelShortcut();
      renderShortcuts();
      if (shortcutMask) shortcutMask.classList.add('open');
      if (shortcutSheet) shortcutSheet.classList.add('open');
    }
    function closeShortcutSheet() {
      stopSheetScroll();
      cancelShortcut();
      if (shortcutMask) shortcutMask.classList.remove('open');
      if (shortcutSheet) shortcutSheet.classList.remove('open');
    }

    // ---------- 设置 / 快捷键面板平滑滚动 ----------
    // 滚轮落在面板头部、底部留白或遮罩上也滚动最上层那个面板；
    // 用 rAF 缓动让滚轮/触控板滚动有惯性、不跳一格，且滚到底会精确停在最大位置。
    var scrollerMap = new WeakMap();
    function scrollerFor(body) {
      if (!body) return null;
      var sc = scrollerMap.get(body);
      if (sc) return sc;
      var target = null;
      var raf = 0;
      var last = 0;
      var maxOf = function () { return Math.max(0, body.scrollHeight - body.clientHeight); };
      var tick = function (ts) {
        var max = maxOf();
        if (target == null) target = body.scrollTop;
        if (target > max) target = max;
        if (target < 0) target = 0;
        var cur = body.scrollTop;
        var diff = target - cur;
        if (Math.abs(diff) < 0.6) {
          body.scrollTop = target;
          raf = 0; last = 0; target = null;
          return;
        }
        var dt = last ? Math.min(48, Math.max(8, ts - last)) : 16;
        last = ts;
        body.scrollTop = cur + diff * (1 - Math.exp(-dt / 70));
        raf = requestAnimationFrame(tick);
      };
      sc = {
        by: function (delta) {
          if (!delta) return;
          if (!raf) {
            target = body.scrollTop;
            last = 0;
            raf = requestAnimationFrame(tick);
          }
          var max = maxOf();
          var base = target == null ? body.scrollTop : target;
          target = Math.max(0, Math.min(max, base + delta));
        },
        stop: function () {
          if (raf) cancelAnimationFrame(raf);
          raf = 0; last = 0; target = null;
        }
      };
      scrollerMap.set(body, sc);
      return sc;
    }
    function activeSheetBody() {
      if (shortcutSheet && shortcutSheet.classList.contains('open')) return shortcutSheet.querySelector('.sheet-body');
      if (sheet.classList.contains('open') || document.body.dataset.page === 'settings') return sheet.querySelector('.sheet-body');
      return null;
    }
    function stopSheetScroll() {
      [sheet, shortcutSheet].forEach(function (el) {
        if (!el) return;
        var body = el.querySelector('.sheet-body');
        var sc = body && scrollerMap.get(body);
        if (sc) sc.stop();
      });
    }
    function onSheetWheel(e) {
      var body = activeSheetBody();
      if (!body) return;
      e.preventDefault();
      var delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 18;            // 行模式
      else if (e.deltaMode === 2) delta *= body.clientHeight || 400; // 页模式
      scrollerFor(body).by(delta);
    }
    [sheet, shortcutSheet, mask, shortcutMask].forEach(function (el) {
      if (!el) return;
      el.addEventListener('wheel', onSheetWheel, { passive: false });
    });
    var btnShortcutClose = document.getElementById('btnShortcutClose');
    if (btnShortcutClose) btnShortcutClose.onclick = closeShortcutSheet;
    if (shortcutMask) shortcutMask.onclick = closeShortcutSheet;
    // 外部请求直接打开设置（如异常退出提示里的「去更改」、游戏窗口「更多」入口）
    ipcRenderer.on('open-settings', function (e, section) {
      openSheet();
      if (!section) return;
      if (section === 'shortcuts' && !document.body.classList.contains('wide')) {
        openShortcutSheet();
        return;
      }
      var labels = { perf: '性能', maintenance: '清理与维护', shortcuts: '快捷键', capture: '抓包' };
      var label = labels[section] || section;
      var body = document.querySelector('#sheet .sheet-body');
      if (!body) return;
      var titles = body.querySelectorAll('.sec-title');
      for (var i = 0; i < titles.length; i++) {
        if (titles[i].textContent.trim() === label) {
          body.scrollTop = Math.max(0, body.scrollTop + titles[i].getBoundingClientRect().top - body.getBoundingClientRect().top - 8);
          break;
        }
      }
    });
    // 点设置面板以外的任何位置（包括标题栏）都关闭面板
    document.addEventListener('mousedown', function (e) {
      if (!sheet.classList.contains('open')) return;
      // 快捷键设置盖在设置之上：先关它，设置保留（关闭设置才回启动器）
      if (shortcutSheet && shortcutSheet.classList.contains('open')) {
        if (shortcutSheet.contains(e.target)) return;
        if (helpMask && helpMask.classList.contains('open')) return;
        closeShortcutSheet();
        return;
      }
      if (sheet.contains(e.target)) return;
      // 自绘下拉的菜单挂在 body 上，点选项不算“面板外”
      if (openSelectMenu && openSelectMenu.contains(e.target)) return;
      if (helpMask && helpMask.classList.contains('open')) return;
      closeSheet();
    }, true);
    // 标题栏是系统拖拽区，事件到不了 DOM：用独立点击层接管
    var sheetTopCatch = document.getElementById('sheetTopCatch');
    if (sheetTopCatch) {
      sheetTopCatch.addEventListener('wheel', onSheetWheel, { passive: false });
      sheetTopCatch.addEventListener('mousedown', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (helpMask && helpMask.classList.contains('open')) {
          closeHelp();
          return;
        }
        if (shortcutSheet && shortcutSheet.classList.contains('open')) {
          closeShortcutSheet();
          return;
        }
        closeSheet();
      });
    }
    // Esc：快捷键设置 → 设置 → 启动器，逐层关闭；正在录制快捷键时由录制逻辑自己取消
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (shortcutCaptureId) return;
      if (helpMask && helpMask.classList.contains('open')) return;
      if (document.getElementById('noticeMask') && document.getElementById('noticeMask').classList.contains('open')) return;
      if (shortcutSheet && shortcutSheet.classList.contains('open')) { closeShortcutSheet(); return; }
      if (sheet && sheet.classList.contains('open')) closeSheet();
    });

    // ---------- 自绘下拉框（避开系统白底下白字，统一主题样式） ----------
    var openSelectWrap = null;
    var openSelectMenu = null;
    var openSelectBtn = null;
    var selectOpenedAt = 0;
    function closeSelectMenus() {
      if (openSelectBtn) {
        openSelectBtn.setAttribute('aria-expanded', 'false');
        openSelectBtn.removeAttribute('aria-activedescendant');
      }
      if (openSelectMenu) openSelectMenu.classList.remove('open');
      if (openSelectWrap) openSelectWrap.classList.remove('open');
      openSelectWrap = null;
      openSelectMenu = null;
      openSelectBtn = null;
    }
    function placeSelectMenu(btn, menu) {
      var r = btn.getBoundingClientRect();
      menu.style.left = Math.round(r.left) + 'px';
      menu.style.width = Math.round(r.width) + 'px';
      menu.style.top = '0px';
      menu.classList.add('open');
      var mh = menu.offsetHeight || 0;
      var below = window.innerHeight - r.bottom - 8;
      var top = (below < mh && r.top > mh + 8) ? (r.top - mh - 6) : (r.bottom + 6);
      menu.style.top = Math.round(top) + 'px';
    }
    function syncSelectLabels() {
      Array.prototype.forEach.call(document.querySelectorAll('select.sel'), function (sel) {
        if (!sel.__selWrap) return;
        var label = sel.__selWrap.querySelector('.sel-label');
        var opt = sel.options[sel.selectedIndex];
        if (label) label.textContent = opt ? opt.textContent : '';
      });
    }
    function enhanceSelect(sel) {
      if (sel.__selWrap) return;
      var wrap = document.createElement('div');
      wrap.className = 'sel-wrap';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sel-btn';
      var label = document.createElement('span');
      label.className = 'sel-label';
      var arrow = document.createElement('span');
      arrow.className = 'sel-arrow';
      btn.appendChild(label);
      btn.appendChild(arrow);
      var menu = document.createElement('div');
      menu.className = 'sel-menu';
      menu.id = sel.id + '-options';
      menu.setAttribute('role', 'listbox');
      btn.setAttribute('aria-controls', menu.id);
      btn.setAttribute('aria-haspopup', 'listbox');
      btn.setAttribute('aria-expanded', 'false');
      if (sel.hasAttribute('aria-label')) btn.setAttribute('aria-label', sel.getAttribute('aria-label'));
      wrap.appendChild(btn);
      sel.parentNode.insertBefore(wrap, sel);
      document.body.appendChild(menu);
      sel.__selWrap = wrap;

      function refreshLabel() {
        var opt = sel.options[sel.selectedIndex];
        label.textContent = opt ? opt.textContent : '';
      }
      function addOption(opt) {
        if (!opt || opt.tagName !== 'OPTION') return;
        var item = document.createElement('div');
        item.className = 'sel-opt' + (opt.value === sel.value ? ' active' : '');
        item.id = menu.id + '-' + opt.index;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(opt.selected));
        item.textContent = opt.textContent;
        if (opt.matches(':disabled')) {
          item.setAttribute('aria-disabled', 'true');
          menu.appendChild(item);
          return;
        }
        item.addEventListener('click', function (ev) {
          ev.stopPropagation();
          sel.value = opt.value;
          try { sel.dispatchEvent(new Event('change')); } catch (e) { /* ignore */ }
          refreshLabel();
          closeSelectMenus();
        });
        menu.appendChild(item);
      }
      function rebuild() {
        menu.innerHTML = '';
        var groups = sel.querySelectorAll('optgroup');
        if (groups.length) {
          Array.prototype.forEach.call(groups, function (g) {
            var title = document.createElement('div');
            title.className = 'sel-group';
            title.textContent = g.label || '';
            menu.appendChild(title);
            Array.prototype.forEach.call(g.children, addOption);
          });
        } else {
          Array.prototype.forEach.call(sel.options, addOption);
        }
        refreshLabel();
      }
      btn.addEventListener('mousedown', function (ev) {
        // 点击时再用 preventScroll 聚焦，避免设置面板自动滚动。
        ev.preventDefault();
      });
      btn.addEventListener('keydown', function (ev) {
        if (ev.key === 'Tab') { closeSelectMenus(); return; }
        var cursor = openSelectMenu === menu ? menu.querySelector('.key-focus') : null;
        if (openSelectMenu === menu && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          if (cursor) cursor.click();
          else closeSelectMenus();
          return;
        }
        if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
        ev.preventDefault();
        if (openSelectMenu !== menu) btn.click();
        var items = Array.from(menu.querySelectorAll('.sel-opt:not([aria-disabled])'));
        if (!items.length) return;
        var i = items.indexOf(cursor || menu.querySelector('.active'));
        var next = items[Math.max(0, Math.min(items.length - 1, i + (ev.key === 'ArrowDown' ? 1 : -1)))];
        if (cursor) cursor.classList.remove('key-focus');
        next.classList.add('key-focus');
        btn.setAttribute('aria-activedescendant', next.id);
        next.scrollIntoView({ block: 'nearest' });
      });
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var willOpen = openSelectWrap !== wrap;
        closeSelectMenus();
        if (willOpen) {
          if (typeof stopSheetScroll === 'function') stopSheetScroll();
          btn.focus({ preventScroll: true });
          btn.setAttribute('aria-expanded', 'true');
          rebuild();
          wrap.classList.add('open');
          placeSelectMenu(btn, menu);
          openSelectWrap = wrap;
          openSelectMenu = menu;
          openSelectBtn = btn;
          selectOpenedAt = Date.now();
        }
      });
      refreshLabel();
    }
    Array.prototype.forEach.call(document.querySelectorAll('select.sel'), enhanceSelect);
    document.addEventListener('mousedown', function (e) {
      if (!openSelectWrap) return;
      if (openSelectWrap.contains(e.target)) return;
      if (openSelectMenu && openSelectMenu.contains(e.target)) return;
      closeSelectMenus();
    });
    window.addEventListener('resize', closeSelectMenus);
    window.addEventListener('blur', closeSelectMenus);
    window.addEventListener('scroll', function (e) {
      if (!openSelectWrap) return;
      if (openSelectMenu && openSelectMenu.contains(e.target)) return;
      // 刚展开的一瞬间忽略滚动（平滑滚动的尾帧 / 布局微调）；之后滚动时让菜单跟着按钮走，而不是直接关掉
      if (Date.now() - selectOpenedAt < 250) return;
      if (openSelectBtn && openSelectMenu) placeSelectMenu(openSelectBtn, openSelectMenu);
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && openSelectWrap) {
        closeSelectMenus();
        e.stopPropagation();
      }
    }, true);

    // ---------- 设置项说明弹层 ----------
    const HELP = {
      flash: {
        title: 'Flash 版本说明',
        html:
          '<span class="h">国内版 34.0.0.376（默认，随安装包内置）</span>' +
          '<p>去掉广告与检测组件的纯净版，版本较新；部分机器可能提示「必要组件缺失 / 地区不相容」。</p>' +
          '<span class="h">国际版（如 32.0.0.344，需导入）</span>' +
          '<p>2.6.1 起安装包只带国内版 34。需要 32 国际版的，在隐藏设置（启动器空白处输入 kirito）里点「导入 Flash DLL」选 <code>pepflashplayer64_32_0_0_344.dll</code>，导入后这里就会出现「国际版 32.0.0.344」。</p>' +

          '<span class="h">怎么选</span>' +
          '<p>默认用国内版 34 即可；遇到不兼容再导入 32 并切换。切换后需重启启动器生效。</p>'
      },

      capture: {
        title: '抓包模式说明',
        html:
          '<span class="h">关闭</span>' +
          '<p>不抓包，性能最好（默认）。</p>' +
          '<span class="h">组织积分统计（Excel）</span>' +
          '<p>重启后进入游戏，依次打开下面 5 个界面（打开即会被记录）：</p>' +
          '<ol>' +
          '<li><span class="step-name">组织成员</span>：组织 → 组织成员</li>' +
          '<li><span class="step-name">本周捐献</span>：组织 → 组织捐献 → 本周捐献</li>' +
          '<li><span class="step-name">叛忍数据</span>：大和 → 叛忍再临 → 管理员 → 我的组织 → 查看详情</li>' +
          '<li><span class="step-name">通灵兽献祭</span>：组织 → 组织基地 → 深作 → 组织通灵兽管理员 → 组织通灵兽 → 献祭 → 本周献祭</li>' +
          '<li><span class="step-name">忍战数据</span>：忍界大战参谋（或 跨服忍界大战接引忍者）→ 参与忍界大战（或 参加跨服忍界大战）→ 礼包分配</li>' +
          '</ol>' +
          '<p>抓包期间会略微卡顿，属正常现象。完成后：① 关闭「火影忍者」游戏窗口 ② 托盘图标右键 → 关闭启动器。退出后会自动在桌面「火影组织数据 / 日期」生成 6 张 Excel。</p>' +
          '<span class="h">火影题库收集（忍者测验）</span>' +
          '<p>重启后找考官红豆做「忍者检测」，把 10 道题答完（答错的题也能抓，只是拿不到正确答案）。</p>' +
          '<p>完成后关闭游戏窗口，再走托盘「退出」，会在桌面「火影题库 / 忍者检测_时间.json」生成题库，内容为：题目、四个选项、正确选项。</p>' +
          '<p>因为同一道题的选项顺序每次可能不同，正确选项存的是选项原文，不是 A/B/C/D；本次答错的题正确选项为空字符串。</p>' +
          '<span class="h">火影题库收集（喵问答）</span>' +
          '<p>重启后参加「喵问答」活动，把题答完。退出后在桌面「火影题库 / 喵问答_时间」生成 questions.json 和 images 文件夹。</p>' +
          '<p>每条记录含：题干、四个选项、正确答案（答对才有）、我选的选项、活动加成排除的错误选项、配图路径。带图的题会把图片一起存到 images 里，文件名形如 03_10082.png（题号_资源ID）。</p>' +
          '<p>协议本身不传正确答案（服务端判分），所以答错的题 answer 为空，但 bonusRemoved 一定是错误选项，可用排除法；同一道题多答几轮即可逐步补齐答案。</p>' +
          '<span class="h">活动收集（商城特惠）</span>' +
          '<p>重启后进入游戏，打开「商城特惠」面板，<b>把 16 张商品卡片上下滚动一遍</b>（滚动到哪张，游戏才会去下载哪张的图标），然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>导出到桌面「火影商城特惠 / 商城特惠_时间」，含：商城特惠.json（活动时间、当日窗口、每件商品的每日限购 / 已购 / 剩余 / 折扣价 / 时间范围）、商城特惠.txt（同内容的可读表格，所有时间都带星期）、images 文件夹（商品图标）。</p>' +
          '<p>时间一律按服务器时间（UTC+8）换算，不受本机时区影响；每日限购每天 05:00 刷新，当日窗口即「当天 05:00 ~ 次日 04:59:59」。</p>' +
          '<p>物品图标只能来自游戏真实请求，没法按 ID 拼地址；没滚到的卡片会显示为缺失，重新抓一次并把卡片滚全即可。</p>' +
          '<span class="h">活动收集（彩旗献礼）</span>' +
          '<p>重启后进入游戏，打开「彩旗献礼 → 纪念商店」，<b>把每个商品卡片都悬停一遍</b>（忍者碎片会请求头像，所有商品都会请求图标），然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>导出到桌面「火影彩旗献礼 / 彩旗献礼_时间」，含：彩旗献礼.json（活动时间、每件商品的价格 / 限购 / 说明 / 掉落 / 忍者技能 / 通灵兽属性）、彩旗献礼.txt（按忍者碎片 / 通灵兽 / 礼包 / 技能书 / 材料 / 勾玉分组）、images 文件夹（商品图标）。</p>' +
          '<p>忍者碎片对应的忍者会优先用悬停时请求的头像 ID 校正，避免同名形态（如不同版本的「自来也」「波风水门」）配错技能。</p>' +
          '<span class="h">活动收集（战场的召唤）</span>' +
          '<p>重启后进入游戏，打开「战场的召唤 → 兑换商店」，浏览两边的「波风之力 / 宇智波之力」商品，然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>导出到桌面「火影战场的召唤 / 战场的召唤_时间」，含：战场的召唤.json（活动结束时间、两阵营商品、价格 / 限购 / 兑换内容 / 说明 / 掉落）、战场的召唤.txt（按阵营分组）、images 文件夹（兑换物品图标）。</p>' +
          '<p>价格单位是活动贡献材料「波风之力 / 宇智波之力」，不是元宝或点券；材料本身没有物品名与独立图标。</p>' +
          '<span class="h">活动收集（超级嘉年华）</span>' +
          '<p>重启后进入游戏，打开「超级嘉年华」，分别切到「精选集市」和「超级专享」，<b>把两个页签的商品卡片都滚一遍</b>（滚到哪张，游戏才会去下载哪张的图标），然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>导出到桌面「火影超级嘉年华 / 超级嘉年华_时间」，含：超级嘉年华.json（活动时间、精选集市 / 超级专享两个商店的商品、数量 / 价格 / 限购 / 已购 / 剩余 / 限时）、超级嘉年华.txt（同内容的可读表格）、images 文件夹（商品图标）。</p>' +
          '<p>商品价格同时支持「金币 或 点券」等额支付；价格与限购已按协议 ÷2，名称已逐条核对。</p>' +
          '<span class="h">活动收集（超级嘉年华·幸运抽奖）</span>' +
          '<p>重启后进入游戏，打开「超级嘉年华 → 幸运抽奖」，等棋盘加载完成即可；若倒计时重置后想抓新一轮，重新进入一次幸运抽奖页签（或重开活动面板）让游戏重新请求 1050359，然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>导出到桌面「火影幸运抽奖 / 幸运抽奖_时间」，含：幸运抽奖.json（活动时间、刷新周期、棋盘奖励及每格档位/权重/概率、本盘总权重、5折券概率、累计开抽奖励）、幸运抽奖.txt（同内容的可读表格）、images 文件夹（奖励图标）。</p>' +
          '<p>棋盘共 16 格；协议返回 11 条随机奖励，其余 5 格为固定奖金池百分比点券（1%、5%、10%、15%、30%，响应未单独列出，JSON 中已按游戏内浮窗补充）；刷新周期为 1200 秒（20 分钟）。</p>' +
          '<p>概率按官方公示计算：每格概率 = 权重 ÷ 本盘 16 格权重合计，5折券概率同样按本盘计算；实测每盘总权重会随棋盘变化（不固定为 100），公示未收录且未预记录的奖励不会猜测，档位/权重/概率留空（null）。</p>' +
          '<span class="h">活动收集（木叶购物节）</span>' +
          '<p>重启后进入游戏，打开「木叶购物节」，把 4 个分期页签的商品卡片都浏览/悬停一遍（忍者碎片会请求头像与技能图标），需要消费回馈数据时再打开对应页签，然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>导出到桌面「火影木叶购物节 / 木叶购物节_时间」，含：木叶购物节.json（4 期商品分组、集字兑换、消费回馈、每件商品的价格 / 限购 / 说明 / 掉落 / 忍者技能）、木叶购物节.txt、images 文件夹（商品图标、忍者技能图、忍者头像、货币图与奖励图标）。</p>' +
          '<p>商品图标会先用抓包响应，缺失时从本地资源缓存和官方资源目录补全；忍者技能图同样支持旧资源版本兜底。</p>' +
          '<span class="h">资源采集（战力、体力、封印之卷）</span>' +
          '<p>重启后正常进游戏（建议再打开一次背包，确保抓到物品数量），然后关闭游戏窗口、走托盘「退出」。</p>' +
          '<p>只采集数据、不做任何推算。导出到桌面「火影目标测算 / 目标测算_时间 / 目标测算.json」，含：抓取时间、区服、账号、角色名、等级、注册时间、战力、战力排名、体力药水（恢复 50 点 / 恢复 10 点）与合计点数、封印之卷。</p>' +
          '<p>时间统一按服务器时间（UTC+8）写成「2026-12-11 13:52:18」，不带星期等附加文字，方便直接当数据导入；注册时间取抓到的角色创建时间。没抓到的项留空，并在同目录的「导出诊断.txt」里写明原因。</p>' +
          '<span class="h">游戏全量捕获（开发分析）</span>' +
          '<p>重启后正常玩游戏即可，不会生成 Excel。退出启动器时把本次会话的全部原始网络数据导出到桌面「火影全量抓包 / 时间」，含 net-log（socket 原始字节）、http jsonl 与一份说明.txt。用于以后开发其他抓包模式时分析数据；文件可能较大，分析完可自行删除。</p>' +
          '<span class="h">通用</span>' +

          '<p>切换模式后需重启启动器生效；导出必须走托盘「退出」，直接关窗口会导致数据写不完、导不出。</p>' +
          '<p>抓包缓存可在「抓包 → 抓包缓存 → 清理」一键删除；日志、资源缓存等更多清理项见「清理与维护」。</p>'
      },
      gameEntry: {
        title: '游戏入口说明',
        html:
          '<p>决定游戏窗口打开哪个页面，<b>新开窗口生效</b>。</p>' +
          '<span class="h">QQ游戏大厅入口（默认）</span>' +
          '<p>打开 QQ 游戏大厅内嵌页 <code>minigame.qq.com/.../app_frame/?appid=10190</code>，登录页显示「QQ游戏」。</p>' +
          '<p>好处：登录后更容易抓到 skey 凭证，配合账号栏可以直接一键进游戏；部分机器观感更好。入口偶发失败时会保持大厅入口自动重试，不会自动跳到官网。</p>' +
          '<span class="h">官网入口</span>' +
          '<p>直接打开火影官网 <code>huoying.qq.com</code>，登录页是官网样式。稳定、改动少。</p>' +
          '<span class="h">怎么选</span>' +
          '<p>默认使用 QQ 游戏大厅；如果大厅页面结构改版或你更喜欢官网样式，可在设置里手动切到官网。切回大厅随时可以。</p>'
      },
      quality: {
        title: '游戏画面画质说明',
        html:
          '<p>等同于游戏里右键 Flash 画面 →「品质」→ 低 / 中 / 高，设置一次即可，不用每次进游戏手动调。</p>' +
          '<span class="h">低（默认）</span>' +
          '<p>关闭大部分抗锯齿与平滑处理，角色和场景边缘会明显变硬、变糙，但最省性能，多开 / 低配机器更流畅。</p>' +
          '<span class="h">中</span>' +
          '<p>画质与性能折中，适合想稍微流畅一点、但不想画面太糙的情况。</p>' +
          '<span class="h">高</span>' +
          '<p>保留完整抗锯齿与画面平滑度，角色、场景边缘最细腻，最吃性能。</p>' +
          '<span class="h">生效范围</span>' +
          '<p>对<b>新开的游戏窗口和新标签</b>生效；已经加载完的标签可能保持原画质，需要新开标签才会完全切换。后台标签始终使用低画质，窗口失焦时整窗临时降低，回到前台后活跃标签恢复为你选的画质。</p>' +
          '<p>注意：这是 Flash 的渲染品质，不是分辨率；调到低不会让画面变模糊发虚，主要是去掉了边缘平滑。</p>'
      },
      gpu: {
        title: '强制启用 GPU 说明',
        html:
          '<p>这个开关决定启动时是否加 <code>--ignore-gpu-blacklist</code>（无视显卡驱动的黑名单，强制启用硬件加速）。</p>' +
          '<span class="h">开启（默认）</span>' +
          '<p>优点：页面 / Flash 由显卡渲染，更流畅，CPU 占用更低，多开时更省资源。</p>' +
          '<p>缺点：驱动本身有问题的机器可能出现花屏、闪烁、黑屏、掉帧，甚至启动失败。</p>' +
          '<span class="h">关闭</span>' +
          '<p>优点：交给 Chromium 按官方黑名单判断，稳定性更好，驱动异常的机器不容易花屏 / 崩溃。</p>' +
          '<p>缺点：可能回退到软件渲染，渲染压力转到 CPU，多开或长时间玩更容易卡顿、发热。</p>' +
          '<span class="h">什么时候开 / 关</span>' +
          '<p>默认开着就行。显卡驱动较新、以前没出现过花屏 / 闪烁 → 保持开启。</p>' +
          '<p>出现花屏、闪烁、黑屏、画面撕裂，或启动即崩溃 → 关掉再试。切换后需重启启动器生效。</p>' +
          '<p>如果关掉后仍然卡死，说明驱动本身有问题，请改用下面的「兼容模式」。</p>'
      },
      power: {
        title: '高性能电源计划说明',
        html:
          '<p>Windows 默认电源计划会在低负载时给 CPU 降频省电，游戏里容易出现帧率忽高忽低、战斗瞬间掉帧。开启这个开关后，启动器启动时会自动把系统电源计划切到「高性能」，退出时再切回你原来的计划。</p>' +
          '<span class="h">开启（默认）</span>' +
          '<p>优点：CPU 保持较高频率，帧率更稳，卡顿和掉帧更少，适合打副本、跨服等对流畅度敏感的场景。</p>' +
          '<p>缺点：待机功耗和发热会略高，笔记本用电池时续航会变短。</p>' +
          '<span class="h">关闭</span>' +
          '<p>不修改系统电源计划，完全按 Windows 自己的设置走；适合在意耗电、发热，或者机器本来就很充裕的情况。</p>' +
          '<span class="h">注意</span>' +
          '<p>只切到系统自带的「高性能」计划，不会改任何高级电源参数。退出启动器会自动还原；如果启动器异常退出没来得及还原，在 Windows「电源选项」里手动切回原来的计划即可。切换后需重启启动器生效。</p>'
      },
      cache: {
        title: '资源本地缓存说明',
        html:
          '<p>把游戏的地图贴图、角色/站街 NPC、技能特效、音效、主程序模块这些<b>静态资源</b>缓存到本机。之后同样的资源直接从硬盘读，不再走腾讯的 CDN。</p>' +
          '<span class="h">为什么值得开</span>' +
          '<p>启动器给每个账号用独立的浏览器分区，缓存也跟着分开存。换一个账号就相当于重新下一次（一次游戏大约 70MB）。开启后所有账号共用同一份本地缓存，第二个账号起基本不再下载。</p>' +
          '<span class="h">开启（默认）</span>' +
          '<p>优点：进地图、进战斗、站街加载更快；换账号/清了浏览器缓存也不用重下；省流量。</p>' +
          '<p>缺点：会在磁盘上占空间，缓存目录约 2GB 上限，90 天没访问的文件会自动清理。</p>' +
          '<span class="h">关闭</span>' +
          '<p>所有资源都走原站。适合怀疑缓存导致资源不更新、或磁盘空间紧张时排查。</p>' +
          '<span class="h">注意</span>' +
          '<p>只缓存资源文件，不缓存账号、登录凭证、协议封包，不改游戏逻辑。游戏更新用的 <code>entry.swf</code> / <code>resource.cfg</code> 不会被缓存，所以不会卡住游戏自身的版本更新。</p>' +
          '<p>火影 OL 内部活动的 <code>assets/miniGame</code> / <code>flash/miniGame</code> 资源及 <code>NinjaJigsaw.swf</code> 保留官方加载地址，不经过启动器共享缓存代理，避免影响拼图图片与初始化；其它资源仍使用共享缓存。浏览器自身的 HTTP 缓存按正常规则管理。</p>' +
          '<p>缓存目录：<code>%APPDATA% / naruto-online-launcher / res-cache</code>。开关立即影响后续请求；已加载的旧资源不会自动卸载，需要重新进入游戏，不必清空缓存或账号数据。</p>'
      },
      software: {
        title: '兼容模式说明',
        html:
          '<p>兼容模式即软件渲染：开启后启动参数会加 <code>--disable-gpu</code> 与 <code>--disable-gpu-compositing</code>，完全不走显卡渲染。</p>' +
          '<span class="h">什么时候用</span>' +
          '<p>游戏窗口在打开面板、进入战斗、战斗结算时<strong>直接卡死</strong>，并且「强制启用 GPU」已经关闭也没用 —— 说明显卡驱动本身有问题，这时开软件渲染最有效。</p>' +
          '<span class="h">优点 / 缺点</span>' +
          '<p>优点：绕开显卡驱动，稳定性最好，不容易花屏 / 卡死。</p>' +
          '<p>缺点：渲染压力全部转到 CPU，帧率下降、CPU 占用升高，多开时更明显。</p>' +
          '<span class="h">注意</span>' +
          '<p>开启后「强制启用 GPU」不起作用（软件渲染优先）。切换后需重启启动器生效。</p>' +
          '<p>如果只是偶尔卡一下、能自己恢复，不建议开这个。</p>'
      },
      render: {
        title: '渲染分辨率说明',
        html:
          '<p>决定游戏内部按多少像素渲染，再铺满窗口。越高越清晰，越低越省性能。</p>' +
          '<span class="h">默认 1792×1008</span>' +
          '<p>清晰度和性能比较均衡；配置够就直接选 1920×1080。</p>' +
          '<span class="h">最大化 / 全屏</span>' +
          '<p>缩放倍率会自动取 1/8 步进（1.125 / 1.25 / 1.375 / 1.5…），让地图方块边界落在整数像素上，避免出现细黑线；同时逻辑视口不会超过所选分辨率，不会渲染出多余的黑边。</p>' +
          '<span class="h">注意</span>' +
          '<p>只改渲染像素，不改窗口大小；窗口大小可以自由拖动。</p>'
      },
      uiScale: {
        title: '界面缩放说明',
        html:
          '<p>只影响启动器窗口和游戏窗口的工具栏 / 侧栏 / 弹窗，不影响游戏画面本身。</p>' +
          '<span class="h">自动</span>' +
          '<p>跟随系统 DPI 缩放。</p>' +
          '<span class="h">固定百分比</span>' +
          '<p>高分屏上如果系统放大让界面显得太大，选 100% 可以完全避开系统放大（窗口会偏小）。</p>'
      },
      dataDir: {
        title: '数据目录说明',
        html:
          '<p>账号、登录凭证、游戏缓存、抓包与日志都放在「数据目录」里。默认在 <code>%APPDATA% / naruto-online-launcher</code>，点「更改」可以换。</p>' +
          '<span class="h">「更改」里的选项</span>' +
          '<p><b>选择文件夹…</b>：选任意可写目录。</p>' +
          '<p><b>放到安装目录旁</b>：数据放在安装目录的<b>上一级</b>（例如 <code>D:/Games/NarutoOnlineLauncher-Data</code>），' +
          '不在安装目录<b>里面</b>，所以更新、覆盖安装、卸载都不会动它。装在 <code>C:/Program Files</code> 时没有写权限，会提示换目录。</p>' +
          '<p><b>恢复默认 / 打开目录</b>：已经改过位置时显示「恢复默认」；在默认位置时显示「打开目录」。</p>' +
          '<span class="h">迁移怎么发生</span>' +
          '<p>运行中文件被浏览器占用，所以迁移在<b>下次启动的最早时刻</b>完成：先复制到新位置并校验，成功后清空原位置（只留一个几百字节的 <code>data-dir.json</code> 指路文件）。任何一步失败都会回滚，原位置的数据一个都不动。</p>' +
          '<span class="h">自动清理（只动缓存）</span>' +
          '<p>游戏资源缓存最多保留 <b>2GB</b>、配置表缓存 <b>512MB</b>、抓包保留最新 1 份（3 天 / 500MB）' +
          '，超过才从最旧的文件淘汰。' +
          '<b>登录凭证（Cookies / 会话分区 / accounts.dat）、配置与游戏设置（config.json / Local Storage）永远不会被自动清理。</b></p>'
      },
      maintenance: {
        title: '清理与维护说明',
        html:
          '<p>手动扫描并清理启动器产生的临时数据，不做后台定时任务。</p>' +
          '<span class="h">可清理项</span>' +
          '<p>抓包缓存（netlog / jsonl）、运行日志、Electron 缓存、游戏资源缓存、配置表缓存、奥义视频导入备份、更新临时文件。</p>' +
          '<span class="h">绝对不能删的</span>' +
          '<p>账号与登录凭证（<code>accounts.dat</code>）、配置（<code>config.json</code>）、当前奥义视频（<code>aoyi/videos</code> 与 <code>manifest.json</code>）都不在清理范围内。</p>' +
          '<span class="h">会话分区</span>' +
          '<p><code>Partitions/qq-&lt;QQ号&gt;</code> 是账号登录态。只要该 QQ 还保存在账号列表里，对应分区就显示为锁定、不可勾选、永不删除；其它分区默认不勾选，需要手动选择后才会清理。</p>' +
          '<span class="h">凭证与设置永不自动清理</span>' +
          '<p>Cookies、会话分区、<code>accounts.dat</code>、<code>config.json</code>、Local Storage（游戏内设置）都不在自动清理范围内，只能由你在本页手动勾选后才会动。</p>' +
          '<span class="h">清理后</span>' +
          '<p>删除资源/配置缓存不会损坏游戏，下次进入会自动重新下载；删除日志不影响运行。个别文件被占用时会提示失败，关闭游戏或稍后重试即可。' +
          '「Electron 缓存」「会话分区缓存」清理后立刻又会多出几 MB，这是浏览器运行中正常写入的，不是残留。</p>'
      },
      shortcuts: {
        title: '快捷键说明',
        html:
          '<p>游戏窗口里的快捷键分两组展示：<b>标签与账号</b>、<b>窗口</b>。点设置里的「设置」打开快捷键面板，点一下当前按键再按新组合即可修改；Esc 取消。</p>' +
          '<span class="h">固定快捷键</span>' +
          '<p>带「固定」标记的按键不能改：<code>Alt+1~9</code> 切标签、<code>Ctrl+R</code> 备用刷新、<code>Ctrl+方向键</code> 调透明度/变速、<code>F11</code> 全屏、<code>F9</code> / <code>Ctrl+Shift+B</code> 老板键、<code>Esc</code> 关闭弹层或转给游戏。</p>' +
          '<span class="h">规则</span>' +
          '<p>可改的按键不能和别的动作重复；纯字母/数字（不带 Ctrl/Alt/Shift）会吞掉游戏输入，不允许。冲突会立即提示且不保存；「恢复默认」可一键还原。</p>' +
          '<p>游戏窗口「更多 → 工具 → 操作说明」里显示的是同一份快捷键清单（含固定键），不会出现一边有一边没有。</p>'
      },
      trimMemory: {
        title: '后台内存裁剪说明',
        html:
          '<p>每 2 分钟压缩一次后台窗口和非活跃标签的工作集，降低多开时的内存占用。</p>' +
          '<span class="h">注意</span>' +
          '<p>只处理后台进程，不动当前窗口、GPU 和启动器本身。切回后台窗口时可能有一瞬重新加载，属正常现象。</p>'
      },
      about: {
        title: '关于',
        html:
          '<span class="h">关于启动器</span>' +
          '<p>火影忍者 Online 页游桌面启动器，基于 Electron + PPAPI Flash。</p>' +
          '<span class="h">主要亮点</span>' +
          '<p>多标签 / 多账号、一键启动、凭证自动登录与本地加密、画质与分辨率调节、变速、窗口透明度、老板键、绿色免安装。</p>'
      },
    };

    const helpMask = document.getElementById('helpMask');
    const helpCard = document.getElementById('helpCard');
    // These two overlays share their markup with the classic layout.
    function focusOverlay(card, field) {
      if (card.id !== 'banCard' && !document.body.classList.contains('wide')) return;
      card.returnFocus = document.activeElement;
      document.getElementById(field).focus({preventScroll:true});
    }
    function restoreOverlayFocus(card) {
      const origin = card.returnFocus;
      card.returnFocus = null;
      if (origin && origin.isConnected) origin.focus({preventScroll:true});
    }
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      const card = document.querySelector('#helpCard.open, #banCard.open');
      if (!card || (card.id !== 'banCard' && !document.body.classList.contains('wide'))) return;
      const controls = Array.from(card.querySelectorAll('button, input, select, [tabindex="0"]'))
        .filter(el => !el.disabled && el.offsetWidth);
      const first = controls[0], last = controls[controls.length - 1];
      if (first && (!card.contains(e.target) || e.target === (e.shiftKey ? first : last))) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    });
    function openHelp(key) {
      const h = HELP[key];
      if (!h) return;
      document.getElementById('helpTitle').textContent = h.title;
      document.getElementById('helpBody').innerHTML = h.html;
      document.getElementById('helpBody').scrollTop = 0;
      helpMask.classList.add('open');
      helpCard.classList.add('open');
      focusOverlay(helpCard, 'btnHelpClose');
    }
    function closeHelp() {
      helpMask.classList.remove('open');
      helpCard.classList.remove('open');
      restoreOverlayFocus(helpCard);
    }
    document.getElementById('btnHelpClose').onclick = closeHelp;
    helpMask.onclick = closeHelp;
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeHelp();
    });

    const noticeMask = document.getElementById('noticeMask');
    const noticeCard = document.getElementById('noticeCard');
    const noticeBadge = document.getElementById('noticeBadge');
    function closeNotice() {
      noticeMask.classList.remove('open');
      noticeCard.classList.remove('open');
    }
    // 未读公告数量角标：数量 0 时隐藏
    function setNoticeBadge(count) {
      const n = Number(count) || 0;
      if (n <= 0) { noticeBadge.classList.remove('show'); noticeBadge.textContent = ''; return; }
      noticeBadge.textContent = n > 9 ? '9+' : String(n);
      noticeBadge.classList.add('show');
    }
    let lastNews = null;
    let newsRequest = null;
    let requestedRow = null;
    let stream = null;
    let lastPush = 0;
    let lastSync = 0;
    let lastNoticeFetchAt = 0;
    function syncBanner() {
      window.dispatchEvent(new CustomEvent('launcher-art', { detail: THEMES[curTheme].bannerId || regularBanner }));
    }
    function syncLauncher(data, server) {
      if (!data) return;
      if (data.eventKey && !server) ipcRenderer.send('launcher-event-key', data.eventKey);
      if (server && !stream) {
        stream = new EventSource(new URL('/api/launcher-events', server).href);
        stream.onmessage = function (event) {
          const change = JSON.parse(event.data);
          lastPush = Date.now();
          syncLauncher(change);
        };
      }
      // Don't let a heartbeat already in flight undo a newer push.
      if (server && Date.now() - lastPush < 3000) return;
      if (regularIds.has(data.bannerId)) {
        regularBanner = data.bannerId;
        syncBanner();
      }
      if (data.newsVersion) {
        lastSync = Date.now();
        if (!lastNews || data.newsVersion !== lastNews.newsVersion) refreshNoticeBadge(true, data.newsVersion);
      }
    }
    ipcRenderer.on('launcher-sync', (_, data, server) => syncLauncher(data, server));
    function noticeOpen() {
      return document.body.dataset.page === 'news' || noticeCard.classList.contains('open');
    }
    function showNews(data) {
      const body = document.getElementById('noticeBody');
      const offset = body.scrollTop;
      const latestAt = renderAnnouncements(data);
      if (requestedRow !== null) {
        const row = body.children[requestedRow];
        body.scrollTop = row ? row.offsetTop - body.firstElementChild.offsetTop : 0;
        requestedRow = null;
      } else body.scrollTop = offset;
      if (latestAt > (Number(data.seenAt) || 0)) {
        ipcRenderer.invoke('mark-announcements-read', latestAt).catch(function () {});
      }
      setNoticeBadge(0);
    }
    let queuedVersion = '';
    function refreshNoticeBadge(force, version) {
      if (newsRequest) {
        if (version) queuedVersion = version;
        return newsRequest;
      }
      if (!force && Date.now() - lastNoticeFetchAt < 3000) return;
      lastNoticeFetchAt = Date.now();
      newsRequest = ipcRenderer.invoke('get-announcements').then(function (data) {
        if (!data || data.ok === false || !Array.isArray(data.announcements)) throw new Error('offline');
        const changed = !lastNews || !data.newsVersion || lastNews.newsVersion !== data.newsVersion;
        lastNews = data;
        if (changed) window.dispatchEvent(new CustomEvent('launcher-notices', {detail:data}));
        if (noticeOpen()) {
          if (changed || requestedRow !== null) showNews(data);
        } else {
          setNoticeBadge(data.announcements.filter(item => Number(item.createdAt) > (Number(data.seenAt) || 0)).length);
        }
        if (data.eventsUrl) syncLauncher({}, data.eventsUrl);
      }).catch(function () {
        if (!lastNews) {
          window.dispatchEvent(new CustomEvent('launcher-notices'));
          if (noticeOpen()) document.getElementById('noticeBody').textContent = '暂时无法获取资讯，正在重试…';
        }
      }).finally(function () {
        newsRequest = null;
        const next = queuedVersion;
        queuedVersion = '';
        if (next && (!lastNews || lastNews.newsVersion !== next)) refreshNoticeBadge(true);
      });
      return newsRequest;
    }

    const newsLabels = new Map([
      ['notice', '公告'], ['update', '版本更新'], ['event', '活动前瞻'],
      ['guide', '实用指南'], ['other', '其他资讯']
    ]);
    function newsTag(type) {
      const key = newsLabels.has(type) ? type : 'notice';
      return '<span class="news-type ' + (key === 'notice' ? 'type-notice' : key) + '">' + newsLabels.get(key) + '</span>';
    }
    function renderAnnouncements(data) {
      const body = document.getElementById('noticeBody');
      const list = (data && Array.isArray(data.announcements) ? data.announcements : [])
        .slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      if (!list.length) {
        body.innerHTML = '<div style="color:var(--sub);font-size:12px;">暂无资讯</div>';
        return 0;
      }
      body.innerHTML = list.map(function (a) {
        const title = escapeHtml(a.title || newsLabels.get(a.type) || '公告');
        const time = a.createdAt ? new Date(a.createdAt).toLocaleString() : '';
        const content = escapeHtml(a.content || '');
        return '<div class="notice-item">' +
          '<div class="notice-title">' + newsTag(a.type) + title + '</div>' +
          (time ? '<div class="notice-time">' + time + '</div>' : '') +
          (content ? '<div class="notice-content">' + content + '</div>' : '') +
        '</div>';
      }).join('');
      return list.reduce(function (m, a) { return Math.max(m, Number(a.createdAt) || 0); }, 0);
    }
    function openAnnouncements(index) {
      if (document.body.classList.contains('wide')) {
        window.dispatchEvent(new CustomEvent('launcher-page', { detail: 'news' }));
      } else {
        noticeMask.classList.add('open');
        noticeCard.classList.add('open');
      }
      requestedRow = index || 0;
      if (lastNews) showNews(lastNews);
      else document.getElementById('noticeBody').textContent = '加载中…';
      refreshNoticeBadge(true);
    }

    document.getElementById('btnNoticeClose').onclick = closeNotice;
    noticeMask.onclick = closeNotice;

    // 账号禁用 / 解禁申请弹窗
    const banMask = document.getElementById('banMask');
    const banCard = document.getElementById('banCard');
    let banMode = 'ban';
    function setBanMsg(text, ok) {
      const el = document.getElementById('banMsg');
      if (!el) return;
      el.textContent = text || '';
      el.className = 'ban-msg' + (text ? (ok === true ? ' ok' : (ok === false ? ' err' : '')) : '');
    }
    function updateBanContactPlaceholder() {
      const type = document.getElementById('banContactType').value === 'phone' ? 'phone' : 'qq';
      const input = document.getElementById('banContactValue');
      input.placeholder = type === 'phone' ? '请输入联系电话' : '请输入联系QQ';
      input.inputMode = type === 'phone' ? 'tel' : 'numeric';
    }
    function setBanMode(mode) {
      banMode = mode === 'unban' ? 'unban' : 'ban';
      document.getElementById('banTitle').textContent = banMode === 'unban' ? '账号解禁申请' : '账号禁用申请';
      document.getElementById('banTabBan').setAttribute('aria-pressed', String(banMode === 'ban'));
      document.getElementById('banTabUnban').setAttribute('aria-pressed', String(banMode === 'unban'));
      document.getElementById('banTabBan').classList.toggle('active', banMode === 'ban');
      document.getElementById('banTabUnban').classList.toggle('active', banMode === 'unban');
      const classic = !document.body.classList.contains('wide');
      const unban = banMode === 'unban';
      document.getElementById('banHint').textContent = classic
        ? (unban ? '联系方式须与申请禁用时一致。' : '提交后，申请将发送给管理员审核。')
        : (unban ? '解禁申请的联系方式必须与申请禁用时填写的一致，否则无法提交；提交后会发送邮件给管理员审批。'
          : '填写要禁用的 QQ、原因和本人联系方式（QQ / 电话二选一）。提交后会发送邮件给管理员审批。');
      document.getElementById('banTarget').placeholder = unban ? '请输入要解禁的 QQ 号' : '请输入要禁用的 QQ 号';
      document.getElementById('banReasonLabel').textContent = banMode === 'unban' ? '解禁原因（可选）' : '禁用原因';
      document.getElementById('banReason').placeholder = banMode === 'unban' ? '可选，例如：已核实无违规' : '请填写禁用原因';
      document.getElementById('banSubmit').textContent = banMode === 'unban' ? '提交解禁申请' : '提交禁用申请';
      setBanMsg('');
    }
    function openBanModal() {
      document.getElementById('banTarget').value = '';
      document.getElementById('banReason').value = '';
      document.getElementById('banContactValue').value = '';
      document.getElementById('banContactType').value = 'qq';
      updateBanContactPlaceholder();
      setBanMode('ban');
      banMask.classList.add('open');
      banCard.classList.add('open');
      focusOverlay(banCard, 'banTarget');
    }
    function closeBanModal() {
      banMask.classList.remove('open');
      banCard.classList.remove('open');
      restoreOverlayFocus(banCard);
    }
    document.getElementById('btnBanClose').onclick = closeBanModal;
    banMask.onclick = closeBanModal;
    document.getElementById('banTabBan').onclick = function () { setBanMode('ban'); };
    document.getElementById('banTabUnban').onclick = function () { setBanMode('unban'); };
    document.getElementById('banContactType').onchange = updateBanContactPlaceholder;
    document.getElementById('banSubmit').onclick = function () {
      const btn = document.getElementById('banSubmit');
      if (btn.disabled) return;
      const rawUin = document.getElementById('banTarget').value.trim();
      const uin = rawUin.replace(/^o0*/i, '').replace(/\D/g, '');
      if (!uin) { setBanMsg('请输入有效 QQ 号', false); return; }
      const reason = document.getElementById('banReason').value.trim();
      if (banMode === 'ban' && !reason) { setBanMsg('请填写禁用原因', false); return; }
      const contactType = document.getElementById('banContactType').value === 'phone' ? 'phone' : 'qq';
      const rawContact = document.getElementById('banContactValue').value.trim();
      const contactValue = contactType === 'phone'
        ? rawContact.replace(/\D/g, '')
        : rawContact.replace(/^o0*/i, '').replace(/\D/g, '');
      if (!contactValue || (contactType === 'phone' ? contactValue.length < 6 : contactValue.length < 5)) {
        setBanMsg(contactType === 'phone' ? '请输入有效联系电话' : '请输入有效联系QQ', false);
        return;
      }
      btn.disabled = true;
      setBanMsg('提交中，请稍候…');
      ipcRenderer.invoke('submit-ban-request', {
        type: banMode,
        uin: uin,
        reason: reason,
        contactType: contactType,
        contactValue: contactValue
      }).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || '提交失败');
        setBanMsg('申请已提交，等待管理员邮箱审批。', true);
        document.getElementById('banTarget').value = '';
        document.getElementById('banReason').value = '';
        document.getElementById('banContactValue').value = '';
      }).catch(function (err) {
        setBanMsg((err && err.message) || '提交失败', false);
      }).then(function () {
        btn.disabled = false;
      });
    };
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeBanModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeNotice();
    });
    // 未读角标：页面加载拉一次；之后每 30 秒刷新（后台发公告后能及时看到）
    // 另外窗口重新获得焦点、收到在线人数更新时也顺手刷新一次（20 秒节流）
    refreshNoticeBadge(true);
    setInterval(function () {
      if (Date.now() - lastSync > 12000 && (!lastNews || Date.now() - lastNoticeFetchAt >= 10000)) refreshNoticeBadge();
    }, 5000);
    window.addEventListener('focus', function () { refreshNoticeBadge(); });




    document.getElementById('btnDebug').onclick = function () { ipcRenderer.send('open-debug-console'); };
    document.getElementById('btnMin').onclick = function () { ipcRenderer.send('launcher-minimize'); };
    document.getElementById('btnClose').onclick = function () { ipcRenderer.send('launcher-close'); };
    document.getElementById('btnSettings').onclick = openSheet;
    document.getElementById('btnSheetClose').onclick = closeSheet;
    mask.onclick = closeSheet;

    // 平滑滚动统一由上面的 onSheetWheel 接管（面板 + 遮罩）

    ipcRenderer.on('theme-changed', function (e, t, offered) { applyTheme(t, offered); });
    // Flash 版本下拉：内置 34 固定一项；隐藏设置里导入过就多一项「国际版 <版本>」

    function renderFlashOptions(status) {
      const s = document.getElementById('flashSelect');
      if (!s || !status) return;
      const builtin = status.builtinVersion || '34.0.0.376';
      const imported = status.imported || null;
      let html = '<option value="system">国内版 ' + builtin + '（默认）</option>';
      if (imported) {
        html += '<option value="imported">国际版 ' + escapeHtml(imported.version || '') + '</option>';
      } else if (status.current === 'imported' || status.importedStale) {
        html += '<option value="system" disabled>国际版（插件已丢失，请重新导入）</option>';

      }
      s.innerHTML = html;
      s.value = (status.current === 'imported' && imported) ? 'imported' : 'system';
      syncSelectLabels();
    }
    ipcRenderer.invoke('flash-status').then(renderFlashOptions).catch(function () {});
    ipcRenderer.on('flash-options', function (e, status) { renderFlashOptions(status); });
    ipcRenderer.on('flash-choice', function (e, c) {
      const s = document.getElementById('flashSelect');
      if (s && s.querySelector('option[value="' + c + '"]')) s.value = c;
      syncSelectLabels();
    });

    ipcRenderer.on('capture-mode-state', function (e, mode) {
      const s = document.getElementById('captureModeSel');
      if (s) s.value = mode || 'off';
      syncSelectLabels();
    });
    ipcRenderer.on('force-gpu-state', function (e, on) {
      const c = document.getElementById('gpuChk');
      if (c) c.checked = !!on;
    });
    ipcRenderer.on('boost-power-state', function (e, on) {
      const c = document.getElementById('powerChk');
      if (c) c.checked = !!on;
    });
    ipcRenderer.on('asset-cache-state', function (e, on) {
      const c = document.getElementById('cacheChk');
      if (c) c.checked = !!on;
    });
    ipcRenderer.on('trim-memory-state', function (e, on) {
      const c = document.getElementById('trimChk');
      if (c) c.checked = !!on;
    });
    ipcRenderer.on('game-entry-state', function (e, v) {
      const s = document.getElementById('gameEntrySel');
      if (s) s.value = v || 'official';
      syncSelectLabels();
    });
    ipcRenderer.on('flash-quality-state', function (e, v) {
      const s = document.getElementById('qualitySel');
      if (s) s.value = (v === 'low' || v === 'medium') ? v : 'high';
      syncSelectLabels();
    });
    ipcRenderer.on('render-config-state', function (e, cfg) {
      const s = document.getElementById('renderModeSel');
      if (!s || !cfg) return;
      const opts = cfg.options || [];
      s.innerHTML = '';
      const g = document.createElement('optgroup');
      g.label = '16:9 · 越高越清晰，越低越省性能';
      opts.forEach(function (o) {
        const op = document.createElement('option');
        op.value = 'fixed:' + o.w + 'x' + o.h;
        op.textContent = o.w + '×' + o.h;
        g.appendChild(op);
      });
      s.appendChild(g);
      const value = 'fixed:' + cfg.width + 'x' + cfg.height;
      s.value = value;
      if (s.value !== value && opts.length) {
        s.value = 'fixed:' + opts[0].w + 'x' + opts[0].h;
      }
      syncSelectLabels();
    });
    ipcRenderer.on('ui-scale-state', function (e, v) {
      const s = document.getElementById('uiScaleSel');
      if (!s) return;
      const val = String(v == null ? 0 : v);
      s.value = val;
      if (s.value !== val) s.value = '0';
    });
    ipcRenderer.on('software-render-state', function (e, on) {
      const c = document.getElementById('swChk');
      if (c) c.checked = !!on;
    });
    ipcRenderer.on('storage-info', function (e, info) {
      const el = document.getElementById('capInfo');
      if (!el) return;
      el.textContent = (info && info.files)
        ? fmtBytes(info.bytes) + ' · ' + info.files + ' 个文件'
        : '无缓存';
    });
    ipcRenderer.on('storage-cleared', function (e, info) {
      const el = document.getElementById('capInfo');
      if (!el) return;
      const freed = info && info.freed ? fmtBytes(info.freed) : '0 B';
      el.textContent = '已释放 ' + freed + ' · 现在 ' + fmtBytes(info && info.bytes);
    });
    function setOnline(id, n) {
      const el = document.getElementById(id);
      if (!el) return;
      const b = el.querySelector('b');
      if (b) b.textContent = (typeof n === 'number') ? String(n) : '--';
    }
    ipcRenderer.on('online-update', function (e, data) {
      setOnline('onlineFire', data && data.fire);
      setOnline('onlineMini', data && data.mini);
    });

    // 轻提示：启动期不再用系统弹窗打断用户（账号存储等异常走这里 + launcher.log）
    function showLauncherToast(text, isError) {
      const el = document.getElementById('launcherToast');
      if (!el) return;
      el.textContent = text;
      el.style.display = 'block';
      el.classList.toggle('error', isError);
      clearTimeout(window.__launcherToastT);
      window.__launcherToastT = setTimeout(function () { el.style.display = 'none'; }, isError ? 12000 : 5000);
    }
    ipcRenderer.on('launcher-toast', function (e, payload) {
      const data = (typeof payload === 'string') ? { text: payload } : (payload || {});
      showLauncherToast(data.text || '', !!data.error);
    });

    document.addEventListener('DOMContentLoaded', function () { applyTheme(curTheme); });
  </script>
<div id="launcherToast" role="status"></div>
  <script>
    (function () {
      ${modernAssets ? modernAssets.icons : ''}
      ${modernAssets ? modernAssets.script : ''}
      if (typeof layout === 'function') layout(${modern}, false);
    })();
  </script>
</body>
</html>`;

  const loaded = launcherWindow;
  loaded.__starting = true;
  const firstPaint = new Promise(resolve => loaded.once('ready-to-show', resolve));
  loaded.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(launcherHtml));

  loaded.webContents.on('did-finish-load', () => {
    if (loaded !== launcherWindow || loaded.isDestroyed()) return;
    launcherWindow.webContents.send('theme-changed', currentTheme, availableTheme());
    launcherWindow.webContents.send('flash-choice', config.flashChoice);
    launcherWindow.webContents.send('capture-mode-state', normalizeCaptureMode(captureModeForUi));
    launcherWindow.webContents.send('force-gpu-state', config.forceGpu !== false);
    launcherWindow.webContents.send('boost-power-state', config.boostPower !== false);
    launcherWindow.webContents.send('asset-cache-state', config.assetCache !== false);
    launcherWindow.webContents.send('trim-memory-state', config.trimBackgroundMemory !== false);
    launcherWindow.webContents.send('game-entry-state', normalizeGameEntry(config.gameEntry));
    launcherWindow.webContents.send('flash-quality-state', normalizeFlashQuality(config.flashQuality));

    launcherWindow.webContents.send('render-config-state', getRenderConfig());
    launcherWindow.webContents.send('ui-scale-state', normalizeUiScale(config.uiScale));
    launcherWindow.webContents.send('software-render-state', !!config.softwareRender);
    // 窗口重建时补发在线人数，避免空白
    const lastOnline = online.getLast();
    launcherWindow.webContents.send('online-update', lastOnline || { fire: null, mini: null });
    // 启动早期攒下的提示（例如账号存储异常）在这里补发，避免用系统弹窗打断开机
    flushLauncherToasts();
    if (!loaded.__starting) return;
    const contentReady = loaded.webContents.executeJavaScript(`(async () => {
      await Promise.race([window.launcherArtReady, new Promise(resolve => setTimeout(resolve, 1200))]);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return document.body.classList.contains('wide');
    })()`).catch(() => false);
    Promise.all([firstPaint, contentReady]).then(([, wide]) => {
      if (loaded !== launcherWindow || loaded.isDestroyed() || !loaded.__starting) return;
      if (modern && !wide && loaded.__modern) applyLauncherSize(false);
      loaded.__starting = false;
      loaded.show();
    });
  });

  // 关闭只隐藏已加载的窗口，托盘再次打开时直接显示，避免重建和解码主图；
  // 真正退出时 isQuitting 为 true，仍会正常关闭并销毁。
  launcherWindow.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    launcherWindow.hide();
  });
  launcherWindow.on('closed', () => {
    launcherWindow = null;
  });

  log('启动器窗口创建成功');
}

// 显示启动器：窗口不存在（已销毁）时重建
function showLauncherWindow() {
  if (launcherWindow && !launcherWindow.isDestroyed()) {
    if (launcherWindow.__starting) return launcherWindow;
    if (launcherWindow.isMinimized()) launcherWindow.restore();
    launcherWindow.show();
    launcherWindow.focus();
    return launcherWindow;
  }
  createLauncherWindow();
  return launcherWindow;
}

// 游戏窗口固定 16:9 普通窗口（约工作区 85% 宽，最大 1728），不跟着渲染分辨率变化。
// 窗口内的游戏按所选逻辑分辨率渲染后铺满窗口（见 game.html computeRenderTarget）。
function computeFixedContentSize(display) {
  const d = display || screen.getPrimaryDisplay();
  const wa = d.workAreaSize;
  const maxH = Math.max(360, wa.height - 44);   // 44 = 工具栏
  let w = Math.min(1728, Math.floor(wa.width * 0.85), Math.floor(maxH * 16 / 9));
  w = Math.max(640, w);
  let h = Math.round(w * 9 / 16);
  return { w: w, h: Math.max(360, h) };
}

// 游戏区域宽高比（固定 16:9）
const GAME_ASPECT = 9 / 16;

// 拖拽缩放时按 16:9 修正（窗口高 = 游戏高 + 44 工具栏）
function fitAspectBounds(bounds, edge, toolbar) {
  const tb = typeof toolbar === 'number' ? toolbar : 44;
  const vertical = edge === 'top' || edge === 'bottom';
  let w = Math.max(640, bounds.width);
  let h = Math.max(360, bounds.height - tb);
  if (vertical) w = Math.round(h / GAME_ASPECT);
  else h = Math.round(w * GAME_ASPECT);
  w = Math.max(640, w);
  h = Math.max(360, h);
  const out = { x: bounds.x, y: bounds.y, width: w, height: h + tb };
  if (String(edge).indexOf('left') >= 0) out.x = bounds.x + (bounds.width - w);
  if (String(edge).indexOf('top') >= 0) out.y = bounds.y + (bounds.height - (h + tb));
  return out;
}

// 启动项 profile：每个启动项一个纯数据文件（src/launchers/<id>.js）。
// 只白名单序列化下面的字段，函数/其它字段不会进入渲染进程。
const LAUNCHER_PROFILE_KEYS = ['id', 'title', 'home', 'host', 'newWindow', 'supportsNewWindowMode'];

function loadLauncherProfile(id) {
  const safe = String(id || '').replace(/[^a-z0-9-]/gi, '');
  if (!safe) return null;
  try {
    const raw = require('./src/launchers/' + safe + '.js');
    const pick = {};
    LAUNCHER_PROFILE_KEYS.forEach(function (k) {
      if (raw && raw[k] !== undefined) pick[k] = raw[k];
    });
    pick.id = pick.id || safe;
    if (pick.host && !/^[a-z0-9-]+\.html$/i.test(pick.host)) delete pick.host;
    if (pick.newWindow !== 'tab' && pick.newWindow !== 'current') pick.newWindow = 'follow';
    return pick;
  } catch (e) {
    log('启动项配置加载失败: ' + safe + ' ' + e.message, 'WARN');
    return null;
  }
}

function createGameWindow(url, gameName, account, opts) {
  if (!url) url = DEFAULT_URL;
  if (!gameName) gameName = '火影忍者Online';

  // plain = 非火影（如 4399）：加载极简窗口，不显示火影工具栏
  const plain = !!(opts && opts.plain);

  // 启动项独立配置：纯网页启动器按 launcherId 加载自己的 profile / 宿主页
  const launcherId = (opts && opts.launcherId) || (plain ? 'plain' : 'huoying');
  const launcherProfile = plain ? (loadLauncherProfile(launcherId) || {
    id: launcherId,
    title: gameName,
    home: url,
    newWindow: 'follow',
    supportsNewWindowMode: false
  }) : null;

  // 游戏入口：QQ 游戏大厅 app_frame（默认，闪客入口）/ 官网
  if (!plain && !(opts && opts.exactUrl) && config.gameEntry === 'qqgame') url = QQGAME_ENTRY_URL;

  // 本窗口的会话槽位：让不同窗口的标签使用互不冲突的 partition（避免多窗口串号）
  const windowSlot = ++gameWindowSlotCounter;

  const displays = screen.getAllDisplays();
  let primaryDisplay = screen.getPrimaryDisplay();

  if (displays.length > 1) {
    const mousePos = screen.getCursorScreenPoint();
    const currentDisplay = displays.find(display => {
      const bounds = display.bounds;
      return mousePos.x >= bounds.x && mousePos.x <= bounds.x + bounds.width &&
            mousePos.y >= bounds.y && mousePos.y <= bounds.y + bounds.height;
    });
    if (currentDisplay) {
      primaryDisplay = currentDisplay;
    }
  }

  const { width, height } = primaryDisplay.workAreaSize;
  const toolbarHeight = 44;

  let gameWidth;
  let gameHeight;
  if (plain) {
    const maxGameWidth = 1440;
    const maxGameHeight = 810;
    gameWidth = Math.min(Math.floor(width * 0.95), maxGameWidth);
    gameHeight = Math.min(Math.floor(height * 0.95) - toolbarHeight, maxGameHeight);
  } else {
    // 火影窗口固定 16:9 普通尺寸（约工作区 85% 宽，最大 1728），不会占满屏幕
    const fixed = computeFixedContentSize(primaryDisplay);
    gameWidth = fixed.w;
    gameHeight = fixed.h;
  }
  // 用主题底色，避免暗色主题下开窗瞬间闪白
  const gameTheme = THEMES[currentTheme] || THEMES.mint;

  const win = new BrowserWindow({
    width: gameWidth,
    height: gameHeight + toolbarHeight,
    title: gameName,
    frame: false,
    backgroundColor: gameTheme.winBg,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false,
      enableRemoteModule: true,
      zoomFactor: 1.0,
      defaultFontSize: 16,
      backgroundThrottling: false,
      offscreen: false,
      webviewTag: true
    },
    show: false,
    fullscreenable: true,
    simpleFullscreen: false,
    // 最大化 = 系统最大化（填满工作区、保留任务栏）；全屏 = F11 / 菜单，两者互不替代
    maximizable: true
  });

  win.webContents.setZoomFactor(1.0);
  // 窗口透明度（设置里调过就沿用）
  try { win.setOpacity(normalizeGameOpacity(config.gameOpacity)); } catch (e) { /* ignore */ }

  win.setMenu(null);
  applyProcessPriority();

  // 首帧渲染完成后显示窗口，避免冷启动白屏
  win.once('ready-to-show', () => {
    if (win && !win.isDestroyed()) {
      win.show();
    }
  });

  // 超时兜底：5 秒未触发 ready-to-show 则强制显示
  setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible()) {
      win.show();
    }
  }, 5000);

  // 加载页面：火影用 game.html（带工具栏），其余（4399 等）用 profile 指定的纯网页宿主
  const hostFile = plain
    ? path.join('src', 'ui', (launcherProfile && launcherProfile.host) || 'browser.html')
    : path.join('src', 'ui', 'game.html');
  win.loadFile(hostFile);

  win.webContents.on('did-finish-load', () => {
    try { win.webContents.send('blocklist-update', blocklist.getEntries()); } catch (e) { /* ignore */ }
  });

  // 卡死/崩溃看门狗：宿主页面 + 每个 webview 客进程
  // 同时统计「标签页数」用于在线人数：每附加一个 webview 算 1，销毁时减 1
  const winLabel = 'game#slot' + (windowSlot || '?');
  const tabEntry = {
    win,
    plain: !!plain,
    tabs: 0,
    battleWarmed: false,
    guests: [],
    activeGuestId: null,
    firstGuestAt: 0,
    lastFocusedAt: Date.now()
  };
  const guestWcs = [];   // 该窗口里的 webview 客进程（用于最小化/还原后强制重绘）

  // Flash 窗口化插件在最小化→还原、最大化→还原后经常不重绘（画面一动不动）。
  // 这里对宿主页和所有 webview 客进程强制 invalidate 一次，让合成器重新出图。
  const repaintWindow = () => {
    if (!win || win.isDestroyed()) return;
    try { win.webContents.invalidate(); } catch (e) { /* ignore */ }
    guestWcs.forEach((g) => {
      try { if (!g.isDestroyed()) g.invalidate(); } catch (e) { /* ignore */ }
    });
  };

  attachWindowWatch(win.webContents, winLabel + ' host');
  attachShortcuts(win.webContents, win);
  // 【画质关键】<webview> 的 webpreferences 属性**不接受** nodeIntegrationInSubFrames（Electron 11 实测忽略），
  // 只能在 guest 创建前通过 will-attach-webview 改 webPreferences。
  // 不改的话 preload 只在主 frame 执行：凭证直连是顶层页面（画质正常），
  // 而账号密码 / 扫码 / 快捷登录走「QQ 游戏大厅」入口，游戏被塞在大厅页的 iframe 里 → 补丁进不去 → 永远「高」。
  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    try {
      webPreferences.nodeIntegrationInSubFrames = true;
      logQualityRaw('webview preload=' + String((params && params.preload) || '') +
        ' subFrames=true');
    } catch (e) { /* ignore */ }
  });
  win.webContents.on('did-attach-webview', (event, guest) => {

    attachWindowWatch(guest, winLabel + ' webview');
    attachShortcuts(guest, win);
    attachCredentialCapture(guest);
    if (!plain) roleHud.attach(guest);
    attachFlashQualityPatch(guest);
    // 画质兜底：每份新文档 dom-ready 后再注入一遍补丁源码。
    // 预加载只在「文档创建前」挂得上，解析期写死的 embed 只能靠这层 + preload 里的重建救回来。
    try {
      guest.on('did-start-navigation', (e, url, isInPlace, isMainFrame) => {
        if (isMainFrame === false || isInPlace) return;
        qualityFixupState.delete(guest.id);
      });
      guest.on('dom-ready', () => injectQualityFixup(guest));
    } catch (e) { /* ignore */ }

    // Flash PPAPI 崩溃：主进程也留一条日志，并先把倍率降回 1x
    try {
      guest.on('plugin-crashed', (e, name, version) => {
        logPerfEvent('CRASH',
          winLabel + ' plugin crashed name=' + (name || '?') + ' version=' + (version || '?') +
          ' speed=' + currentSpeedRate + 'x ' + perfSummary(), 'ERROR');
        resetSpeedAfterCrash('plugin-crashed');
      });
    } catch (e) { /* ignore */ }
    try {
      guest.on('crashed', () => {
        logPerfEvent('CRASH', winLabel + ' webview crashed speed=' + currentSpeedRate + 'x ' + perfSummary(), 'ERROR');
      });
    } catch (e) { /* ignore */ }
    // 禁用捏合缩放；页面缩放/大屏适配由 game.html 统一处理，这里不要再锁缩放
    try { guest.setVisualZoomLevelLimits(1, 1); } catch (e) { /* ignore */ }
    // 隐藏滚动条：滚动条会占掉视口宽度，导致 1920 逻辑视口被压缩、右侧露出空白
    try {
      guest.on('dom-ready', () => {
        try { guest.insertCSS('::-webkit-scrollbar{display:none !important;width:0 !important;height:0 !important;}'); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
    guestWcs.push(guest);
    try {
      tabEntry.guests.push(guest);
      if (!tabEntry.firstGuestAt) tabEntry.firstGuestAt = Date.now();
      if (!tabEntry.activeGuestId) tabEntry.activeGuestId = guest.id;
    } catch (e) { /* ignore */ }
    tabEntry.tabs++;
    trackGameContents(guest);
    applyProcessPriority();
    try {
      guest.on('dom-ready', applyProcessPriority);
      guest.on('did-finish-load', applyProcessPriority);
      guest.on('did-stop-loading', applyProcessPriority);
      guest.on('did-finish-load', () => setTimeout(() => audioVolume.apply(), 1500));
      guest.on('did-finish-load', () => {
        try {
          if (tabEntry.battleWarmed) return;
          if (!/^https:\/\/game\.huoying\.qq\.com\/main\.html/i.test(guest.getURL() || '')) return;
          tabEntry.battleWarmed = true;
          setTimeout(() => {
            if (guest.isDestroyed() || config.battlePrefetch === false) return;
            battlePrefetch.warm(assetCache).catch(() => {});
          }, 20000);
        } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
    // 页面跳转时同步网址调试窗口里的 URL（含登录后的 zone 参数）
    try {
      const syncUrlTool = () => { try { urlTool.refreshContext(); } catch (e) { /* ignore */ } };
      guest.on('did-navigate', syncUrlTool);
      guest.on('did-navigate-in-page', syncUrlTool);
    } catch (e) { /* ignore */ }
    // 只有用户真的开了加速才注入；1x 不碰未签名 DLL，避免杀软误报和无谓攻击面
    try {
      guest.on('dom-ready', () => {
        if (guest.isDestroyed()) return;
        if (Math.abs(currentSpeedRate - 1) < 1e-6) return;
        try {
          const pid = guest.getOSProcessId();
          if (pid) injectSpeedHook(pid);
        } catch (e) { /* ignore */ }
        injectAllChildProcesses();
        scheduleSpeedRescan();
      });
    } catch (e) { /* ignore */ }
    try {
      guest.once('destroyed', () => {
        tabEntry.tabs = Math.max(0, tabEntry.tabs - 1);
        const i = guestWcs.indexOf(guest);
        if (i >= 0) guestWcs.splice(i, 1);
        const j = tabEntry.guests.indexOf(guest);
        if (j >= 0) tabEntry.guests.splice(j, 1);
        if (tabEntry.activeGuestId === guest.id) tabEntry.activeGuestId = null;
        applyProcessPriority();
      });
    } catch (e) { /* ignore */ }
  });


  // 宿主页重载时 did-finish-load 会再次触发；game-info 只发一次，
  // 否则 game.html 收到两次会重复建标签
  let gameInfoSent = false;
  // 用事件维护全屏状态：Windows 进入全屏过程中可能夹带 maximize/unmaximize，
  // 若此时直接读 win.isFullScreen() 会拿到旧值，导致工具栏短暂闪回顶部横条。
  let fullscreenActive = false;
  win.webContents.on('did-finish-load', () => {
    if (!gameInfoSent) {
      gameInfoSent = true;
      // 发送游戏信息给页面
      const gameInfo = {
        name: gameName,
        url: url
      };
      win.webContents.send('game-info', {
        game: gameInfo,
        homeAction: !plain && opts && opts.homeAction,
        accounts: plain ? [] : accounts,
        account: plain ? null : account,
        diskCache: config.diskCache !== false,
        plain: plain,
        launcherId: launcherId,
        launcherProfile: plain ? launcherProfile : null,
        launcherPrefs: (config.launcherPrefs && config.launcherPrefs[launcherId]) || {},
        windowSlot: windowSlot,
        flashQuality: normalizeFlashQuality(config.flashQuality),
        renderConfig: getRenderConfig(),
        tabDisplayMode: config.tabDisplayMode === 'taskbar' ? 'taskbar' : 'sidebar',
        uiScale: getUiScale(),
        gameOpacity: normalizeGameOpacity(config.gameOpacity),
        muted: isAudioMuted,
        audioVolume: normalizeAudioVolume(config.audioVolume),
        speedUi: config.speedUi === 'toolbar' ? 'toolbar' : 'panel',
        shortcuts: shortcuts.getList(config.shortcuts),
        shortcutFixed: shortcuts.fixed(),
        shortcutGroups: shortcuts.GROUP_ORDER
      });
    }

    // 发送当前配置
    // 下发当前主题颜色（game.html / browser.html 不再各自维护主题表）
    win.webContents.send('theme-update', getThemeColors());
    win.webContents.send('speed-update', currentSpeedRate);
    win.webContents.send('mute-update', isAudioMuted);
    win.webContents.send('window-state', {
      maximized: win.isMaximized(),
      fullscreen: fullscreenActive
    });

    log('游戏窗口加载完成');
  });

  // 窗口状态（最大化 / 全屏）→ 渲染层决定工具栏是否隐藏、最大化按钮图标
  // 注意：enter/leave-full-screen 触发瞬间 isFullScreen() 可能还是旧值，必须用事件本身的状态
  const sendWindowState = (fsOverride) => {
    if (!win || win.isDestroyed()) return;
    if (typeof fsOverride === 'boolean') fullscreenActive = fsOverride;
    const fullscreen = fullscreenActive;
    win.webContents.send('fullscreen-changed', fullscreen);
    win.webContents.send('window-state', {
      maximized: win.isMaximized(),
      fullscreen: fullscreen
    });
  };
  win.__setFullscreen = (on) => {
    fullscreenActive = !!on;
    try { win.setFullScreen(!!on); } catch (e) { /* ignore */ }
  };
  win.on('enter-full-screen', () => sendWindowState(true));
  win.on('leave-full-screen', () => sendWindowState(false));
  win.on('maximize', () => { if (!fullscreenActive) sendWindowState(); });
  win.on('unmaximize', () => { if (!fullscreenActive) sendWindowState(); });


  const ipcListeners = [];

  const addListener = (channel, handler) => {
    ipcMain.on(channel, handler);
    ipcListeners.push({ channel, handler });
  };

  // 游戏窗口内的 IPC 处理
  addListener('min-window', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin === win && win && !win.isDestroyed()) {
      win.minimize();
    }
  });

  addListener('max-window', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin !== win || !win || win.isDestroyed()) return;
    try {
      // 全屏时点最大化：先退回窗口，再按普通最大化处理
      if (win.isFullScreen()) {
        if (win.__setFullscreen) win.__setFullscreen(false);
        else win.setFullScreen(false);
        return;
      }
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    } catch (e) { /* ignore */ }
  });

  addListener('close-window', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin === win && win && !win.isDestroyed()) {
      win.close();
    }
  });

  addListener('set-game-speed', (event, speed) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin !== win || !win || win.isDestroyed()) return;
    setSpeedRate(speed);
  });

  // 账号相关 IPC
  addListener('get-accounts-window', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin === win) {
      senderWin.webContents.send('accounts-update', accounts);
    }
  });

  addListener('launch-account-window', (event, payload) => {
    // 在当前窗口添加新标签并自动登录（payload 兼容旧的 accountId 字符串）
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin === win) {
      const accountId = (payload && typeof payload === 'object') ? payload.accountId : payload;
      const zoneId = (payload && typeof payload === 'object') ? payload.zoneId : '';
      const account = accounts.find((a) => String(a.id) === String(accountId));
      if (account) {
        const blocked = blocklist.isBlocked(account.qq);
        if (blocked) {
          senderWin.webContents.send('account-blocked', blocked);
          return;
        }
        senderWin.webContents.send('launch-account', pickAccountForZone(account, zoneId));
      }
    }
  });

  addListener('launch-all-accounts-window', (event) => {
    // 在当前窗口启动勾选了「一键启动」的账号（每个账号用它最后一次的区服）
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin === win) {
      const validAccounts = accounts.filter(a => a.qq && a.launchAll !== false);
      const blocked = [];
      validAccounts.forEach(account => {
        const hit = blocklist.isBlocked(account.qq);
        if (hit) { blocked.push(hit); return; }
        senderWin.webContents.send('launch-account', pickAccountForZone(account, account.lastZoneId));
      });
      if (blocked.length) {
        senderWin.webContents.send('account-blocked', {
          batch: true,
          count: blocked.length,
          entries: blocked
        });
      }
    }
  });

  addListener('get-config', (event, key) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin === win) {
      senderWin.webContents.send('config-result', config[key]);
    }
  });

  addListener('set-config', (event, key, value) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin !== win || !win || win.isDestroyed()) return;
    if (key === 'fixedTimestep') value = false;
    if (key === 'tabDisplayMode') value = value === 'taskbar' ? 'taskbar' : 'sidebar';
    if (key === 'speedUi') value = value === 'toolbar' ? 'toolbar' : 'panel';
    if (key === 'audioVolume') value = normalizeAudioVolume(value);
    config[key] = value;
    saveConfig();
    if (key === 'fixedTimestep') applySwfPatchConfig();
    if (key === 'muted') {
      isAudioMuted = !!value;
      broadcastGameWindows('mute-update', isAudioMuted);
    }
    if (key === 'audioVolume') {
      audioVolume.setVolume(value);
      broadcastGameWindows('volume-update', value);
    }
    if (key === 'speedUi') broadcastGameWindows('speed-ui-update', value);
  });

  // 窗口状态变化记一笔（排查「最小化后点不了」这类问题用，量很小）
  ['minimize', 'restore', 'maximize', 'unmaximize', 'show', 'hide'].forEach((evt) => {
    win.on(evt, () => {
      if (!win || win.isDestroyed()) return;
      logPerfEvent('WIN', winLabel + ' ' + evt + ' maximized=' + win.isMaximized() + ' visible=' + win.isVisible());
    });
  });

  // 窗口尺寸变化（最大化/还原/拖边框）结束后统一重绘一次，避免 Flash 插件停在旧画面上
  let resizeRepaintTimer = null;
  win.on('resize', () => {
    if (resizeRepaintTimer) clearTimeout(resizeRepaintTimer);
    resizeRepaintTimer = setTimeout(() => {
      resizeRepaintTimer = null;
      repaintWindow();
    }, 220);
  });

  // 最大化 / 最小化还原后，webview 客进程的视口有时不跟着宿主重新布局：
  // 表现为「画面没贴合窗口，拖一下才正常」。用 1px 尺寸抖动强制一次真实 relayout。
  const nudgeResize = () => {
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    try { win.setBounds({ x: b.x, y: b.y, width: b.width + 1, height: b.height + 1 }, false); } catch (e) { /* ignore */ }
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      try { win.setBounds(b, false); } catch (e) { /* ignore */ }
      repaintWindow();
    }, 60);
  };
  win.on('unmaximize', () => setTimeout(nudgeResize, 40));
  win.on('restore', () => setTimeout(nudgeResize, 40));

  // 拖拽缩放锁定 16:9（窗口高 = 游戏高 + 44 工具栏）
  if (!plain) {
    let lastEdge = '';
    win.on('will-resize', (event, newBounds, details) => {
      if (!newBounds) return;
      try {
        event.preventDefault();
        const edge = String((details && details.edge) || lastEdge || '');
        lastEdge = edge;
        win.setBounds(fitAspectBounds(newBounds, edge, toolbarHeight), false);
      } catch (e) { /* ignore */ }
    });
  }

  win.on('blur', () => {
    win.webContents.send('window-blur');
    applyProcessPriority();
  });

  win.on('focus', () => {
    lastGameWin = win;
    tabEntry.lastFocusedAt = Date.now();
    win.webContents.send('window-focus');
    applyProcessPriority();
  });

  win.on('minimize', () => {
    win.webContents.send('window-minimized');
    applyProcessPriority();
  });

  win.on('restore', () => {
    win.webContents.send('window-restored');
    // 部分情况下从任务栏恢复只触发 show/focus，不触发 restore；这里主动聚焦一次
    try { win.focus(); } catch (e) { /* ignore */ }
    applyProcessPriority();
    // 最小化→还原后 Flash 插件常常不重绘：分两次轻推，覆盖「一帧都不出」的情况
    setTimeout(repaintWindow, 150);
    setTimeout(repaintWindow, 700);
  });

  // 兜底：从任务栏点回来时即使没触发 restore，也通知渲染层解除暂停并把窗口拉到前台
  win.on('show', () => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('window-restored');
    setTimeout(repaintWindow, 200);
  });

  win.on('closed', () => {
    ipcListeners.forEach(({ channel, handler }) => {
      ipcMain.removeListener(channel, handler);
    });

    log('游戏窗口已关闭');

    const index = gameWindows.findIndex(w => w.win === win);
    if (index !== -1) {
      gameWindows[index] = null;
      gameWindows.splice(index, 1);
    }

    if (gameWindows.length === 0) {
      currentSpeedRate = 1;
      config.lastSpeed = 1;
      saveConfig();

      // 清理残留的 Flash 插件进程，防止长时间全屏后僵尸进程导致下次打开白屏
      killFlashPluginProcesses();

      if (fs.existsSync(speedctlPath)) {
        updateNativeRate(1);
      }

      // 游戏窗口全关 → 唤回启动器（已关闭则重建）
      const lw = showLauncherWindow();
      if (lw && !lw.isDestroyed()) {
        lw.setAlwaysOnTop(true);
        setTimeout(() => {
          if (lw && !lw.isDestroyed()) {
            lw.setAlwaysOnTop(false);
            // 置顶切换可能干扰重绘，强制刷新一次
            try { lw.webContents.invalidate(); } catch (e) {}
          }
        }, 100);
      }
    }
  });

  gameWindows.push(tabEntry);
  markRunStateGame();
  log('游戏窗口创建成功: ' + gameName);
  return win;
}

function quitFromTray() {
  log('用户点击托盘退出');
  isQuitting = true;
  try {
    // 标签页都在各自窗口的渲染进程里，销毁窗口即可连带回收
    for (let i = 0; i < gameWindows.length; i++) {
      const gw = gameWindows[i];
      if (gw && gw.win && !gw.win.isDestroyed()) {
        gw.win.destroy();
      }
    }
    gameWindows = [];
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      launcherWindow.close();
    }
  } catch (e) {
    log('关闭窗口失败: ' + e.message, 'ERROR');
  }
  flushLogBuffer();
  app.quit();
}

let trayMenuWindow = null;

function closeTrayMenu() {
  const win = trayMenuWindow;
  trayMenuWindow = null;
  if (win && !win.isDestroyed()) {
    try { win.close(); } catch (e) { /* ignore */ }
  }
}

function buildTrayMenuHtml() {
  const T = getThemeColors();
  const hoverBg = T.btnHover || 'rgba(128,128,128,.12)';
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"><style>' +
    '*{margin:0;padding:0;box-sizing:border-box}' +
    'html,body{height:100%;overflow-y:auto;overflow-x:hidden;background:transparent}' +
    'body{padding:5px;font:13px "Microsoft YaHei UI",sans-serif;color:' + T.menuText + ';' +
      'background:' + T.menuBg + ';border:1px solid ' + T.border + ';border-radius:12px}' +
    '.item{width:100%;height:34px;display:flex;align-items:center;padding:0 12px;border-radius:8px;' +
      'border:0;font:inherit;color:inherit;background:none;cursor:default;user-select:none;white-space:nowrap}' +
    '.item:hover,.item:focus-visible{background:' + hoverBg + '}' +
    '.item:focus-visible{outline:2px solid ' + T.accent + ';outline-offset:-2px}' +
    '.item.danger:hover,.item.danger:focus-visible{background:rgba(239,68,68,.12);color:' + (T.isDark ? '#ffaaa6' : '#b32532') + '}' +
    '.sep{height:1px;margin:3px 8px;background:' + T.border + '}' +
    '</style></head><body>' +
    '<button class="item" data-action="show">显示启动器</button>' +
    '<button class="item" data-action="new">新建游戏窗口</button>' +
    '<button class="item" data-action="debug-center">调试中心</button>' +
    '<div class="sep"></div>' +
    '<button class="item danger" data-action="quit">退出</button>' +
    '<script>' +
    'const { ipcRenderer } = require("electron");' +
    'document.querySelectorAll(".item").forEach(function (el) {' +
    '  el.addEventListener("click", function () { ipcRenderer.send("tray-menu-action", el.dataset.action); });' +
    '});' +
    'document.addEventListener("keydown", function (e) {' +
    '  if (e.key === "Escape") ipcRenderer.send("tray-menu-close");' +
    '});' +
    'window.addEventListener("blur", function () { ipcRenderer.send("tray-menu-close"); });' +
    '</scr' + 'ipt></body></html>';
}

function showTrayMenu() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    closeTrayMenu();
    return;
  }
  const scale = getUiScale();
  const baseW = 180;
  // 3 项（显示/新建/调试中心）+ 1 条分隔 + 上下内边距 + 余量
  const baseH = 156;
  const w = Math.round(baseW * scale);
  let h = Math.round(baseH * scale);

  const pt = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(pt);
  const wa = display.workArea;
  if (h > wa.height - 16) h = Math.max(120, wa.height - 16);
  let tb = null;
  try { tb = tray && typeof tray.getBounds === 'function' ? tray.getBounds() : null; } catch (e) { /* ignore */ }

  let x = (tb && tb.width) ? (tb.x + tb.width - w) : (pt.x - w + 10);
  let y = (tb && tb.height) ? (tb.y - h - 4) : (pt.y - h - 8);
  // 任务栏在顶部时，菜单放到图标下方
  if (y < wa.y + 4) y = (tb && tb.height) ? (tb.y + tb.height + 4) : (pt.y + 8);
  x = Math.min(Math.max(x, wa.x + 4), wa.x + wa.width - w - 4);
  y = Math.min(Math.max(y, wa.y + 4), wa.y + wa.height - h - 4);

  const win = new BrowserWindow({
    width: w,
    height: h,
    x: Math.round(x),
    y: Math.round(y),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false
    }
  });
  trayMenuWindow = win;
  try { win.setAlwaysOnTop(true, 'pop-up-menu'); } catch (e) { /* ignore */ }
  try { win.webContents.setZoomFactor(scale); } catch (e) { /* ignore */ }
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildTrayMenuHtml()));
  // 菜单项增减后自动按内容高度修正，避免底部（如“退出”）被裁掉
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    win.webContents.executeJavaScript('document.documentElement.scrollHeight').then((ch) => {
      if (!ch || win.isDestroyed()) return;
      const need = Math.round(ch * scale) + 4;
      const b = win.getBounds();
      if (need > b.height) {
        let y2 = b.y;
        if (y2 + need > wa.y + wa.height - 4) y2 = Math.max(wa.y + 4, wa.y + wa.height - need - 4);
        win.setBounds({ x: b.x, y: y2, width: b.width, height: need });
      }
    }).catch(() => {});
  });
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    try { win.webContents.setZoomFactor(scale); } catch (e) { /* ignore */ }
    win.show();
    win.focus();
  });
  win.on('blur', () => closeTrayMenu());
  win.on('closed', () => { if (trayMenuWindow === win) trayMenuWindow = null; });
}

ipcMain.on('tray-menu-action', (event, action) => {
  if (!trayMenuWindow || event.sender !== trayMenuWindow.webContents) return;
  closeTrayMenu();
  if (action === 'show') showLauncherWindow();
  else if (action === 'new') createGameWindow(DEFAULT_URL, '火影忍者Online');
  else if (action === 'debug-center') openDebugCenter('log');
  else if (action === 'debug') openDebugCenter('log');
  else if (action === 'url-tool') openDebugCenter('url');
  else if (action === 'quit') quitFromTray();
});

ipcMain.on('tray-menu-close', (event) => {
  if (trayMenuWindow && event.sender === trayMenuWindow.webContents) closeTrayMenu();
});

function openDebugCenter(tab) {
  const target = tab || 'log';
  try {
    debugCenter.open(target);
    if (target === 'log') {
      try {
        const p = collectPerf();
        const detail = p.per.length ? '\n  ' + p.per.join('\n  ') : '';
        debugCenter.write('perf', 'INFO', perfSummary() + detail);
      } catch (e) { /* ignore */ }
    } else if (target === 'url') {
      try { urlTool.refreshContext(); } catch (e) { /* ignore */ }
    }
  } catch (e) {
    log('打开调试中心失败: ' + e.message, 'WARN');
  }
}

function openDebugConsole() { openDebugCenter('log'); }

ipcMain.on('open-debug-console', () => {
  openDebugConsole();
});

// 游戏窗口「更多」→ 打开启动器设置并滚动到对应分区
ipcMain.on('open-settings-section', (event, section) => {
  try {
    if (!launcherWindow || launcherWindow.isDestroyed()) return;
    showLauncherWindow();
    launcherWindow.webContents.send('open-settings', String(section || ''));
  } catch (e) { /* ignore */ }
});

ipcMain.on('debug-center-blank-watch', (event, on) => {
  config.blankWatch = !!on;
  saveConfig();
  startBlankWatch();
  try { debugCenter.write('blank', 'INFO', '黑屏/白屏检测: ' + (config.blankWatch ? '开启' : '关闭')); } catch (e) { /* ignore */ }
});

// game.html 的调试日志（插件崩溃/加载失败/崩溃面板）统一进调试控制台，避免再被空函数吞掉。
ipcMain.on('game-debug-log', (event, data) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !gameWindows.some((g) => g && g.win === win)) return;
    if (!data || data.message === undefined || data.message === null) return;
    const level = String(data.level || 'info').toUpperCase();
    const category = String(data.category || 'game').slice(0, 40);
    const message = String(data.message).slice(0, 2000);
    const outLevel = level === 'ERROR' ? 'ERROR' : level === 'WARN' ? 'WARN' : 'INFO';
    try { debugCenter.write('game/' + category, outLevel, message); } catch (e) { /* ignore */ }
    if (outLevel === 'ERROR' || outLevel === 'WARN') log('[game/' + category + '] ' + message, outLevel);
  } catch (e) { /* ignore */ }
});

// 游戏窗口恢复面板：兼容模式重启（软件渲染 + 1x + 关闭强制 GPU）
ipcMain.on('restart-safe-mode', (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !gameWindows.some((g) => g && g.win === win)) return;
    restartToSafeMode('manual-overlay');
  } catch (e) { /* ignore */ }
});


function getUrlToolContext() {
  // 火影跑在 game.html 的 <webview> 里，账号信息从 guest 所在窗口取
  const guest = getActiveGameGuest();
  if (guest) {
    let currentUrl = '';
    try { currentUrl = guest.getURL(); } catch (e) { /* ignore */ }
    let windowTitle = '';
    const gw = getGameWindowForGuest(guest);
    if (gw) { try { windowTitle = gw.win.getTitle() || ''; } catch (e) { /* ignore */ } }
    return { qq: '', partition: '', currentUrl: currentUrl, hasTab: true, windowTitle: windowTitle };
  }
  return { qq: '', partition: '', currentUrl: '', hasTab: false };
}

// 当前游戏页所在的 webview 客进程（game.html 里每个标签一个 webview）
function getGameWindowForGuest(guest) {
  try {
    const host = guest.hostWebContents;
    if (!host) return null;
    return (gameWindows || []).find((gw) => {
      try { return gw && gw.win && !gw.win.isDestroyed() && gw.win.webContents.id === host.id; } catch (e) { return false; }
    }) || null;
  } catch (e) {
    return null;
  }
}

function getActiveGameGuest() {
  try {
    const all = webContents.getAllWebContents() || [];
    const guests = all.filter((w) => {
      try { return !w.isDestroyed() && w.getType && w.getType() === 'webview'; } catch (e) { return false; }
    });
    if (!guests.length) return null;
    const hostIds = new Set();
    (gameWindows || []).forEach((gw) => {
      try { if (gw && gw.win && !gw.win.isDestroyed()) hostIds.add(gw.win.webContents.id); } catch (e) { /* ignore */ }
    });
    const owned = guests.filter((w) => {
      try { return w.hostWebContents && hostIds.has(w.hostWebContents.id); } catch (e) { return false; }
    });
    const pool = owned.length ? owned : guests;
    const gamePool = pool.filter((w) => {
      try { return /huoying\.qq\.com/i.test(w.getURL() || ''); } catch (e) { return false; }
    });
    const list = gamePool.length ? gamePool : pool;
    // 多开时优先：当前聚焦的 webview → 聚焦窗口里的 webview → 可见窗口里的 webview
    const focusedGuest = list.find((w) => { try { return w.isFocused(); } catch (e) { return false; } });
    if (focusedGuest) return focusedGuest;
    const focusedWin = list.find((w) => {
      const gw = getGameWindowForGuest(w);
      try { return gw && gw.win.isFocused(); } catch (e) { return false; }
    });
    if (focusedWin) return focusedWin;
    const visibleWin = list.find((w) => {
      const gw = getGameWindowForGuest(w);
      try { return gw && gw.win.isVisible() && !gw.win.isMinimized(); } catch (e) { return false; }
    });
    if (visibleWin) return visibleWin;
    return list[0] || null;
  } catch (e) {
    return null;
  }
}

function getUrlToolSession() {
  const guest = getActiveGameGuest();
  if (guest) {
    try { return guest.session; } catch (e) { /* ignore */ }
  }
  return null;
}

function navigateActiveGame(url) {
  const guest = getActiveGameGuest();
  if (guest) {
    try { guest.loadURL(url); } catch (e) { /* ignore */ }
  }
}

function initUrlTool() {
  urlTool.init({
    getContext: getUrlToolContext,
    getSession: getUrlToolSession,
    navigate: navigateActiveGame,
    openCenter: openDebugCenter,
    isDebugSender: debugCenter.isTrustedSender,
    log: (msg, level) => log(msg, level || 'INFO')
  });
}

function openUrlTool() {
  try {
    initUrlTool();
    openDebugCenter('url');
  } catch (e) {
    log('打开调试中心（网址）失败: ' + e.message, 'WARN');
  }
}

ipcMain.on('open-url-tool', () => {
  openUrlTool();
});

function createTray() {
  const iconPath = getResourcePath('icons', 'Naruto.png');
  let trayIcon = null;
  
  if (fs.existsSync(iconPath)) {
    trayIcon = nativeImage.createFromPath(iconPath);
  } else {
    trayIcon = nativeImage.createEmpty();
  }
  
  tray = new Tray(trayIcon);
  tray.setToolTip('火影忍者Online启动器');

  tray.on('click', () => {
    showLauncherWindow();
  });
  tray.on('right-click', () => {
    showTrayMenu();
  });
}

ipcMain.on('launch-game', (event, data) => {
  log('收到启动游戏请求: ' + data.name + ' - ' + data.url);
  
  // 非火影（4399 等）用纯网页宿主，与火影工具栏解耦
  const plain = !/huoying\.qq\.com/i.test(data.url || '');
  const launcherId = data.launcherId || (plain ? 'plain' : 'huoying');
  createGameWindow(data.url, data.name, null, { plain, launcherId });
  
  if (launcherWindow) {
    launcherWindow.hide();
  }
});

// 内存监控：game.html 定时上报各标签 webContentsId，超阈值回传提示重载
// 强杀残留的 Flash (PPAPI) 插件进程，避免长时间全屏后僵尸进程占用 GPU 表面导致白屏
function killFlashPluginProcesses() {
  try {
    const metrics = app.getAppMetrics();
    const pluginTypes = ['pepper plugin', 'ppapi plugin', 'ppapi plugin broker', 'plugin'];
    let killed = 0;
    for (const m of metrics) {
      const t = String(m.type || '').toLowerCase();
      if (pluginTypes.includes(t) && m.pid && m.pid !== process.pid) {
        try {
          process.kill(m.pid);
          injectedPids.delete(m.pid);
          killed++;
        } catch (e) {}
      }
    }
    if (killed > 0) log('已清理残留 Flash 插件进程: ' + killed + ' 个');
  } catch (e) {
    log('清理 Flash 插件进程失败: ' + e.message, 'WARN');
  }
}

// 手动整理旧账号：重新从磁盘读取并执行「QQ + 区服」拆分
ipcMain.handle('repair-accounts', () => {
  const before = accounts.length;
  loadAccounts(true);
  broadcastAccountsChanged();
  log('[账号整理] ' + before + ' -> ' + accounts.length);
  return { ok: true, before: before, after: accounts.length };
});

ipcMain.on('add-account', (event, data) => {
  log('[IPC] 收到 add-account 请求: ' + JSON.stringify(data));
  addAccount(data.qq, data.password, data.windowName);
  broadcastAccountsChanged();
  event.reply('accounts-update', accounts);
});

ipcMain.on('update-account', (event, data) => {
  log('[IPC] 收到 update-account 请求: ' + JSON.stringify(data));
  updateAccount(data.id, data.qq, data.password, data.windowName, data.launchAll);
  broadcastAccountsChanged();
  event.reply('accounts-update', accounts);
});

ipcMain.on('remove-account', (event, accountId) => {
  log('[IPC] 收到 remove-account 请求: ' + accountId);
  removeAccount(accountId);
  broadcastAccountsChanged();
  event.reply('accounts-update', accounts);
});

// 账号列表拖动换顺序：只按 id 重排主进程现有对象，
// 不用渲染层快照覆盖，避免把刚抓到的凭证回写成旧数据。
ipcMain.on('save-accounts-window', (event, list) => {
  if (!Array.isArray(list) || accountsStorageLocked) return;
  const byId = new Map(accounts.map((a) => [String(a.id), a]));
  const ordered = [];
  for (const item of list) {
    const key = String(item && item.id);
    const cur = byId.get(key);
    if (!cur) continue;
    ordered.push(cur);
    byId.delete(key);
  }
  byId.forEach((a) => ordered.push(a));
  if (ordered.length !== accounts.length) return;
  accounts = ordered;
  saveAccounts();
  broadcastAccountsChanged();
  log('[accounts] 顺序已保存');
});

function aoyiParentWindow() {
  return aoyiManagerWindow && !aoyiManagerWindow.isDestroyed() ? aoyiManagerWindow : undefined;
}

ipcMain.on('open-hidden-settings', function () { openAoyiManagerWindow(); });
ipcMain.on('open-aoyi-manager', function () { openAoyiManagerWindow(); });

ipcMain.handle('aoyi-status', function () {
  try { return aoyiStore.getStatus(); } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('hidden-settings', function () {
  return { fixedTimestep: false };
});

ipcMain.handle('aoyi-import', async function () {
  const opts = {
    title: '选择奥义视频 ZIP',
    properties: ['openFile'],
    filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }]
  };
  const parent = aoyiParentWindow();
  let picked;
  try {
    picked = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!picked || picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
  try {
    const status = await aoyiStore.importZip(picked.filePaths[0]);
    try { videoCache.reload(); } catch (e) { aoyiLog('视频库刷新失败: ' + e.message, 'WARN'); }
    return status;
  } catch (e) {
    aoyiLog('导入失败: ' + e.message, 'WARN');
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('aoyi-delete', async function () {
  const opts = {
    type: 'warning',
    buttons: ['取消', '删除'],
    defaultId: 0,
    cancelId: 0,
    title: '删除奥义视频',
    message: '确定删除当前导入的全部奥义视频？',
    detail: '删除后游戏会回源 CDN。建议先关闭游戏窗口，避免文件占用。'
  };
  const parent = aoyiParentWindow();
  let ans;
  try {
    ans = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (!ans || ans.response !== 1) return { ok: false, canceled: true };
  try {
    const status = await aoyiStore.deleteAll();
    try { videoCache.reload(); } catch (e) { aoyiLog('视频库刷新失败: ' + e.message, 'WARN'); }
    return status;
  } catch (e) {
    aoyiLog('删除失败: ' + e.message, 'WARN');
    return { ok: false, error: e.message };
  }
});

ipcMain.on('aoyi-open-dir', function () {
  if (!aoyiStartupReady) {
    aoyiLog('视频库恢复未完成，未创建/打开视频目录', 'WARN');
    return;
  }
  try {
    fs.mkdirSync(AOYI_VIDEO_DIR, { recursive: true });
    shell.openPath(AOYI_VIDEO_DIR);
  } catch (e) {
    aoyiLog('打开视频目录失败: ' + e.message, 'WARN');
  }
});

function attachDiagnostics(wc) {
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.on('console-message', (event, level, message, line, sourceId) => {
      if (!message) return;
      if (/Electron Security Warning|Insecure Content-Security-Policy/i.test(String(message))) return;
      const lv = level >= 3 ? 'ERROR' : level === 2 ? 'WARN' : 'INFO';
      let src = String(sourceId || 'console');
      try { src = new URL(src).pathname || src; } catch (e) { /* ignore */ }
      debugCenter.write('console', lv, message + ' @' + src + ':' + line);
    });
  } catch (e) { /* ignore */ }
  try {
    wc.on('did-fail-load', (event, code, desc, url, isMainFrame) => {
      debugCenter.write('load', 'ERROR', '加载失败 ' + code + ' ' + desc + ' ' + (url || '') + (isMainFrame ? '（主框架）' : ''));
    });
  } catch (e) { /* ignore */ }
  try {
    wc.on('preload-error', (event, preloadPath, error) => {
      debugCenter.write('preload', 'ERROR', String(preloadPath || '') + ': ' + (error && error.message ? error.message : error));
    });
  } catch (e) { /* ignore */ }
}

let blankTimer = null;
let blankConsecutive = 0;
let blankWarned = false;

function stopBlankWatch() {
  if (blankTimer) {
    clearInterval(blankTimer);
    blankTimer = null;
  }
  blankConsecutive = 0;
  blankWarned = false;
}

function startBlankWatch() {
  stopBlankWatch();
  if (config.blankWatch !== true) return;
  blankTimer = setInterval(() => {
    try {
      const guest = getActiveGameGuest();
      if (!guest || guest.isDestroyed()) { blankConsecutive = 0; return; }
      const url = (() => { try { return guest.getURL(); } catch (e) { return ''; } })();
      guest.capturePage().then((img) => {
        if (!img || img.isEmpty()) {
          debugCenter.write('blank', 'WARN', '画面采样不可用，已停止黑屏/白屏检测');
          config.blankWatch = false;
          stopBlankWatch();
          return;
        }
        const small = img.resize({ width: 64, height: 36 });
        const bmp = small.toBitmap();
        let sum = 0, sum2 = 0, n = 0;
        for (let i = 0; i + 3 < bmp.length; i += 4) {
          const y = 0.114 * bmp[i] + 0.587 * bmp[i + 1] + 0.299 * bmp[i + 2];
          sum += y; sum2 += y * y; n++;
        }
        if (!n) return;
        const avg = sum / n;
        const variance = Math.max(0, sum2 / n - avg * avg);
        const blank = (avg < 8 || avg > 247) && variance < 4;
        if (blank) {
          blankConsecutive++;
          if (blankConsecutive >= 3 && !blankWarned) {
            blankWarned = true;
            debugCenter.write('blank', 'WARN',
              '疑似' + (avg < 8 ? '黑屏' : '白屏') + ' url=' + url +
              ' avg=' + avg.toFixed(1) + ' var=' + variance.toFixed(1) +
              ' 连续=' + blankConsecutive);
          }
        } else {
          blankConsecutive = 0;
          blankWarned = false;
        }
      }).catch((e) => {
        debugCenter.write('blank', 'WARN', '画面采样失败，已停止检测: ' + e.message);
        config.blankWatch = false;
        saveConfig();
        stopBlankWatch();
      });
    } catch (e) { /* ignore */ }
  }, 10000);
}

function getDebugEnv() {
  const ctx = getUrlToolContext();
  let qq = ctx.qq || '';
  if (!qq && ctx.partition) {
    const m = /qq-(\d+)/i.exec(ctx.partition);
    if (m) qq = m[1];
  }
  const masked = qq ? (qq.slice(0, 2) + '***' + qq.slice(-2)) : '';
  return {
    appVersion: CURRENT_VERSION,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    os: process.platform + ' ' + os.release(),
    cpu: (os.cpus()[0] || {}).model || '',
    memory: { total: os.totalmem(), free: os.freemem() },
    gpu: { forceGpu: config.forceGpu !== false, softwareRender: SOFTWARE_RENDER },
    flash: { path: FLASH_PATH, version: FLASH_VERSION },
    blankWatch: config.blankWatch === true,
    currentUrl: ctx.currentUrl || '',
    partition: ctx.partition || '',
    windowTitle: ctx.windowTitle || '',
    qq: masked
  };
}

app.whenReady().then(async () => {
  log('应用启动');
  debugCenter.init({
    getEnv: getDebugEnv,
    getTheme: getUiTheme,
    userDataDir: app.getPath('userData'),
    log
  });
  initUrlTool();
  app.on('web-contents-created', (e, wc) => { attachDiagnostics(wc); });

  // 奥义 H.264 本地缓存：先把 127.0.0.1 静态服务起好，再让窗口开始加载
  // 恢复完成前不迁移、不加载视频库。失败仍允许启动游戏回源。
  try {
    initAoyiStore();
    await aoyiStore.recover();
    try {
      const migrated = await aoyiStore.ensureMigrated(getResourcePath('videos'));
      if (migrated && migrated.migrated) {
        aoyiLog('旧内置奥义视频已迁移 ' + migrated.count + ' 个');
      }
    } catch (e) {
      aoyiLog('旧视频迁移失败: ' + e.message, 'WARN');
    }
    aoyiStartupReady = aoyiStore.getOperationState().recovery === 'ready';
  } catch (e) {
    aoyiLog('视频库恢复失败，禁用库变更/视频备份清理，本次游戏回源: ' + e.message, 'WARN');
  }

  if (aoyiStartupReady) {
    videoCache.init({
      videoDir: AOYI_VIDEO_DIR,
      manifestFile: AOYI_MANIFEST,
      log,
      onLog: (level, msg) => {
        try { debugCenter.write('video', level, msg); } catch (e) { /* ignore */ }
      },
      onVideoRequest: (entry) => {
        try { debugCenter.video(entry); } catch (e) { /* ignore */ }
      }
    });
    await videoCache.start();
  }

  // 游戏静态资源本地缓存：跨账号共享（partition 隔离导致每个账号各下一份）。
  // 唯一 onBeforeRequest 监听器由它注册，内部先问 videoCache.resolve()。
  battlePrefetch.init({
    file: path.join(app.getPath('userData'), 'battle-prefetch.json'),
    log
  });
  assetCache.init({
    cacheDir: path.join(app.getPath('userData'), 'res-cache'),
    enabled: true,   // 先按开启跑，loadConfig 之后再套用用户配置
    patch: {
      dir: getResourcePath('mods', 'swf'),
      entry: false,
      core: false,
      battle: false
    },
    onAsset: (pathname) => battlePrefetch.record(pathname),
    onPatchLog: (msg, level) => {
      try {
        const line = '[' + new Date().toISOString() + '] [' + (level === 'warn' ? 'WARN' : 'PATCH') + '] ' + msg + '\n';
        fs.appendFileSync(LOG_FILE, line, 'utf8');
      } catch (e) { /* ignore */ }
    },
    log,
    onLog: (level, msg) => {
      try { debugCenter.write('cache', level, msg); } catch (e) { /* ignore */ }
    }
  });
  await assetCache.start();
  qqgameEntry.setHttpStatusHandler(routeHallHttpError);
  app.on('web-contents-created', (e, wc) => {
    try { assetCache.attach(wc.session); } catch (err) { /* ignore */ }
    try { qqgameEntry.attach(wc.session); } catch (err) { /* ignore */ }
  });
  try {
    webContents.getAllWebContents().forEach((wc) => {
      assetCache.attach(wc.session);
      try { qqgameEntry.attach(wc.session); } catch (err) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }

  resetSettingsIfNeeded();
  loadConfig();
  startBlankWatch();
  applySwfPatchConfig();
  // 上次的 run-state 只做清理（不再降级 GPU / 重置变速 / 弹窗）；随后写入本次运行标记
  checkAbnormalExit();
  writeRunState();
  // 游戏音量：Windows Core Audio 会话音量，独立于静音开关
  try {
    audioVolume.start({ exePath: process.execPath, log });
    audioVolume.setVolume(normalizeAudioVolume(config.audioVolume));
  } catch (e) {
    log('音量服务初始化失败: ' + e.message, 'WARN');
  }
  // 资源本地缓存开关按配置生效（默认开启）
  try { assetCache.setEnabled(config.assetCache !== false); } catch (e) { /* ignore */ }
  try { memoryTrim.init({ log }); } catch (e) { /* ignore */ }
  // 抓包模式一次性：本次运行继续抓包，但配置立即复位，避免下次启动继续生成抓包文件
  consumeCaptureModeOnce();
  // 高性能电源计划（退出/关闭开关时恢复）
  applyPowerPlan();
  // DPI 诊断：确认高分屏机器上游戏是否真的按 1:1 运行（scaleFactor 应为 1）
  try {
    const d = screen.getPrimaryDisplay();
    log('[dpi] size=' + d.size.width + 'x' + d.size.height +
      ' work=' + d.workAreaSize.width + 'x' + d.workAreaSize.height +
      ' scaleFactor=' + d.scaleFactor +
      ' regDpi=' + readSystemDpi() +
      ' uiScale=' + getUiScale() +
      ' gameDpr=' + (app.commandLine.getSwitchValue('force-device-scale-factor') || 'native'));
  } catch (e) { /* ignore */ }
  // 清理旧版分散日志（已统一到调试控制台，只在桌面按需生成）
  try {
    const ud = app.getPath('userData');
    ['perf.log', 'perf.log.old', 'video-cache.log', 'video-cache.log.old'].forEach((f) => {
      const p = path.join(ud, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
  } catch (e) { /* ignore */ }
  loadAccounts();
  applyProcessPriority();
  detectWindowsVersion();
  initSpeedControl();
  updater.init({
    log,
    currentVersion: CURRENT_VERSION,
    getLauncherWindow: () => (launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : null),
    // 强制更新：先掐掉所有游戏窗口，未更新前不允许继续玩
    onForceLock: () => {
      try {
        for (let i = 0; i < gameWindows.length; i++) {
          const gw = gameWindows[i];
          if (gw && gw.win && !gw.win.isDestroyed()) gw.win.destroy();
        }
        gameWindows = [];
      } catch (e) {
        log('[update] 强制更新关闭游戏窗口失败: ' + e.message, 'WARN');
      }
    },
    // 强制更新：用户放弃更新 → 直接退出启动器（destroy 绕过「关闭即隐藏到托盘」的拦截）
    onForceQuit: () => {
      log('[update] 强制更新：用户未更新，退出启动器');
      isQuitting = true;
      try {
        if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.destroy();
      } catch (e) { /* ignore */ }
      try { app.quit(); } catch (e) { /* ignore */ }
    }
  });


  // 初始化流量抓包层（关闭时零副作用）
  // [全量抓包] CDP 抓包（http-*.jsonl）只有全量模式和喵问答模式需要（喵问答要靠它拿配图）；
  // 组织统计 / 忍者检测走 net-log，不需要它
  const needCdp = CAPTURE_MODE === 'full' || CAPTURE_MODE === 'miao' || CAPTURE_MODE === 'shop' || CAPTURE_MODE === 'caiqi' || CAPTURE_MODE === 'battlefield' || CAPTURE_MODE === 'carnival' || CAPTURE_MODE === 'carnival-lucky' || CAPTURE_MODE === 'muye-shopping';
  capture.initCapture({ enabled: needCdp, stamp: CAPTURE_FILE_STAMP });
  if (CAPTURE_MODE === 'full') {
    log('[capture] 全量抓包已开启，输出目录: ' + capture.getCaptureDir());
  } else if (CAPTURE_MODE === 'miao') {
    log('[capture] 喵问答抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'shop') {
    log('[capture] 商城特惠抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'caiqi') {
    log('[capture] 彩旗献礼抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'battlefield') {
    log('[capture] 战场的召唤抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'carnival') {
    log('[capture] 超级嘉年华抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'carnival-lucky') {
    log('[capture] 超级嘉年华·幸运抽奖抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'muye-shopping') {
    log('[capture] 木叶购物节抓包已开启（net-log + CDP）');
  } else if (CAPTURE_MODE === 'goal') {
    log('[capture] 目标测算抓包已开启（net-log）');
  }



  // 在线人数上报（服务端不可达时静默失败，界面显示 --）
  online.init({
    log: log,
    clientId: ensureClientId(),
    version: CURRENT_VERSION,
    getCounts: getOnlineCounts,
    onUpdate: (data) => {
      if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.webContents.send('online-update', data);
      }
    },
    onReport: (data) => {
      receiveTheme(data.eventKey);
      if (data.newsVersion && launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.webContents.send('launcher-sync', {
          bannerId: data.bannerId, newsVersion: data.newsVersion
        }, online.getServerUrl());
      }
      const remoteVersion = data && data.blocklistVersion;
      if (remoteVersion && remoteVersion !== blocklist.getVersion()) {
        blocklist.refresh().then(() => {
          broadcastBlocklist();
          applyCredentialPurge();
        }).catch(() => {});
      }
    }
  });

  // 管理后台封禁列表：本地缓存 + 定时拉取；服务不可达时保持旧缓存/放行
  blocklist.init({
    log: (m) => log(m, 'INFO'),
    cacheFile: path.join(app.getPath('userData'), 'blocklist.json')
  });
  function refreshBlocklist() {
    blocklist.refresh().then(() => {
      broadcastBlocklist();
      applyCredentialPurge();
    }).catch(() => {});
  }
  applyCredentialPurge();
  refreshBlocklist();
  const blocklistTimer = setInterval(refreshBlocklist, 5 * 60 * 1000);
  if (blocklistTimer.unref) blocklistTimer.unref();

  ipcMain.handle('get-blocklist', () => blocklist.getEntries());
  // 公告：返回数据里带上「上次已读时间」，渲染进程据此算未读数
  ipcMain.handle('get-announcements', async () => {
    const seenAt = Number(config.announcementsSeenAt) || 0;
    const data = await online.getJson('/api/announcements');
    if (!data || data.ok === false || !Array.isArray(data.announcements)) return { ok: false, announcements: [], seenAt: seenAt };
    return Object.assign({}, data, { ok: true, seenAt: Number(config.announcementsSeenAt) || 0,
      eventsUrl: data.newsVersion ? online.getServerUrl() : '' });
  });

  // 打开公告后标记已读：只增不减，避免回退导致老公告重新变成未读
  ipcMain.handle('mark-announcements-read', (event, createdAt) => {
    const ts = Number(createdAt) || 0;
    if (ts > 0) {
      const prev = Number(config.announcementsSeenAt) || 0;
      if (ts > prev) {
        config.announcementsSeenAt = ts;
        saveConfig();
      }
    }
    return { ok: true, seenAt: Number(config.announcementsSeenAt) || 0 };
  });

  ipcMain.handle('submit-ban-request', async (event, payload) => {
    const data = await online.postJson('/api/ban/request', payload || {}, 30000);
    if (!data) return { ok: false, error: '无法连接服务器，请稍后再试' };
    return data;
  });

  ipcMain.handle('open-ban-panel', () => {
    return false;
  });

  // 启动时延迟执行自动清理，避免同步 IO 阻塞主进程
  setTimeout(() => {
    if (gameWindows.length === 0) {
      performStartupCleanup();
    }
  }, 3000);

  // 体积裁剪：30 秒后再做（不抢开局资源），按设置里的「自动清理」档位
  setTimeout(() => {
    try {
      const profile = normalizeStorageProfile(config.storageProfile);
      if (profile === 'off') return;
      maintenance.trim(app.getPath('userData'), profile).then((r) => {
        if (r && r.bytes > 0) {
          log('[storage] 自动清理（' + profile + '）释放 ' + (r.bytes / 1048576).toFixed(1) + ' MB', 'WARN');
        }
      }).catch(() => {});
    } catch (e) { /* ignore */ }
  }, 30000);


  // 显卡进程崩溃（真实崩溃）→ 启动后提示一次；异常退出标记不再提示
  if (config.gpuCrashAt) {
    const crashAt = config.gpuCrashAt;
    const crashReason = config.gpuCrashReason || 'gpu-crash';
    delete config.gpuCrashAt;
    delete config.gpuCrashReason;
    saveConfig();
    if (crashReason !== 'abnormal-exit') {
      setTimeout(() => {
        dialog.showMessageBox({
          type: 'info',
          title: '提示',
          message: '上次运行检测到显卡进程崩溃。',
          detail: '已在「设置 → 性能」里自动关闭「强制启用 GPU」（检测时间：' + formatLocalTime(crashAt) + '）。\n' +
            '同时已把变速重置为 1x。\n' +
            '如果之后画面正常，保持关闭即可；需要恢复可重新打开。\n' +
            '若关闭后仍会白屏/卡死，可在「设置 → 性能」里开启「兼容模式」。',
          buttons: ['知道了', '去更改'],
          defaultId: 0,
          cancelId: 0,
          noLink: true
        }).then((r) => {
          if (r.response === 1 && launcherWindow && !launcherWindow.isDestroyed()) {
            showLauncherWindow();
            launcherWindow.webContents.send('open-settings', 'perf');
          }
        }).catch(() => {});
      }, 1500);
    }
  }

  
  ipcMain.on('launcher-event-key', (event, key) => {
    if (isLauncher(event)) receiveTheme(key);
  });
  ipcMain.on('set-theme', (event, theme) => {
    theme = normalizeTheme(theme);
    if (THEMES[theme].event && availableTheme() !== theme) return;
    if (!THEMES[theme].event) config.regularTheme = theme;
    changeTheme(theme);
  });

  // 启动器自绘标题栏：最小化 / 关闭
  ipcMain.on('launcher-minimize', () => {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      launcherWindow.minimize();
    }
  });

  ipcMain.on('launcher-close', () => {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      launcherWindow.close();
    }
  });
  

  // Flash 版本选择：内置 34 / 用户导入的版本
  ipcMain.on('set-flash-choice', async (event, choice) => {
    let next = 'system';
    if (choice === 'imported' || choice === 'bundled') {
      const info = config.importedFlash;
      if (!info || !fs.existsSync(importedFlashPath(info))) {
        broadcastFlashOptions();
        config.flashChoice = 'system';
        saveConfig();
        await dialog.showMessageBox({
          type: 'warning',
          title: '还没有导入 Flash',
          message: '尚未导入 Flash 插件。',
          detail: '先在隐藏设置（启动器空白处输入 kirito）里点「导入 Flash DLL」，导入后再回来切换。',
          buttons: ['知道了']
        });
        return;
      }
      next = 'imported';
    }
    config.flashChoice = next;
    saveConfig();
    broadcastFlashOptions();
    log('Flash 版本已切换为: ' + config.flashChoice);
    const imported = config.importedFlash || {};
    const label = (next === 'imported')
      ? ('国际版 ' + (imported.version || ''))
      : ('国内版 ' + BUILTIN_FLASH_VERSION + '（默认）');

    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'Flash 版本切换',
      message: '已切换到「' + label + '」，需要重启应用才能生效。',
      buttons: ['立即重启', '稍后']
    });
    if (response === 0) {
      isQuitting = true;
      app.relaunch();
      app.quit();
    }
  });

  // Flash 状态（主设置下拉 + 隐藏设置共用）
  ipcMain.handle('flash-status', () => flashStatusPayload());

  // 隐藏设置：导入 Flash 插件 DLL
  ipcMain.handle('flash-import', async () => {
    const parent = aoyiManagerWindow && !aoyiManagerWindow.isDestroyed()
      ? aoyiManagerWindow
      : (launcherWindow && !launcherWindow.isDestroyed() ? launcherWindow : undefined);
    const picked = await dialog.showOpenDialog(parent, {
      title: '选择 Flash 插件 DLL（pepflashplayer64_x_x_x_x.dll）',
      filters: [{ name: 'Flash 插件', extensions: ['dll'] }],
      properties: ['openFile']
    });
    if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { canceled: true };
    const src = picked.filePaths[0];
    const check = validateFlashDll(src);
    if (!check.ok) return { ok: false, error: check.error };
    try {
      fs.mkdirSync(importedFlashDir(), { recursive: true });
      // 先删掉旧的导入文件，避免同一版本重复堆积
      const prev = config.importedFlash;
      if (prev && prev.file && prev.file !== check.file) {
        try { fs.unlinkSync(importedFlashPath(prev)); } catch (e) { /* ignore */ }
      }
      const dest = path.join(importedFlashDir(), check.file);
      fs.copyFileSync(src, dest);
      config.importedFlash = {
        version: check.version,
        file: check.file,
        importedAt: new Date().toISOString()
      };
      saveConfig();
      log('[flash] 已导入 Flash 插件: ' + check.version + ' (' + check.file + ')');
    } catch (e) {
      return { ok: false, error: '保存导入文件失败：' + e.message };
    }
    broadcastFlashOptions();
    return { ok: true, version: check.version, file: check.file };
  });

  // 隐藏设置：移除已导入的 Flash
  ipcMain.handle('flash-remove', async () => {
    const info = config.importedFlash;
    if (!info) return { ok: true, removed: false };
    try { fs.unlinkSync(importedFlashPath(info)); } catch (e) { /* 文件本来就不在 */ }
    config.importedFlash = null;
    if (config.flashChoice === 'imported') config.flashChoice = 'system';
    saveConfig();
    try { fs.rmdirSync(importedFlashDir()); } catch (e) { /* 目录非空或不存在 */ }
    broadcastFlashOptions();
    log('[flash] 已移除导入的 Flash 插件');
    return { ok: true, removed: true };
  });

  
  // 抓包模式：写入 config，需重启生效（net-log 开关需在 app ready 前设置）
  ipcMain.on('set-capture-mode', async (event, mode) => {
    mode = normalizeCaptureMode(mode);
    config.captureMode = mode;
    config.captureEnabled = (mode !== 'off');   // 兼容老字段
    captureModeForUi = mode;
    saveConfig();
    const label = ({
      stats: '组织积分统计（Excel）',
      full: '游戏全量捕获（开发分析）',
      quiz: '火影题库收集（忍者测验）',
      miao: '火影题库收集（喵问答）',
      shop: '活动收集（商城特惠）',
      caiqi: '活动收集（彩旗献礼）',
      battlefield: '活动收集（战场的召唤）',
      carnival: '活动收集（超级嘉年华）',
      'carnival-lucky': '活动收集（超级嘉年华·幸运抽奖）',
      'muye-shopping': '活动收集（木叶购物节）',
      goal: '资源采集（战力、体力、封印之卷）'
    })[mode] || '关闭';

    log('[capture] 抓包模式已切换为: ' + mode);
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: '抓包模式',
      message: '已切换为「' + label + '」，需要重启应用才能生效。',
      buttons: ['立即重启', '稍后']
    });
    if (response === 0) {
      isQuitting = true;      // 允许真正退出（否则被托盘逻辑拦下）
      app.relaunch();
      app.quit();
    }
  });

  // 高性能电源计划：即时生效，不需要重启
  ipcMain.on('set-boost-power', (event, on) => {
    config.boostPower = !!on;
    saveConfig();
    log('高性能电源计划已' + (on ? '开启' : '关闭'));
    try {
      if (on) applyPowerPlan();
      else restorePowerPlan();
    } catch (e) {
      log('切换电源计划失败: ' + e.message, 'WARN');
    }
  });

  // QQ 群：按顺序探测人数，满员自动切下一个群
  // limit = 该群容量上限（QQ 群容量档位：500 / 1000 / 2000），按群实际升级后的容量填写，
  // 否则人数一超过旧上限就会被误判「已满」而跳到下一个群。
  const QQ_GROUP_INVITES = [
    { name: '一群', url: 'https://qm.qq.com/q/kHOKaFZRqo', limit: 1000 },
    { name: '二群', url: 'https://qm.qq.com/q/5vnXehk6fC', limit: 500 }
  ];
  let qqGroupProbing = false;

  // 群分享页是前端渲染，静态 HTML 没有人数；用不可见窗口读出 .member-count 文本
  function readQQGroupMemberCount(probe) {
    const deadline = Date.now() + 5000;
    return new Promise((resolve) => {
      const tick = () => {
        if (!probe || probe.isDestroyed()) return resolve(null);
        probe.webContents.executeJavaScript(
          "(function(){var el=document.querySelector('.member-count');return el?String(el.textContent||''):'';})()",
          true
        ).then((text) => {
          const raw = String(text || '');
          let count = null;
          const frac = /(\d+)\s*\/\s*(\d+)/.exec(raw);   // 兼容「625/1000人」：第一个数是当前人数
          if (frac) count = Number(frac[1]);
          else {
            const m = /(\d+)\s*人/.exec(raw);
            if (m) count = Number(m[1]);
          }
          if (count !== null) return resolve(count);
          if (Date.now() >= deadline) return resolve(null);
          setTimeout(tick, 250);
        }).catch(() => {
          if (Date.now() >= deadline) return resolve(null);
          setTimeout(tick, 250);
        });
      };
      tick();
    });
  }

  function probeQQGroupMemberCount(link) {
    return new Promise((resolve) => {
      let probe = null;
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (probe && !probe.isDestroyed()) { try { probe.destroy(); } catch (e) { /* ignore */ } }
        resolve(value);
      };
      try {
        probe = new BrowserWindow({
          show: false, width: 480, height: 640, skipTaskbar: true,
          webPreferences: {
            partition: 'qq-group-probe',
            nodeIntegration: false, contextIsolation: true, sandbox: true,
            images: false, backgroundThrottling: false
          }
        });
      } catch (e) {
        return resolve(null);
      }
      probe.webContents.on('new-window', (event) => event.preventDefault());
      probe.webContents.on('will-navigate', (event, url) => {
        if (!/^https:\/\/(qm|qun)\.qq\.com\//.test(url)) event.preventDefault();
      });
      const timer = setTimeout(() => done(null), 9000);
      probe.loadURL(link.url).catch(() => { /* 失败按探测不到处理 */ });
      readQQGroupMemberCount(probe).then((count) => {
        clearTimeout(timer);
        done(count);
      });
    });
  }

  ipcMain.handle('join-qq-group', async () => {
    if (qqGroupProbing) return { ok: false, busy: true };
    qqGroupProbing = true;
    try {
      for (const link of QQ_GROUP_INVITES) {
        const count = await probeQQGroupMemberCount(link);
        if (count === null) {
          // 探测失败不阻塞：直接打开当前群，保证按钮始终可用
          return { ok: true, url: link.url, count: null };
        }
        if (count < link.limit) {
          return { ok: true, url: link.url, count: count, limit: link.limit };
        }
        log('[qq-group] ' + link.name + ' 已满（' + count + '/' + link.limit + '），尝试下一个');
      }
      return { ok: false, full: true, url: QQ_GROUP_INVITES[0].url };
    } finally {
      qqGroupProbing = false;
    }
  });

  // 资源本地缓存：即时生效，不需要重启
  ipcMain.on('set-asset-cache', (event, on) => {
    config.assetCache = !!on;
    saveConfig();
    try { assetCache.setEnabled(!!on); } catch (e) { /* ignore */ }
  });

  // 兼容旧窗口消息：只恢复停用策略，忽略开启参数
  ipcMain.on('set-fixed-timestep', () => {
    config.fixedTimestep = false;
    saveConfig();
    applySwfPatchConfig();
  });

  // 不向产品窗口暴露旧安装残留清单中的名称或开关
  ipcMain.handle('get-patches', () => {
    return [];
  });

  // 旧逐项补丁消息不再写入任何 id，也不能恢复替换
  ipcMain.on('set-patch-enabled', () => {
    config.fixedTimestep = false;
    saveConfig();
    applySwfPatchConfig();
  });

  // 快捷键：列表 / 改键 / 恢复默认
  ipcMain.handle('get-shortcuts', () => shortcuts.getList(config.shortcuts));

  ipcMain.handle('set-shortcut', (event, id, chord) => {
    const result = shortcuts.set(config.shortcuts, String(id || ''), chord);
    if (!result.ok) return result;
    config.shortcuts = result.map;
    saveConfig();
    const list = shortcuts.getList(config.shortcuts);
    gameWindows.forEach((gw) => {
      if (gw && gw.win && !gw.win.isDestroyed()) {
        try { gw.win.webContents.send('shortcuts-state', list); } catch (e) { /* ignore */ }
      }
    });
    log('快捷键已更新: ' + id + ' = ' + shortcuts.normalizeChord(chord));
    return { ok: true, list: list };
  });

  ipcMain.handle('reset-shortcuts', () => {
    config.shortcuts = shortcuts.defaults();
    saveConfig();
    const list = shortcuts.getList(config.shortcuts);
    gameWindows.forEach((gw) => {
      if (gw && gw.win && !gw.win.isDestroyed()) {
        try { gw.win.webContents.send('shortcuts-state', list); } catch (e) { /* ignore */ }
      }
    });
    log('快捷键已恢复默认');
    return list;
  });



  ipcMain.on('set-trim-memory', (event, on) => {
    config.trimBackgroundMemory = !!on;
    saveConfig();
    log('后台内存裁剪已' + (on ? '开启' : '关闭'));
  });

  // 强制启用 GPU：命令行开关需在启动前设置，故提示重启
  ipcMain.on('set-force-gpu', async (event, on) => {
    config.forceGpu = !!on;
    saveConfig();
    log('强制启用 GPU 已' + (on ? '开启' : '关闭'));
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: '强制启用 GPU',
      message: '已' + (on ? '开启' : '关闭') + '强制启用 GPU，需要重启应用才能生效。',
      buttons: ['立即重启', '稍后']
    });
    if (response === 0) {
      isQuitting = true;
      app.relaunch();
      app.quit();
    }
  });

  // 游戏入口：新开窗口生效
  ipcMain.on('set-game-entry', (event, v) => {
    config.gameEntry = normalizeGameEntry(v);
    saveConfig();
    log('游戏入口已设为: ' + config.gameEntry);
  });

  // 游戏画面画质：新开窗口 / 新标签生效
  ipcMain.on('set-flash-quality', (event, v) => {
    config.flashQuality = normalizeFlashQuality(v);
    saveConfig();
    log('游戏画面画质已设为: ' + config.flashQuality);
    gameWindows.forEach((gw) => {
      if (gw && gw.win && !gw.win.isDestroyed()) {
        gw.win.webContents.send('flash-quality-update', config.flashQuality);
      }
    });
  });

  // 渲染分辨率：value 形如 fixed:1792x1008。固定 16:9，只影响渲染像素，不改变窗口尺寸
  ipcMain.on('set-render-config', (event, value) => {
    const raw = String(value || '');
    const parts = raw.split(':');
    if (parts[0] === 'fixed') {
      const dim = String(parts[1] || '').split('x');
      config.renderWidth = normalizeRenderWidth(dim[0]);
    }
    saveConfig();
    const rc = getRenderConfig();
    log('渲染分辨率已设为: ' + rc.width + 'x' + rc.height + '（16:9，等比缩放铺满）');
    gameWindows.forEach((gw) => {
      if (gw && gw.win && !gw.win.isDestroyed()) {
        gw.win.webContents.send('render-config-update', rc);
      }
    });
  });

  // 界面缩放：0=自动；1/1.25/1.5/1.75/2=固定倍率。只影响启动器/账号窗口与游戏窗口覆盖层，不影响 Flash 渲染。
  ipcMain.on('set-ui-scale', (event, v) => {
    config.uiScale = normalizeUiScale(v);
    saveConfig();
    const scale = getUiScale();
    log('界面缩放已设为: ' + (config.uiScale === 0 ? ('自动（' + scale + 'x）') : (Math.round(scale * 100) + '%')));
    if (launcherWindow && !launcherWindow.isDestroyed()) {
      applyLauncherSize(!!launcherWindow.__modern);
      try { launcherWindow.webContents.send('ui-scale-state', config.uiScale); } catch (e) { /* ignore */ }
    }
    gameWindows.forEach((gw) => {
      if (gw && gw.win && !gw.win.isDestroyed()) {
        gw.win.webContents.send('ui-scale-update', scale);
      }
    });
  });

  // 抓包缓存：查询占用 / 一键清理（设置面板用）
  ipcMain.on('get-storage-info', (event) => {
    try { event.reply('storage-info', captureStorageInfo()); } catch (e) {}
  });

  ipcMain.on('clear-captures', (event) => {
    let removed = 0, freed = 0;
    for (const f of listCaptureFiles()) {
      try {
        fs.unlinkSync(f.path);
        removed++;
        freed += f.size;
      } catch (e) { /* 被占用，跳过 */ }
    }
    if (removed) {
      log(`手动清理抓包缓存: ${removed} 个文件, 释放 ${(freed / 1048576).toFixed(1)} MB`, 'WARN');
    }
    try {
      event.reply('storage-cleared', Object.assign({ removed, freed }, captureStorageInfo()));
    } catch (e) {}
  });

  // 清理与维护：扫描 / 按项清理 / 打开数据目录
  // aoyi-backups 在 maintenance 内调用同一 aoyiStore 的实时状态/锁；恢复失败不阻塞其它清理项。
  ipcMain.handle('maintenance-scan', async () => {
    try {
      return await maintenance.scan({
        userData: app.getPath('userData'),
        getProtection: getAccountProtection
      });
    } catch (e) {
      log('维护扫描失败: ' + e.message, 'WARN');
      return [];
    }
  });

  ipcMain.handle('maintenance-run', async (event, ids) => {
    let results = [];
    try {
      results = await maintenance.run(ids, {
        userData: app.getPath('userData'),
        getProtection: getAccountProtection
      });
    } catch (e) {
      log('维护清理失败: ' + e.message, 'WARN');
      return { results: [], freed: 0 };
    }
    const freed = results.reduce(function (sum, r) { return sum + (r && r.ok ? (r.bytes || 0) : 0); }, 0);
    const removed = results.filter(function (r) { return r && r.ok; }).length;
    if (removed) log('手动清理维护: ' + removed + ' 项, 释放 ' + (freed / 1048576).toFixed(1) + ' MB', 'WARN');
    return { results: results, freed: freed };
  });

  // ---------- 数据目录 ----------

  // 「安装目录旁边」：不在 $INSTDIR 里，NSIS 升级/覆盖安装/卸载都不会碰（卸载钩子另行询问）。
  function installSiblingDataDir() {
    try {
      const exeDir = path.dirname(app.getPath('exe'));
      return path.join(path.dirname(exeDir), 'NarutoOnlineLauncher-Data');
    } catch (e) { return ''; }
  }

  function dataDirInfo() {
    const current = app.getPath('userData');
    const state = dataDirCore.readState(DEFAULT_USER_DATA_DIR);
    const sibling = installSiblingDataDir();
    return {
      current: current,
      defaultDir: DEFAULT_USER_DATA_DIR,
      installSibling: sibling,
      installSiblingWritable: false,   // 不再在只读查询里 isWritable（它会建目录+写探针，产生副作用）
      configured: state.dir || '',
      pending: state.pending || '',
      bootError: state.error || '',
      startupError: DATA_DIR_STARTUP.error || '',
      startupNotice: DATA_DIR_STARTUP.notice || '',
      isDefault: dataDirCore.samePath(current, DEFAULT_USER_DATA_DIR),
      migrating: !!state.pending
    };
  }

  // 只登记「待迁移」，真正的复制在下次启动最早时刻做（运行中文件被 Chromium 占用）
  function scheduleDataDir(target) {
    const dir = dataDirCore.normalizeDir(target);
    if (!dir) return { ok: false, error: '目录无效' };
    if (dataDirCore.samePath(dir, app.getPath('userData'))) {
      return { ok: false, error: '目标目录就是当前目录' };
    }
    if (!dataDirCore.isUsableTarget(dir)) {
      return { ok: false, error: '目标目录不是空的，请换一个空文件夹' };
    }
    if (!dataDirCore.isWritable(dir)) {
      return { ok: false, error: '目标目录不可写（安装在 Program Files 时需要换到可写目录）' };
    }
    if (!dataDirCore.writeState(DEFAULT_USER_DATA_DIR, { dir: dataDirCore.readState(DEFAULT_USER_DATA_DIR).dir, pending: dir })) {
      return { ok: false, error: '写入数据目录引导文件失败' };
    }
    log('[datadir] 已排队迁移 → ' + dir, 'WARN');
    return { ok: true, target: dir, needRestart: true };
  }

  ipcMain.handle('data-dir-info', () => {
    try { return dataDirInfo(); } catch (e) { return { error: e.message }; }
  });

  async function pickDataDir() {
    const res = await dialog.showOpenDialog(launcherWindow || undefined, {
      title: '选择数据目录（会迁移现有数据）',
      properties: ['openDirectory', 'createDirectory']
    });
    if (!res || res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
    return scheduleDataDir(res.filePaths[0]);
  }

  // 界面上只有一个「更改」按钮：所有选项都收进这个原生选择框
  ipcMain.handle('data-dir-menu', async () => {
    try {
      const info = dataDirInfo();
      const buttons = ['选择文件夹…', '放到安装目录旁', info.isDefault ? '打开目录' : '恢复默认', '取消'];
      const res = await dialog.showMessageBox(launcherWindow || undefined, {
        type: 'question',
        title: '数据目录',
        message: '当前：' + info.current,
        detail: '账号、登录凭证、缓存、抓包与日志都在这个目录里。'
          + '放到安装目录旁不会影响更新和覆盖安装。',
        buttons: buttons,
        defaultId: 0,
        cancelId: 3,
        noLink: true
      });
      if (res.response === 0) return await pickDataDir();
      if (res.response === 1) {
        const dir = installSiblingDataDir();
        if (!dir) return { ok: false, error: '取不到安装目录' };
        return scheduleDataDir(dir);
      }
      if (res.response === 2) {
        if (info.isDefault) {
          try { await shell.openPath(info.current); } catch (e) { /* ignore */ }
          return { ok: true, opened: true };
        }
        return scheduleDataDir(DEFAULT_USER_DATA_DIR);
      }
      return { ok: false, canceled: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });



  // 重启以完成迁移：先把账号/配置落盘，再 relaunch
  ipcMain.handle('data-dir-restart', async () => {
    try {
      flushAccountSaveSync();
      saveConfig();
      flushLogBuffer();
    } catch (e) { /* ignore */ }
    setTimeout(() => {
      try {
        app.relaunch();
        app.exit(0);
      } catch (e) { /* ignore */ }
    }, 300);
    return true;
  });



  // 软件渲染（兼容模式）：启动参数需在 app ready 前设置，故提示重启
  ipcMain.on('set-software-render', async (event, on) => {
    config.softwareRender = !!on;
    saveConfig();
    log('软件渲染（兼容模式）已' + (on ? '开启' : '关闭'));
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: '兼容模式',
      message: '已' + (on ? '开启' : '关闭') + '兼容模式，需要重启应用才能生效。',
      detail: on ? '开启后不走显卡渲染，稳定性最好，但帧率会下降、更吃 CPU。' : '',
      buttons: ['立即重启', '稍后']
    });
    if (response === 0) {
      isQuitting = true;
      app.relaunch();
      app.quit();
    }
  });



  // 标签节流：双开时冻结非活跃标签，资源全部给当前玩的标签
  ipcMain.on('set-tab-throttle', (event, data) => {
    try {
      const owned = ownedTabGuest(event, data);
      if (!owned) return;
      owned.wc.setBackgroundThrottling(!!data.throttled);
    } catch (e) {}
  });

  // 标签优先级：活跃标签渲染进程高于普通，后台标签回到 NORMAL
  ipcMain.on('set-tab-priority', (event, data) => {
    try {
      const owned = ownedTabGuest(event, data);
      if (!owned) return;
      const { entry, wc } = owned;
      wc.__tabStateKnown = true;
      // guest 尚无 OS PID 也先同步身份；新进程由统一优先级入口补设。
      if (data.active) {
        entry.activeGuestId = wc.id;
        roleHud.activate(wc);
      } else if (entry.activeGuestId === wc.id) entry.activeGuestId = null;
      applyProcessPriority();
    } catch (e) {}
  });

  // 全屏切换（工具栏「全屏」菜单项）
  ipcMain.on('toggle-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      const next = !win.isFullScreen();
      if (win.__setFullscreen) win.__setFullscreen(next);
      else win.setFullScreen(next);
    }
  });

  // 老板键（更多侧边栏里的按钮；全局快捷键也走这里）
  ipcMain.on('boss-key', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (!gameWindows.some((g) => g && g.win === win)) return;
    toggleBossKey(win);
  });

  // 窗口透明度：所有游戏窗口统一生效，并保存为下次开窗默认值
  ipcMain.on('set-game-opacity', (event, pct) => {
    applyGameOpacity(pct);
  });

  // F11 全局捕获：注册在 web-contents-created 上，可覆盖 webview guest（宿主页面 keydown 收不到）
  app.on('web-contents-created', (event, wc) => {
    try { wc.on('did-finish-load', applyProcessPriority); } catch (e) {}
    wc.on('before-input-event', (event2, input) => {
      if (input.type !== 'keyDown' || input.key !== 'F11') return;
      let win = BrowserWindow.fromWebContents(wc);
      if (!win && wc.hostWebContents) win = BrowserWindow.fromWebContents(wc.hostWebContents);
      if (!win || win.isDestroyed()) return;
      // 仅游戏窗口响应 F11
      if (!gameWindows.some(g => g && g.win === win)) return;
      event2.preventDefault();
      if (input.isAutoRepeat) return;
      const next = !win.isFullScreen();
      if (win.__setFullscreen) win.__setFullscreen(next);
      else win.setFullScreen(next);
    });
  });
  
  createLauncherWindow();
  createTray();

  // 老板键：F9（单键，游戏里基本用不到）或 Ctrl+Shift+B，全局隐藏 / 还原游戏窗口
  ['F9', 'CommandOrControl+Shift+B'].forEach((accel) => {
    try {
      const ok = globalShortcut.register(accel, () => toggleBossKey());
      if (!ok) log('[boss] 老板键注册失败：' + accel + ' 可能已被其他程序占用', 'WARN');
      else log('[boss] 老板键已注册：' + accel);
    } catch (e) {
      log('[boss] 老板键注册失败: ' + accel + ' ' + e.message, 'WARN');
    }
  });

  // 游戏优先：定时补设新出现的渲染/Flash 插件进程（只在高优先级开启时）
  setInterval(() => {
    if (config.highPriority !== false) applyProcessPriority();
  }, 15000);

  // 音量：新出现的 Audio Service / Flash 音频会话可能晚于滑杆创建，定时补一次
  setInterval(() => {
    if (gameWindows.length && normalizeAudioVolume(config.audioVolume) !== 100) {
      audioVolume.apply();
    }
  }, 10000);

  // 后台工作集裁剪：每 2 分钟一次，只动后台窗口/非活跃标签
  setInterval(() => {
    try {
      if (config.trimBackgroundMemory === false) return;
      const pids = collectBackgroundTrimPids();
      if (pids.length) memoryTrim.trim(pids).then((result) => {
        if (result && (result.fail || result.disabled)) {
          log('后台内存裁剪未完全成功：ok=' + result.ok + ' fail=' + result.fail +
            ' exited=' + result.exited + ' disabled=' + !!result.disabled +
            ' reason=' + (result.reason || 'api'), 'WARN');
        }
      }).catch((e) => log('后台内存裁剪服务失败: ' + e.message, 'WARN'));
    } catch (e) { log('后台内存裁剪失败: ' + e.message, 'WARN'); }
  }, 120000);

  // 性能快照 / 内存看门狗（30s 一次）
  setInterval(() => {
    try {
      const p = collectPerf();
      const totalMB = Math.round(os.totalmem() / 1024 / 1024);
      const usedMB = p.rss || 0;
      const ratio = totalMB > 0 ? usedMB / totalMB : 0;

      // 内存偏高：写一条 WARN，5 分钟限频一次
      if (usedMB > Math.min(3500, totalMB * 0.75) && Date.now() - lastMemoryWarnAt > 5 * 60 * 1000) {
        lastMemoryWarnAt = Date.now();
        logPerfEvent('MEM', '内存占用偏高 rss=' + usedMB + 'MB / ' + totalMB + 'MB (' +
          Math.round(ratio * 100) + '%) ' + perfSummary(), 'WARN');
      }

      // 接近系统上限：只提示一次，不自动关标签/重载
      if (ratio > 0.88 && !memoryWarnedThisSession) {
        memoryWarnedThisSession = true;
        gameWindows.forEach((gw) => {
          if (!gw || !gw.win || gw.win.isDestroyed()) return;
          try { gw.win.webContents.send('memory-warning', { rssMB: usedMB, totalMB: totalMB }); } catch (e) { /* ignore */ }
        });
      }

      if (debugCenter.isRecording()) {
        const detail = p.per.length ? '\n  ' + p.per.join('\n  ') : '';
        debugCenter.write('perf', 'INFO', perfSummary() + detail);
      }
    } catch (e) { /* ignore */ }
  }, 30000);

  // 系统关机/重启：清理运行标记，且不要再把正在退出的 GPU 进程当成崩溃
  try {
    powerMonitor.on('shutdown', () => { shutdownInProgress = true; clearRunState(); });
  } catch (e) { /* ignore */ }
});

app.on('window-all-closed', () => {
  // 托盘常驻应用：窗口全关（例如关掉启动器）不退出应用，退出统一走托盘「退出」菜单。
  // 真实退出会先触发 before-quit，所以这里不退出不影响退出流程。
});

app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch (e) { /* ignore */ }
});

app.on('activate', () => {
  if (launcherWindow === null) {
    createLauncherWindow();
  }
});

app.on('before-quit', () => {
  // 真正退出：允许启动器窗口关闭（否则其 close 拦截会让 app.quit() 被取消，
  // 自动更新 quitAndInstall() / 托盘退出都会失效）
  isQuitting = true;
  if (quitCleanupStarted) return;
  quitCleanupStarted = true;
  clearRunState();

  // 账号异步保存可能还没落盘，退出前同步补一次
  flushAccountSaveSync();
  // 恢复用户原来的电源计划
  try { restorePowerPlan(); } catch (e) { /* ignore */ }

  // 关闭本地视频服务
  try { videoCache.stop(); } catch (e) { /* ignore */ }
  // 关闭本地资源缓存服务
  try { assetCache.stop(); } catch (e) { /* ignore */ }
  try { battlePrefetch.stop(); } catch (e) { /* ignore */ }
  try { memoryTrim.stop(); } catch (e) { /* ignore */ }
  // 停止调试日志并落盘
  try { debugCenter.stop(); } catch (e) { /* ignore */ }
  stopBlankWatch();
  // 停止音量服务
  try { audioVolume.stop(); } catch (e) { /* ignore */ }



  // 抓包开启时，退出前拉起独立导出进程（等主进程退出、netlog 写完后自动处理）
  // stats：解析 net-log → 生成 6 张 Excel（组织统计）
  // 开发模式（electron .）下 process.execPath 是 electron.exe，
  // 必须显式把 app 目录作为第一个参数传入，否则 electron 会把后面的 <pid> 当成 app 路径去加载。
  // 打包后 process.execPath 就是应用自身，不能再传参数。
  const _spawnAppArgs = app.isPackaged ? [] : [__dirname];
  if (CAPTURE_MODE === 'stats') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动组织统计导出子进程');
    } catch (e) {
      log('[capture] 启动导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [全量抓包] full：把本次会话的原始抓包文件导出到桌面
  else if (CAPTURE_MODE === 'full') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--dump-capture', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动全量抓包导出子进程');
    } catch (e) {
      log('[capture] 启动全量抓包导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [题库抓包] quiz：解析忍者检测题目，导出 JSON
  else if (CAPTURE_MODE === 'quiz') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-quiz', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动题库导出子进程');
    } catch (e) {
      log('[capture] 启动题库导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [题库抓包] miao：解析喵问答题目 + 配图，导出 JSON
  else if (CAPTURE_MODE === 'miao') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-miao', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动喵问答导出子进程');
    } catch (e) {
      log('[capture] 启动喵问答导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [商城特惠抓包] shop：解析商品数据 + 商品图片，导出 JSON
  else if (CAPTURE_MODE === 'shop') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-shop', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动商城特惠导出子进程');
    } catch (e) {
      log('[capture] 启动商城特惠导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [彩旗献礼抓包] caiqi：解析纪念商店商品 + 忍者技能 + 图片，导出 JSON
  else if (CAPTURE_MODE === 'caiqi') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-caiqi', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动彩旗献礼导出子进程');
    } catch (e) {
      log('[capture] 启动彩旗献礼导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [战场的召唤抓包] battlefield：解析两阵营兑换商品 + 图片，导出 JSON
  else if (CAPTURE_MODE === 'battlefield') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-battlefield', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动战场的召唤导出子进程');
    } catch (e) {
      log('[capture] 启动战场的召唤导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [超级嘉年华抓包] carnival：解析精选集市/超级专享商品 + 图片，导出 JSON
  else if (CAPTURE_MODE === 'carnival') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-carnival', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动超级嘉年华导出子进程');
    } catch (e) {
      log('[capture] 启动超级嘉年华导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [超级嘉年华·幸运抽奖抓包] carnival-lucky：解析棋盘奖励 + 刷新周期 + 图片，导出 JSON
  else if (CAPTURE_MODE === 'carnival-lucky') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-carnival-lucky', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动超级嘉年华·幸运抽奖导出子进程');
    } catch (e) {
      log('[capture] 启动超级嘉年华·幸运抽奖导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [木叶购物节抓包] muye-shopping：解析 4 期商品 + 集字兑换 + 消费回馈 + 图片 / 忍者技能，导出 JSON
  else if (CAPTURE_MODE === 'muye-shopping') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-muye-shopping', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动木叶购物节导出子进程');
    } catch (e) {
      log('[capture] 启动木叶购物节导出子进程失败: ' + e.message, 'WARN');
    }
  }
  // [目标测算抓包] goal：只采集数据（区服 / 账号 / 注册时间 / 战力 / 体力 / 封印之卷），不做预测
  else if (CAPTURE_MODE === 'goal') {
    try {
      spawn(process.execPath, _spawnAppArgs.concat(['--export-goal', String(process.pid)]), { detached: true, stdio: 'ignore' }).unref();
      log('[capture] 已启动目标测算导出子进程');
    } catch (e) {
      log('[capture] 启动目标测算导出子进程失败: ' + e.message, 'WARN');
    }
  }
  saveConfig();

  performExitCleanup();
});
