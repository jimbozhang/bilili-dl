#!/usr/bin/env node
'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const QRCode = require('qrcode');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
const YTDLP = process.env.BILI_DL_YTDLP || 'yt-dlp';
const FFMPEG_DIR = process.env.BILI_DL_FFMPEG_DIR || '';
const MAX_SAMPLES = 3;
const STATE_FILE = '.bili-dl-state.json';
const COOKIES_CACHE = '.bili-dl-cookies.json';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function request(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...extraHeaders } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        const setCookie = res.headers['set-cookie'] || [];
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, setCookie, body }));
      }
    );
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
  });
}

async function getJson(url, cookie) {
  const headers = { Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const r = await request(url, headers);
  try {
    return JSON.parse(r.body);
  } catch {
    throw new Error('接口返回异常（HTTP ' + r.status + '）');
  }
}

// ---------------------------------------------------------------------------
// Display helpers (CJK-aware column alignment)
// ---------------------------------------------------------------------------

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) {
    const c = ch.codePointAt(0);
    const wide =
      c >= 0x1100 &&
      (c <= 0x115f ||
        c === 0x2329 || c === 0x232a ||
        (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
        (c >= 0xac00 && c <= 0xd7a3) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xfe30 && c <= 0xfe6f) ||
        (c >= 0xff00 && c <= 0xff60) ||
        (c >= 0xffe0 && c <= 0xffe6) ||
        (c >= 0x1f300 && c <= 0x1faff) ||
        (c >= 0x20000 && c <= 0x3fffd));
    w += wide ? 2 : 1;
  }
  return w;
}

function padEndW(s, width) {
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

function formatBytes(n) {
  if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + ' TiB';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1) + ' GiB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(0) + ' MiB';
  return (n / 1024).toFixed(0) + ' KiB';
}

function formatDuration(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  if (m > 0) return `${m} 分钟 ${sec % 60} 秒`;
  return `${sec} 秒`;
}

function freeSpace(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

function sanitizeName(name) {
  let s = String(name)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[\s.]+$/g, '')
    .trim();
  if (s.length > 100) s = s.slice(0, 100).trim();
  return s || 'bilibili-video';
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function printUsage(stream = process.stdout) {
  stream.write(
    [
      '用法：bili-dl <B站视频地址或BV号> [-o 输出目录]',
      '',
      '示例：',
      '  bili-dl https://www.bilibili.com/video/BV1NDsS6UE8D',
      '  bili-dl BV1NDsS6UE8D',
      '  bili-dl "https://www.bilibili.com/video/BV1NDsS6UE8D?p=3"',
      '  bili-dl BV1NDsS6UE8D -o D:/videos',
      '',
      '流程：',
      '  1. 生成二维码，用手机哔哩哔哩 App 扫码并确认登录',
      '  2. 列出可选的下载格式与预估磁盘占用',
      '  3. 选择编号后调用 yt-dlp 下载到 <输出目录>/<视频标题>/',
      '',
      '说明：',
      '  - 登录凭证、二维码等临时文件放在当前目录下的临时目录中，程序退出时自动删除',
      '  - 登录状态会暂存到当前目录的 .bili-dl-cookies.json，有效时重新运行无需再次扫码，下载完成后删除',
      '  - 输出目录默认是当前目录，可用 -o 指定',
      '  - 中断后在同一目录重新运行同一命令会跳过扫码、抽样和菜单，直接续传并跳过已完成的集数',
      '',
    ].join('\n')
  );
}

function parseArgs(argv) {
  const opts = { target: null, outDir: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { opts.help = true; }
    else if (a === '-o' || a === '--outdir' || a === '--output-dir') {
      if (i + 1 >= argv.length) throw new Error('选项 ' + a + ' 缺少参数');
      opts.outDir = argv[++i];
    } else if (a.startsWith('--outdir=') || a.startsWith('--output-dir=')) {
      opts.outDir = a.slice(a.indexOf('=') + 1);
    } else if (a.startsWith('-')) {
      throw new Error('未知选项：' + a);
    } else if (!opts.target) {
      opts.target = a;
    } else {
      throw new Error('多余的参数：' + a);
    }
  }
  return opts;
}

function parseTarget(arg) {
  if (!arg) return null;
  const m = String(arg).match(/BV[0-9A-Za-z]{10}/);
  if (!m) return null;
  let p = null;
  try {
    if (/^https?:\/\//i.test(arg)) {
      const u = new URL(arg);
      const pv = u.searchParams.get('p');
      if (pv && /^\d+$/.test(pv) && parseInt(pv, 10) > 0) p = parseInt(pv, 10);
    }
  } catch { /* ignore */ }
  return { bvid: m[0], p };
}

// ---------------------------------------------------------------------------
// Login (QR code)
// ---------------------------------------------------------------------------

async function login(tmpDir) {
  const qrPng = path.join(tmpDir, 'bili_login_qr.png');
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const gen = await getJson('https://passport.bilibili.com/x/passport-login/web/qrcode/generate');
    if (gen.code !== 0 || !gen.data) {
      throw new Error('获取登录二维码失败：' + (gen.message || gen.code));
    }
    const { url, qrcode_key } = gen.data;

    console.log('\n请使用手机哔哩哔哩 App 扫描下方二维码登录（二维码约 3 分钟内有效）：\n');
    console.log(await QRCode.toString(url, { type: 'terminal', small: true }));
    try {
      await QRCode.toFile(qrPng, url, { width: 420, margin: 2 });
      console.log('二维码图片：' + qrPng + '（终端扫描不便时打开查看）');
    } catch { /* optional */ }
    console.log('扫码后在手机上点击「确认登录」。\n');

    const deadline = Date.now() + 175000;
    let lastState = '';
    while (Date.now() < deadline) {
      await sleep(2000);
      const r = await request(
        'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' + encodeURIComponent(qrcode_key),
        { Accept: 'application/json' }
      );
      let j;
      try { j = JSON.parse(r.body); } catch { continue; }
      const d = j.data || {};

      if (j.code === 0 && d.code === 0) {
        const cookies = {};
        for (const line of r.setCookie) {
          const pair = line.split(';')[0];
          const idx = pair.indexOf('=');
          if (idx > 0) cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
        if (d.url) {
          try {
            const u = new URL(d.url);
            for (const [k, v] of u.searchParams) {
              if (cookies[k] === undefined) cookies[k] = v;
            }
          } catch { /* ignore */ }
        }
        if (!cookies.SESSDATA) throw new Error('登录成功但未获取到 SESSDATA');
        return cookies;
      }

      let state;
      if (d.code === 86090) state = '已扫码，请在手机上点击「确认登录」';
      else if (d.code === 86101) state = '等待扫码...';
      else if (d.code === 86038) state = '二维码已过期';
      else state = '状态 ' + j.code + '/' + d.code;
      if (state !== lastState) {
        console.log('  ' + state);
        lastState = state;
      }
      if (d.code === 86038) break;
    }

    if (attempt < maxAttempts) {
      console.log('二维码已失效，正在重新生成...\n');
    }
  }
  throw new Error('登录超时，请重新运行本命令');
}

function writeCookiesFile(file, cookies) {
  const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  const rows = [
    ['#HttpOnly_.bilibili.com', 'TRUE', '/', 'TRUE', exp, 'SESSDATA', cookies.SESSDATA || ''],
    ['#HttpOnly_.bilibili.com', 'TRUE', '/', 'TRUE', exp, 'DedeUserID', cookies.DedeUserID || ''],
    ['#HttpOnly_.bilibili.com', 'TRUE', '/', 'TRUE', exp, 'DedeUserID__ckMd5', cookies.DedeUserID__ckMd5 || ''],
    ['#HttpOnly_.bilibili.com', 'TRUE', '/', 'TRUE', exp, 'bili_jct', cookies.bili_jct || ''],
    ['.bilibili.com', 'TRUE', '/', 'FALSE', exp, 'CURRENT_QUALITY', '120'],
    ['.bilibili.com', 'TRUE', '/', 'FALSE', exp, 'CURRENT_FNVAL', '4048'],
  ];
  fs.writeFileSync(
    file,
    '# Netscape HTTP Cookie File\n' + rows.map((r) => r.join('\t')).join('\n') + '\n',
    { mode: 0o600 }
  );
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => k + '=' + v).join('; ');
}

function loadCachedCookies(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || !j.SESSDATA) return null;
    return j;
  } catch {
    return null;
  }
}

function saveCachedCookies(file, cookies) {
  try {
    fs.writeFileSync(file, JSON.stringify(cookies), { mode: 0o600 });
  } catch { /* ignore */ }
}

function clearCachedCookies(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Video info and format probing
// ---------------------------------------------------------------------------

async function getNav(cookie) {
  const j = await getJson('https://api.bilibili.com/x/web-interface/nav', cookie);
  return j.data || {};
}

async function getVideoInfo(bvid, cookie) {
  const j = await getJson('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), cookie);
  if (j.code !== 0 || !j.data) {
    const map = {
      '-400': '请求错误',
      '-403': '无权访问该视频',
      '-404': '视频不存在',
      '62002': '视频不可见（可能已被删除或设为私密）',
      '62004': '视频正在审核中',
    };
    throw new Error('获取视频信息失败：' + (map[String(j.code)] || j.message || j.code));
  }
  return j.data;
}

function pickSamples(selectedPages) {
  const n = selectedPages.length;
  if (n <= MAX_SAMPLES) return selectedPages.slice();
  const idxs = new Set();
  for (let i = 0; i < MAX_SAMPLES; i++) {
    idxs.add(Math.round((i * (n - 1)) / (MAX_SAMPLES - 1)));
  }
  return [...idxs].sort((a, b) => a - b).map((i) => selectedPages[i]);
}

function probePage(bvid, page, cookieFile) {
  const url = `https://www.bilibili.com/video/${bvid}?p=${page}`;
  const args = ['-J', '--skip-download', '--no-warnings', '--cookies', cookieFile, url];
  const r = spawnSync(YTDLP, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const msg = (r.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || 'yt-dlp 探测失败';
    throw new Error(msg);
  }
  const j = JSON.parse((r.stdout || '').trim());
  return j;
}

function codecOf(vcodec) {
  if (!vcodec || vcodec === 'none') return null;
  if (vcodec.startsWith('avc1')) return 'AVC';
  if (vcodec.startsWith('hvc1') || vcodec.startsWith('hev1')) return 'HEVC';
  if (vcodec.startsWith('av01')) return 'AV1';
  return null;
}

function formatSize(f, duration) {
  if (f.filesize_approx) return f.filesize_approx;
  if (f.filesize) return f.filesize;
  if (f.tbr) return (f.tbr * 1000) / 8 * duration;
  return null;
}

function analyzeSamples(samples) {
  const groups = new Map(); // key -> {height, fps, codec, sumBytes, sumDur}
  let audioSum = 0;
  let audioDur = 0;

  for (const s of samples) {
    const dur = s.duration || 0;
    if (!dur || !Array.isArray(s.formats)) continue;

    const seen = new Set();
    for (const f of s.formats) {
      if (!f.height || !f.vcodec || f.vcodec === 'none') continue;
      const codec = codecOf(f.vcodec);
      if (!codec) continue;
      const bytes = formatSize(f, dur);
      if (!bytes) continue;
      const fps = (f.fps || 30) >= 50 ? 60 : 30;
      const key = `${f.height}|${fps}|${codec}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!groups.has(key)) {
        groups.set(key, { height: f.height, fps, codec, sumBytes: 0, sumDur: 0, count: 0 });
      }
      const g = groups.get(key);
      g.sumBytes += bytes;
      g.sumDur += dur;
      g.count++;
    }

    const audio = s.formats
      .filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none')
      .sort((a, b) => (b.tbr || 0) - (a.tbr || 0))[0];
    if (audio) {
      const bytes = formatSize(audio, dur);
      if (bytes) { audioSum += bytes; audioDur += dur; }
    }
  }

  const list = [...groups.values()].map((g) => ({ ...g, rate: g.sumBytes / g.sumDur, count: 0 }));
  const audioRate = audioDur ? audioSum / audioDur : 0;
  return { list, audioRate };
}

const CODEC_LABEL = { AVC: 'H.264/AVC', HEVC: 'H.265/HEVC', AV1: 'AV1' };
const CODEC_ORDER = { HEVC: 0, AV1: 1, AVC: 2 };

function tierLabel(height, fps) {
  if (height >= 2160) return '4K 超高清';
  if (height >= 1440) return '2K 超高清';
  if (height >= 1080) return fps >= 50 ? '1080P 60帧' : '1080P 高清';
  if (height >= 720) return '720P 高清';
  if (height >= 480) return '480P 清晰';
  if (height >= 360) return '360P 流畅';
  return height + 'P';
}

function buildSelector(g) {
  const prefix = { AVC: 'avc1', HEVC: 'hvc1', AV1: 'av01' }[g.codec];
  const fpsExpr = g.fps >= 60 ? '[fps>=50]' : '[fps<50]';
  return (
    `bv*[height=${g.height}]${fpsExpr}[vcodec^=${prefix}]+ba/` +
    `bv*[height=${g.height}]${fpsExpr}+ba/` +
    `bv*+ba/b`
  );
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

function renderMenu(items, meta) {
  console.log('\n可下载的格式（按 ' + meta.sampleCount + ' 集抽样估算，实际占用可能有 20%~40% 偏差）：\n');
  console.log(
    '  ' + padEndW('编号', 6) + padEndW('画质', 14) + padEndW('编码', 14) +
    padEndW('分辨率', 14) + padEndW('帧率', 8) + padEndW('预估占用', 14) + '备注'
  );
  console.log('  ' + '-'.repeat(78));
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const g = it.group;
    const note = it.fits ? '' : '磁盘空间不足';
    console.log(
      '  ' + padEndW(String(i + 1), 6) +
      padEndW(tierLabel(g.height, g.fps), 14) +
      padEndW(CODEC_LABEL[g.codec] || g.codec, 14) +
      padEndW(`${g.width || ''}x${g.height}`.replace(/^x/, ''), 14) +
      padEndW(g.fps + 'fps', 8) +
      padEndW(formatBytes(it.estBytes), 14) +
      note
    );
  }
  console.log('  ' + padEndW('0', 6) + '退出');
  console.log('');
  console.log('视频总时长：' + meta.totalDurationText + ' ｜ 集数：' + meta.pageCount);
  console.log(
    '磁盘剩余空间：' + (meta.free != null ? formatBytes(meta.free) : '未知') +
    (meta.estBytesForBest != null ? '（4K 档估算 ' + formatBytes(meta.estBytesForBest) + '）' : '')
  );
  console.log('写入目录：' + meta.outDir);
}

async function chooseItem(items, meta) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  rl.on('close', () => { closed = true; });
  const ask = (q) => new Promise((resolve) => {
    if (closed) return resolve(null);
    try {
      rl.question(q, (a) => resolve(typeof a === 'string' ? a : null));
    } catch {
      resolve(null);
    }
  });
  try {
    while (true) {
      const line = await ask('\n请输入要下载的编号（0 退出）：');
      if (line === null) return null;
      const ans = line.trim();
      if (ans === '0' || ans.toLowerCase() === 'q') return null;
      if (!/^\d+$/.test(ans)) {
        console.log('请输入数字编号。');
        continue;
      }
      const idx = parseInt(ans, 10);
      if (idx < 1 || idx > items.length) {
        console.log('编号超出范围，请重新输入。');
        continue;
      }
      const it = items[idx - 1];
      if (!it.fits) {
        console.log('该格式预估占用超过磁盘剩余空间，请选择其他编号。');
        continue;
      }
      return it;
    }
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

function loadState(outDir, target) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(outDir, STATE_FILE), 'utf8'));
    if (!j || j.bvid !== target.bvid || (j.p || null) !== (target.p || null)) return null;
    const g = j.group;
    if (!g || !g.height || !g.fps || !g.codec) return null;
    return j;
  } catch {
    return null;
  }
}

function saveState(outDir, state) {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, STATE_FILE), JSON.stringify(state, null, 2));
  } catch { /* ignore */ }
}

function clearState(outDir) {
  try { fs.rmSync(path.join(outDir, STATE_FILE), { force: true }); } catch { /* ignore */ }
}

function formatLine(g) {
  return tierLabel(g.height, g.fps) + ' / ' + (CODEC_LABEL[g.codec] || g.codec) + ' / ' + g.height + 'p' + g.fps + 'fps';
}

function runDownload({ item, info, target, pages, outDir, cookieFile, selectedPages }) {
  const g = item.group;
  const multi = pages.length > 1;
  const archive = path.join(outDir, '.download-archive.txt');
  const template = multi
    ? path.join(outDir, '%(playlist_index)03d - %(part_title,title)s.%(ext)s')
    : path.join(outDir, '%(title)s.%(ext)s');

  const args = [
    '--cookies', cookieFile,
    '-f', buildSelector(g),
    '--merge-output-format', 'mp4',
    '--parse-metadata', 'title:^.*? p\\d+ (?P<part_title>.+)$',
    '-o', template,
    '--download-archive', archive,
    '--no-warnings',
    '--newline',
    '--retries', '10',
    '--fragment-retries', '10',
    '--file-access-retries', '5',
    '--sleep-requests', '1',
    '--progress',
  ];
  if (process.platform === 'win32') args.push('--windows-filenames');
  if (FFMPEG_DIR) args.push('--ffmpeg-location', FFMPEG_DIR);
  if (target.p && multi) args.push('--playlist-items', String(target.p));
  args.push(`https://www.bilibili.com/video/${target.bvid}`);

  console.log('\n开始下载...');
  console.log('  视频：' + info.title);
  console.log('  格式：' + formatLine(g));
  console.log('  目录：' + outDir);
  console.log('  集数：' + selectedPages.length + ' 集' + (target.p && multi ? '（P' + target.p + '）' : ''));
  console.log('  命令：yt-dlp ' + args.map((a) => (/[\s"()]/.test(a) ? JSON.stringify(a) : a)).join(' '));
  console.log('');

  return new Promise((resolve) => {
    const child = spawn(YTDLP, args, { stdio: 'inherit', windowsHide: false });
    child.on('error', (err) => {
      console.error('启动 yt-dlp 失败：' + err.message);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) resolve(130);
      else resolve(code == null ? 1 : code);
    });
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error('参数错误：' + e.message);
    printUsage(process.stderr);
    process.exit(2);
  }

  if (opts.help) {
    printUsage(process.stdout);
    process.exit(0);
  }
  if (!opts.target) {
    printUsage(process.stderr);
    process.exit(1);
  }

  const target = parseTarget(opts.target);
  if (!target) {
    console.error('错误：无法从参数中识别 B 站 BV 号。');
    console.error('示例：bili-dl https://www.bilibili.com/video/BV1NDsS6UE8D');
    process.exit(1);
  }

  const outRoot = path.resolve(opts.outDir || process.cwd());
  fs.mkdirSync(outRoot, { recursive: true });

  const ver = spawnSync(YTDLP, ['--version'], { encoding: 'utf8', windowsHide: true });
  if (ver.error || ver.status !== 0) {
    console.error('错误：找不到可用的 yt-dlp（' + YTDLP + '）。可用 BILI_DL_YTDLP 环境变量指定路径。');
    process.exit(1);
  }

  const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.bili-dl-tmp-'));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));

  // 1. Login: reuse cached cookies when still valid, otherwise QR login
  const cookiesCacheFile = path.join(process.cwd(), COOKIES_CACHE);
  let cookies = loadCachedCookies(cookiesCacheFile);
  let nav = null;
  if (cookies) {
    try { nav = await getNav(cookieHeader(cookies)); } catch { nav = null; }
  }
  const reusedLogin = !!(cookies && nav && nav.isLogin === true);
  if (!reusedLogin) {
    cookies = await login(tmpDir);
    saveCachedCookies(cookiesCacheFile, cookies);
    nav = await getNav(cookieHeader(cookies));
  }
  const cookieFile = path.join(tmpDir, 'cookies.txt');
  writeCookiesFile(cookieFile, cookies);
  const cookieHdr = cookieHeader(cookies);

  const isVip = nav.vipStatus === 1;
  console.log(
    '\n' + (reusedLogin ? '已复用本地登录状态（无需扫码）：' : '登录成功：') + (nav.uname || '未知用户') +
    (nav.mid ? '（UID ' + nav.mid + '）' : '') +
    ' ｜ ' + (isVip ? '大会员' : '非大会员')
  );
  if (!isVip) {
    console.log('提示：当前账号不是大会员，4K 超高清 / 1080P 60帧 档位不可用。');
  }

  // 2. Video info
  const info = await getVideoInfo(target.bvid, cookieHdr);
  const pages = Array.isArray(info.pages) ? info.pages : [];
  if (pages.length === 0) throw new Error('该视频没有可下载的分 P');

  let selectedPages = pages;
  if (target.p && pages.length > 1) {
    if (target.p > pages.length) {
      throw new Error('P' + target.p + ' 不存在（该视频共 ' + pages.length + ' P）');
    }
    selectedPages = [pages[target.p - 1]];
  }

  const totalDuration = selectedPages.reduce((sum, p) => sum + (p.duration || 0), 0);
  console.log('\n视频：' + info.title);
  console.log(
    'UP 主：' + (info.owner ? info.owner.name : '未知') +
    ' ｜ ' + pages.length + ' 集 ｜ 总时长 ' + formatDuration(totalDuration) +
    (target.p && pages.length > 1 ? ' ｜ 仅下载 P' + target.p + '：' + (selectedPages[0].part || '') : '')
  );

  const outDir = path.join(outRoot, sanitizeName(info.title));

  const finish = (code) => {
    if (code === 0) {
      clearState(outDir);
      clearCachedCookies(cookiesCacheFile);
      console.log('\n下载完成。文件位于：' + outDir);
    } else if (code === 130) {
      console.log('\n已中断。重新运行相同命令可继续下载（已完成的集数会跳过）。');
    } else {
      console.error('\n下载未完成（yt-dlp 退出码 ' + code + '）。重新运行相同命令可尝试续传。');
    }
    process.exit(code);
  };

  // Resume an interrupted download of the same command without re-probing or showing the menu
  const prev = fs.existsSync(outDir) ? loadState(outDir, target) : null;
  if (prev) {
    const g = prev.group;
    console.log('\n检测到未完成的下载，跳过格式抽样和菜单，直接续传...');
    const code = await runDownload({
      item: { group: g },
      info,
      target,
      pages,
      outDir,
      cookieFile,
      selectedPages,
    });
    finish(code);
    return;
  }

  // 3. Probe formats from samples
  const samplePages = pickSamples(selectedPages);
  console.log('\n正在探测可用格式与码率（抽样 ' + samplePages.length + ' 集，请稍候）...');
  const samples = [];
  for (let i = 0; i < samplePages.length; i++) {
    const pg = samplePages[i];
    process.stdout.write('  [' + (i + 1) + '/' + samplePages.length + '] P' + pg.page + ' ' + (pg.part || '') + ' ... ');
    try {
      const j = probePage(target.bvid, pg.page, cookieFile);
      samples.push({
        duration: j.duration || pg.duration || 0,
        formats: j.formats || [],
      });
      process.stdout.write('ok\n');
    } catch (e) {
      process.stdout.write('跳过（' + e.message + '）\n');
    }
  }
  if (samples.length === 0) throw new Error('无法获取任何格式信息，请检查网络或视频权限');

  const { list, audioRate } = analyzeSamples(samples);
  if (list.length === 0) throw new Error('没有探测到可下载的视频格式');

  const free = freeSpace(outRoot);
  let items = list
    .map((g) => {
      const estBytes = (g.rate + audioRate) * totalDuration;
      return { group: g, estBytes };
    })
    .filter((it) => it.estBytes > 0)
    .sort((a, b) => {
      const ga = a.group, gb = b.group;
      return (
        gb.height - ga.height ||
        gb.fps - ga.fps ||
        (CODEC_ORDER[ga.codec] ?? 9) - (CODEC_ORDER[gb.codec] ?? 9)
      );
    });

  // Guess real width (probe data only has height; infer from height)
  const WIDTH_BY_HEIGHT = { 2160: 3840, 1440: 2560, 1080: 1920, 720: 1280, 480: 854, 360: 640 };
  for (const it of items) {
    it.group.width = WIDTH_BY_HEIGHT[it.group.height] || Math.round((it.group.height * 16) / 9);
    it.fits = free == null || it.estBytes <= free;
  }

  const best4k = items.find((it) => it.group.height >= 2160);

  renderMenu(items, {
    sampleCount: samples.length,
    totalDurationText: formatDuration(totalDuration),
    pageCount: selectedPages.length,
    free,
    outDir,
    estBytesForBest: best4k ? best4k.estBytes : null,
  });

  // 4. Choose and download
  const chosen = await chooseItem(items, {
    sampleCount: samples.length,
    totalDurationText: formatDuration(totalDuration),
    pageCount: selectedPages.length,
    free,
    outDir,
    estBytesForBest: best4k ? best4k.estBytes : null,
  });

  if (!chosen) {
    console.log('已取消。');
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  saveState(outDir, {
    bvid: target.bvid,
    p: target.p || null,
    group: chosen.group,
    savedAt: new Date().toISOString(),
  });
  const code = await runDownload({
    item: chosen,
    info,
    target,
    pages,
    outDir,
    cookieFile,
    selectedPages,
  });

  finish(code);
}

main().catch((err) => {
  console.error('\n错误：' + (err && err.message ? err.message : err));
  process.exit(1);
});
