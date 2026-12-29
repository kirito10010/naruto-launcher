'use strict';

const {execFile} = require('child_process');

// Pass only small, monochrome name strips to the local Windows OCR component.
// Neither the command line nor the filesystem receives any account data.
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans'))
if (!$engine) { exit 2 }
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
} | Select-Object -First 1
$await = $asTask.MakeGenericMethod([Windows.Media.Ocr.OcrResult])
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
foreach ($strip in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
  $bmp = [Windows.Graphics.Imaging.SoftwareBitmap]::new([Windows.Graphics.Imaging.BitmapPixelFormat]::Gray8, $strip.w, $strip.h)
  try {
    $pixels = [Convert]::FromBase64String($strip.data)
    $bmp.CopyFromBuffer([System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($pixels))
    $task = $await.Invoke($null, @($engine.RecognizeAsync($bmp)))
    $result = $task.GetAwaiter().GetResult()
    [Console]::WriteLine(($result.Text -replace '\\s',''))
  } finally { $bmp.Dispose() }
}`;

function recognize(strips, job) {
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      {windowsHide:true, timeout:10000, maxBuffer:16384}, (err, text) => {
        if (err) return reject(err);
        resolve(text.replace(/\r/g,'').split('\n').slice(0,strips.length));
      });
    if (job) job.cancel = () => child.kill();
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(strips));
  });
}

function strip(bitmap, stride, rect, scale, threshold, aspect = 1) {
  const w = Math.round(rect.width * scale * aspect) + 40, h = rect.height * scale + 32;
  const pixels = Buffer.alloc(w * h, 255);
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const p = ((y + rect.y) * stride + x + rect.x) * 4;
      const v = Math.min(bitmap[p],bitmap[p+1],bitmap[p+2]);
      const value = Math.max(0, Math.min(255, 128 + (threshold - v) * 4));
      for (let i = 0; i < scale; i++) {
        const start = (16 + y * scale + i) * w + 20;
        pixels.fill(value, start + Math.round(x * scale * aspect), start + Math.round((x+1) * scale * aspect));
      }
    }
  }
  return {w,h,data:pixels.toString('base64')};
}

// Prefer the stamina bar. If empty, locate the three outer strokes of 区.
function* anchors(width,height,buf,zone,white,pixel) {
  const gold = i => buf[i+2] > 195 && buf[i+1] > 105 && buf[i+1] < 230 && buf[i] < 95;
  for (let y = 18; y < height - 4; y++) {
    for (let x = 54; x < width / 2; x++) {
      if (!gold(pixel(x,y)) || gold(pixel(x-1,y))) continue;
      const scale = x / 105;
      const px = n => Math.round(n * scale);
      if (x + px(141) >= width || y < px(26) || y + px(4) >= height) continue;
      let matches = 0;
      for (let i = 5; i < 115; i += 3) {
        if (gold(pixel(x+px(i),y)) && gold(pixel(x+px(i),y+px(3)))) matches++;
      }
      if (matches >= 31) yield {scale,top:y-px(22)};
    }
  }
  const markerX = 119+6*zone.length;
  for (let y = 4; y < height - 10; y++) {
    for (let x = 65; x < width * .61; x++) {
      if (!white(pixel(x,y)) || white(pixel(x-1,y)) || white(pixel(x,y-1))) continue;
      const scale = x / markerX;
      const px = n => Math.round(n*scale);
      if (y+px(14)>=height || px(246)>=width || y<px(2)) continue;
      let edge = 0;
      for (let i=0; i<10; i++) {
        if (white(pixel(x+px(i),y))) edge++;
        if (white(pixel(x,y+px(i)))) edge++;
        if (white(pixel(x+px(i),y+px(10)))) edge++;
      }
      if (edge >= 26 && !white(pixel(x+px(5),y+px(1)))) yield {scale, top:y-px(1)};
    }
  }
}

function locate(image, zone, normalized = false) {
  if (!image || image.isEmpty() || !/^[1-9]\d{0,5}$/.test(zone)) return null;
  const {width, height} = image.getSize();
  const buf = image.toBitmap();
  if (buf.length !== width * height * 4) return null;
  const pixel = (x,y) => (y * width + x) * 4;
  const white = i => Math.min(buf[i],buf[i+1],buf[i+2]) > 165;
  const red = i => buf[i+2] > 170 && buf[i+1] < 100 && buf[i] < 100;
  for (const anchor of anchors(width,height,buf,zone,white,pixel)) {
    const hud = readStrip(anchor);
    if (hud) return hud;
  }
  return null;

  function readStrip({scale,top}) {
      const px = n => Math.round(n*scale);
      const x = px(105);
      const bottom = top+px(14);
      const column = (cx, test, from = top, to = bottom) => {
        let n = 0;
        for (let cy = from; cy < to; cy++) if (test(pixel(cx,cy))) n++;
        return n;
      };
      // Find the white separator in "NNNN区-昵称" independently of the digit count.
      const expected = x + px(25 + 6 * zone.length);
      let dashEnd = 0;
      for (let cx = expected - px(6); cx <= expected + px(6); cx++) {
        if (column(cx,white) || !column(cx-1,white)) continue;
        let dx = 1;
        while (dx <= px(7) && column(cx-dx,white)<=px(2) &&
          column(cx-dx,white,top+px(5),top+px(11))) dx++;
        if (dx > px(2)) { dashEnd = cx; break; }
      }
      if (!dashEnd) return null;
      const digits = {x:dashEnd-px(18+6*zone.length), y:top, width:px(2 + 6*zone.length), height:bottom-top};
      const left = dashEnd + px(2);
      const limit = x + px(137);
      let first = left, last = left, heart = false;
      while (first < limit && !column(first,white)) first++;
      if (first > left + px(10)) return null;
      for (let cx = first; cx < limit; cx++) {
        if (column(cx,red) >= px(5)) {
          let area = 0;
          for (let j = cx; j < Math.min(limit,cx+px(12)); j++) area += column(j,red);
          heart = area > 38 * scale * scale;
          if (heart) break;
        }
        if (column(cx,white)) last = cx;
        if (cx - last > px(7)) break;
      }
      if (last - first < px(4) || last >= limit - px(1)) return null;
      const name = {x:first-px(2), y:top, width:last-first+1+px(3), height:bottom-top};
      // A double corner bracket has a second horizontal stroke below its top.
      const doubleCorner = column(first,white) >= px(9) && column(first+px(3),white) >= px(3);
      const size = Math.max(2,Math.round(3/scale));
      const sample = (r,s,t,a) => strip(buf,width,r,s,t,a);
      const numbers = [
        sample(digits,size,150), sample(digits,size+1,170), sample(digits,size,200,1.5),
        sample(digits,size+1,200,1.5), sample(digits,size+1,145,1.25), sample(digits,size,180,1.25),
        sample(digits,size+2,155),sample(digits,size+2,175,1.5)
      ];
      const names = [
        sample(name,size,150), sample(name,size,200), sample(name,size+1,200),
        sample(name,size+2,200), sample(name,size+1,180)
      ];
      let corner = doubleCorner;
      if (!normalized && scale > 1.08) {
        const ratio = Math.round(scale * 8) / 8;
        const flat = locate(image.resize({width:Math.round(width / ratio)}),zone,true);
        if (flat) {
          numbers.push(...flat.strips.slice(0,flat.split));
          names.push(...flat.strips.slice(flat.split));
          corner = flat.doubleCorner;
        }
      }
      return {heart,doubleCorner:corner, split:numbers.length, strips:numbers.concat(names)};
  }
}

function readName(hud, zone, lines) {
  if (lines.slice(0,hud.split).filter(number => number===zone).length < 2) return '';
  const votes = new Map();
  for (const text of lines.slice(hud.split)) {
    if (!text || text.length > 32 || text.includes('」') !== text.includes('「')) continue;
    let name = text;
    if (hud.doubleCorner && /^「[^」]+」/.test(name)) name = name.replace(/^「([^」]+)」/, '『$1』');
    if (hud.heart) name += '❤️';
    votes.set(name, (votes.get(name) || 0) + 1);
  }
  const ranked = Array.from(votes).sort((a,b) => b[1]-a[1]);
  return ranked.length && ranked[0][1]>=2 && (!ranked[1] || ranked[0][1] > ranked[1][1]) ? ranked[0][0] : '';
}

// A short-lived job for the resolved game view (not the focused window).
// Serialize OCR across tabs; loading screens only trigger a local pixel check.
function createMonitor({current, save, warn, onNavigate, onStop, ocr = recognize, delay = 3000}) {
  const jobs = new WeakMap();
  const deferred = new WeakMap();
  let busy = false;
  function stop(guest) {
    if (onStop) onStop(guest);
    deferred.delete(guest);
    const job = jobs.get(guest);
    if (!job) return;
    jobs.delete(guest);
    clearTimeout(job.timer);
    if (job.cancel) job.cancel();
    guest.removeListener('destroyed', job.stop);
  }
  function attach(guest) {
    guest.on('did-start-navigation', (_, url, sameDocument, main) => {
      if (sameDocument || (!main && !/^https:\/\/game\.huoying\.qq\.com\/main\.html/i.test(url))) return;
      stop(guest);
      if (onNavigate) onNavigate(guest);
    });
  }
  function start(guest, account, retried = false) {
    stop(guest);
    const zone = String(account.lastZoneId);
    const qq = String(account.qq);
    if (account.windowName || guest.isDestroyed() || !/^[1-9]\d{0,5}$/.test(zone)) return;
    const previous = account.roleName;
    const job = {stop: () => stop(guest)};
    jobs.set(guest, job);
    guest.once('destroyed', job.stop);
    const valid = () => jobs.get(guest) === job && !guest.isDestroyed() && !account.windowName &&
      account.roleName === previous && String(account.lastZoneId) === zone && String(account.qq) === qq &&
      current(guest, account);
    let tries = 0, samples = 0;
    const deadline = Date.now() + delay * 60;
    function schedule() {
      // Back off during a cold load. Waiting for another tab's OCR is not a failed capture.
      const interval = tries >= 20 && !samples ? delay * 2 : delay;
      job.timer = setTimeout(tick, Math.min(interval, Math.max(0, deadline - Date.now())));
    }
    async function tick() {
      if (jobs.get(guest) !== job) return;
      if (!valid()) return stop(guest);
      if (tries >= 40 || samples >= 3 || Date.now() >= deadline) {
        stop(guest);
        // Background webviews can have no composited surface. Retry once
        // when the tab becomes visible instead of polling indefinitely.
        if (!samples && !retried) deferred.set(guest, {account, previous, zone, qq});
        warn(samples ? '区号或角色名不清晰，保留原备注' : '未检测到角色栏，保留原备注');
        return;
      }
      if (busy) {
        schedule();
        return;
      }
      tries++;
      busy = true;
      try {
        const zoom = Math.min(4, Math.max(1,guest.getZoomFactor()));
        const image = await guest.capturePage({x:0,y:0,width:Math.ceil(360*zoom),height:Math.ceil(100*zoom)});
        if (!valid()) return;
        if (image.isEmpty()) {
          if (tries === 1) guest.invalidate();
          return;
        }
        const hud = locate(image,zone);
        if (!hud) return;
        samples++;
        const lines = await ocr(hud.strips, job);
        job.cancel = null;
        const roleName = readName(hud, zone, lines);
        if (!roleName || !valid()) return;
        stop(guest);
        save(guest, {uin:qq,serId:zone,roleName});
      } catch (err) {
        if (valid() && samples) {
          warn('Windows 本地中文识别不可用，请检查系统中文 OCR 语言组件');
          stop(guest);
        }
      } finally {
        busy = false;
        if (jobs.get(guest) === job) {
          if (!valid()) stop(guest);
          else schedule();
        }
      }
    }
    schedule();
  }
  function activate(guest) {
    const retry = deferred.get(guest);
    if (!retry) return;
    deferred.delete(guest);
    const {account, previous, qq, zone} = retry;
    if (current(guest, account) && account.roleName === previous &&
        String(account.qq) === qq && String(account.lastZoneId) === zone) start(guest,account,true);
  }
  return {attach, start, stop, activate};
}

module.exports = {createMonitor, recognize, locate, readName};
