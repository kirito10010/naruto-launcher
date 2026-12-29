'use strict';

// Only count the resolved account, once per game view. A refresh, redirect or
// multiple navigation events for that view must not promote it again.
const counted = new WeakMap();
const active = new WeakMap();
const pending = new WeakMap();
const documents = new WeakMap();
function beginNavigation(guest) {
  active.delete(guest);
  pending.delete(guest);
  documents.set(guest, {});
}
function documentFor(guest) {
  return documents.get(guest);
}
const count = a => Number.isSafeInteger(a.launchCount) && a.launchCount > 0 ? a.launchCount : 0;
function enter(guest, account) {
  if (isCurrent(guest, account)) return;
  const last = counted.get(guest);
  const zone = String(account.lastZoneId || '');
  const entry = { account, zone, qq: account.qq };
  active.set(guest, entry);
  if (!last || last.account !== account || last.zone !== zone || last.qq !== account.qq) {
    counted.set(guest, entry);
    account.launchCount = count(account) + 1;
  }
  const early = pending.get(guest);
  pending.delete(guest);
  if (early && Date.now() - early.time < 30000 && early.profile.uin === String(account.qq) &&
      early.profile.serId === zone) {
    applyProfile(account, early.profile);
    return false;
  }
  return true;
}

function isCurrent(guest, account) {
  const entry = active.get(guest);
  return !!entry && entry.account === account && entry.qq === account.qq && entry.zone === String(account.lastZoneId);
}

function favorites(accounts) {
  // V8's stable sort keeps the manual order for ties, including pre-upgrade accounts.
  return accounts.slice().sort((a, b) => count(b) - count(a)).slice(0, 3);
}

function roleFor(account, zone) {
  return account.roleZone && account.roleZone === String(zone) ? account.roleName || '' : '';
}

function profileOf(data) {
  if (!data || typeof data.roleName !== 'string') return null;
  const uin = String(data.uin || '');
  const serId = String(data.serId || '');
  const roleName = data.roleName.trim();
  if (!/^[1-9]\d{4,11}$/.test(uin) || !/^[1-9]\d{0,8}$/.test(serId) ||
      !roleName || roleName.length > 80 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]/.test(roleName)) return null;
  return {uin, serId, roleName};
}

function applyProfile(account, data) {
  const p = profileOf(data);
  if (!p || String(account.qq) !== p.uin || String(account.lastZoneId) !== p.serId) return false;
  if (roleFor(account, p.serId) === p.roleName) return false;
  // The fallback is never copied into the user's editable remark.
  account.roleName = p.roleName;
  account.roleZone = p.serId;
  return true;
}

function fromPage(guest, accounts, data, onMatch) {
  const profile = profileOf(data);
  if (!profile) return false;
  const current = active.get(guest);
  if (!current || current.zone !== profile.serId || String(current.qq) !== profile.uin) {
    pending.set(guest, {time: Date.now(), profile});
    return false;
  }
  if (!accounts.includes(current.account) || !isCurrent(guest, current.account)) return false;
  // A verified, unchanged name completes the login too, without a disk write.
  if (onMatch) onMatch(guest);
  return applyProfile(current.account, profile);
}

module.exports = {beginNavigation, documentFor, enter, isCurrent, favorites, roleFor, applyProfile, fromPage};
