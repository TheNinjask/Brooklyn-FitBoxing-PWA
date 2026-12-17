'use strict';

// The CDN (videos.brooklynfitboxing.com) ignores query strings, so its listing is frozen at the first
// 1000 keys and can never be paginated. The bucket behind it lists fine with ?marker=, so we use it
// for the inventory (same bucket, same data) and keep the CDN for playback.
const LIST_URL = 'https://brooklyn-videos.s3.eu-west-1.amazonaws.com/';
const CDN_URL = 'https://videos.brooklynfitboxing.com/';
const CACHE_KEY = 'bfb-inventory-v1';
const PLAYLISTS_KEY = 'bfb-playlists-v1';
const OFFLINE_CACHE = 'bfb-offline-v1';          // Cache API: downloaded videos (the service worker never touches it)
const OFFLINE_META_KEY = 'bfb-offline-meta-v1';  // localStorage: { key: { size, t, etag } }
const STALE_MS = 60 * 60 * 1000;
const VIDEO_RE = /\.(mp4|m4v|mov|webm)$/i;
// 0-length WAV, used to "unlock" the audio element during a tap (iOS only lets elements that were
// started by a user gesture play later, e.g. when we hand over to audio with the screen locked).
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

const $ = (id) => document.getElementById(id);
const els = {
  list: $('list'), playlists: $('playlists'), offline: $('offline'), offlineTab: $('offline-tab'), status: $('status'), search: $('search'), refresh: $('refresh'),
  player: $('player'), video: $('video'), audio: $('audio'), name: $('player-name'), meta: $('player-meta'),
  audioNote: $('audio-note'), error: $('player-error'), toast: $('toast'),
  prev: $('prev'), next: $('next'), shuffle: $('shuffle'), loop: $('loop'), bg: $('bg-toggle'), pip: $('pip'),
  queueBtn: $('queue-btn'), queueHead: $('queue-head'), queueTitle: $('queue-title'), queueList: $('queue-list'),
  close: $('close'),
};

// Tiny DOM helper: h('button', { class: 'x', onclick: fn }, 'text', childNode, [more])
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const k in attrs || {}) {
    const v = attrs[k];
    if (k === 'class') e.className = v;
    else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(c));
  }
  return e;
}
const clear = (el) => { el.textContent = ''; return el; };
const last = (a) => a[a.length - 1];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const titleOf = (key) => key.slice(key.lastIndexOf('/') + 1).replace(VIDEO_RE, '');
const folderOf = (key) => { const s = key.lastIndexOf('/'); return s > 0 ? key.slice(0, s) : ''; };
const fmtDate = (d) => d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

let toastTimer;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.toggle('high', !!sheetEl); // keep it off the sheet's buttons
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2200);
}

// ---------- inventory ----------

let items = [];            // { key, date: Date, size }
const byKey = new Map();

function parseListing(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Bad XML from server');
  const out = Array.from(doc.getElementsByTagName('Contents')).map((c) => ({
    key: c.getElementsByTagName('Key')[0].textContent,
    iso: c.getElementsByTagName('LastModified')[0].textContent,
    size: Number(c.getElementsByTagName('Size')[0].textContent) || 0,
  }));
  const trunc = doc.getElementsByTagName('IsTruncated')[0];
  const nm = doc.getElementsByTagName('NextMarker')[0];
  return {
    out,
    truncated: !!trunc && trunc.textContent === 'true',
    next: (nm && nm.textContent) || (out.length ? last(out).key : ''),
  };
}

async function fetchAll(onProgress) {
  const all = [];
  let marker = '';
  for (let page = 0; page < 200; page++) {
    const url = LIST_URL + '?max-keys=1000' + (marker ? '&marker=' + encodeURIComponent(marker) : '');
    const res = await fetch(url);
    if (!res.ok) throw new Error('Listing failed: HTTP ' + res.status);
    const { out, truncated, next } = parseListing(await res.text());
    all.push(...out);
    if (onProgress) onProgress(all.length);
    if (!truncated || !out.length || next === marker) break;
    marker = next;
  }
  return all;
}

function toItems(raw) {
  return raw
    .filter((r) => VIDEO_RE.test(r.key) && r.key.indexOf('trash/') !== 0)
    .map((r) => ({ key: r.key, date: new Date(r.iso), size: r.size }));
}

function loadCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY)); } catch (e) { return null; }
}
function saveCache(raw) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), raw: raw.map((r) => [r.key, r.iso, r.size]) }));
  } catch (e) { /* storage full or disabled: just skip caching */ }
}

async function refresh(force) {
  const cached = loadCache();
  if (cached && !force) {
    setItems(cached.raw.map(([key, iso, size]) => ({ key, iso, size })), cached.t);
    if (Date.now() - cached.t < STALE_MS) return;
  }
  els.refresh.disabled = true;
  try {
    const raw = await fetchAll((n) => { if (!items.length) setStatus(`Loading inventory… ${n} files`); });
    saveCache(raw);
    setItems(raw, Date.now());
  } catch (err) {
    setStatus(items.length ? `Showing saved inventory (refresh failed: ${err.message})` : `Could not load videos: ${err.message}`, true);
  } finally {
    els.refresh.disabled = false;
  }
}

function setItems(raw, stamp) {
  items = toItems(raw);
  byKey.clear();
  items.forEach((it) => byKey.set(it.key, it));
  setStatus(`${items.length.toLocaleString()} videos · updated ${new Date(stamp).toLocaleString()}`);
  render();
  if (view === 'playlists') renderPlaylists();
}

function setStatus(text, isError) {
  els.status.textContent = text;
  els.status.classList.toggle('error', !!isError);
}

// ---------- browse: Year -> Month -> Day ----------

const monthName = (m) => new Date(2000, m, 1).toLocaleString('en', { month: 'long' });
const pad = (n) => String(n).padStart(2, '0');
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// Based on LastModified (local time), newest first.
function group(list) {
  const years = new Map();
  for (const it of list) {
    const y = it.date.getFullYear(), m = it.date.getMonth(), d = it.date.getDate();
    if (!years.has(y)) years.set(y, new Map());
    const months = years.get(y);
    if (!months.has(m)) months.set(m, new Map());
    const days = months.get(m);
    if (!days.has(d)) days.set(d, []);
    days.get(d).push(it);
  }
  return years;
}

function detailsEl(cls, label, count) {
  return h('details', { class: cls }, h('summary', {}, h('span', { class: 'label' }, label), h('span', { class: 'count' }, String(count))));
}

const descending = (a, b) => b[0] - a[0];
const total = (map) => Array.from(map.values()).reduce((n, v) => n + (Array.isArray(v) ? v.length : total(v)), 0);

function render() {
  const terms = els.search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = terms.length ? items.filter((it) => terms.every((t) => it.key.toLowerCase().indexOf(t) >= 0)) : items;
  const autoOpen = terms.length > 0 && shown.length <= 300;

  const frag = document.createDocumentFragment();
  for (const [y, months] of Array.from(group(shown)).sort(descending)) {
    const yEl = detailsEl('year', String(y), total(months));
    for (const [m, days] of Array.from(months).sort(descending)) {
      const mEl = detailsEl('month', monthName(m), total(days));
      for (const [d, vids] of Array.from(days).sort(descending)) {
        const dEl = detailsEl('day', `${pad(d)} ${monthName(m).slice(0, 3)} ${y}`, vids.length);
        vids.sort((a, b) => collator.compare(a.key, b.key));
        dEl.addEventListener('toggle', () => { if (dEl.open) fillDay(dEl, vids); });
        mEl.append(dEl);
        if (autoOpen) dEl.open = true;
      }
      yEl.append(mEl);
      if (autoOpen) mEl.open = true;
    }
    frag.append(yEl);
    if (autoOpen) yEl.open = true;
  }
  clear(els.list).append(frag);
  if (!shown.length && items.length) els.list.append(h('p', { class: 'empty' }, 'No videos match your search.'));
}

function fillDay(dEl, vids) {
  if (dEl.querySelector('ul')) return;
  dEl.append(h('ul', { class: 'videos' }, vids.map((it) => h('li', {},
    h('div', { class: 'row', 'data-key': it.key },
      h('button', { class: 'row-main', type: 'button', onclick: () => chooseAction(it) },
        h('span', { class: 'v-name' }, titleOf(it.key)),
        h('span', { class: 'v-meta' }, [folderOf(it.key), fmtSize(it.size), it.date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · '))),
      h('button', { class: 'icon', type: 'button', title: 'Add to playlist', 'aria-label': 'Add to playlist', onclick: () => pickPlaylist(it) }, '＋'))))));
  markPlaying();
}

function fmtSize(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n >= 1e6) return Math.round(n / 1e6) + ' MB';
  return Math.max(1, Math.round(n / 1e3)) + ' KB';
}

// ---------- sheets (modal bottom sheet / dialog) ----------

let sheetEl = null;
function openSheet(title, ...body) {
  closeSheet();
  sheetEl = h('div', { class: 'backdrop', onclick: (e) => { if (e.target === sheetEl) closeSheet(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true' }, h('h2', {}, title), body));
  document.body.append(sheetEl);
}
function closeSheet() {
  if (sheetEl) { sheetEl.remove(); sheetEl = null; }
  queueDlgList = null;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

function askName(title, initial, onOk) {
  const input = h('input', { type: 'text', value: initial || '', maxlength: '80', placeholder: 'Playlist name', 'aria-label': 'Playlist name' });
  const ok = () => { const v = input.value.trim(); if (!v) return; closeSheet(); onOk(v); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
  openSheet(title, input, h('button', { class: 'primary', type: 'button', onclick: ok }, 'Save'), h('button', { class: 'ghost', type: 'button', onclick: closeSheet }, 'Cancel'));
  setTimeout(() => input.focus(), 0);
}

// In-app replacement for window.confirm()
function askConfirm(title, message, okLabel, onOk) {
  openSheet(title,
    message ? h('p', { class: 'sheet-sub' }, message) : null,
    h('button', { class: 'primary danger', type: 'button', onclick: () => { closeSheet(); onOk(); } }, okLabel),
    h('button', { class: 'ghost', type: 'button', onclick: closeSheet }, 'Cancel'));
}

// What happens when you tap a video
function chooseAction(it) {
  const st = dl.get(it.key);
  if (offline[it.key]) resolveSrc(it); // warm the local copy so "Play now" can start inside the tap (iOS autoplay rules)
  openSheet(titleOf(it.key),
    h('p', { class: 'sheet-sub' }, [folderOf(it.key), fmtDate(it.date)].filter(Boolean).join(' · ')),
    h('button', { class: 'primary', type: 'button', onclick: () => { closeSheet(); startQueue([it], 0, false); } }, '▶  Play now'),
    h('button', { type: 'button', onclick: () => { closeSheet(); addToQueue(it); } }, '⏭  Add to queue'),
    h('button', { type: 'button', onclick: () => pickPlaylist(it) }, '＋  Add to playlist…'),
    !offlineSupported ? null
      : offline[it.key] ? h('button', { type: 'button', onclick: () => { closeSheet(); removeDownloads([it.key]); } }, `🗑  Remove download (${fmtSize(offline[it.key].size)})`)
      : st ? h('button', { type: 'button', onclick: () => { closeSheet(); cancelDownload(it.key); } }, '✕  Cancel download')
      : h('button', { type: 'button', onclick: () => { closeSheet(); queueDownloads([it]); toast('Downloading for offline…'); } }, `⤓  Download for offline (${fmtSize(it.size)})`),
    h('button', { class: 'ghost', type: 'button', onclick: closeSheet }, 'Cancel'));
}

// YouTube-style "Save to…": tick/untick playlists, or create a new one
function pickPlaylist(it) {
  const listEl = h('div', {});
  const draw = () => {
    clear(listEl);
    if (!playlists.length) listEl.append(h('p', { class: 'sheet-sub' }, 'No playlists yet. Create one below.'));
    playlists.forEach((p) => listEl.append(h('label', { class: 'pick-row' },
      h('input', {
        type: 'checkbox', checked: p.keys.indexOf(it.key) >= 0,
        onchange: () => { toast(toggleInPlaylist(p, it.key) ? `Added to “${p.name}”` : `Removed from “${p.name}”`); if (view === 'playlists') renderPlaylists(); draw(); },
      }),
      h('span', {}, p.name), h('small', {}, String(p.keys.length)))));
  };
  const nameInput = h('input', { type: 'text', maxlength: '80', placeholder: 'New playlist name', 'aria-label': 'New playlist name' });
  const create = () => {
    const v = nameInput.value.trim();
    if (!v) { nameInput.focus(); return; }
    const p = createPlaylist(v);
    toggleInPlaylist(p, it.key);
    toast(`Added to “${p.name}”`);
    nameInput.value = '';
    if (view === 'playlists') renderPlaylists();
    draw();
  };
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  draw();
  openSheet('Save to playlist', h('p', { class: 'sheet-sub' }, titleOf(it.key)), listEl,
    h('div', { class: 'new-pl' }, nameInput, h('button', { type: 'button', onclick: create }, '＋ Create')),
    h('button', { class: 'primary', type: 'button', onclick: closeSheet }, 'Done'));
}

// ---------- playlists (stored in localStorage as lists of keys) ----------

let playlists = loadPlaylists();
let view = 'browse';
let openPlaylistId = null;

function loadPlaylists() {
  try { const v = JSON.parse(localStorage.getItem(PLAYLISTS_KEY)); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
function savePlaylists() {
  try { localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(playlists)); } catch (e) { toast('Could not save playlists (storage blocked or full)'); }
}
const playlistById = (id) => playlists.find((p) => p.id === id);
function createPlaylist(name) {
  const p = { id: uid(), name: name.trim() || 'Untitled playlist', keys: [] };
  playlists.push(p);
  savePlaylists();
  return p;
}
function toggleInPlaylist(p, key) {
  const i = p.keys.indexOf(key);
  if (i >= 0) p.keys.splice(i, 1); else p.keys.push(key);
  savePlaylists();
  return i < 0;
}
const resolve = (p) => p.keys.map(itemFor).filter(Boolean);

function playPlaylist(p, shuffle) {
  const list = resolve(p);
  if (!list.length) { toast('Nothing playable in this playlist'); return; }
  startQueue(list, shuffle ? Math.floor(Math.random() * list.length) : 0, shuffle);
}

function renderPlaylists() {
  const root = clear(els.playlists);
  const p = openPlaylistId && playlistById(openPlaylistId);
  if (!p) { openPlaylistId = null; renderPlaylistIndex(root); } else renderPlaylistDetail(root, p);
  markPlaying();
}

function renderPlaylistIndex(root) {
  root.append(h('div', { class: 'pl-toolbar' },
    h('button', { class: 'primary', type: 'button', onclick: () => askName('New playlist', '', (name) => { openPlaylistId = createPlaylist(name).id; renderPlaylists(); }) }, '＋ New playlist')));
  if (!playlists.length) root.append(h('p', { class: 'empty' }, 'No playlists yet. Tap ＋ next to any video, or tap a video and choose “Add to playlist”.'));
  playlists.forEach((p) => {
    const n = resolve(p).length;
    root.append(h('div', { class: 'pl-row' },
      h('button', { class: 'pl-main', type: 'button', onclick: () => { openPlaylistId = p.id; renderPlaylists(); } },
        h('span', { class: 'v-name' }, p.name),
        h('span', { class: 'v-meta' }, plural(p.keys.length, 'video') + (n < p.keys.length && items.length ? ` · ${p.keys.length - n} unavailable` : ''))),
      h('button', { class: 'icon', type: 'button', title: 'Play', 'aria-label': `Play ${p.name}`, onclick: () => playPlaylist(p, false) }, '▶'),
      h('button', { class: 'icon', type: 'button', title: 'Shuffle', 'aria-label': `Shuffle ${p.name}`, onclick: () => playPlaylist(p, true) }, '🔀')));
  });
}

function renderPlaylistDetail(root, p) {
  root.append(h('div', { class: 'pl-head' },
    h('button', { class: 'icon', type: 'button', 'aria-label': 'Back to playlists', onclick: () => { openPlaylistId = null; renderPlaylists(); } }, '←'),
    h('h2', {}, p.name),
    h('button', { class: 'icon', type: 'button', title: 'Rename', 'aria-label': 'Rename playlist', onclick: () => askName('Rename playlist', p.name, (name) => { p.name = name; savePlaylists(); renderPlaylists(); }) }, '✎'),
    h('button', { class: 'icon', type: 'button', title: 'Delete', 'aria-label': 'Delete playlist', onclick: () => askConfirm(
      'Delete playlist?', `“${p.name}” (${plural(p.keys.length, 'video')}) will be deleted. Downloaded files are kept.`, 'Delete playlist',
      () => { playlists = playlists.filter((x) => x.id !== p.id); savePlaylists(); openPlaylistId = null; renderPlaylists(); }) }, '🗑')));
  root.append(h('div', { class: 'pl-actions' },
    h('button', { class: 'primary', type: 'button', onclick: () => playPlaylist(p, false) }, '▶  Play'),
    h('button', { type: 'button', onclick: () => playPlaylist(p, true) }, '🔀  Shuffle'),
    offlineSupported ? h('button', { type: 'button', onclick: () => confirmDownload(resolve(p), p.name) }, '⤓  Download all') : null,
    p.keys.some((k) => offline[k]) ? h('button', { type: 'button', onclick: () => {
      const ks = p.keys.filter((k) => offline[k]);
      askConfirm('Remove downloads?', `${plural(ks.length, 'downloaded video')} from “${p.name}” will be removed from this device. The playlist itself stays.`, 'Remove downloads', () => removeDownloads(ks));
    } }, '🗑  Remove downloads') : null,
    h('span', { class: 'v-meta', style: 'align-self:center' }, plural(p.keys.length, 'video'))));
  if (!p.keys.length) root.append(h('p', { class: 'empty' }, 'This playlist is empty. Add videos with ＋ from the Videos tab.'));

  const move = (i, d) => { const k = p.keys.splice(i, 1)[0]; p.keys.splice(i + d, 0, k); savePlaylists(); renderPlaylists(); };
  p.keys.forEach((key, i) => {
    const it = itemFor(key);
    root.append(h('div', { class: 'pl-item' + (it ? '' : ' missing'), 'data-key': key },
      h('button', {
        class: 'pl-main', type: 'button', disabled: !it,
        onclick: () => { const list = resolve(p); startQueue(list, list.indexOf(it), q.shuffle); },
      },
        h('span', { class: 'v-name' }, `${i + 1}. ${titleOf(key)}`),
        h('span', { class: 'v-meta' }, it ? [folderOf(key), fmtDate(it.date)].filter(Boolean).join(' · ') : (items.length ? 'No longer available' : 'Loading…'))),
      h('button', { class: 'icon', type: 'button', 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(i, -1) }, '▲'),
      h('button', { class: 'icon', type: 'button', 'aria-label': 'Move down', disabled: i === p.keys.length - 1, onclick: () => move(i, 1) }, '▼'),
      h('button', { class: 'icon', type: 'button', 'aria-label': 'Remove from playlist', onclick: () => { p.keys.splice(i, 1); savePlaylists(); renderPlaylists(); } }, '✕')));
  });
}

function setView(v) {
  view = v;
  if (v === 'playlists') openPlaylistId = null;
  els.list.hidden = v !== 'browse';
  els.playlists.hidden = v !== 'playlists';
  els.offline.hidden = v !== 'offline';
  els.search.hidden = v !== 'browse';
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
  if (v === 'playlists') renderPlaylists();
  if (v === 'offline') renderOffline();
}
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

// ---------- offline downloads ----------
// Files live in the Cache API (keyed by their CDN URL) so they survive restarts and work with no network.
// Playback reads them back as a blob, which every browser can seek in without a service worker.

const offlineSupported = 'caches' in window;
let offline = loadOffline();      // key -> { size, t, etag }
const dl = new Map();             // key -> { item, status: 'queued'|'running'|'error', loaded, total, ctl, error, cancelled }
const blobUrls = new Map();       // key -> object URL of the local copy being played
let pumping = false;
let offlineSort = 'new';
let persistAsked = false;

function loadOffline() {
  try { const v = JSON.parse(localStorage.getItem(OFFLINE_META_KEY)); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { return {}; }
}
function saveOffline() {
  try { localStorage.setItem(OFFLINE_META_KEY, JSON.stringify(offline)); } catch (e) { /* the files are still in the cache; reconcile() recovers the list */ }
}
const offlineBytes = () => Object.keys(offline).reduce((n, k) => n + (offline[k].size || 0), 0);
// An item for a key even when the inventory doesn't list it (e.g. removed upstream but still downloaded).
function itemFor(key) {
  return byKey.get(key) || (offline[key] ? { key, date: new Date(offline[key].t), size: offline[key].size } : null);
}
function mimeFor(key) {
  const e = (key.match(/\.([^.]+)$/) || [])[1];
  return /^mov$/i.test(e) ? 'video/quicktime' : /^webm$/i.test(e) ? 'video/webm' : 'video/mp4';
}
const pct = (st) => (st.total ? Math.min(100, Math.floor((st.loaded / st.total) * 100)) : 0);

async function storageEstimate() {
  try { return navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; } catch (e) { return null; }
}

async function downloadOne(st) {
  const it = st.item;
  const url = urlFor(it);
  st.ctl = new AbortController();
  st.status = 'running';
  st.loaded = 0;
  onDlChange();
  const res = await fetch(url, { signal: st.ctl.signal });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  st.total = Number(res.headers.get('content-length')) || it.size || 0;
  const headers = { 'Content-Type': mimeFor(it.key) };
  if (st.total) headers['Content-Length'] = String(st.total);
  let body;
  if (res.body && res.body.getReader && typeof ReadableStream !== 'undefined') {
    // Stream straight into the cache (no whole-file buffer in memory) while counting bytes for the progress bar.
    const reader = res.body.getReader();
    body = new ReadableStream({
      pull(controller) {
        return reader.read().then((r) => {
          if (r.done) { controller.close(); return; }
          st.loaded += r.value.length;
          onDlProgress();
          controller.enqueue(r.value);
        });
      },
      cancel(reason) { return reader.cancel(reason); },
    });
  } else {
    body = await res.blob();
  }
  const cache = await caches.open(OFFLINE_CACHE);
  await cache.put(url, new Response(body, { headers }));
  offline[it.key] = { size: st.total || st.loaded, t: Date.now(), etag: res.headers.get('etag') || '' };
  saveOffline();
}

function friendlyError(err) {
  if (err && err.name === 'QuotaExceededError') return 'Out of storage space';
  if (err && (err.name === 'TypeError' || /fetch|network/i.test(err.message || ''))) return 'Network problem';
  return (err && err.message) || 'Download failed';
}

async function pump() {
  if (pumping) return;
  pumping = true;
  let succeeded = 0;
  try {
    for (;;) {
      const st = Array.from(dl.values()).find((s) => s.status === 'queued');
      if (!st) break;
      try {
        await downloadOne(st);
        dl.delete(st.item.key);
        succeeded++;
      } catch (err) {
        if (st.cancelled) dl.delete(st.item.key);
        else { st.status = 'error'; st.error = friendlyError(err); }
      }
      onDlChange();
    }
  } finally {
    pumping = false;
  }
  if (succeeded) {
    toast(succeeded === 1 ? 'Downloaded for offline' : `${succeeded} videos downloaded`);
    if (!persistAsked && navigator.storage && navigator.storage.persist) { // ask the browser not to evict our files
      persistAsked = true;
      navigator.storage.persist().then(() => { if (view === 'offline') renderOffline(); }, () => {});
    }
  }
}

function queueDownloads(list) {
  if (!offlineSupported) return 0;
  let added = 0;
  list.forEach((it) => {
    if (!it || offline[it.key] || dl.has(it.key)) return;
    dl.set(it.key, { item: it, status: 'queued', loaded: 0, total: it.size });
    added++;
  });
  if (added) { onDlChange(); pump(); }
  return added;
}

function cancelDownload(key) {
  const st = dl.get(key);
  if (!st) return;
  if (st.status === 'running' && st.ctl) { st.cancelled = true; st.ctl.abort(); } else dl.delete(key);
  onDlChange();
}

function retryDownload(key) {
  const st = dl.get(key);
  if (st) { st.status = 'queued'; st.error = ''; onDlChange(); pump(); }
}

function forgetDownload(key) {
  if (offline[key]) { delete offline[key]; saveOffline(); onDlChange(); }
}

async function removeDownloads(keys) {
  try {
    const cache = await caches.open(OFFLINE_CACHE);
    for (const k of keys) {
      await cache.delete(urlFor({ key: k }));
      delete offline[k];
      if (!current || current.key !== k) { const u = blobUrls.get(k); if (u) { URL.revokeObjectURL(u); blobUrls.delete(k); } }
    }
    saveOffline();
    toast(keys.length === 1 ? 'Download removed' : `${keys.length} downloads removed`);
  } catch (e) {
    toast('Couldn’t remove the download');
  }
  onDlChange();
}

// Make the cache and our saved list agree (the browser may evict files; the list may be lost).
async function reconcileOffline() {
  if (!offlineSupported) return;
  try {
    const cache = await caches.open(OFFLINE_CACHE);
    const reqs = await cache.keys();
    const urls = new Set(reqs.map((r) => r.url));
    let changed = false;
    Object.keys(offline).forEach((k) => {
      if (!urls.has(new URL(urlFor({ key: k })).href)) { delete offline[k]; changed = true; }
    });
    for (const r of reqs) {
      if (r.url.indexOf(CDN_URL) !== 0) continue;
      let key;
      try { key = r.url.slice(CDN_URL.length).split('/').map(decodeURIComponent).join('/'); } catch (e) { continue; }
      if (offline[key]) continue;
      const res = await cache.match(r);
      offline[key] = { size: Number(res && res.headers.get('content-length')) || 0, t: Date.now(), etag: '' };
      changed = true;
    }
    if (changed) { saveOffline(); onDlChange(); }
  } catch (e) { /* cache unavailable (e.g. private browsing) */ }
}

// Ask before queueing a batch: show the size and whether it fits.
async function confirmDownload(list, label) {
  const todo = list.filter((it) => it && !offline[it.key] && !dl.has(it.key));
  if (!todo.length) { toast(list.length ? 'Already downloaded' : 'Nothing to download'); return; }
  const need = todo.reduce((n, it) => n + (it.size || 0), 0);
  const est = await storageEstimate();
  const free = est && est.quota ? est.quota - est.usage : null;
  const tooBig = free != null && need > free * 0.9;
  openSheet(`Download ${plural(todo.length, 'video')}?`,
    h('p', { class: 'sheet-sub' }, `${label} · ${fmtSize(need)}`),
    free != null ? h('p', { class: 'sheet-sub' }, `Free browser storage: about ${fmtSize(free)}`) : null,
    tooBig ? h('p', { class: 'sheet-sub warn' }, 'Not enough space for all of these. Remove some downloads first, or download fewer videos.') : null,
    h('button', { class: 'primary', type: 'button', disabled: tooBig, onclick: () => { closeSheet(); queueDownloads(todo); toast('Downloading for offline…'); } }, '⤓  Download'),
    h('button', { class: 'ghost', type: 'button', onclick: closeSheet }, 'Cancel'));
}

function onDlChange() {
  const n = dl.size;
  els.offlineTab.textContent = n ? `Offline · ${n}↓` : 'Offline';
  markPlaying();
  if (view === 'offline') renderOffline();
  else if (view === 'playlists') renderPlaylists();
}

let progressStamp = 0;
function onDlProgress() {
  const now = Date.now();
  if (now - progressStamp < 200) return;
  progressStamp = now;
  if (view !== 'offline') return;
  els.offline.querySelectorAll('[data-dl]').forEach((row) => {
    const st = dl.get(row.dataset.dl);
    if (!st) return;
    row.querySelector('.dl-text').textContent = progressText(st);
    const bar = row.querySelector('progress');
    if (bar) bar.value = pct(st);
  });
}

function progressText(st) {
  if (st.status === 'queued') return 'Waiting…';
  if (st.status === 'error') return 'Failed: ' + st.error;
  return `${pct(st)}% · ${fmtSize(st.loaded)} of ${fmtSize(st.total)}`;
}

function renderOffline() {
  const root = clear(els.offline);
  if (!offlineSupported) {
    root.append(h('p', { class: 'empty' }, 'Offline downloads aren’t available here (this browser, or private browsing, doesn’t allow storing files).'));
    return;
  }
  const keys = Object.keys(offline);

  // Storage summary
  const estLine = h('p', { class: 'sheet-sub' }, 'Checking browser storage…');
  const persistLine = h('p', { class: 'sheet-sub' });
  root.append(h('div', { class: 'storage' },
    h('h2', {}, 'Offline videos'),
    h('p', {}, `${plural(keys.length, 'video')} · ${fmtSize(offlineBytes())} on this device`),
    estLine, persistLine));
  storageEstimate().then((est) => {
    estLine.textContent = est && est.quota
      ? `Browser storage: ${fmtSize(est.usage)} used of about ${fmtSize(est.quota)} (includes everything this site stores)`
      : 'Browser storage details aren’t available here.';
  });
  if (navigator.storage && navigator.storage.persisted) {
    navigator.storage.persisted().then((yes) => {
      persistLine.textContent = yes ? 'Protected: the browser won’t clear your downloads automatically.' : 'Not protected: the browser may clear downloads if the device runs low on space. ';
      if (!yes && navigator.storage.persist) {
        persistLine.append(h('button', { type: 'button', onclick: () => navigator.storage.persist().then((ok) => { toast(ok ? 'Downloads protected' : 'The browser declined'); renderOffline(); }) }, 'Protect'));
      }
    });
  }

  // In progress / queued / failed
  if (dl.size) {
    root.append(h('div', { class: 'section-head' }, h('strong', {}, `Downloading (${dl.size})`),
      h('button', { type: 'button', onclick: () => Array.from(dl.keys()).forEach(cancelDownload) }, 'Cancel all')));
    root.append(h('p', { class: 'sheet-sub' }, 'Keep this app open while downloading; phones pause downloads in the background.'));
    dl.forEach((st, key) => root.append(h('div', { class: 'dl-row' + (st.status === 'error' ? ' failed' : ''), 'data-dl': key },
      h('div', { class: 'dl-info' },
        h('span', { class: 'v-name' }, titleOf(key)),
        h('span', { class: 'v-meta dl-text' }, progressText(st)),
        st.status === 'running' ? h('progress', { max: '100', value: String(pct(st)) }) : null),
      st.status === 'error' ? h('button', { type: 'button', onclick: () => retryDownload(key) }, 'Retry') : null,
      h('button', { class: 'icon', type: 'button', 'aria-label': 'Cancel download', onclick: () => cancelDownload(key) }, '✕'))));
  }

  // Downloaded
  const sorters = {
    new: (a, b) => offline[b.key].t - offline[a.key].t,
    size: (a, b) => offline[b.key].size - offline[a.key].size,
    name: (a, b) => collator.compare(a.key, b.key),
  };
  const list = keys.map(itemFor).filter(Boolean).sort(sorters[offlineSort]);
  const sortSel = h('select', { 'aria-label': 'Sort downloads', onchange: (e) => { offlineSort = e.target.value; renderOffline(); } },
    h('option', { value: 'new' }, 'Newest first'), h('option', { value: 'size' }, 'Largest first'), h('option', { value: 'name' }, 'Name'));
  sortSel.value = offlineSort;
  root.append(h('div', { class: 'section-head' }, h('strong', {}, `Downloaded (${list.length})`), keys.length ? sortSel : null));
  if (list.length) {
    root.append(h('div', { class: 'pl-actions' },
      h('button', { class: 'primary', type: 'button', onclick: () => startQueue(list, 0, false) }, '▶  Play all'),
      h('button', { type: 'button', onclick: () => startQueue(list, Math.floor(Math.random() * list.length), true) }, '🔀  Shuffle'),
      h('button', { type: 'button', onclick: () => askConfirm('Remove all downloads?', `${plural(list.length, 'video')} (${fmtSize(offlineBytes())}) will be removed from this device. You can download them again later.`, 'Remove all', () => removeDownloads(keys)) }, '🗑  Remove all')));
  } else {
    root.append(h('p', { class: 'empty' }, 'Nothing downloaded yet. Tap a video and choose “Download for offline”, or open a playlist and tap “Download all”.'));
  }
  list.forEach((it) => root.append(h('div', { class: 'pl-item no-badge', 'data-key': it.key },
    h('button', { class: 'pl-main', type: 'button', onclick: () => startQueue(list, list.indexOf(it), q.shuffle) },
      h('span', { class: 'v-name' }, titleOf(it.key)),
      h('span', { class: 'v-meta' }, [folderOf(it.key), fmtSize(offline[it.key].size), 'saved ' + fmtDate(new Date(offline[it.key].t))].filter(Boolean).join(' · '))),
    h('button', { class: 'icon', type: 'button', 'aria-label': 'Remove download', onclick: () => removeDownloads([it.key]) }, '🗑'))));
  markPlaying();
}

// ---------- queue (what the player plays through, like YouTube's "Up next") ----------

const q = { list: [], base: [], i: -1, shuffle: false, loop: 'off' }; // list = play order, base = original order
const LOOPS = ['off', 'all', 'one'];

function shuffled(a) {
  const r = a.slice();
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

function startQueue(list, start, shuffle) {
  list = list.filter(Boolean);
  if (!list.length) return;
  unlockAudio();
  start = Math.min(Math.max(start, 0), list.length - 1);
  q.base = list.slice();
  q.shuffle = !!shuffle;
  if (q.shuffle) {
    const rest = list.slice();
    const first = rest.splice(start, 1)[0];
    q.list = [first].concat(shuffled(rest));
    q.i = 0;
  } else {
    q.list = list.slice();
    q.i = start;
  }
  playAt(q.i);
}

function addToQueue(it) {
  if (!current || !q.list.length) { startQueue([it], 0, false); return; }
  q.list.push(it);
  q.base.push(it);
  syncUI();
  toast('Added to queue');
}

function removeFromQueue(i) {
  const it = q.list[i];
  q.list.splice(i, 1);
  if (i < q.i) q.i--;
  const b = q.base.indexOf(it);
  if (b >= 0) q.base.splice(b, 1);
  syncUI();
}

function playAt(i) {
  q.i = i;
  startPlayback(q.list[i]);
}

function next(auto) {
  if (!current) return;
  if (q.i + 1 < q.list.length) playAt(q.i + 1);
  else if (q.loop === 'all' && q.list.length) playAt(0);
  else if (auto) { userPlaying = false; syncUI(); }
}

function prev() {
  const m = active();
  if (m.currentTime > 3) m.currentTime = 0;
  else if (q.i > 0) playAt(q.i - 1);
  else if (q.loop === 'all' && q.list.length > 1) playAt(q.list.length - 1);
  else m.currentTime = 0;
}

function toggleShuffle() {
  if (!current) return;
  q.shuffle = !q.shuffle;
  if (q.shuffle) {
    const rest = q.base.slice();
    rest.splice(Math.max(rest.indexOf(current), 0), 1);
    q.list = [current].concat(shuffled(rest));
    q.i = 0;
  } else {
    q.list = q.base.slice();
    q.i = Math.max(q.list.indexOf(current), 0);
  }
  syncUI();
}

function cycleLoop() {
  q.loop = LOOPS[(LOOPS.indexOf(q.loop) + 1) % LOOPS.length];
  syncUI();
}

// ---------- playback ----------

const landscape = window.matchMedia('(min-aspect-ratio: 1/1)');
const touchDevice = window.matchMedia('(pointer: coarse)');
let current = null;        // item being played
let mode = 'video';        // 'video' | 'audio'
let userPlaying = false;   // user intent, ignoring pauses the browser forces when the page is hidden
let autoSwitched = false;  // we moved to audio because the page was hidden
let errorStreak = 0;
let queueDlgList = null;   // list element of the full-queue dialog while it is open
let audioUnlocked = false;

const urlFor = (it) => CDN_URL + it.key.split('/').map(encodeURIComponent).join('/');
const active = () => (mode === 'audio' ? els.audio : els.video);

// Where to play from: the downloaded copy if there is one, otherwise the CDN. Returns a string when it
// can answer synchronously (keeps play() inside the user's tap), or a Promise while reading the local file.
function resolveSrc(it) {
  if (blobUrls.has(it.key)) return blobUrls.get(it.key);
  if (offlineSupported && offline[it.key]) {
    return caches.open(OFFLINE_CACHE)
      .then((cache) => cache.match(urlFor(it)))
      .then((res) => (res ? res.blob() : null))
      .then((blob) => {
        if (!blob) { forgetDownload(it.key); return urlFor(it); } // evicted by the browser: fall back to streaming
        const u = URL.createObjectURL(blob);
        blobUrls.set(it.key, u);
        return u;
      })
      .catch(() => urlFor(it));
  }
  return urlFor(it);
}
function releaseBlobUrls(keepKey) {
  blobUrls.forEach((u, k) => { if (k !== keepKey) { URL.revokeObjectURL(u); blobUrls.delete(k); } });
}

// `then` runs once the source is set; a newer load()/unload() on the same element cancels a pending one.
function load(media, it, then) {
  media._key = it.key;
  const seq = media._seq = (media._seq || 0) + 1;
  const apply = (src) => {
    if (media._seq !== seq) return;
    media.src = src;
    if (then) then();
  };
  const src = resolveSrc(it);
  if (typeof src === 'string') apply(src); else src.then(apply);
}
function unload(media) { media._seq = (media._seq || 0) + 1; media.pause(); media.removeAttribute('src'); media._key = null; media.load(); }

function unlockAudio() {
  if (audioUnlocked || els.audio.getAttribute('src')) return;
  audioUnlocked = true;
  els.audio.src = SILENT_WAV;
  const p = els.audio.play();
  const done = () => { if (els.audio.getAttribute('src') === SILENT_WAV) unload(els.audio); };
  if (p && p.then) p.then(done, done); else done();
}

function startPlayback(it) {
  if (!it) return;
  current = it;
  const other = mode === 'audio' ? els.video : els.audio;
  if (other.getAttribute('src') !== SILENT_WAV) unload(other); // leave the iOS unlock clip to finish itself
  const m = active();
  releaseBlobUrls(it.key);
  userPlaying = true;
  els.error.hidden = true;
  els.player.hidden = false;
  document.body.classList.add('has-player');
  load(m, it, () => {
    const p = m.play();
    if (p && p.catch) p.catch(() => { /* blocked: the native play button is still there */ });
  });
  syncUI();
}

function setMode(m) {
  mode = m;
  els.player.classList.toggle('audio-mode', m === 'audio');
  els.audioNote.hidden = m !== 'audio';
  els.bg.setAttribute('aria-pressed', String(m === 'audio'));
  els.pip.disabled = m === 'audio';
}

// Mobile browsers pause <video> once the page is hidden but keep <audio> going. The same mp4 plays
// fine in an <audio> element, so hand playback over at the same position (and back again).
function handoff(to) {
  if (!current || mode === to) return;
  const from = active();
  const target = to === 'audio' ? els.audio : els.video;
  const t = from.currentTime;
  const resume = userPlaying;
  from.pause();
  setMode(to);
  const go = () => {
    try { if (t) target.currentTime = t; } catch (e) { /* not seekable yet */ }
    if (resume) { const p = target.play(); if (p && p.catch) p.catch(() => {}); }
  };
  if (target._key !== current.key) load(target, current, () => target.addEventListener('loadedmetadata', go, { once: true }));
  else go();
  if (to === 'video') unload(els.audio);
}

function inPip() {
  return !!document.pictureInPictureElement || els.video.webkitPresentationMode === 'picture-in-picture';
}

[els.video, els.audio].forEach((m) => {
  m.addEventListener('play', () => { if (m === active()) userPlaying = true; });
  m.addEventListener('pause', () => {
    if (m !== active() || m.ended) return;
    // Ignore the pause the browser forces on <video> when the page goes to the background.
    if (m === els.video && document.hidden) return;
    userPlaying = false;
  });
  m.addEventListener('playing', () => { errorStreak = 0; els.error.hidden = true; });
  m.addEventListener('ended', () => {
    if (m !== active()) return;
    if (q.loop === 'one') { m.currentTime = 0; const p = m.play(); if (p && p.catch) p.catch(() => {}); } else next(true);
  });
  m.addEventListener('error', () => {
    if (m !== active() || !m.getAttribute('src') || !current) return;
    errorStreak++;
    clear(els.error).append('Couldn’t play this file in this browser. ', h('a', { href: urlFor(current), target: '_blank', rel: 'noopener' }, 'Open directly'));
    els.error.hidden = false;
    // In a playlist, move on to the next one instead of stalling (but never loop forever on all-bad lists).
    if (errorStreak < q.list.length && (q.i + 1 < q.list.length || q.loop === 'all')) {
      setTimeout(() => { if (current && m === active() && m.error) next(true); }, 1200);
    }
  });
});

document.addEventListener('visibilitychange', () => {
  if (!current) return;
  if (document.hidden) {
    // Desktop browsers keep video playing in background tabs; only phones/tablets need the handoff.
    if (touchDevice.matches && mode === 'video' && userPlaying && !inPip()) { autoSwitched = true; handoff('audio'); }
  } else if (autoSwitched) {
    autoSwitched = false;
    handoff('video');
  }
});

// ---------- player UI ----------

// Full queue in a dialog: the player is too cramped to list everything (e.g. phone in landscape).
function openQueue() {
  if (!current) return;
  openSheet('Queue');                       // (closes any other sheet first, which resets queueDlgList)
  queueDlgList = h('ol', { class: 'qdlg' });
  const sheet = sheetEl.firstChild;
  sheet.classList.add('queue-sheet');
  sheet.append(queueDlgList, h('button', { class: 'primary', type: 'button', onclick: closeSheet }, 'Close'));
  renderQueueDialog();
  const row = queueDlgList.querySelector('.playing');
  if (row && row.scrollIntoView) row.scrollIntoView({ block: 'center' });
}

function renderQueueDialog() {
  if (!queueDlgList || !queueDlgList.isConnected) return;
  sheetEl.querySelector('h2').textContent = `Queue · ${plural(q.list.length, 'video')}`;
  clear(queueDlgList).append(...q.list.map((it, i) => h('li', { class: 'qrow' + (i === q.i ? ' playing' : '') },
    h('button', { class: 'q-main', type: 'button', onclick: () => playAt(i) },
      h('span', { class: 'v-name' }, `${i + 1}. ${titleOf(it.key)}`),
      h('span', { class: 'v-meta' }, folderOf(it.key))),
    i === q.i ? null : h('button', { class: 'icon', type: 'button', 'aria-label': 'Remove from queue', onclick: () => removeFromQueue(i) }, '✕'))));
}

// The always-visible preview: last played, current, next.
function renderQueuePreview() {
  const len = q.list.length;
  const nextIdx = q.i + 1 < len ? q.i + 1 : (q.loop === 'all' && len > 1 ? 0 : -1);
  const rows = [[q.i - 1, 'Prev', 'prev'], [q.i, 'Now', 'cur'], [nextIdx, 'Next', 'next']].filter((r) => r[0] >= 0 && r[0] < len);
  els.queueTitle.textContent = `Queue · ${q.i + 1} of ${len}`;
  clear(els.queueList).append(...rows.map(([i, tag, cls]) => h('li', { class: 'qrow ' + cls },
    h('button', { class: 'q-main qprev', type: 'button', onclick: () => (i === q.i ? openQueue() : playAt(i)) },
      h('span', { class: 'q-tag' }, tag),
      h('span', { class: 'v-name' }, titleOf(q.list[i].key))))));
}

function markPlaying() {
  document.querySelectorAll('[data-key]').forEach((n) => {
    const k = n.dataset.key;
    n.classList.toggle('playing', !!current && k === current.key);
    n.classList.toggle('offline', !!offline[k]);
    n.classList.toggle('downloading', dl.has(k));
  });
}

function syncUI() {
  if (!current) return;
  els.name.textContent = titleOf(current.key);
  els.meta.textContent = [folderOf(current.key), fmtDate(current.date)].filter(Boolean).join(' · ');
  els.shuffle.setAttribute('aria-pressed', String(q.shuffle));
  els.loop.setAttribute('aria-pressed', String(q.loop !== 'off'));
  els.loop.textContent = q.loop === 'one' ? '🔂' : '🔁';
  els.loop.setAttribute('aria-label', 'Repeat: ' + q.loop);
  els.loop.title = 'Repeat: ' + q.loop;
  els.next.disabled = !(q.i + 1 < q.list.length || q.loop === 'all');
  els.queueBtn.textContent = '☰ ' + q.list.length;
  renderQueuePreview();
  renderQueueDialog();

  markPlaying();
  updateMediaSession();
}

function closePlayer() {
  unload(els.video);
  unload(els.audio);
  current = null; userPlaying = false; autoSwitched = false;
  q.list = []; q.base = []; q.i = -1;
  setMode('video');
  if (queueDlgList) closeSheet();
  releaseBlobUrls();
  els.player.hidden = true;
  document.body.classList.remove('has-player');
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  markPlaying();
}

function togglePip() {
  const v = els.video;
  if (document.pictureInPictureEnabled) {
    if (document.pictureInPictureElement) document.exitPictureInPicture();
    else v.requestPictureInPicture().catch(() => toast('Picture-in-picture isn’t available'));
  } else if (v.webkitSetPresentationMode) { // iOS Safari
    v.webkitSetPresentationMode(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  }
}
if (document.pictureInPictureEnabled || typeof els.video.webkitSetPresentationMode === 'function') els.pip.hidden = false;

els.prev.addEventListener('click', prev);
els.next.addEventListener('click', () => next(false));
els.shuffle.addEventListener('click', toggleShuffle);
els.loop.addEventListener('click', cycleLoop);
els.bg.addEventListener('click', () => { autoSwitched = false; handoff(mode === 'audio' ? 'video' : 'audio'); });
els.pip.addEventListener('click', togglePip);
els.queueBtn.addEventListener('click', openQueue);
els.queueHead.addEventListener('click', openQueue);
els.close.addEventListener('click', closePlayer);

// Keep the page clear of a bottom-docked player (portrait). In landscape the CSS adds right padding instead.
function updatePlayerHeight() {
  const hgt = els.player.hidden || landscape.matches ? 0 : els.player.offsetHeight;
  document.documentElement.style.setProperty('--player-h', hgt + 'px');
}
if (window.ResizeObserver) new ResizeObserver(updatePlayerHeight).observe(els.player);
(landscape.addEventListener ? landscape.addEventListener.bind(landscape, 'change') : landscape.addListener.bind(landscape))(updatePlayerHeight);

// Lock-screen / headset / keyboard media keys
if ('mediaSession' in navigator) {
  const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch (e) { /* unsupported action */ } };
  set('play', () => { userPlaying = true; const p = active().play(); if (p && p.catch) p.catch(() => {}); });
  set('pause', () => { userPlaying = false; active().pause(); });
  set('previoustrack', prev);
  set('nexttrack', () => next(false));
  set('seekbackward', (d) => { active().currentTime = Math.max(0, active().currentTime - ((d && d.seekOffset) || 10)); });
  set('seekforward', (d) => { active().currentTime += (d && d.seekOffset) || 10; });
  set('seekto', (d) => { if (d && d.seekTime != null) active().currentTime = d.seekTime; });
}
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !current || typeof MediaMetadata === 'undefined') return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: titleOf(current.key),
    artist: 'Brooklyn FitBoxing',
    album: folderOf(current.key) || fmtDate(current.date),
    artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
}

// ---------- boot ----------

let searchTimer;
els.search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(render, 200); });
els.refresh.addEventListener('click', () => refresh(true));

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
refresh(false);
reconcileOffline();
