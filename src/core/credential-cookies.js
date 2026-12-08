'use strict';

// 凭证 cookie 写入与同 QQ 同步的纯函数，便于单测。
// 只处理 QQ 相关域，避免账号数据损坏时把 cookie 写到任意站点。
const MAX_COOKIE_VALUE = 65536;

function isQQCookieDomain(domain) {
  const host = String(domain || '').replace(/^\./, '').toLowerCase();
  if (!host || /[\s\r\n]/.test(host)) return false;
  return /(^|\.)qq\.com$/.test(host);
}

function cookieSetDetails(cookie, nowSec, fallbackExpSec) {
  if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') return null;
  const name = cookie.name;
  const value = cookie.value;
  if (!name || !value || value.length > MAX_COOKIE_VALUE) return null;
  if (/[\x00-\x20\x7f]/.test(name)) return null;
  if (/[\r\n]/.test(value)) return null;

  const domain = String(cookie.domain || '').trim();
  if (!isQQCookieDomain(domain)) return null;
  const host = domain.replace(/^\./, '').toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) return null;

  let path = String(cookie.path || '/');
  if (!path || path.charAt(0) !== '/') path = '/';
  if (/[\r\n]/.test(path)) return null;

  const details = {
    url: (cookie.secure ? 'https://' : 'http://') + host + path,
    name: name,
    value: value,
    path: path,
    secure: !!cookie.secure,
    httpOnly: !!cookie.httpOnly
  };
  if (domain.charAt(0) === '.') details.domain = domain;

  const now = Number(nowSec) || Math.floor(Date.now() / 1000);
  const exp = Number(cookie.expirationDate) || Number(fallbackExpSec) || 0;
  if (Number.isFinite(exp) && exp > now) details.expirationDate = exp;
  return details;
}

// 把最新抓到的凭证同步给同一 QQ 的其它已有凭证；保留各自的 login_url/zone。
function shareCredential(accounts, targetAccount, credential, normalizeQQ) {
  if (!Array.isArray(accounts) || !targetAccount || !credential) return 0;
  const qq = normalizeQQ(targetAccount.qq);
  if (!qq) return 0;
  let changed = 0;
  for (const account of accounts) {
    if (!account || account === targetAccount) continue;
    if (!account.credential) continue;
    if (normalizeQQ(account.qq) !== qq) continue;
    const target = account.credential;
    target.uin = credential.uin;
    target.skey = credential.skey;
    target.cookies = (Array.isArray(credential.cookies) ? credential.cookies : []).map(function (c) {
      return Object.assign({}, c);
    });
    target.expires_at = credential.expires_at || '';
    target.expires_source = credential.expires_source || '';
    target.captured_at = credential.captured_at || '';
    target.last_ok_at = credential.last_ok_at || '';
    target.expired_at = '';
    changed++;
  }
  return changed;
}

module.exports = { isQQCookieDomain, cookieSetDetails, shareCredential, MAX_COOKIE_VALUE };
