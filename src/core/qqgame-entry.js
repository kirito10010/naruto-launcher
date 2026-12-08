// QQ 游戏大厅入口兜底（仅 minigame.qq.com）
//
// 背景：app_frame 主文档和关键脚本（qqgame_app_frame.js / alert.js 等）会偶发 403，
// 属于腾讯边缘的频率/热点链接风控；主文档 403 时启动器会静默回退官网。
//
// 这里只做两件事，绝不修改响应内容：
//   1) onBeforeSendHeaders：缺少 Referer 时补上 https://minigame.qq.com/（覆盖子 frame / 重试 / 页内跳转）
//   2) onHeadersReceived：把 4xx/5xx 上报给主进程，由 game.html 决定是否退避重试
//
// 约束：一个 session 每个 webRequest 事件只能挂一个监听器；本模块只负责
// onBeforeSendHeaders / onHeadersReceived，onBeforeRequest 仍由 asset-cache 独占。
const HALL_HOST = 'minigame.qq.com';
const HALL_REFERER = 'https://minigame.qq.com/';
const attached = new WeakSet();
let onHttpStatus = null;

function attach(session) {
  if (!session || !session.webRequest || attached.has(session)) return;
  attached.add(session);

  try {
    session.webRequest.onBeforeSendHeaders(
      { urls: ['https://' + HALL_HOST + '/*'] },
      function (details, callback) {
        try {
          const headers = details.requestHeaders || {};
          let hasReferer = false;
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() !== 'referer') continue;
            if (headers[key]) hasReferer = true;
            else delete headers[key];   // 空 Referer 先删掉，避免补出重复头
          }
          if (!hasReferer) headers.Referer = HALL_REFERER;
          callback({ requestHeaders: headers });
        } catch (e) {
          callback({});
        }
      }
    );
  } catch (e) { /* ignore */ }

  try {
    session.webRequest.onHeadersReceived(
      { urls: ['https://' + HALL_HOST + '/*'] },
      function (details, callback) {
        try {
          if (onHttpStatus && details.statusCode >= 400) {
            onHttpStatus({
              webContentsId: details.webContentsId,
              url: details.url,
              statusCode: details.statusCode,
              resourceType: details.resourceType,
              fromCache: details.fromCache
            });
          }
        } catch (e) { /* ignore */ }
        callback({});
      }
    );
  } catch (e) { /* ignore */ }
}

function setHttpStatusHandler(fn) {
  onHttpStatus = typeof fn === 'function' ? fn : null;
}

module.exports = { attach, setHttpStatusHandler, HALL_REFERER };
