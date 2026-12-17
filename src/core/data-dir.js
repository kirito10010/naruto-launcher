'use strict';

// 数据目录（userData）迁移
//
// 背景：默认 userData 是 %APPDATA%\naruto-online-launcher，Chromium 缓存 / 会话分区 / 抓包
// 都在里面，很容易涨到几个 GB。设置里允许把它换到别的位置（比如安装目录旁边）。
//
// 设计要点：
// 1) 「新目录在哪」不能存在新目录里，所以存到 **HKCU\Software\NarutoOnlineLauncher**（DataDir / Pending 两个值）。
//    选注册表而不是文件，是为了迁完之后**旧目录可以整个删掉**（早期版本放了个 data-dir.json 指路文件，
//    旧目录会一直留着一个空壳）。注册表不可用时才回退到老的文件方式。
// 2) 运行中不迁移（Chromium 正占着 Cookies / Local Storage / Cache），
//    改为「下次启动最早时刻」执行：此时还没打开 userData，文件不被占用。
// 3) 迁移 = 递归复制（跳过可再生成的大缓存）→ 关键文件校验 → 写指针 → 删掉旧目录。
//    任何一步失败都回滚：旧目录一个文件都不动，继续用原来的位置。
// 4) 反向（恢复默认）复用同一套逻辑：pending 指向默认目录即可。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const BOOT_NAME = 'data-dir.json';   // 老版本 / 无注册表环境下的回退指针文件
const REG_KEY = 'HKCU\\Software\\NarutoOnlineLauncher';
const REG_DIR = 'DataDir';
const REG_PENDING = 'Pending';
// 可再生成的大缓存：迁移时跳过（复制 3GB 没意义，旧目录随后就会被删掉）
const SKIP_RE = /^(Cache|GPUCache|Code Cache|blob_storage|captures|res-cache|cfg-cache)$/i;

function bootFile(defaultDir) {
  return path.join(defaultDir, BOOT_NAME);
}

function regExe(args) {
  try {
    return spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  } catch (e) {
    return null;
  }
}

// 读注册表：{ ok, dir, pending }
function readRegistry(regKey) {
  const key = regKey || REG_KEY;
  const r = regExe(['query', key]);
  if (!r || r.status !== 0 || !r.stdout) return { ok: false, dir: '', pending: '' };
  const pick = (name) => {
    const m = new RegExp(name + '\\s+REG_SZ\\s+(.*)').exec(r.stdout);
    return m ? m[1].trim() : '';
  };
  const dir = pick(REG_DIR);
  const pending = pick(REG_PENDING);
  // 有 key 就算可用（哪怕值为空，也说明之前写成功过）
  return { ok: !!(dir || pending) || /NarutoOnlineLauncher/i.test(r.stdout), dir: dir, pending: pending };
}

function writeRegistry(dir, pending, regKey) {
  const key = regKey || REG_KEY;
  // 空值不要去 `reg add /d ""`（部分系统会报语法错误）——直接删掉这个值，读出来同样是空
  const put = (name, value) => {
    const text = String(value || '');
    if (!text) {
      regExe(['delete', key, '/v', name, '/f']);
      return true;
    }
    const r = regExe(['add', key, '/v', name, '/t', 'REG_SZ', '/d', text, '/f']);
    return !!(r && r.status === 0);
  };
  return put(REG_DIR, dir) && put(REG_PENDING, pending);
}


function clearRegistry(regKey) {
  const key = regKey || REG_KEY;
  const r = regExe(['delete', key, '/f']);
  return !!(r && r.status === 0);
}

function readFileState(defaultDir) {
  const out = { dir: '', pending: '', error: '' };
  try {
    const raw = fs.readFileSync(bootFile(defaultDir), 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      if (typeof data.dir === 'string') out.dir = data.dir;
      if (typeof data.pending === 'string') out.pending = data.pending;
      if (typeof data.error === 'string') out.error = data.error;
    }
  } catch (e) { /* 没有 / 坏了都按默认 */ }
  return out;
}

function writeFileState(defaultDir, state) {
  const data = {
    dir: String((state && state.dir) || ''),
    pending: String((state && state.pending) || ''),
    error: String((state && state.error) || ''),
    updatedAt: new Date().toISOString()
  };
  try {
    fs.mkdirSync(defaultDir, { recursive: true });
    const tmp = bootFile(defaultDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, bootFile(defaultDir));
    return true;
  } catch (e) {
    return false;
  }
}

// 读指针：注册表优先，其次老的文件
function readState(defaultDir, opts) {
  const reg = readRegistry(opts && opts.regKey);
  const file = readFileState(defaultDir);
  if (reg.ok && (reg.dir || reg.pending)) {
    return { dir: reg.dir, pending: reg.pending, error: file.error, source: 'registry' };
  }
  return { dir: file.dir, pending: file.pending, error: file.error, source: file.dir || file.pending ? 'file' : 'none' };
}

// 写指针：优先注册表（写成功就把老文件删掉，旧目录才能彻底干净）
function writeState(defaultDir, state, opts) {
  const dir = String((state && state.dir) || '');
  const pending = String((state && state.pending) || '');
  const regOk = writeRegistry(dir, pending, opts && opts.regKey);
  if (regOk) {
    try { if (fs.existsSync(bootFile(defaultDir))) fs.unlinkSync(bootFile(defaultDir)); } catch (e) { /* ignore */ }
    return true;
  }
  return writeFileState(defaultDir, state);
}


// 规范化：去尾部分隔符，展开为绝对路径
function normalizeDir(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return '';
  try { return path.resolve(raw); } catch (e) { return ''; }
}

function samePath(a, b) {
  const x = normalizeDir(a).toLowerCase();
  const y = normalizeDir(b).toLowerCase();
  return !!x && x === y;
}

// a 是否等于 b 或位于 b 之内（防止把目录迁到自己的子目录里）
function isNested(a, b) {
  const x = normalizeDir(a).toLowerCase();
  const y = normalizeDir(b).toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  return x.indexOf(y.endsWith(path.sep) ? y : y + path.sep) === 0;
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch (e) {
    return false;
  }
}

function isWritable(dir) {
  try {
    ensureDir(dir);
    const probe = path.join(dir, '.hyol-write-test');
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch (e) {
    return false;
  }
}

// 目录是否「可用作目标」：不存在 / 空 / 只有引导文件
function isUsableTarget(dir) {
  try {
    if (!fs.existsSync(dir)) return true;
    if (!fs.statSync(dir).isDirectory()) return false;
    const names = fs.readdirSync(dir);
    if (!names.length) return true;
    return names.length === 1 && names[0] === BOOT_NAME;
  } catch (e) {
    return false;
  }
}

function listTree(root, rel, acc) {
  let names;
  try { names = fs.readdirSync(root); } catch (e) { return; }
  for (const name of names) {
    const full = path.join(root, name);
    const relPath = rel ? rel + '/' + name : name;
    if (name === BOOT_NAME || name === 'lockfile' || /\.tmp$/i.test(name)) continue;
    if (SKIP_RE.test(name)) continue;
    let st;
    try { st = fs.lstatSync(full); } catch (e) { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) listTree(full, relPath, acc);
    else if (st.isFile()) acc.push({ rel: relPath, size: st.size });
  }
}

function copyTree(from, to) {
  let names;
  try { names = fs.readdirSync(from); } catch (e) { return; }
  for (const name of names) {
    const src = path.join(from, name);
    const dst = path.join(to, name);
    if (name === BOOT_NAME || name === 'lockfile' || /\.tmp$/i.test(name)) continue;
    if (SKIP_RE.test(name)) continue;
    let st;
    try { st = fs.lstatSync(src); } catch (e) { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else if (st.isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
}

// 删除目录内容，只保留引导文件
function clearExceptBoot(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return 0; }
  let removed = 0;
  for (const name of names) {
    if (name === BOOT_NAME) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isDirectory()) fs.rmdirSync(full, { recursive: true });
      else fs.unlinkSync(full);
      removed++;
    } catch (e) { /* 被占用就留着，下次再试 */ }
  }
  return removed;
}

// 目录里到底有没有「我们的数据」：卸载残留 / 空目录 / 随便一个可写目录都不算
function isDirWithOurData(dir) {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    const probes = ['config.json', 'accounts.dat', 'accounts.json', 'Partitions', 'Cookies', 'Local Storage'];
    return probes.some((name) => fs.existsSync(path.join(dir, name)));
  } catch (e) {
    return false;
  }
}

// 清掉指针（注册表 + 老文件），用于「指针指向的目录已经不存在/不是我们的数据」
function clearPointer(defaultDir, opts) {
  clearRegistry(opts && opts.regKey);
  try {
    if (defaultDir && fs.existsSync(bootFile(defaultDir))) fs.unlinkSync(bootFile(defaultDir));
  } catch (e) { /* ignore */ }
}

function removeTree(dir) {
  try {
    if (!fs.existsSync(dir)) return true;
    fs.rmdirSync(dir, { recursive: true });
    return !fs.existsSync(dir);
  } catch (e) { return false; }
}

const KEY_FILES = ['config.json', 'accounts.dat'];

// 迁移：from → to。成功返回 { ok, files, bytes }；失败返回 { ok:false, error }
function migrate(from, to, opts) {
  const src = normalizeDir(from);
  const dst = normalizeDir(to);
  const options = opts || {};
  if (!src || !dst) return { ok: false, error: '目录无效' };
  if (samePath(src, dst)) return { ok: false, error: '目标目录与当前目录相同' };
  if (isNested(dst, src)) return { ok: false, error: '不能把数据目录放到它自己里面' };
  if (isNested(src, dst)) return { ok: false, error: '不能把数据目录放进它的子目录' };
  if (!isUsableTarget(dst)) return { ok: false, error: '目标目录不是空的，请换一个空文件夹' };
  if (!isWritable(dst)) return { ok: false, error: '目标目录不可写（可能需要管理员权限）' };

  const srcExists = fs.existsSync(src);
  let files = 0;
  let bytes = 0;
  if (srcExists) {
    const acc = [];
    listTree(src, '', acc);
    files = acc.length;
    bytes = acc.reduce((s, f) => s + f.size, 0);

    try {
      copyTree(src, dst);
    } catch (e) {
      // 复制中断：清掉目标里的半成品，保持目标可用
      try { removeTree(dst); } catch (e2) { /* ignore */ }
      return { ok: false, error: '复制失败：' + (e && e.message || e) };
    }

    // 校验：文件数 + 关键文件
    const verr = verify(src, dst, files);
    if (verr) {
      try { removeTree(dst); } catch (e) { /* ignore */ }
      return { ok: false, error: verr };
    }
  }

  // 写指针（失败则回滚目标，不留半截数据）
  if (options.writeBootstrap !== false) {
    const ok = writeState(options.defaultDir || src, { dir: dst, pending: '' }, options);
    if (!ok) {
      try { removeTree(dst); } catch (e) { /* ignore */ }
      return { ok: false, error: '写入数据目录指针失败' };
    }
  }

  // 删掉旧目录：指针已经不在里面了（注册表或新目录），就整目录删干净；
  // 只有在「注册表不可用、指针还得靠旧目录里的 data-dir.json」时才保留那个文件。
  let removed = 0;
  if (srcExists) {
    const keepFile = fs.existsSync(bootFile(src));
    removed = keepFile ? clearExceptBoot(src) : (removeTree(src) ? files + 1 : clearExceptBoot(src));
  }
  return { ok: true, files: files, bytes: bytes, removed: removed };
}

function verify(from, to, expectedFiles) {
  const acc = [];
  listTree(to, '', acc);
  if (expectedFiles >= 0 && acc.length < expectedFiles) {
    return '复制的文件数不一致（' + acc.length + '/' + expectedFiles + '）';
  }
  for (const key of KEY_FILES) {
    const srcKey = path.join(from, key);
    if (!fs.existsSync(srcKey)) continue;
    if (!fs.existsSync(path.join(to, key))) return '关键文件缺失：' + key;
  }
  return '';
}

// 启动时决定用哪个数据目录（必要时先完成迁移）
// 返回 { dir, migrated, error }
function resolveStartup(defaultDir, opts) {
  const defaultPath = normalizeDir(defaultDir);   // 固定位置（旧目录），下面只删它，绝不动新目录
  const out = { dir: defaultPath, migrated: false, error: '', notice: '' };
  if (!out.dir) return out;
  const state = readState(defaultPath, opts);

  // ⓪ 老版本把指针存在旧目录的 data-dir.json 里：搬到注册表，然后把旧目录清干净
  //    注意：如果下面还要「待迁移」且源就是默认目录，绝不能先删默认目录（否则迁移的源没了）
  if (state.source === 'file' && (state.dir || state.pending)) {
    if (writeRegistry(state.dir, state.pending, opts && opts.regKey)) {
      const pendingFromDefault = !!state.pending && (!state.dir || samePath(state.dir, defaultPath));
      if (!pendingFromDefault) {
        try { removeTree(defaultPath); } catch (e) { /* ignore */ }
      }
    }
  }

  // ① 有待迁移：先迁完再用
  if (state.pending) {
    const to = normalizeDir(state.pending);
    const from = normalizeDir(state.dir) || defaultPath;
    const r = migrate(from, to, { defaultDir: defaultPath, regKey: opts && opts.regKey });
    if (r.ok) {
      out.dir = to;
      out.migrated = true;
      out.notice = '数据已迁移到 ' + to;
    } else {
      writeState(defaultPath, { dir: state.dir, pending: '', error: '数据迁移失败：' + r.error }, opts);
      out.error = '数据迁移失败：' + r.error;
      // 迁移失败时旧目录数据没动：如果原来就在自定义目录，继续用它启动，别退回空默认目录
      out.dir = from;
    }
    return out;
  }

  // ② 已配置过目录：**必须真的有我们的数据**才用，否则回到默认位置
  //    （卸载后注册表指针可能还在，但目录已经被删了；绝不能因此自动重建一个空目录当数据目录）
  const configured = normalizeDir(state.dir);
  if (configured && !samePath(configured, defaultPath)) {
    if (isDirWithOurData(configured)) {
      out.dir = configured;
      // 指针在注册表里 → 默认位置没有存在意义，整个删掉（lockfile / 空壳都清）
      const reg = readRegistry(opts && opts.regKey);
      if (reg.ok && reg.dir && samePath(reg.dir, configured)) {
        try { removeTree(defaultPath); } catch (e) { /* ignore */ }
      }
    } else {
      clearPointer(defaultPath, opts);
      out.error = '原来的数据目录已不存在或不是启动器数据，已回到默认位置';
    }
  }
  return out;
}



module.exports = {
  BOOT_NAME: BOOT_NAME,
  bootFile: bootFile,
  readState: readState,
  writeState: writeState,
  readRegistry: readRegistry,
  writeRegistry: writeRegistry,
  clearRegistry: clearRegistry,
  clearPointer: clearPointer,
  isDirWithOurData: isDirWithOurData,
  normalizeDir: normalizeDir,
  samePath: samePath,
  isUsableTarget: isUsableTarget,
  isWritable: isWritable,
  migrate: migrate,
  removeTree: removeTree,
  clearExceptBoot: clearExceptBoot,
  resolveStartup: resolveStartup
};

