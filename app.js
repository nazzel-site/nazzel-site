'use strict';

const $ = (id) => document.getElementById(id);
const form = $('form');
const urlInput = $('url');
const goBtn = $('goBtn');
const pasteBtn = $('pasteBtn');
const alertBox = $('alert');
const card = $('card');
const thumb = $('thumb');
const titleEl = $('title');
const metaEl = $('meta');
const platformTag = $('platformTag');
const durationTag = $('durationTag');
const qualitySel = $('quality');
const dlBtn = $('dlBtn');
const progressWrap = $('progressWrap');
const bar = $('bar');
const pctEl = $('pct');
const statusText = $('statusText');
const saveLink = $('saveLink');

const PLATFORM_NAMES = { tiktok: 'تيك توك', facebook: 'فيسبوك', instagram: 'إنستغرام', threads: 'ثريدز', other: 'فيديو' };

const ERRORS = {
  EMPTY: 'اكتب أو الصق لينك الفيديو الأول.',
  BAD_URL: 'اللينك شكله مش مظبوط. جرّب تنسخه تاني من زرار المشاركة.',
  UNSUPPORTED_HOST: 'الموقع ده مش مدعوم. بنشتغل مع تيك توك، إنستغرام وفيسبوك.',
  UNSUPPORTED_URL: 'اللينك ده مش فيديو مدعوم.',
  LOGIN_REQUIRED: 'الفيديو ده محتاج تسجيل دخول (حساب خاص أو محتوى مقفول). جرّب لينك فيديو عام.',
  UNAVAILABLE: 'الفيديو مش موجود، أو اتحذف، أو مش متاح.',
  TOO_BIG: 'حجم الفيديو أكبر من الحد المسموح على الموقع.',
  NETWORK: 'في مشكلة في الاتصال بالموقع. جرّب تاني.',
  IP_BLOCKED: 'الموقع رافض الطلبات من السيرفر ده دلوقتي (حظر مؤقت للـ IP). استنى شوية وجرّب تاني.',
  RATE_LIMIT: 'في طلبات كتير على الموقع في وقت واحد. استنى دقيقة وجرّب تاني.',
  NOT_FOUND: 'الملف مش موجود. اعمله من الأول.',
  GONE: 'الملف اتشال بعد ما نزّلته. اعمله تاني لو محتاجه.',
  FAILED: 'حصلت مشكلة وإحنا بنحمّل. جرّب تاني، ولو نفس الحكاية جرّب جودة تانية.',
};

let current = null;      // info result
let pollTimer = null;

function showAlert(msg, kind = 'error') {
  alertBox.textContent = msg;
  alertBox.className = 'alert' + (kind === 'info' ? ' info' : '');
  alertBox.hidden = false;
}
function clearAlert() { alertBox.hidden = true; alertBox.textContent = ''; }

function fmtDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  if (!s) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(ss)}` : `${m}:${p(ss)}`;
}
function fmtSize(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} ميجا` : `${Math.max(1, Math.round(bytes / 1024))} كيلو`;
}

function resetCard() {
  progressWrap.hidden = true;
  bar.style.width = '0%';
  pctEl.textContent = '0%';
  saveLink.hidden = true;
  dlBtn.disabled = false;
}

async function fetchInfo(url) {
  const res = await fetch('/api/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const data = await res.json().catch(() => ({ error: 'FAILED' }));
  if (!res.ok) throw new Error(data.error || 'FAILED');
  return data;
}

async function createJob(info, quality) {
  const res = await fetch('/api/job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: info.webpage_url || urlInput.value, quality, title: info.title, duration: info.duration, thumbnail: info.thumbnail }),
  });
  const data = await res.json().catch(() => ({ error: 'FAILED' }));
  if (!res.ok) throw new Error(data.error || 'FAILED');
  return data;
}

function renderInfo(info) {
  current = info;
  titleEl.textContent = info.title || 'فيديو';
  const parts = [];
  if (info.uploader) parts.push('@' + String(info.uploader).replace(/^@/, ''));
  if (info.duration) parts.push(fmtDuration(info.duration));
  parts.push(PLATFORM_NAMES[info.platform] || 'فيديو');
  metaEl.textContent = parts.join(' · ');

  platformTag.textContent = PLATFORM_NAMES[info.platform] || 'فيديو';
  const d = fmtDuration(info.duration);
  durationTag.textContent = d;
  durationTag.hidden = !d;

  if (info.thumbnail) { thumb.src = info.thumbnail; thumb.hidden = false; }
  else { thumb.removeAttribute('src'); thumb.hidden = true; }

  // keep only qualities that make sense for this video
  const heights = info.heights || [];
  [...qualitySel.options].forEach((opt) => {
    if (['1080', '720', '480'].includes(opt.value)) {
      opt.hidden = heights.length > 0 && !heights.some((h) => h >= Number(opt.value));
    }
  });

  resetCard();
  card.hidden = false;
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function poll(jobId) {
  clearTimeout(pollTimer);
  const tick = async () => {
    try {
      const res = await fetch('/api/job/' + jobId);
      const job = await res.json();
      if (job.status === 'error') {
        progressWrap.hidden = false;
        bar.style.width = '100%';
        bar.style.background = 'linear-gradient(90deg,#ff6b81,#ff9a6b)';
        statusText.textContent = ERRORS[job.error] || ERRORS.FAILED;
        pctEl.textContent = '';
        dlBtn.disabled = false;
        return;
      }
      const p = Math.max(0, Math.min(100, job.progress || 0));
      progressWrap.hidden = false;
      bar.style.background = '';
      bar.style.width = p + '%';
      pctEl.textContent = p + '%';
      statusText.textContent = job.status === 'queued' ? 'في الطابور…' : (job.message || 'بنحمّل…');

      if (job.status === 'done') {
        bar.style.width = '100%';
        pctEl.textContent = '100%';
        statusText.textContent = 'خلص، بيبدأ التحميل عندك' + (job.size ? ' · ' + fmtSize(job.size) : '');
        const href = '/api/file/' + job.id;
        saveLink.href = href;
        saveLink.hidden = false;
        dlBtn.disabled = false;
        const a = document.createElement('a');
        a.href = href;
        a.download = '';
        document.body.appendChild(a);
        a.click();
        a.remove();
        return;
      }
      pollTimer = setTimeout(tick, 800);
    } catch {
      pollTimer = setTimeout(tick, 1500);
    }
  };
  tick();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = urlInput.value.trim();
  clearAlert();
  card.hidden = true;
  if (!url) return showAlert(ERRORS.EMPTY);

  goBtn.disabled = true;
  goBtn.textContent = 'بنجيب الفيديو…';
  try {
    const info = await fetchInfo(url);
    renderInfo(info);
  } catch (err) {
    showAlert(ERRORS[err.message] || ERRORS.FAILED);
  } finally {
    goBtn.disabled = false;
    goBtn.textContent = 'حمّل';
  }
});

dlBtn.addEventListener('click', async () => {
  if (!current) return;
  clearAlert();
  dlBtn.disabled = true;
  saveLink.hidden = true;
  progressWrap.hidden = false;
  bar.style.background = '';
  bar.style.width = '0%';
  pctEl.textContent = '0%';
  statusText.textContent = 'بنجهّز التحميل…';
  try {
    const job = await createJob(current, qualitySel.value);
    poll(job.id);
  } catch (err) {
    dlBtn.disabled = false;
    showAlert(ERRORS[err.message] || ERRORS.FAILED);
  }
});

pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) { urlInput.value = text.trim(); urlInput.focus(); }
  } catch {
    urlInput.focus();
    showAlert('المتصفح مش سامح باللزق التلقائي. الصق اللينك بإيدك (Ctrl+V).', 'info');
  }
});

// allow pasting straight into the field and pressing Enter
urlInput.addEventListener('paste', () => setTimeout(() => {
  if (urlInput.value.trim()) form.requestSubmit();
}, 30));
