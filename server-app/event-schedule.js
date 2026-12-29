// 所有入口共用一次采样的 now，不依赖宿主机时区或本地夏令时。
const DAY = 86400000;
const BEIJING = 8 * 3600000;
const themes = new Set(['newyear', 'spring']);

function today(now) {
  return new Date(now + BEIJING).toISOString().slice(0, 10);
}

function nextMidnight(now) {
  return (Math.floor((now + BEIJING) / DAY) + 1) * DAY - BEIJING;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validRange({ start, end }) {
  return validDate(start) && validDate(end) && start <= end;
}

function overlaps(a, b) {
  return a.start <= b.end && b.start <= a.end;
}

function byStart(a, b) {
  return a.start.localeCompare(b.start);
}

function normalize(data) {
  const match = typeof data.eventKey === 'string' && /^(newyear|spring|none):([1-9]\d*)$/.exec(data.eventKey);
  const eventKey = match && Number.isSafeInteger(Number(match[2])) ? data.eventKey : 'none:0';
  const schedules = [];
  for (const item of Array.isArray(data.schedules) ? data.schedules : []) {
    if (!item || !themes.has(item.eventId) || !validRange(item)) continue;
    if (schedules.some(s => s.eventId === item.eventId || overlaps(s, item))) continue;
    const { eventId, start, end } = item;
    schedules.push({ eventId, start, end });
  }
  // 仅凭主题无法区分手动发放和排期接管，重启后也要能正确撤下。
  const scheduledEventId = themes.has(data.scheduledEventId) && data.scheduledEventId === eventKey.split(':')[0]
    ? data.scheduledEventId : '';
  const scheduleVersion = Number.isSafeInteger(data.scheduleVersion) && data.scheduleVersion >= 0
    ? data.scheduleVersion : 0;
  return { eventKey, schedules: schedules.sort(byStart), scheduleVersion, scheduledEventId };
}

function deliver(state, id, now, patch = {}) {
  const last = Number(state.eventKey.split(':')[1]);
  // spring 前留一个较小的撤下序号，旧端升级后仍能收到本轮 spring。
  const revision = Math.max(now, last + (id === 'spring' ? 2 : 1));
  if (!Number.isSafeInteger(revision)) return { status: 500, error: '活动时间戳超出范围' };
  return { patch: { ...patch, eventKey: id + ':' + revision } };
}

function reportKey(key, version) {
  // 只有 2.7.17 至 2.7.20 已支持元旦但不认识 spring。SSE 和未知版本保留真实 key。
  if (key.startsWith('spring:') && /^2\.7\.(?:1[7-9]|20)$/.test(version)) {
    return 'none:' + (Number(key.split(':')[1]) - 1);
  }
  return key;
}

// 一次计算最终目标；相邻排期不发布中间的 none，也不补发离线期间错过的轮次。
function reconcile(state, now, schedules = state.schedules) {
  const day = today(now);
  const expired = schedules.some(s => s.end < day);
  if (expired) schedules = schedules.filter(s => s.end >= day);
  const active = schedules.find(s => s.start <= day);
  const scheduledEventId = active ? active.eventId : '';
  const changed = schedules !== state.schedules;
  if (!changed && scheduledEventId === state.scheduledEventId) return {};
  const scheduleVersion = state.scheduleVersion + (changed ? 1 : 0);
  if (!Number.isSafeInteger(scheduleVersion)) return { status: 500, error: '排期版本超出范围' };
  const patch = { schedules, scheduleVersion, scheduledEventId };
  if (scheduledEventId && !state.eventKey.startsWith(scheduledEventId + ':')) {
    return deliver(state, scheduledEventId, now, patch);
  }
  // 服务停机跨过整个档期时，之前的手动主题也已被该档接管并到期。
  if (!active && (state.scheduledEventId || expired) && !state.eventKey.startsWith('none:')) {
    return deliver(state, 'none', now, patch);
  }
  return { patch };
}

// 先按当前时刻 reconcile，再校验管理员所见的快照。仅生成候选变更，不修改原状态。
function change(state, body, now) {
  const { eventId, action, expectedKey, expectedVersion, start, end } = body;
  if (!themes.has(eventId) || !['schedule', 'cancel', 'issue', 'reissue', 'withdraw'].includes(action)) {
    return { status: 400, error: '活动主题或操作无效' };
  }
  const scheduling = action === 'schedule' || action === 'cancel';
  if (!scheduling && state.scheduledEventId) {
    return { status: 409, error: '当前有生效中的排期，请先取消排期再手动操作' };
  }
  if (expectedKey !== state.eventKey || (scheduling && expectedVersion !== state.scheduleVersion)) {
    return { status: 409, error: '活动或排期已变更，请刷新后重新确认' };
  }
  if (!scheduling) {
    const requiredId = action === 'issue' ? 'none' : eventId;
    if (state.eventKey.split(':')[0] !== requiredId) {
      return { status: 409, error: '活动状态不符，请刷新后重新确认' };
    }
    return deliver(state, action === 'withdraw' ? 'none' : eventId, now);
  }

  const existing = state.schedules.find(s => s.eventId === eventId);
  const others = state.schedules.filter(s => s.eventId !== eventId);
  if (action === 'cancel') {
    if (!existing) return { status: 409, error: '该主题没有排期' };
    return reconcile(state, now, others);
  }
  const item = { eventId, start, end };
  if (!validRange(item) || end < today(now)) {
    return { status: 400, error: '请填写有效的起止日期（YYYY-MM-DD），结束日期不能早于开始日期或北京时间今天' };
  }
  if (others.some(s => overlaps(s, item))) {
    return { status: 409, error: '与其他主题排期冲突（含首尾日期）' };
  }
  if (existing && existing.start === start && existing.end === end) return {};
  return reconcile(state, now, others.concat(item).sort(byStart));
}

module.exports = { normalize, nextMidnight, reconcile, change, reportKey };
