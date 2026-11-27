'use strict';

/* ============================================================
   Моё облако — версия 1 (каркас)
   Хранилище пока в браузере (IndexedDB). На следующем шаге
   заменим слой «Store» на Cloudflare R2 + Supabase.
   ============================================================ */

const CFG = window.APP_CONFIG || {};
const QUOTA = 10 * 1024 ** 3; // 10 ГБ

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
  urls: new Map(),
  queue: [],
  qi: -1,
  sb: null,
};

/* ---------- Утилиты ---------- */

function fmtSize(n) {
  if (n < 1024) return n + ' Б';
  const u = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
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

const isText = (f) => (f.type || '').startsWith('text/') || /\.(txt|md|csv|json|log|html|css|js)$/i.test(f.name);
const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

function docIcon(f) {
  if (isPdf(f)) return '📕';
  if (isText(f)) return '📝';
  if (/\.(docx?|odt|rtf)$/i.test(f.name)) return '📘';
  if (/\.(xlsx?|ods)$/i.test(f.name)) return '📗';
  if (/\.(pptx?|odp)$/i.test(f.name)) return '📙';
  if (/\.(zip|rar|7z|tar|gz)$/i.test(f.name)) return '🗜️';
  return '📄';
}

function urlOf(f) {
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
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}

/* ---------- Хранилище (слой Store) ---------- */
/* Сейчас: IndexedDB. Позже: R2 через Worker. Интерфейс останется тем же. */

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

const used = () => S.files.reduce((a, f) => a + f.size, 0);

async function addFiles(list) {
  const arr = Array.from(list);
  if (!arr.length) return;
  let added = 0;
  for (const file of arr) {
    if (used() + file.size > QUOTA) {
      toast('Не хватает места: лимит 10 ГБ', true);
      break;
    }
    const rec = {
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      name: file.name,
      type: file.type || '',
      size: file.size,
      kind: kindOf(file.type, file.name),
      added: Date.now(),
      blob: file,
    };
    try {
      await Store.put(rec);
      S.files.push(rec);
      added++;
    } catch (e) {
      toast('Не удалось сохранить «' + file.name + '»', true);
    }
  }
  if (added) toast('Загружено файлов: ' + added);
  refresh();
}

async function removeFile(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f || !confirm('Удалить «' + f.name + '»?')) return false;
  await Store.del(id);
  dropUrl(id);
  S.files = S.files.filter((x) => x.id !== id);
  if (S.queue[S.qi] && S.queue[S.qi].id === id) closePlayer();
  refresh();
  return true;
}

function download(f) {
  const a = document.createElement('a');
  a.href = urlOf(f);
  a.download = f.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------- Вход ---------- */

async function loadSupabase() {
  await new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    s.onload = res;
    s.onerror = () => rej(new Error('Не удалось загрузить Supabase'));
    document.head.appendChild(s);
  });
  S.sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
}

function showLogin(hasBackend) {
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
  $('#authFields').classList.toggle('hidden', !hasBackend);
  $('#demoBox').classList.toggle('hidden', hasBackend);
}

async function enter() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#assistant').classList.remove('hidden');
  S.files = await Store.all();
  buildNav();
  go(S.section);
}

async function boot() {
  const assistantUrl = CFG.ASSISTANT_URL || 'https://claude.ai/new';
  $('#assistant').href = assistantUrl;
  $('#assistantSide').href = assistantUrl;
  const hasBackend = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY);

  $('#demoBtn').addEventListener('click', enter);

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!S.sb) return;
    $('#loginError').textContent = '';
    const { error } = await S.sb.auth.signInWithPassword({
      email: $('#email').value.trim(),
      password: $('#password').value,
    });
    if (error) { $('#loginError').textContent = 'Неверный email или пароль'; return; }
    enter();
  });

  $('#logout').addEventListener('click', async () => {
    if (S.sb) await S.sb.auth.signOut();
    closePlayer();
    $('#assistant').classList.add('hidden');
    showLogin(hasBackend);
  });

  if (hasBackend) {
    try {
      await loadSupabase();
      const { data } = await S.sb.auth.getSession();
      if (data.session) enter(); else showLogin(true);
    } catch (err) {
      showLogin(true);
      $('#loginError').textContent = err.message;
    }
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
  $('#uploadBtn').classList.toggle('hidden', false);
  $('#fileInput').accept = sec.accept || '';
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.go === id));
  refresh();
}

function refresh() {
  // счётчики и квота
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
  return `<div class="row" data-id="${f.id}" data-act="open">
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
      `<div class="card" data-id="${f.id}" data-act="open">
        <img class="thumb" loading="lazy" alt="${esc(f.name)}" src="${urlOf(f)}">
        <button class="icon del" data-act="del" title="Удалить">🗑</button>
        <div class="cap"><b>${esc(f.name)}</b><span>${fmtSize(f.size)}</span></div>
      </div>`).join('') + '</div>';
  } else if (sec.kind === 'video') {
    html += '<div class="grid wide">' + list.map((f) =>
      `<div class="card" data-id="${f.id}" data-act="open">
        <video class="thumb" preload="metadata" muted src="${urlOf(f)}#t=0.5"></video>
        <div class="play-badge">▶</div>
        <button class="icon del" data-act="del" title="Удалить">🗑</button>
        <div class="cap"><b>${esc(f.name)}</b><span>${fmtSize(f.size)}</span></div>
      </div>`).join('') + '</div>';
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

function openPhoto(id) {
  const list = filtered('photo');
  const i = list.findIndex((f) => f.id === id);
  if (i < 0) return;
  S.viewer = { type: 'photo', list, i };
  showPhoto();
}

function showPhoto() {
  const { list, i } = S.viewer;
  const f = list[i];
  S.viewer.id = f.id;
  openModal(`${barHtml(f)}
    <div class="modal-body">
      <img alt="${esc(f.name)}" src="${urlOf(f)}">
      ${list.length > 1 ? '<button class="icon nav-arrow left" data-m="prev">‹</button><button class="icon nav-arrow right" data-m="next">›</button>' : ''}
    </div>`);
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
  openModal(`${barHtml(f)}<div class="modal-body"><video controls autoplay playsinline src="${urlOf(f)}"></video></div>`);
}

async function openDoc(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f) return;
  S.viewer = { type: 'doc', id };
  if (isPdf(f)) {
    openModal(`${barHtml(f)}<div class="modal-body"><iframe title="${esc(f.name)}" src="${urlOf(f)}"></iframe></div>`);
  } else if (isText(f)) {
    const text = await f.blob.text();
    openModal(`${barHtml(f)}<div class="modal-body"><div class="editor">
      <textarea id="editor" spellcheck="false">${esc(text)}</textarea>
      <div><button class="btn primary" data-m="save">💾 Сохранить</button></div>
    </div></div>`);
  } else {
    openModal(`${barHtml(f)}<div class="modal-body"><div class="nofile">
      <div class="big">${docIcon(f)}</div>
      <p>Предпросмотр для этого формата пока недоступен.</p>
      <button class="btn primary" data-m="dl">⬇ Скачать файл</button>
    </div></div>`);
  }
}

async function saveEditor() {
  const f = S.files.find((x) => x.id === S.viewer.id);
  if (!f) return;
  const text = $('#editor').value;
  f.blob = new Blob([text], { type: f.type || 'text/plain' });
  f.size = f.blob.size;
  dropUrl(f.id);
  await Store.put(f);
  toast('Сохранено');
  refresh();
}

async function newNote() {
  let name = prompt('Название заметки:', 'Заметка');
  if (!name) return;
  name = name.trim();
  if (!/\.[a-z0-9]+$/i.test(name)) name += '.txt';
  const blob = new Blob([''], { type: 'text/plain' });
  const rec = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
    name, type: 'text/plain', size: 0, kind: 'doc', added: Date.now(), blob,
  };
  await Store.put(rec);
  S.files.push(rec);
  refresh();
  openDoc(rec.id);
}

function openFile(id) {
  const f = S.files.find((x) => x.id === id);
  if (!f) return;
  if (f.kind === 'photo') {
    // для главной берём все фото без учёта поиска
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

function startTrack() {
  const f = S.queue[S.qi];
  if (!f) return;
  audio.src = urlOf(f);
  audio.play().catch(() => {});
  $('#plTitle').textContent = f.name;
  $('#playerbar').classList.remove('hidden');
  markPlaying();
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
