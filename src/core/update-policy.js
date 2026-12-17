// update-policy.js —— 强制更新的版本策略（纯函数，不依赖 electron，可直接用 node 测试）
//
// 规则：允许使用的版本窗口 = 最新发布版本 + 往前 MAX_ALLOWED_BEHIND 个已发布版本。
// 落在窗口内 → 普通更新提示（可稍后提醒）；低于窗口下限 → 强制更新（不更新无法使用）。
//
// 历史版本清单只有 GitHub Releases 能提供，由 updater.js 负责拉取并缓存，
// 这里只做「清单 → 最低支持版本 → 是否强制」的判定，方便单测。

// 往前放宽的版本个数（3 = 最新 + 往前 3 个，共 4 个版本可用）
// 2.6.1 起从 2 调到 3：强制更新会让一批用户同时下载整包，是更新流量的尖峰来源之一。
const MAX_ALLOWED_BEHIND = 3;


// 版本号归一化：'v2.5.1' → '2.5.1'；带预发布后缀（2.5.1-beta）、非纯数字 → ''
function normalizeVersion(v) {
  const s = String(v === null || v === undefined ? '' : v).trim().replace(/^v/i, '');
  if (!/^\d+(\.\d+){0,3}$/.test(s)) return '';
  return s;
}

// 版本比较：a > b → 1，a < b → -1，相等 → 0（与 updater.js 中的语义一致）
function cmpVersion(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// GitHub Releases 数组 → 版本号数组（跳过 draft / prerelease，去重，降序）
function parseReleaseTags(list) {
  const out = [];
  const arr = Array.isArray(list) ? list : [];
  for (let i = 0; i < arr.length; i++) {
    const r = arr[i];
    if (!r || r.draft === true || r.prerelease === true) continue;
    const v = normalizeVersion(r.tag_name || r.name);
    if (!v) continue;
    if (out.indexOf(v) < 0) out.push(v);
  }
  out.sort((a, b) => cmpVersion(b, a));
  return out;
}

// 合成策略：releases（GitHub 历史）+ latest（latest.yml 里的最新版本）
// 把 latest 并进清单，是为了处理「已上传镜像、GitHub Release 还没建」的中间状态。
function buildPolicy(opts) {
  const o = opts || {};
  const versions = parseReleaseTags(o.releases);
  const latest = normalizeVersion(o.latest);
  if (latest && versions.indexOf(latest) < 0) {
    versions.push(latest);
    versions.sort((a, b) => cmpVersion(b, a));
  }
  // 第 (MAX_ALLOWED_BEHIND + 1) 新 = 窗口下限，例如 2 → 第 3 新
  const idx = MAX_ALLOWED_BEHIND;
  const minSupported = versions.length > idx ? versions[idx] : '';
  return { versions: versions, minSupported: minSupported };
}

// 是否必须强制更新：四重保护，任一不满足都返回 false（宁可不强制，也不能误封）
function shouldForce(current, latest, minSupported) {
  const c = normalizeVersion(current);
  const l = normalizeVersion(latest);
  const m = normalizeVersion(minSupported);
  if (!c || !l || !m) return false;
  if (cmpVersion(m, l) > 0) return false;      // 下限比最新还高 → 策略脏数据
  if (cmpVersion(c, l) >= 0) return false;     // 已是最新（或内部更高版本）
  return cmpVersion(c, m) < 0;                 // 低于下限 → 强制
}

module.exports = {
  MAX_ALLOWED_BEHIND: MAX_ALLOWED_BEHIND,
  normalizeVersion: normalizeVersion,
  cmpVersion: cmpVersion,
  parseReleaseTags: parseReleaseTags,
  buildPolicy: buildPolicy,
  shouldForce: shouldForce
};
