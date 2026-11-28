'use strict';

/* ============================================================
   Моё облако — версия 2
   Два режима:
   • демо (WORKER_URL пустой): файлы хранятся в браузере (IndexedDB);
   • облако (WORKER_URL задан): вход по паролю через Cloudflare Worker,
     файлы лежат в Backblaze B2 и ходят туда напрямую по временным ссылкам.
   ============================================================ */

const CFG = window.APP_CONFIG || {};
const WORKER = String(CFG.WORKER_URL || '').trim().replace(/\/+$/, '');
const CLOUD = !!WORKER;
const BASE = CLOUD ? 1000 : 1024;          // Backblaze считает гигабайты по 1000
let QUOTA = CLOUD ? 1e10 : 10 * 1024 ** 3; // 10 ГБ; в облаке уточняется ответом сервера

const SECTIONS = [
  { id: 'home',   label: 'Главная',   icon: '🏠' },
  { id: 'photos', label: 'Фото',      icon: '🖼️', kind: 'photo', accept: 'image/*' },
  { id: 'videos', label: 'Видео',     icon: '🎬', kind: 'video', accept: 'video/*' },
  { id: 'music',  label: 'Музыка',    icon: '🎵', kind: 'audio', accept: 'audio/*' },
  { id: 'docs',   label: 'Документы', icon: '📄', kind: 'doc',   accept: '' },
];

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const S = {
  files: [],
  section: 'home',
  q: '',
  urls: new Map(),       // демо: id -> blob-ссылка
  urlCache: new Map(),   // облако: ключ -> { url, exp }
  thumbBytes: 0,
  queue: [],
  qi: -1,
  viewer: null,
  token: '',
  rid: 0,
  upN: 0,
};

/* ---------- Утилиты ---------- */

function fmtSize(n) {
  if (n < BASE) return n + ' Б';
  const u = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = -1;
  do { n /= BASE; i++; } while (n >= BASE && i < u.length - 1);
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
}

function fmtTime(t) {
  if (!isFinite(t)) return '0:00';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60).toString().padStart(2, '0');
  return m + ':' + s;
}

function kindOf(type, name) {
  type = type || '';
  if (type.startsWith('image/')) return 'photo';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (/\.(jpe?g|png|gif|webp|avif|bmp|svg)$/i.test(name)) return 'photo';
  if (/\.(mp4|webm|mov|mkv|m4v)$/i.test(name)) return 'video';
  if (/\.(mp3|wav|ogg|m4a|flac|aac)$/i.test(name)) return 'audio';
  return 'doc';
}

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html',
};
const guessType = (name) => MIME[(/\.([a-z0-9]+)$/i.exec(name) || [])[1] && /\.([a-z0-9]+)$/i.exec(name)[1].toLowerCase()] || 'application/octet-stream';

const isText = (f) => (f.type || '').startsWith('text/') || /\.(txt|md|csv|json|log|html|css|js)$/i.test(f.name);
const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
const EDIT_LIMIT = 2 * 1024 * 1024; // большие текстовые файлы в редакторе не открываем

function docIcon(f) {
  if (isPdf(f)) return '📕';
  if (isText(f)) return '📝';
  if (/\.(docx?|odt|rtf)$/i.test(f.name)) return '📘';
  if (/\.(xlsx?|ods)$/i.test(f.name)) return '📗';
  if (/\.(pptx?|odp)$/i.test(f.name)) return '📙';
  if (/\.(zip|rar|7z|tar|gz)$/i.test(f.name)) return '🗜️';
  return '📄';
}

function cleanName(n) {
  let s = String(n);
  if (s.toWellFormed) s = s.toWellFormed();
  s = s.replace(/[\u0000-\u001f\u007f\/\\]/g, '_').replace(/\.{2,}/g, '.').trim();
  return s.slice(-180) || 'file';
}

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const thumbKey = (f) => 'thumb/' + f.id + '.jpg';

function urlOf(f) { // только демо
  if (!S.urls.has(f.id)) S.urls.set(f.id, URL.createObjectURL(f.blob));
  return S.urls.get(f.id);
}
function dropUrl(id) {
  const u = S.urls.get(id);
  if (u) { URL.revokeObjectURL(u); S.urls.delete(id); }
}

let toastTimer;
function toast(msg, isErr) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isErr ? 6000 : 3200);
}

const used = () => S.files.reduce((a, f) => a + f.size, 0) + (S.thumbBytes || 0);

/* ---------- Связь с Worker (облако) ---------- */

const tokenGet = () => { try { return localStorage.getItem('mc_token') || ''; } catch (e) { return ''; } };
const tokenSet = (v) => { try { if (v) localStorage.setItem('mc_token', v); else localStorage.removeItem('mc_token'); } catch (e) { /* без хранилища просто попросит пароль заново */ } };

async function api(path, body) {
  const headers = {};
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let r;
  try {
    r = await fetch(WORKER + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    throw new Error('Нет связи с сервером. Проверьте интернет и адрес Worker в config.js');
  }
  let data = {};
  try { data = await r.json(); } catch (e) { /* пустой ответ */ }
  if (r.status === 401 && path !== '/login') { logoutLocal(); throw new Error('Нужно войти заново'); }
  if (!r.ok) {
    const err = new Error(data.message || (data.error === 'quota' ? 'Не хватает места в хранилище' : data.error) || 'Ошибка ' + r.status);
    err.code = data.error;
    err.status = r.status;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Отправка куска данных в Worker с индикатором прогресса
function xhrWorker(path, blob, type, onProgress) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('PUT', WORKER + path);
    x.setRequestHeader('Authorization', 'Bearer ' + S.token);
    x.setRequestHeader('Content-Type', type || 'application/octet-stream');
    if (onProgress) x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let data = {};
      try { data = JSON.parse(x.responseText); } catch (e) { /* ответ без тела */ }
      if (x.status >= 200 && x.status < 300) return res(data);
      if (x.status === 401) { logoutLocal(); return rej(new Error('Нужно войти заново')); }
      const err = new Error(data.message || (data.error === 'quota' ? 'Не хватает места в хранилище' : 'Ошибка ' + x.status));
      err.code = data.error;
      err.status = x.status;
      return rej(err);
    };
    x.onerror = () => rej(new Error('Загрузка не удалась. Проверьте интернет и повторите'));
    x.send(blob);
  });
}

const PART_SIZE = 50 * 1024 * 1024;   // большие файлы грузим частями по 50 МБ
const SINGLE_MAX = 90 * 1024 * 1024;  // всё, что меньше, уходит одним запросом

async function cloudUpload(key, blob, type, onProgress) {
  const q = encodeURIComponent(key);
  if (blob.size <= SINGLE_MAX) {
    await xhrWorker('/put?key=' + q, blob, type, onProgress);
    return;
  }
  const { uploadId } = await api('/mp/start', { key, size: blob.size, type });
  const parts = [];
  try {
    for (let n = 1, off = 0; off < blob.size; n++, off += PART_SIZE) {
      const chunk = blob.slice(off, off + PART_SIZE);
      for (let tries = 1; ; tries++) {
        try {
          const r = await xhrWorker(`/mp/part?key=${q}&uploadId=${encodeURIComponent(uploadId)}&n=${n}`, chunk, 'application/octet-stream',
            onProgress ? (p) => onProgress((off + p * chunk.size) / blob.size) : undefined);
          parts.push({ n, etag: r.etag });
          break;
        } catch (e) {
          if (tries >= 3 || e.status === 401 || e.code === 'quota') throw e;
          await sleep(1000 * tries);
        }
      }
    }
    await api('/mp/finish', { key, uploadId, parts });
  } catch (e) {
    api('/mp/abort', { key, uploadId }).catch(() => { /* незавершённые части уберёт Backblaze сам */ });
    throw e;
  }
}

const URL_TTL_MS = 5.5 * 3600 * 1000;
async function getUrls(keys, download) {
  if (download) {
    const { urls } = await api('/urls', { keys, download: true });
    return urls;
  }
  const now = Date.now();
  const need = keys.filter((k) => { const c = S.urlCache.get(k); return !c || c.exp - now < 15 * 60 * 1000; });
  for (let i = 0; i < need.length; i += 50) {
    const { urls } = await api('/urls', { keys: need.slice(i, i + 50) });
    for (const k of Object.keys(urls)) S.urlCache.set(k, { url: urls[k], exp: now + URL_TTL_MS });
  }
  const out = {};
  keys.forEach((k) => { out[k] = S.urlCache.get(k).url; });
  return out;
}

/* ---------- Хранилище: демо (IndexedDB) ---------- */

const Store = (() => {
  let dbp;
  const open = () => (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('mycloud', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('files', mode);
      const rq = fn(t.objectStore('files'));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  };
  return {
    all: () => run('readonly', (s) => s.getAll()),
    put: (f) => run('readwrite', (s) => s.put(f)),
    del: (id) => run('readwrite', (s) => s.delete(id)),
  };
})();

const DemoBackend = {
  load: () => Store.all(),
  async put(rec, blob) {
    rec.blob = blob;
    rec.size = blob.size;
    dropUrl(rec.id);
    await Store.put(rec);
  },
  async remove(f) { await Store.del(f.id); dropUrl(f.id); },
  async url(f) { return urlOf(f); },
  async text(f) { return f.blob.text(); },
};

/* ---------- Хранилище: облако (Worker + Backblaze B2) ---------- */

function parseKey(key) {
  const slash = key.indexOf('/');
  const prefix = key.slice(0, slash);
  const rest = key.slice(slash + 1);
  const i = rest.indexOf('__');
  return { prefix, id: i > 0 ? rest.slice(0, i) : rest, name: i > 0 ? rest.slice(i + 2) : rest.split('/').pop() };
}

const CloudBackend = {
  async load() {
    const data = await api('/list');
    if (data.quota) QUOTA = data.quota;
    const thumbs = new Map();
    const items = [];
    for (const f of data.files || []) {
      const p = parseKey(f.key);
      if (p.prefix === 'thumb') { thumbs.set(p.id.replace(/\.jpg$/i, ''), f.size); continue; }
      if (!['photo', 'video', 'audio', 'doc'].includes(p.prefix)) continue;
      items.push({ id: p.id, name: p.name, type: guessType(p.name), size: f.size, kind: p.prefix, added: f.added, key: f.key });
    }
    S.thumbBytes = 0;
    for (const it of items) {
      if (thumbs.has(it.id)) { it.thumb = true; it.thumbSize = thumbs.get(it.id); S.thumbBytes += it.thumbSize; }
    }
    return items;
  },
  async put(rec, blob, onProgress) {
    await cloudUpload(rec.key, blob, rec.type || guessType(rec.name), onProgress);
    rec.size = blob.size;
    S.urlCache.delete(rec.key);
  },
  async remove(f) {
    const keys = [f.key];
    if (f.thumb) keys.push(thumbKey(f));
    await api('/delete', { keys });
    S.urlCache.delete(f.key);
    S.urlCache.delete(thumbKey(f));
  },
  async url(f) { return (await getUrls([f.key]))[f.key]; },
  async text(f) {
    const r = await api('/read?key=' + encodeURIComponent(f.key));
    return r.text;
  },
};

const B = CLOUD ? CloudBackend : DemoBackend;

/* ---------- Миниатюры (облако) ---------- */

async function makeThumb(blob, kind) {
  const url = URL.createObjectURL(blob);
  try {
    let src, w, h;
    if (kind === 'photo') {
      const img = new Image();
      img.src = url;
      await img.decode();
      src = img; w = img.naturalWidth; h = img.naturalHeight;
    } else {
      const v = document.createElement('video');
      v.muted = true; v.preload = 'metadata'; v.playsInline = true; v.src = url;
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('video')); setTimeout(() => rej(new Error('timeout')), 8000); });
      await new Promise((res, rej) => { v.onseeked = res; v.onerror = () => rej(new Error('video')); setTimeout(() => rej(new Error('timeout')), 8000); v.currentTime = Math.min(1, (v.duration || 2) / 2); });
      src = v; w = v.videoWidth; h = v.videoHeight;
    }
    if (!w || !h) return null;
    const k = Math.min(1, 480 / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.78));
  } catch (e) {
    return null; // не все форматы браузер умеет разбирать, миниатюра необязательна
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function addThumb(rec, file) {
  const tb = await makeThumb(file, rec.kind);
  if (!tb) return;
  try {
    await cloudUpload(thumbKey(rec), tb, 'image/jpeg');
    rec.thumb = true;
    rec.thumbSize = tb.size;
    S.thumbBytes += tb.size;
  } catch (e) { /* без миниатюры файл всё равно работает */ }
}

/* ---------- Панель загрузки ---------- */

function upRow(name) {
  const box = $('#uploads');
  const id = 'up' + (++S.upN);
  box.classList.remove('hidden');
  box.classList.toggle('above-player', !$('#playerbar').classList.contains('hidden'));
  box.insertAdjacentHTML('beforeend',
    `<div class="up-row" id="${id}"><div class="up-name"><span>${esc(name)}</span><span>0%</span></div><div class="bar"><div></div></div></div>`);
  const row = document.getElementById(id);
  const hide = () => { if (!box.children.length) box.classList.add('hidden'); };
  return {
    set(p) {
      row.querySelector('.bar > div').style.width = Math.round(p * 100) + '%';
      row.querySelector('.up-name span:last-child').textContent = Math.round(p * 100) + '%';
    },
    done() { row.remove(); hide(); },
    fail(msg) {
      row.classList.add('fail');
      row.querySelector('.up-name span:last-child').textContent = 'ошибка';
      setTimeout(() => { row.remove(); hide(); }, 6000);
    },
  };
}

/* ---------- Файлы: добавить, удалить, скачать ---------- */

async function addFiles(list) {
  const arr = Array.from(list);
  if (!arr.length) return;
  let added = 0;
  let limit = false;
  const failed = [];
  for (const file of arr) {
    if (used() + file.size > QUOTA) {
      limit = true;
      break;
    }
    const kind = kindOf(file.type, file.name);
    const id = newId();
    const name = cleanName(file.name);
    const rec = { id, name, type: file.type || guessType(name), size: file.size, kind, added: Date.now(), key: kind + '/' + id + '__' + name };
    const row = CLOUD ? upRow(name) : null;
    try {
      await B.put(rec, file, row ? row.set : undefined);
      if (CLOUD && (kind === 'photo' || kind === 'video')) await addThumb(rec, file);
      S.files.push(rec);
      added++;
      if (row) row.done();
    } catch (e) {
      if (row) row.fail(e.message);
      if (e.code === 'quota') { limit = true; break; }
      failed.push('«' + name + '»: ' + e.message);
    }
  }
  const parts = [];
  if (added) parts.push('Загружено файлов: ' + added);
  if (limit) parts.push('Не хватает места: лимит 10 ГБ');
  if (failed.length) parts.push('Не удалось сохранить ' + failed.join('; '));
  if (parts.length) toast(parts.join('. '), limit || failed.length > 0);
  refresh();
}

async function removeFile(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f || !confirm('Удалить «' + f.name + '»?')) return false;
  try {
    await B.remove(f);
  } catch (e) {
    toast('Не удалось удалить: ' + e.message, true);
    return false;
  }
  S.thumbBytes = Math.max(0, S.thumbBytes - (f.thumbSize || 0));
  S.files = S.files.filter((x) => x.id !== id);
  if (S.queue[S.qi] && S.queue[S.qi].id === id) closePlayer();
  refresh();
  return true;
}

async function download(f) {
  try {
    const url = CLOUD ? (await getUrls([f.key], true))[f.key] : urlOf(f);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    toast('Не удалось скачать: ' + e.message, true);
  }
}

/* ---------- Вход ---------- */

function showLogin(hasBackend) {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  $('#assistant').classList.add('hidden');
  $('#authFields').classList.toggle('hidden', !hasBackend);
  $('#demoBox').classList.toggle('hidden', hasBackend);
}

function logoutLocal() {
  tokenSet('');
  S.token = '';
  S.files = [];
  S.urlCache.clear();
  closePlayer();
  if (!$('#modal').classList.contains('hidden')) closeModal();
  $('#password').value = '';
  showLogin(CLOUD);
}

async function enter() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#assistant').classList.remove('hidden');
  buildNav();
  $('#view').innerHTML = '<div class="loading">Загрузка…</div>';
  try {
    S.files = await B.load();
  } catch (e) {
    if (!$('#app').classList.contains('hidden')) {
      $('#view').innerHTML = `<div class="empty"><div class="big">⚠️</div><p>${esc(e.message)}</p><p><button class="btn" id="retry">Повторить</button></p></div>`;
    }
    return;
  }
  go(S.section);
}

async function boot() {
  const assistantUrl = CFG.ASSISTANT_URL || 'https://claude.ai/new';
  $('#assistant').href = assistantUrl;
  $('#assistantSide').href = assistantUrl;

  $('#demoBtn').addEventListener('click', enter);

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!CLOUD) return;
    const btn = $('#loginBtn');
    btn.disabled = true;
    $('#loginError').textContent = '';
    try {
      const r = await api('/login', { password: $('#password').value });
      S.token = r.token;
      tokenSet(r.token);
      await enter();
    } catch (err) {
      $('#loginError').textContent = err.status === 401 ? 'Неверный пароль' : err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#logout').addEventListener('click', logoutLocal);

  if (CLOUD) {
    S.token = tokenGet();
    if (S.token) enter(); else showLogin(true);
  } else {
    showLogin(false);
  }
}

/* ---------- Навигация и рендер ---------- */

function buildNav() {
  $('#nav').innerHTML = SECTIONS.map((s) =>
    `<button class="nav-item" data-go="${s.id}"><span>${s.icon}</span><span>${s.label}</span><span class="count" data-count="${s.id}"></span></button>`
  ).join('');
}

function go(id) {
  S.section = id;
  const sec = SECTIONS.find((s) => s.id === id);
  $('#title').textContent = sec.label;
  $('#fileInput').accept = sec.accept || '';
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.go === id));
  refresh();
}

function updateCounts() {
  SECTIONS.forEach((s) => {
    const c = document.querySelector(`[data-count="${s.id}"]`);
    if (c) c.textContent = s.kind ? S.files.filter((f) => f.kind === s.kind).length || '' : '';
  });
  const u = used();
  $('#quotaText').textContent = fmtSize(u) + ' из 10 ГБ';
  const bar = $('#quotaBar');
  const pct = Math.min(100, (u / QUOTA) * 100);
  bar.style.width = Math.max(pct, u > 0 ? 1 : 0) + '%';
  bar.classList.toggle('warn', pct > 85);
}

async function prepareUrls() {
  if (!CLOUD || S.section === 'home') return;
  const sec = SECTIONS.find((s) => s.id === S.section);
  if (sec.kind !== 'photo' && sec.kind !== 'video') return;
  const keys = [];
  for (const f of filtered(sec.kind)) {
    if (f.thumb) keys.push(thumbKey(f));
    else if (f.kind === 'photo') keys.push(f.key);
  }
  if (!keys.length) return;
  try { await getUrls(keys); } catch (e) { toast(e.message, true); }
}

async function refresh() {
  const my = ++S.rid;
  updateCounts();
  await prepareUrls();
  if (my !== S.rid) return; // пришёл более свежий запрос на обновление
  if (S.section === 'home') renderHome(); else renderSection();
  markPlaying();
}

function filtered(kind) {
  const q = S.q.trim().toLowerCase();
  return S.files
    .filter((f) => f.kind === kind && (!q || f.name.toLowerCase().includes(q)))
    .sort((a, b) => b.added - a.added);
}

function emptyBlock(text) {
  return `<div class="empty"><div class="big">📂</div><p>${text}</p><p>Нажмите «Загрузить» или перетащите файлы в окно.</p></div>`;
}

function thumbSrc(f) {
  if (!CLOUD) return f.kind === 'photo' ? urlOf(f) : null;
  if (f.thumb) { const t = S.urlCache.get(thumbKey(f)); if (t) return t.url; }
  if (f.kind === 'photo') { const c = S.urlCache.get(f.key); return c ? c.url : ''; }
  return null;
}

function renderHome() {
  const cards = SECTIONS.filter((s) => s.kind).map((s) => {
    const list = S.files.filter((f) => f.kind === s.kind);
    const size = list.reduce((a, f) => a + f.size, 0);
    return `<div class="stat" data-go="${s.id}"><div class="ico">${s.icon}</div><div class="num">${list.length}</div><div class="sub">${s.label} · ${fmtSize(size)}</div></div>`;
  }).join('');

  const q = S.q.trim().toLowerCase();
  const recent = S.files
    .filter((f) => !q || f.name.toLowerCase().includes(q))
    .sort((a, b) => b.added - a.added)
    .slice(0, 8);

  let recentHtml;
  if (!S.files.length) {
    recentHtml = emptyBlock('Здесь будет всё, что вы загрузите.');
  } else if (!recent.length) {
    recentHtml = '<p class="muted">Ничего не найдено.</p>';
  } else {
    recentHtml = '<div class="list">' + recent.map(rowHtml).join('') + '</div>';
  }

  $('#view').innerHTML = `<div class="stats">${cards}</div><div class="section-title">Недавние файлы</div>${recentHtml}`;
}

function rowHtml(f) {
  const ico = f.kind === 'photo' ? '🖼️' : f.kind === 'video' ? '🎬' : f.kind === 'audio' ? '🎵' : docIcon(f);
  return `<div class="row" data-id="${esc(f.id)}" data-act="open">
    <div class="ico">${ico}</div>
    <div class="name"><b>${esc(f.name)}</b><span>${fmtSize(f.size)} · ${new Date(f.added).toLocaleDateString('ru-RU')}</span></div>
    <button class="icon" data-act="dl" title="Скачать">⬇</button>
    <button class="icon" data-act="del" title="Удалить">🗑</button>
  </div>`;
}

function renderSection() {
  const sec = SECTIONS.find((s) => s.id === S.section);
  const list = filtered(sec.kind);
  let html = '';

  if (sec.kind === 'doc') {
    html += '<p style="margin:0 0 14px"><button class="btn" id="newNote">📝 Новая заметка</button></p>';
  }

  if (!list.length) {
    html += S.q ? '<p class="muted">Ничего не найдено.</p>' : emptyBlock('В этом разделе пока пусто.');
  } else if (sec.kind === 'photo') {
    html += '<div class="grid">' + list.map((f) =>
      `<div class="card" data-id="${esc(f.id)}" data-act="open">
        <img class="thumb" loading="lazy" alt="${esc(f.name)}" src="${esc(thumbSrc(f))}">
        <button class="icon del" data-act="del" title="Удалить">🗑</button>
        <div class="cap"><b>${esc(f.name)}</b><span>${fmtSize(f.size)}</span></div>
      </div>`).join('') + '</div>';
  } else if (sec.kind === 'video') {
    html += '<div class="grid wide">' + list.map((f) => {
      let media;
      if (!CLOUD) media = `<video class="thumb" preload="metadata" muted src="${esc(urlOf(f))}#t=0.5"></video>`;
      else if (f.thumb) media = `<img class="thumb" loading="lazy" alt="${esc(f.name)}" src="${esc(thumbSrc(f))}">`;
      else media = '<div class="thumb ph">🎬</div>';
      return `<div class="card" data-id="${esc(f.id)}" data-act="open">
        ${media}
        <div class="play-badge">▶</div>
        <button class="icon del" data-act="del" title="Удалить">🗑</button>
        <div class="cap"><b>${esc(f.name)}</b><span>${fmtSize(f.size)}</span></div>
      </div>`;
    }).join('') + '</div>';
  } else {
    html += '<div class="list">' + list.map(rowHtml).join('') + '</div>';
  }

  $('#view').innerHTML = html;
  const nn = $('#newNote');
  if (nn) nn.addEventListener('click', newNote);
}

/* ---------- Окно просмотра ---------- */

function openModal(inner) {
  const m = $('#modal');
  m.innerHTML = inner;
  m.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  const m = $('#modal');
  const v = m.querySelector('video');
  if (v) v.pause();
  m.classList.add('hidden');
  m.innerHTML = '';
  document.body.style.overflow = '';
  S.viewer = null;
}

function barHtml(f) {
  return `<div class="modal-bar">
    <div class="ttl">${esc(f.name)}</div>
    <button class="icon" data-m="dl" title="Скачать">⬇</button>
    <button class="icon" data-m="del" title="Удалить">🗑</button>
    <button class="icon" data-m="close" title="Закрыть (Esc)">✕</button>
  </div>`;
}

const stillOpen = (id) => S.viewer && S.viewer.id === id && !$('#modal').classList.contains('hidden');

function showPhoto() {
  const { list, i } = S.viewer;
  const f = list[i];
  S.viewer.id = f.id;
  openModal(`${barHtml(f)}
    <div class="modal-body">
      <div class="loading" id="mload">Загрузка…</div>
      <img alt="${esc(f.name)}" hidden>
      ${list.length > 1 ? '<button class="icon nav-arrow left" data-m="prev">‹</button><button class="icon nav-arrow right" data-m="next">›</button>' : ''}
    </div>`);
  const img = $('#modal img');
  B.url(f).then((src) => {
    if (!stillOpen(f.id)) return;
    img.onload = () => { const l = $('#mload'); if (l) l.remove(); };
    img.src = src;
    img.hidden = false;
  }).catch((e) => toast(e.message, true));
}

function stepPhoto(d) {
  if (!S.viewer || S.viewer.type !== 'photo') return;
  const n = S.viewer.list.length;
  S.viewer.i = (S.viewer.i + d + n) % n;
  showPhoto();
}

function openVideo(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f) return;
  S.viewer = { type: 'video', id };
  openModal(`${barHtml(f)}<div class="modal-body"><video controls playsinline></video></div>`);
  const v = $('#modal video');
  B.url(f).then((src) => {
    if (!stillOpen(id)) return;
    v.src = src;
    v.play().catch(() => {});
  }).catch((e) => toast(e.message, true));
}

async function openDoc(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f) return;
  S.viewer = { type: 'doc', id };
  if (isPdf(f)) {
    openModal(`${barHtml(f)}<div class="modal-body"><iframe title="${esc(f.name)}"></iframe></div>`);
    B.url(f).then((src) => { if (stillOpen(id)) $('#modal iframe').src = src; }).catch((e) => toast(e.message, true));
  } else if (isText(f) && f.size <= EDIT_LIMIT) {
    openModal(`${barHtml(f)}<div class="modal-body"><div class="editor">
      <textarea id="editor" spellcheck="false" disabled placeholder="Загрузка…"></textarea>
      <div><button class="btn primary" data-m="save">💾 Сохранить</button></div>
    </div></div>`);
    try {
      const text = await B.text(f);
      if (!stillOpen(id)) return;
      const ta = $('#editor');
      ta.value = text;
      ta.disabled = false;
      ta.placeholder = '';
    } catch (e) {
      toast(e.message, true);
    }
  } else {
    openModal(`${barHtml(f)}<div class="modal-body"><div class="nofile">
      <div class="big">${docIcon(f)}</div>
      <p>Предпросмотр для этого формата пока недоступен.</p>
      <button class="btn primary" data-m="dl">⬇ Скачать файл</button>
    </div></div>`);
  }
}

async function saveEditor() {
  const f = S.viewer && S.files.find((x) => x.id === S.viewer.id);
  const ta = $('#editor');
  if (!f || !ta || ta.disabled) return;
  const blob = new Blob([ta.value], { type: f.type || 'text/plain' });
  try {
    await B.put(f, blob);
    toast('Сохранено');
    refresh();
  } catch (e) {
    toast('Не удалось сохранить: ' + e.message, true);
  }
}

async function newNote() {
  let name = prompt('Название заметки:', 'Заметка');
  if (!name) return;
  name = cleanName(name);
  if (!/\.[a-z0-9]+$/i.test(name)) name += '.txt';
  const id = newId();
  const rec = { id, name, type: 'text/plain', size: 0, kind: 'doc', added: Date.now(), key: 'doc/' + id + '__' + name };
  try {
    await B.put(rec, new Blob([''], { type: 'text/plain' }));
  } catch (e) {
    toast('Не удалось создать заметку: ' + e.message, true);
    return;
  }
  S.files.push(rec);
  refresh();
  openDoc(rec.id);
}

function openFile(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f) return;
  if (f.kind === 'photo') {
    const list = S.files.filter((x) => x.kind === 'photo').sort((a, b) => b.added - a.added);
    const i = list.findIndex((x) => x.id === id);
    S.viewer = { type: 'photo', list, i };
    showPhoto();
  } else if (f.kind === 'video') openVideo(id);
  else if (f.kind === 'audio') playFromList(id);
  else openDoc(id);
}

/* ---------- Музыкальный плеер ---------- */

const audio = new Audio();
audio.preload = 'metadata';

function playFromList(id) {
  S.queue = S.section === 'music' ? filtered('audio') : S.files.filter((f) => f.kind === 'audio').sort((a, b) => b.added - a.added);
  S.qi = S.queue.findIndex((f) => f.id === id);
  if (S.qi < 0) return;
  startTrack();
}

async function startTrack() {
  const f = S.queue[S.qi];
  if (!f) return;
  $('#plTitle').textContent = f.name;
  $('#playerbar').classList.remove('hidden');
  markPlaying();
  try {
    const src = await B.url(f);
    if (S.queue[S.qi] !== f) return; // пока грузилась ссылка, выбрали другой трек
    audio.src = src;
    audio.play().catch(() => {});
  } catch (e) {
    toast('Не удалось включить: ' + e.message, true);
  }
}

function stepTrack(d) {
  if (!S.queue.length) return;
  S.qi = (S.qi + d + S.queue.length) % S.queue.length;
  startTrack();
}

function closePlayer() {
  audio.pause();
  audio.removeAttribute('src');
  S.queue = [];
  S.qi = -1;
  $('#playerbar').classList.add('hidden');
  markPlaying();
}

function markPlaying() {
  const cur = S.queue[S.qi];
  document.querySelectorAll('#view .row').forEach((r) => {
    r.classList.toggle('playing', !!cur && r.dataset.id === cur.id);
  });
  $('#plPlay').textContent = audio.paused ? '▶' : '⏸';
}

audio.addEventListener('play', markPlaying);
audio.addEventListener('pause', markPlaying);
audio.addEventListener('ended', () => stepTrack(1));
audio.addEventListener('loadedmetadata', () => { $('#plDur').textContent = fmtTime(audio.duration); });
audio.addEventListener('timeupdate', () => {
  $('#plCur').textContent = fmtTime(audio.currentTime);
  if (audio.duration) $('#plRange').value = (audio.currentTime / audio.duration) * 100;
});

$('#plPlay').addEventListener('click', () => { if (audio.src) (audio.paused ? audio.play() : audio.pause()); });
$('#plPrev').addEventListener('click', () => stepTrack(-1));
$('#plNext').addEventListener('click', () => stepTrack(1));
$('#plClose').addEventListener('click', closePlayer);
$('#plRange').addEventListener('input', (e) => {
  if (audio.duration) audio.currentTime = (e.target.value / 100) * audio.duration;
});

/* ---------- События интерфейса ---------- */

document.addEventListener('click', (e) => {
  if (e.target.id === 'retry') { enter(); return; }

  const nav = e.target.closest('[data-go]');
  if (nav) { go(nav.dataset.go); return; }

  const act = e.target.closest('#view [data-act]');
  if (act) {
    const holder = act.closest('[data-id]');
    const id = holder && holder.dataset.id;
    const f = S.files.find((x) => x.id === id);
    if (!f) return;
    if (act.dataset.act === 'del') { e.stopPropagation(); removeFile(id); }
    else if (act.dataset.act === 'dl') { e.stopPropagation(); download(f); }
    else openFile(id);
    return;
  }

  const m = e.target.closest('[data-m]');
  if (m && !$('#modal').classList.contains('hidden')) {
    const a = m.dataset.m;
    const f = S.viewer && S.files.find((x) => x.id === S.viewer.id);
    if (a === 'close') closeModal();
    else if (a === 'prev') stepPhoto(-1);
    else if (a === 'next') stepPhoto(1);
    else if (a === 'dl' && f) download(f);
    else if (a === 'save') saveEditor();
    else if (a === 'del' && f) removeFile(f.id).then((ok) => { if (ok) closeModal(); });
    return;
  }

  // клик по тёмному фону закрывает окно
  if (e.target.id === 'modal') closeModal();
});

document.addEventListener('keydown', (e) => {
  if ($('#modal').classList.contains('hidden')) return;
  if (e.key === 'Escape') closeModal();
  else if (e.key === 'ArrowLeft' && e.target.id !== 'editor') stepPhoto(-1);
  else if (e.key === 'ArrowRight' && e.target.id !== 'editor') stepPhoto(1);
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && $('#editor')) { e.preventDefault(); saveEditor(); }
});

$('#search').addEventListener('input', (e) => { S.q = e.target.value; refresh(); });

$('#uploadBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });

// перетаскивание файлов в окно
let dragDepth = 0;
const appVisible = () => !$('#app').classList.contains('hidden');
window.addEventListener('dragenter', (e) => {
  if (!appVisible() || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  dragDepth++;
  $('#dropHint').classList.remove('hidden');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('#dropHint').classList.add('hidden');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dropHint').classList.add('hidden');
  if (appVisible() && e.dataTransfer) addFiles(e.dataTransfer.files);
});

boot();
