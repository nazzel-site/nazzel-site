'use strict';
/**
 * نزّل — video downloader site (TikTok / Instagram / Facebook)
 * Zero-dependency Node server. Downloads are done by yt-dlp + ffmpeg.
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const YTDLP = process.env.YTDLP_BIN || 'yt-dlp';
const FFMPEG_DIR = process.env.FFMPEG_DIR || '';           // e.g. /usr/bin or /opt/instinct/media/bin
const COOKIES = process.env.YTDLP_COOKIES || '';            // path to a Netscape cookies.txt (optional, for private posts)
const COOKIES_FROM_BROWSER = process.env.YTDLP_COOKIES_FROM_BROWSER || ''; // e.g. chrome (optional)
const PROXY = process.env.YTDLP_PROXY || '';                // e.g. http://user:pass@host:port (optional)
const IMPERSONATE = process.env.YTDLP_IMPERSONATE || '';    // '' = auto, 'none' = off, else target e.g. chrome
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);
const MAX_FILESIZE = process.env.MAX_FILESIZE || '600M';
const JOB_TTL_MS = 45 * 60 * 1000;
const WORK_ROOT = process.env.WORK_DIR || path.join(os.tmpdir(), 'vidgrab');
// static files live in ./public in the project layout, or at the repo root
// when the app is deployed as a flat repository (e.g. a single-folder host)
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public'))
  ? path.join(__dirname, 'public')
  : __dirname;

/* ---------------------------------------------------------------- helpers */

const ALLOWED_HOSTS = [
  'tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'm.tiktok.com',
  'instagram.com', 'instagr.am', 'facebook.com', 'm.facebook.com',
  'web.facebook.com', 'fb.watch', 'fb.com', 'threads.net',
];

function hostAllowed(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return ALLOWED_HOSTS.some((d) => h === d || h.endsWith('.' + d));
}

function parseInputUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return { error: 'EMPTY' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return { error: 'BAD_URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'BAD_URL' };
  if (!hostAllowed(u.hostname)) return { error: 'UNSUPPORTED_HOST', host: u.hostname };
  return { url: u.toString() };
}

function platformOf(urlStr) {
  const h = new URL(urlStr).hostname.toLowerCase();
  if (h.includes('tiktok')) return 'tiktok';
  if (h.includes('instagram')) return 'instagram';
  if (h.includes('facebook') || h.includes('fb.watch') || h === 'fb.com') return 'facebook';
  if (h.includes('threads')) return 'threads';
  return 'other';
}

function detectImpersonate() {
  if (IMPERSONATE === 'none') return [];
  if (IMPERSONATE) return ['--impersonate', IMPERSONATE];
  try {
    const out = execFileSync(YTDLP, ['--list-impersonate-targets'], {
      encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const usable = out.split('\n').some((l) => /curl_cffi\s*$/i.test(l.trim()) && !/unavailable/i.test(l));
    return usable ? ['--impersonate', 'chrome'] : [];
  } catch {
    return [];
  }
}

const BASE_ARGS = (() => {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--socket-timeout', '20',
    '--retries', '3',
    '--js-runtimes', 'node',
    ...detectImpersonate(),
  ];
  if (FFMPEG_DIR) args.push('--ffmpeg-location', FFMPEG_DIR);
  if (COOKIES) args.push('--cookies', COOKIES);
  if (COOKIES_FROM_BROWSER) args.push('--cookies-from-browser', COOKIES_FROM_BROWSER);
  if (PROXY) args.push('--proxy', PROXY);
  return args;
})();

function qualityFormat(q) {
  switch (String(q || 'best')) {
    case '1080': return 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b';
    case '720': return 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b';
    case '480': return 'bv*[height<=480]+ba/b[height<=480]/bv*+ba/b';
    case '360': return 'bv*[height<=360]+ba/b[height<=360]/bv*+ba/b';
    default: return 'bv*+ba/b';
  }
}

function errorCodeFrom(stderr, fallback) {
  const t = String(stderr || '');
  if (/IP address is blocked|blocked from accessing/i.test(t)) return 'IP_BLOCKED';
  if (/HTTP Error 429|Too Many Requests|rate.?limit/i.test(t)) return 'RATE_LIMIT';
  if (/Unable to find video|Video not available|item doesn.?t exist|does not exist|no longer available/i.test(t)) return 'UNAVAILABLE';
  if (/login required|Login required|rate-limit|Please wait a few minutes|empty media response|requires authentication/i.test(t)) return 'LOGIN_REQUIRED';
  if (/Private video|This video is private|video is unavailable|Video unavailable|has been removed|not available in your country|404/i.test(t)) return 'UNAVAILABLE';
  if (/Unsupported URL|is not a valid URL|no video/i.test(t)) return 'UNSUPPORTED_URL';
  if (/File is larger than max-filesize|max-filesize/i.test(t)) return 'TOO_BIG';
  if (/timed out|Connection reset|Temporary failure|Unable to download webpage|network/i.test(t)) return 'NETWORK';
  return fallback || 'FAILED';
}

/* ------------------------------------------------------------- job store */

const jobs = new Map();   // id -> job
let running = 0;
const queue = [];

function newJobId() { return crypto.randomBytes(9).toString('hex'); }

async function ensureWorkRoot() { await fsp.mkdir(WORK_ROOT, { recursive: true }); }

function scheduleNext() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    running++;
    runJob(job).finally(() => { running--; scheduleNext(); });
  }
}

function startJob(job) {
  jobs.set(job.id, job);
  queue.push(job);
  setImmediate(scheduleNext);
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    title: job.title,
    platform: job.platform,
    duration: job.duration,
    thumbnail: job.thumbnail,
    quality: job.quality,
    filename: job.filename,
    size: job.size,
    error: job.error,
    message: job.message,
  };
}

async function runJob(job) {
  const dir = path.join(WORK_ROOT, job.id);
  job.status = 'running';
  job.progress = 0;
  job.message = 'بنجهّز التحميل…';
  try {
    await fsp.mkdir(dir, { recursive: true });
    const args = [
      ...BASE_ARGS,
      '--newline',
      '--max-filesize', MAX_FILESIZE,
      '--restrict-filenames',
      '--no-part',
      '-o', path.join(dir, '%(title).60s-%(id)s.%(ext)s'),
    ];
    if (job.quality === 'audio') {
      args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
    } else {
      args.push('-f', qualityFormat(job.quality), '--merge-output-format', 'mp4', '--remux-video', 'mp4');
    }
    args.push(job.url);

    const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    job.child = child;
    let stderr = '';
    let lastLine = '';

    child.stdout.on('data', (buf) => {
      const text = buf.toString();
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        lastLine = line.trim();
        const m = line.match(/\[download\]\s+([\d.]+)%/);
        if (m) {
          job.progress = Math.min(99, Math.round(parseFloat(m[1])));
          job.message = 'بنحمّل الفيديو…';
        } else if (/\[Merger\]|\[VideoConvertor\]|\[ExtractAudio\]|\[FixupM/ .test(line)) {
          job.message = 'بنجهّز الملف…';
          job.progress = 99;
        }
      }
    });
    child.stderr.on('data', (buf) => { stderr += buf.toString(); });

    const code = await new Promise((resolve) => child.on('close', resolve));

    if (code !== 0) {
      const files = await fsp.readdir(dir).catch(() => []);
      await Promise.all(files.map((f) => fsp.rm(path.join(dir, f), { force: true }).catch(() => {})));
      job.status = 'error';
      job.error = errorCodeFrom(stderr, 'FAILED');
      job.detail = (stderr || lastLine || '').split('\n').filter(Boolean).slice(-3).join('\n').slice(0, 500);
      return;
    }

    const files = (await fsp.readdir(dir)).filter((f) => !/\.(part|ytdl|temp)$/i.test(f));
    if (!files.length) { job.status = 'error'; job.error = 'FAILED'; return; }
    files.sort((a, b) => a.length - b.length);
    const file = path.join(dir, files[0]);
    const st = await fsp.stat(file);
    job.filePath = file;
    job.filename = job.displayName || files[0];
    job.size = st.size;
    job.progress = 100;
    job.status = 'done';
    job.message = 'جاهز';
  } catch (err) {
    job.status = 'error';
    job.error = 'FAILED';
    job.detail = String(err && err.message || err).slice(0, 500);
  } finally {
    delete job.child;
  }
}

function cleanupJob(id) {
  const job = jobs.get(id);
  if (!job) return;
  const dir = path.join(WORK_ROOT, id);
  fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  jobs.delete(id);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS) {
      if (job.child) { try { job.child.kill('SIGKILL'); } catch {} }
      cleanupJob(id);
    }
  }
}, 5 * 60 * 1000).unref();

/* ------------------------------------------------------------ http layer */

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('BAD_JSON')); }
    });
    req.on('error', reject);
  });
}

function runYtdlpJson(url) {
  return new Promise((resolve) => {
    const args = [...BASE_ARGS, '-J', '--flat-playlist', url];
    const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 90000);
    child.stdout.on('data', (b) => { out += b.toString(); if (out.length > 8e6) { try { child.kill('SIGKILL'); } catch {} } });
    child.stderr.on('data', (b) => { err += b.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !out.trim()) {
        return resolve({ ok: false, error: errorCodeFrom(err, 'FAILED'), detail: err.split('\n').filter(Boolean).slice(-3).join('\n').slice(0, 500) });
      }
      try {
        const info = JSON.parse(out);
        const entry = info._type === 'playlist' && info.entries && info.entries.length ? info.entries[0] : info;
        resolve({ ok: true, info: entry || info });
      } catch (e) {
        resolve({ ok: false, error: 'FAILED', detail: 'bad json' });
      }
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

async function serveStatic(res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel);
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([.][.][/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  try {
    const data = await fsp.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'POST' && url.pathname === '/api/info') {
      const body = await readBody(req);
      const parsed = parseInputUrl(body.url);
      if (parsed.error) return json(res, 400, { error: parsed.error });
      const r = await runYtdlpJson(parsed.url);
      if (!r.ok) return json(res, 502, { error: r.error, detail: r.detail });
      const info = r.info;
      const heights = new Set();
      for (const f of info.formats || []) {
        if (f.height && f.vcodec && f.vcodec !== 'none') heights.add(f.height);
      }
      return json(res, 200, {
        platform: platformOf(parsed.url),
        title: info.title || info.description || 'فيديو',
        uploader: info.uploader || info.channel || info.uploader_id || '',
        duration: info.duration || (info.duration_string ? 0 : 0),
        thumbnail: info.thumbnail || '',
        webpage_url: info.webpage_url || parsed.url,
        ext: info.ext || 'mp4',
        heights: [...heights].sort((a, b) => b - a),
        hasAudio: (info.formats || []).some((f) => f.acodec && f.acodec !== 'none'),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/job') {
      const body = await readBody(req);
      const parsed = parseInputUrl(body.url);
      if (parsed.error) return json(res, 400, { error: parsed.error });
      const quality = ['best', '1080', '720', '480', '360', 'audio'].includes(String(body.quality)) ? String(body.quality) : 'best';
      const job = {
        id: newJobId(),
        createdAt: Date.now(),
        url: parsed.url,
        platform: platformOf(parsed.url),
        title: typeof body.title === 'string' ? body.title.slice(0, 200) : '',
        duration: Number(body.duration) || 0,
        thumbnail: typeof body.thumbnail === 'string' ? body.thumbnail : '',
        displayName: '',
        quality,
        status: 'queued',
        progress: 0,
      };
      startJob(job);
      return json(res, 200, publicJob(job));
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/job/')) {
      const id = url.pathname.split('/').pop();
      const job = jobs.get(id);
      if (!job) return json(res, 404, { error: 'NOT_FOUND' });
      return json(res, 200, publicJob(job));
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/file/')) {
      const id = url.pathname.split('/').pop();
      const job = jobs.get(id);
      if (!job || job.status !== 'done' || !job.filePath) return json(res, 404, { error: 'NOT_FOUND' });
      const st = await fsp.stat(job.filePath).catch(() => null);
      if (!st) return json(res, 410, { error: 'GONE' });
      const ext = path.extname(job.filePath) || '.mp4';
      const base = (job.title || path.basename(job.filePath, ext) || 'video')
        .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().slice(0, 120) || 'video';
      const name = `${base}${ext}`;
      res.writeHead(200, {
        'Content-Type': ext === '.mp3' ? 'audio/mpeg' : (ext === '.webm' ? 'video/webm' : 'video/mp4'),
        'Content-Length': st.size,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(name).replace(/%20/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
      });
      const stream = fs.createReadStream(job.filePath);
      stream.pipe(res);
      stream.on('error', () => { try { res.destroy(); } catch {} });
      res.on('close', () => setTimeout(() => cleanupJob(id), 60 * 1000).unref());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, { ok: true, running, queued: queue.length, impersonate: BASE_ARGS.includes('--impersonate'), cookies: !!COOKIES });
    }

    if (req.method === 'GET') return serveStatic(res, url.pathname);

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
  } catch (err) {
    const code = err && err.message === 'TOO_LARGE' ? 413 : 500;
    json(res, code, { error: 'SERVER', detail: String(err && err.message || err).slice(0, 300) });
  }
});

ensureWorkRoot().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`نزّل running on http://${HOST}:${PORT}`);
    console.log(`yt-dlp: ${YTDLP} | impersonate: ${BASE_ARGS.includes('--impersonate') ? 'on' : 'off'} | cookies: ${COOKIES || COOKIES_FROM_BROWSER || 'none'}`);
  });
});
