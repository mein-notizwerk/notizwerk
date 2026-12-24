'use strict';
/* Notizwerk – freies Notizbuch im Browser. Alles bleibt lokal (IndexedDB). */

// ---------- Helfer ----------
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const h = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const exec = (c, v = null) => document.execCommand(c, false, v);
const fmtDate = t => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const COLORS = ['#3b5bdb', '#0c8599', '#2b9a66', '#e8890c', '#e5484d', '#c2298a', '#8e4ec6', '#6b7280'];
const INK = ['auto', '#e5484d', '#3b5bdb', '#2b9a66', '#f5a524', '#8e4ec6'];
const TEXTCOLORS = ['#e5484d', '#e8890c', '#2b9a66', '#0c8599', '#3b5bdb', '#8e4ec6', '#c2298a', '#6b7280'];
const HILITES = ['rgba(255,212,0,.45)', 'rgba(90,220,130,.4)', 'rgba(110,180,255,.45)', 'rgba(255,140,170,.45)', 'rgba(200,150,255,.45)'];
const TAGS = { wichtig: '★ Wichtig', frage: '? Frage', merke: '✎ Merke', pruefung: '◎ Prüfungsrelevant' };
const parser = new DOMParser();

const canvas = $('#canvas'), ink = $('#ink'), titleEl = $('#title'), overlay = $('#overlay'), scroller = $('#scroller'), zoombox = $('#zoombox');
let state, mode = 'text', study = false, Z = 1; // Z = Zoomfaktor der Seite
const unlocked = new Set(), isLocked = sec => !!sec.lock && !unlocked.has(sec.id);

// ---------- Speicher ----------
const DB = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('notizwerk', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(this.db = r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) {
    try {
      const db = await this.open();
      return await new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
    } catch { const s = localStorage.getItem('notizwerk:' + k); return s ? JSON.parse(s) : undefined; }
  },
  async set(k, v) {
    try {
      const db = await this.open();
      return await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    } catch { localStorage.setItem('notizwerk:' + k, JSON.stringify(v)); }
  }
};
let saveT = null;
function save() { Hist.mark(); if (typeof Share !== 'undefined') Share.local(); $('#saveState').textContent = 'Speichert …'; clearTimeout(saveT); saveT = setTimeout(flush, 400); }
async function flush() {
  clearTimeout(saveT); saveT = null;
  try { await DB.set('state', state); $('#saveState').textContent = 'Gespeichert'; if (typeof Sync !== 'undefined') Sync.changed(); }
  catch (e) { console.error(e); $('#saveState').textContent = 'Speichern fehlgeschlagen!'; }
}

// ---------- Datenmodell ----------
function mkPage(title = '', extra = {}) { const t = Date.now(); return { id: uid(), title, lvl: 0, paper: 'blank', created: t, updated: t, blocks: [], strokes: [], covers: [], ...extra }; }
function mkSection(name, color) { return { id: uid(), name, color: color || COLORS[0], pages: [mkPage('')] }; }
function mkNotebook(name, color) { return { id: uid(), name, color: color || COLORS[0], sections: [mkSection('Allgemein', color)] }; }
function seed() {
  const nb = mkNotebook('Mein Notizbuch', COLORS[0]);
  const sec = nb.sections[0]; sec.name = 'Start';
  const p = sec.pages[0]; p.title = 'Willkommen bei Notizwerk';
  p.blocks = [
    { id: uid(), x: 48, y: 30, w: 520, html:
      '<h2>So funktioniert es</h2>' +
      '<div>Klicke <b>irgendwo</b> auf die Seite und schreibe los. Jeder Textkasten lässt sich am grauen Balken oben verschieben und am rechten Rand breiter ziehen.</div><div><br></div>' +
      '<ul><li>Links: <b>Notizbuch → Abschnitte → Seiten</b> (⋯ für Umbenennen, Verschieben, Löschen)</li>' +
      '<li><b>Stift</b>, <b>Marker</b> und <b>Radierer</b> zum Zeichnen über allem</li>' +
      '<li>Bilder einfach hineinziehen oder einfügen</li>' +
      '<li><b>⌘K / Strg+K</b> durchsucht alle Notizen sofort</li>' +
      '<li>Tippe <b>[[Seitentitel]]</b>, um Seiten zu verknüpfen</li></ul>' +
      '<h3>Schneller tippen</h3>' +
      '<div><b>#</b>, <b>##</b>, <b>###</b> + Leertaste → Überschrift · <b>-</b> → Liste · <b>1.</b> → Nummerierung · <b>[]</b> → Aufgabe · <b>&gt;</b> → Zitat</div>' },
    { id: uid(), x: 620, y: 30, w: 380, html:
      '<h2>Lernmodus</h2>' +
      '<div>Markiere Text und klicke <b>Lücke</b>. Mit <b>Abfragen</b> werden alle Lücken verdeckt – ein Klick deckt sie auf.</div><div><br></div>' +
      '<div data-tag="merke">Die ATP-Synthase sitzt in der <span class="cloze">inneren Mitochondrienmembran</span>.</div><div><br></div>' +
      '<ul class="todo"><li class="done">Notizwerk öffnen</li><li>Erste eigene Seite anlegen</li><li>Lernmodus ausprobieren</li></ul>' }
  ];
  return { v: 1, notebooks: [nb], trash: [], ui: { nb: nb.id, sec: sec.id, page: p.id, theme: 'auto', pen: { color: 'auto', width: 2.5 } } };
}
function normalise(s) {
  if (!s || !Array.isArray(s.notebooks)) return seed();
  s.trash = Array.isArray(s.trash) ? s.trash : [];
  s.ui = Object.assign({ theme: 'auto', pen: { color: 'auto', width: 2.5 } }, s.ui || {});
  if (!s.notebooks.length) s.notebooks.push(mkNotebook('Mein Notizbuch'));
  for (const nb of s.notebooks) {
    nb.id = nb.id || uid(); nb.name = nb.name || 'Notizbuch'; nb.color = nb.color || COLORS[0];
    if (!Array.isArray(nb.sections) || !nb.sections.length) nb.sections = [mkSection('Allgemein', nb.color)];
    for (const sec of nb.sections) {
      sec.id = sec.id || uid(); sec.name = sec.name || 'Abschnitt'; sec.color = sec.color || COLORS[0];
      if (!Array.isArray(sec.pages) || !sec.pages.length) sec.pages = [mkPage('')];
      sec.pages = sec.pages.map(p => Object.assign(mkPage(''), p, { blocks: Array.isArray(p.blocks) ? p.blocks : [], strokes: Array.isArray(p.strokes) ? p.strokes : [], covers: Array.isArray(p.covers) ? p.covers : [] }));
    }
  }
  return s;
}
const nbOf = () => state.notebooks.find(n => n.id === state.ui.nb) || state.notebooks[0];
const secOf = () => { const n = nbOf(); return n.sections.find(s => s.id === state.ui.sec) || n.sections.find(s => s.id === n.last) || n.sections[0]; };
const pageOf = () => { const s = secOf(); return s.pages.find(p => p.id === state.ui.page) || s.pages.find(p => p.id === s.last) || s.pages[0]; };
function* allPages() { for (const nb of state.notebooks) for (const sec of nb.sections) for (const page of sec.pages) yield { nb, sec, page }; }
const findPage = id => { for (const x of allPages()) if (x.page.id === id) return x; return null; };
function go(pageId) {
  const x = findPage(pageId); if (!x) return;
  state.ui.nb = x.nb.id; state.ui.sec = x.sec.id; state.ui.page = pageId; x.sec.last = pageId; x.nb.last = x.sec.id;
  render(); save();
}
function addPage(title = '', sec = secOf(), afterId = null, lvl = 0) {
  const p = mkPage(title, { lvl });
  const i = afterId ? sec.pages.findIndex(q => q.id === afterId) : -1;
  if (i >= 0) sec.pages.splice(i + 1, 0, p); else sec.pages.push(p);
  return p;
}
let navT = null;
function touch(p) { p.updated = Date.now(); renderMeta(); save(); clearTimeout(navT); navT = setTimeout(renderNav, 500); }

// ---------- HTML säubern ----------
const OK_TAGS = new Set('DIV P BR SPAN B STRONG I EM U S STRIKE H1 H2 H3 UL OL LI BLOCKQUOTE PRE CODE A IMG TABLE TBODY THEAD TR TD TH HR SUB SUP'.split(' '));
const DROP_TAGS = /^(SCRIPT|STYLE|IFRAME|OBJECT|EMBED|META|LINK|TITLE|HEAD|SVG|MATH|FORM|INPUT|BUTTON|TEXTAREA|SELECT|NOSCRIPT|TEMPLATE|VIDEO|AUDIO)$/;
const OK_CLASS = new Set(['cloze', 'todo', 'done', 'plink', 'math', 'att']);
const cleanStyle = s => s.split(';').map(x => x.trim()).filter(x => /^(color|background-color|font-weight|font-style|text-decoration(-line)?|text-align)\s*:/i.test(x) && !/url|expression|javascript/i.test(x)).join(';');
function sanitize(html, pasted = false) {
  const doc = parser.parseFromString('<body>' + html, 'text/html');
  const walk = n => {
    for (const c of [...n.childNodes]) {
      if (c.nodeType === 3) continue;
      if (c.nodeType !== 1) { c.remove(); continue; }
      const tag = c.tagName.toUpperCase();
      if (DROP_TAGS.test(tag)) { c.remove(); continue; }
      walk(c);
      if (!OK_TAGS.has(tag)) { c.replaceWith(...c.childNodes); continue; }
      for (const a of [...c.attributes]) {
        const n2 = a.name.toLowerCase(), v = a.value;
        let keep = false;
        if (n2 === 'href') keep = /^(https?:|mailto:)/i.test(v.trim());
        else if (n2 === 'src') keep = /^(data:image\/(png|jpe?g|gif|webp);base64,|https?:)/i.test(v.trim());
        else if (n2 === 'colspan' || n2 === 'rowspan') keep = /^\d+$/.test(v);
        else if (n2 === 'alt') keep = v.length <= 6000;
        else if (pasted) keep = false;
        else if (n2 === 'class') { const k = v.split(/\s+/).filter(x => OK_CLASS.has(x)).join(' '); if (k) { c.setAttribute('class', k); keep = true; } }
        else if (n2 === 'data-page') keep = /^[a-z0-9]+$/i.test(v);
        else if (n2 === 'data-tag') keep = v in TAGS;
        else if (n2 === 'data-tex') keep = v.length <= 2000;
        else if (n2 === 'data-att') keep = /^[a-z0-9]+$/i.test(v);
        else if (n2 === 'data-pg') keep = /^\d{1,4}$/.test(v);
        else if (n2 === 'data-ar') keep = /^\d+(\.\d+)?$/.test(v);
        else if (n2 === 'contenteditable') keep = v === 'false';
        else if (n2 === 'style') { const k = cleanStyle(v); if (k) { c.setAttribute('style', k); keep = true; } }
        if (!keep) c.removeAttribute(a.name);
      }
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}
const htmlEmpty = html => !/<(img|table|hr)\b/i.test(html) && !html.replace(/<[^>]+>/g, '').replace(/&nbsp;|\s/g, '');
const textCache = new WeakMap();
function pageText(p) {
  const c = textCache.get(p); if (c && c.u === p.updated) return c.t;
  const t = p.blocks.map(b => { const d = parser.parseFromString(b.html.replace(/<(div|br|li|p|h\d|td|tr|blockquote|pre)\b/gi, ' <$1'), 'text/html').body; return d.textContent + (b.html.includes(' alt=') ? ' ' + $$('img[alt]', d).map(i => i.alt).join(' ') : ''); }).join(' ').replace(/\s+/g, ' ').trim();
  textCache.set(p, { u: p.updated, t }); return t;
}

// ---------- Overlay, Menü, Toast ----------
let overlayClose = null;
function openOverlay(node, onClose) { closeOverlay(); overlay.append(node); overlay.classList.add('open'); overlayClose = onClose || null; }
function closeOverlay() {
  if (!overlay.classList.contains('open')) return;
  overlay.classList.remove('open'); overlay.innerHTML = '';
  const f = overlayClose; overlayClose = null; f && f();
}
overlay.addEventListener('mousedown', e => { if (e.target === overlay) closeOverlay(); });
function ask(label, value = '', okLabel = 'OK', type = 'text') {
  return new Promise(res => {
    let done = false; const fin = v => { if (done) return; done = true; res(v); closeOverlay(); };
    const f = h(`<form class="modal"><h3>${esc(label)}</h3><input><div class="row"><button type="button" class="ghost">Abbrechen</button><button class="primary">${esc(okLabel)}</button></div></form>`);
    const inp = $('input', f); inp.type = type; inp.value = value;
    f.onsubmit = e => { e.preventDefault(); fin(inp.value.trim()); };
    $('.ghost', f).onclick = () => fin(null);
    openOverlay(f, () => fin(null)); inp.focus(); inp.select();
  });
}
function confirmBox(title, text, okLabel = 'Löschen') {
  return new Promise(res => {
    let done = false; const fin = v => { if (done) return; done = true; res(v); closeOverlay(); };
    const f = h(`<div class="modal"><h3>${esc(title)}</h3><p>${esc(text)}</p><div class="row"><button class="ghost">Abbrechen</button><button class="primary danger">${esc(okLabel)}</button></div></div>`);
    $('.ghost', f).onclick = () => fin(false); $('.primary', f).onclick = () => fin(true);
    openOverlay(f, () => fin(false)); $('.primary', f).focus();
  });
}
let menuEl = null;
function closeMenu() { menuEl?.remove(); menuEl = null; }
function menu(anchor, items) {
  closeMenu();
  const m = menuEl = document.createElement('div'); m.className = 'menu';
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(document.createElement('hr')); continue; }
    if (it.head) { m.append(h(`<div class="head">${esc(it.head)}</div>`)); continue; }
    if (it.swatches) {
      const row = h('<div class="swatches"></div>');
      for (const c of it.swatches) { const b = document.createElement('button'); b.style.background = c === 'auto' ? 'var(--fg)' : c; if (it.sel && c.toLowerCase() === String(it.sel).toLowerCase()) b.className = 'on'; b.onclick = () => { closeMenu(); it.fn(c); }; row.append(b); }
      m.append(row); continue;
    }
    const b = document.createElement('button'); b.className = 'mi' + (it.danger ? ' danger' : '') + (it.checked ? ' checked' : ''); b.textContent = it.label;
    b.onclick = () => { closeMenu(); it.fn(); }; m.append(b);
  }
  m.onmousedown = e => e.preventDefault();
  m.oncontextmenu = e => e.preventDefault();
  document.body.append(m);
  let x, y;
  if (anchor instanceof Element) { const r = anchor.getBoundingClientRect(); x = r.left; y = r.bottom + 4; } else ({ x, y } = anchor);
  m.style.left = Math.max(6, Math.min(x, innerWidth - m.offsetWidth - 6)) + 'px';
  m.style.top = Math.max(6, Math.min(y, innerHeight - m.offsetHeight - 6)) + 'px';
}
document.addEventListener('mousedown', e => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);
function toast(msg, actionLabel, fn) {
  const t = h(`<div class="toast"><span>${esc(msg)}</span></div>`);
  if (actionLabel) { const b = document.createElement('button'); b.textContent = actionLabel; b.onclick = () => { t.remove(); fn(); }; t.append(b); }
  $('#toasts').append(t); setTimeout(() => t.remove(), actionLabel ? 7000 : 3000);
}
function download(name, text, type = 'text/plain') {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- Navigation ----------
function ensure() {
  if (!state.notebooks.length) state.notebooks.push(mkNotebook('Mein Notizbuch'));
  const n = nbOf(); if (!n.sections.length) n.sections.push(mkSection('Allgemein', n.color));
  const s = secOf(); if (!s.pages.length) s.pages.push(mkPage(''));
}
const MORE = '<button class="more" title="Optionen: umbenennen, verschieben, löschen">⋯</button>';
function renderNav() {
  ensure();
  const nb = nbOf(), sec = secOf(), page = pageOf();
  $('#nbLabel').textContent = nb.name; $('#nbLabel').parentElement.title = `In allen Notizen suchen (⌘K) · ${nb.name}`;
  $('#nbBtn').innerHTML = `<span class="dot" style="background:${esc(nb.color)}"></span><b>${nb.shared ? '👥 ' : ''}${esc(nb.name)}</b><span>▾</span>`;
  $('#sections').innerHTML = nb.sections.map(s => `<div class="sec lvl${s.lvl | 0}${s.id === sec.id ? ' on' : ''}" draggable="true" data-id="${esc(s.id)}" style="--c:${esc(s.color)}" title="${esc(s.name)}">${s.lock ? (isLocked(s) ? '🔒 ' : '🔓 ') : ''}${esc(s.name)}${MORE}</div>`).join('');
  $('#pages').innerHTML = isLocked(sec) ? '<div class="pglock">🔒 Gesperrt</div>' : sec.pages.map(p => {
    const prev = pageText(p).slice(0, 70);
    return `<div class="pg lvl${p.lvl | 0}${p.id === page.id ? ' on' : ''}" draggable="true" data-id="${esc(p.id)}" style="--c:${esc(sec.color)}"><span class="t${p.title ? '' : ' empty'}">${esc(p.title || 'Unbenannte Seite')}</span><small>${esc(prev) || '&nbsp;'}</small>${MORE}</div>`;
  }).join('');
}
function selectSection(id) {
  const nb = nbOf(), s = nb.sections.find(x => x.id === id); if (!s) return;
  state.ui.sec = id; nb.last = id; state.ui.page = (s.pages.find(p => p.id === s.last) || s.pages[0]).id; render(); save();
}
function selectNotebook(id) {
  const nb = state.notebooks.find(n => n.id === id); if (!nb) return;
  state.ui.nb = id; const s = nb.sections.find(x => x.id === nb.last) || nb.sections[0];
  state.ui.sec = s.id; state.ui.page = (s.pages.find(p => p.id === s.last) || s.pages[0]).id; render(); save();
}
function newPage(afterId = null, lvl = 0) { const p = addPage('', secOf(), afterId, lvl); go(p.id); titleEl.focus(); }
const pageBlank = p => !p.title && !p.strokes.length && p.blocks.every(b => htmlEmpty(b.html));
function trashPage(sec, nb, page) { if (!pageBlank(page)) state.trash.unshift({ page, secId: sec.id, where: `${nb.name} › ${sec.name}`, at: Date.now() }); }
function deletePage(id) {
  const x = findPage(id); if (!x) return;
  const i = x.sec.pages.indexOf(x.page); x.sec.pages.splice(i, 1);
  const blank = pageBlank(x.page); trashPage(x.sec, x.nb, x.page);
  if (!x.sec.pages.length) x.sec.pages.push(mkPage(''));
  if (state.ui.page === id) state.ui.page = x.sec.pages[Math.max(0, i - 1)].id;
  render(); save();
  if (!blank) toast('Seite in den Papierkorb verschoben', 'Rückgängig', () => restoreTrash(x.page.id));
}
function restoreTrash(pageId) {
  const i = state.trash.findIndex(t => t.page.id === pageId); if (i < 0) return;
  const t = state.trash.splice(i, 1)[0];
  let sec = secOf(); for (const nb of state.notebooks) for (const s of nb.sections) if (s.id === t.secId) sec = s;
  sec.pages.push(t.page); go(t.page.id);
}
function duplicatePage(id) {
  const x = findPage(id); if (!x) return;
  const c = JSON.parse(JSON.stringify(x.page)); c.id = uid(); c.title = (c.title || 'Unbenannte Seite') + ' (Kopie)'; c.created = c.updated = Date.now(); c.blocks.forEach(b => b.id = uid());
  x.sec.pages.splice(x.sec.pages.indexOf(x.page) + 1, 0, c); go(c.id);
}
function movePage(id, secId) {
  const x = findPage(id); if (!x || x.sec.id === secId) return;
  let target; for (const nb of state.notebooks) for (const s of nb.sections) if (s.id === secId) target = s;
  if (!target) return;
  const wasCurrent = state.ui.page === id;
  x.sec.pages.splice(x.sec.pages.indexOf(x.page), 1); if (!x.sec.pages.length) x.sec.pages.push(mkPage(''));
  x.page.lvl = 0; target.pages.push(x.page);
  if (wasCurrent) go(id); else { render(); save(); }
  toast(`Verschoben nach „${target.name}“`);
}
async function deleteSection(id) {
  const nb = nbOf(), s = nb.sections.find(x => x.id === id); if (!s) return;
  if (!await confirmBox(`Abschnitt „${s.name}“ löschen?`, 'Die Seiten landen im Papierkorb und lassen sich wiederherstellen.')) return;
  s.pages.forEach(p => trashPage(s, nb, p));
  nb.sections.splice(nb.sections.indexOf(s), 1); if (!nb.sections.length) nb.sections.push(mkSection('Allgemein', nb.color));
  selectSection(nb.sections[0].id);
}
async function deleteNotebook() {
  const nb = nbOf();
  if (nb.shared) return Share.dialog(nb); // gemeinsames Notizbuch: löschen bzw. verlassen dort
  if (!await confirmBox(`Notizbuch „${nb.name}“ löschen?`, 'Alle Seiten landen im Papierkorb und lassen sich wiederherstellen.')) return;
  for (const s of nb.sections) s.pages.forEach(p => trashPage(s, nb, p));
  state.notebooks.splice(state.notebooks.indexOf(nb), 1); if (!state.notebooks.length) state.notebooks.push(mkNotebook('Mein Notizbuch'));
  selectNotebook(state.notebooks[0].id);
}
function moveBy(arr, id, d) {
  const i = arr.findIndex(x => x.id === id), j = i + d; if (i < 0 || j < 0 || j >= arr.length) return;
  arr.splice(j, 0, arr.splice(i, 1)[0]); renderNav(); save();
}
const upDown = (arr, id) => { const i = arr.findIndex(x => x.id === id); return [i > 0 && { label: '↑ Nach oben', fn: () => moveBy(arr, id, -1) }, i < arr.length - 1 && { label: '↓ Nach unten', fn: () => moveBy(arr, id, 1) }]; };
function moveSection(id, nbId) {
  const nb = nbOf(), s = nb.sections.find(x => x.id === id), target = state.notebooks.find(n => n.id === nbId); if (!s || !target || target === nb) return;
  nb.sections.splice(nb.sections.indexOf(s), 1); if (!nb.sections.length) nb.sections.push(mkSection('Allgemein', nb.color));
  target.sections.push(s);
  if (state.ui.sec === id) selectSection(nb.sections[0].id); else { render(); save(); }
  toast(`Abschnitt verschoben nach „${target.name}“`);
}
$('#nbBtn').onclick = e => {
  const nb = nbOf(), anchor = e.currentTarget;
  menu(anchor, [
    { head: 'Notizbuch wechseln' },
    ...state.notebooks.map(n => ({ label: (n.shared ? '👥 ' : '') + n.name, checked: n.id === nb.id, fn: () => selectNotebook(n.id) })),
    { label: '+ Neues Notizbuch', fn: async () => { const name = await ask('Name des Notizbuchs', '', 'Anlegen'); if (!name) return; const n = mkNotebook(name, COLORS[state.notebooks.length % COLORS.length]); state.notebooks.push(n); selectNotebook(n.id); } },
    '-',
    { head: `„${nb.name}“` },
    { label: 'Umbenennen', fn: async () => { const name = await ask('Notizbuch umbenennen', nb.name); if (name) { nb.name = name; renderNav(); save(); } } },
    ...(typeof Share !== 'undefined' ? Share.menuItems(nb) : []),
    ...upDown(state.notebooks, nb.id),
    { swatches: COLORS, fn: c => { nb.color = c; renderNav(); save(); } },
    { label: 'Notizbuch löschen', danger: true, fn: deleteNotebook }
  ]);
};
$('#addSec').onclick = async () => {
  const name = await ask('Name des Abschnitts', '', 'Anlegen'); if (!name) return;
  const nb = nbOf(), s = mkSection(name, COLORS[nb.sections.length % COLORS.length]); nb.sections.push(s); selectSection(s.id); titleEl.focus();
};
$('#addPage').onclick = () => newPage();
async function renameSection(id) { const s = nbOf().sections.find(x => x.id === id); const name = await ask('Abschnitt umbenennen', s.name); if (name) { s.name = name; renderNav(); save(); } }
function secMenu(anchor, id) {
  const nb = nbOf();
  menu(anchor, [
    { label: 'Umbenennen', fn: () => renameSection(id) },
    ...upDown(nb.sections, id),
    ...secExtra(nb.sections.find(x => x.id === id)),
    { label: 'In anderes Notizbuch verschieben …', fn: () => {
      const items = [{ head: 'Ziel-Notizbuch' }, ...state.notebooks.filter(n => n !== nb).map(n => ({ label: n.name, fn: () => moveSection(id, n.id) }))];
      if (items.length === 1) return toast('Es gibt noch kein anderes Notizbuch.');
      menu(anchor, items);
    } },
    { swatches: COLORS, fn: c => { nb.sections.find(x => x.id === id).color = c; renderNav(); save(); } },
    { label: 'Abschnitt löschen', danger: true, fn: () => deleteSection(id) }
  ]);
}
function pageMenu(anchor, id) {
  const x = findPage(id); if (!x) return;
  const setLvl = d => { x.page.lvl = Math.max(0, Math.min(2, (x.page.lvl || 0) + d)); renderNav(); save(); };
  menu(anchor, [
    { label: 'Neue Seite darunter', fn: () => newPage(id, x.page.lvl || 0) },
    { label: 'Neue Unterseite', fn: () => newPage(id, Math.min(2, (x.page.lvl || 0) + 1)) },
    '-',
    ...upDown(x.sec.pages, id),
    { label: 'In anderen Abschnitt verschieben …', fn: () => {
      const items = [{ head: 'Ziel-Abschnitt' }];
      for (const nb of state.notebooks) for (const s of nb.sections) if (s.id !== x.sec.id) items.push({ label: `${nb.name} › ${s.name}`, fn: () => movePage(id, s.id) });
      if (items.length === 1) return toast('Es gibt noch keinen anderen Abschnitt.');
      menu(anchor, items);
    } },
    (x.page.lvl || 0) < 2 && { label: 'Zur Unterseite machen →', fn: () => setLvl(1) },
    (x.page.lvl || 0) > 0 && { label: '← Höher stufen', fn: () => setLvl(-1) },
    { label: 'Duplizieren', fn: () => duplicatePage(id) },
    '-',
    { label: 'Seite löschen', danger: true, fn: () => deletePage(id) }
  ]);
}
$('#sections').addEventListener('click', e => {
  const it = e.target.closest('.sec'), more = e.target.closest('.more'); if (!it) return;
  if (more) secMenu(more, it.dataset.id); else selectSection(it.dataset.id);
});
$('#sections').addEventListener('dblclick', e => { const it = e.target.closest('.sec'); if (it && !e.target.closest('.more')) renameSection(it.dataset.id); });
$('#sections').addEventListener('contextmenu', e => { const it = e.target.closest('.sec'); if (!it) return; e.preventDefault(); secMenu({ x: e.clientX, y: e.clientY }, it.dataset.id); });
$('#pages').addEventListener('click', e => {
  const it = e.target.closest('.pg'), more = e.target.closest('.more'); if (!it) return;
  if (more) return pageMenu(more, it.dataset.id);
  if (it.dataset.id !== state.ui.page) go(it.dataset.id);
  if (innerWidth <= 820) document.body.classList.add('nonav');
});
$('#pages').addEventListener('contextmenu', e => { const it = e.target.closest('.pg'); if (!it) return; e.preventDefault(); pageMenu({ x: e.clientX, y: e.clientY }, it.dataset.id); });
// Sortieren per Drag & Drop
let drag = null;
function dnd(list, type, getArr) {
  const clear = () => $$('.dropA,.dropB,.dropOn').forEach(e => e.classList.remove('dropA', 'dropB', 'dropOn'));
  list.addEventListener('dragstart', e => { const it = e.target.closest('[data-id]'); if (!it) return; drag = { type, id: it.dataset.id }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'notizwerk'); });
  list.addEventListener('dragover', e => {
    const it = e.target.closest('[data-id]'); if (!drag || !it) return;
    if (drag.type === type) { e.preventDefault(); clear(); const r = it.getBoundingClientRect(); it.classList.add(e.clientY < r.top + r.height / 2 ? 'dropB' : 'dropA'); }
    else if (type === 'sec' && drag.type === 'page') { e.preventDefault(); clear(); it.classList.add('dropOn'); }
  });
  list.addEventListener('dragleave', clear);
  list.addEventListener('drop', e => {
    const it = e.target.closest('[data-id]'); if (!drag || !it) return; e.preventDefault();
    const after = it.classList.contains('dropA'); clear();
    if (drag.type !== type) { movePage(drag.id, it.dataset.id); drag = null; return; }
    if (it.dataset.id === drag.id) return;
    const arr = getArr(), item = arr.splice(arr.findIndex(x => x.id === drag.id), 1)[0];
    arr.splice(arr.findIndex(x => x.id === it.dataset.id) + (after ? 1 : 0), 0, item);
    drag = null; renderNav(); save();
  });
  list.addEventListener('dragend', () => { drag = null; clear(); });
}
dnd($('#sections'), 'sec', () => nbOf().sections);
dnd($('#pages'), 'page', () => secOf().pages);

// ---------- Seite ----------
function blockEl(b) {
  const el = h('<div class="block"><div class="bh" title="Ziehen zum Verschieben">⋯<button class="bx" title="Kasten löschen">×</button></div><div class="bb" contenteditable="true" spellcheck="true"></div><div class="br" title="Breite ändern"></div></div>');
  el.dataset.id = b.id; el.style.left = b.x + 'px'; el.style.top = b.y + 'px'; el.style.width = b.w + 'px';
  $('.bb', el).innerHTML = b.html; decorate(el); return el;
}
const blockData = el => pageOf().blocks.find(b => b.id === el.dataset.id);
const isEmpty = bb => !bb.textContent.trim() && !bb.querySelector('img,table,hr');
function render() { renderNav(); renderPage(); }
function renderPage() {
  pageLeaving();
  ensure(); const p = pageOf(); state.ui.page = p.id;
  const locked = isLocked(secOf()); document.body.classList.toggle('locked', locked);
  $$('.block,.cover', canvas).forEach(e => e.remove());
  if (locked) { titleEl.value = ''; document.title = 'Notizwerk'; ink.replaceChildren(); $('#backlinks').innerHTML = ''; pageShown(); return; }
  p.blocks = p.blocks.filter(b => !htmlEmpty(b.html));
  titleEl.value = p.title; document.title = (p.title || 'Unbenannte Seite') + ' – Notizwerk';
  canvas.dataset.paper = p.paper || 'blank';
  for (const b of p.blocks) canvas.append(blockEl(b));
  refreshLinks(); renderInk(); renderCovers(); fitCanvas(); renderMeta(); renderBacklinks();
  canvas.classList.toggle('study', study); scroller.scrollTo(0, 0); pageShown();
}
function renderMeta() {
  const p = pageOf(), t = pageText(p), words = t ? t.split(/\s+/).length : 0;
  const d = new Date(p.created);
  $('#meta').innerHTML = `<span>${d.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</span><span>${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}</span><span class="more">geändert ${fmtDate(p.updated)} · ${words} ${words === 1 ? 'Wort' : 'Wörter'}</span>`;
}
function refreshLinks() {
  for (const a of $$('a.plink', canvas)) { const x = findPage(a.dataset.page); a.classList.toggle('dead', !x); if (x && a.textContent !== (x.page.title || 'Unbenannte Seite')) a.textContent = x.page.title || 'Unbenannte Seite'; }
}
function renderBacklinks() {
  const p = pageOf(), needle = `data-page="${p.id}"`, hits = [];
  for (const x of allPages()) if (x.page !== p && !isLocked(x.sec) && x.page.blocks.some(b => b.html.includes(needle))) hits.push(x.page);
  $('#backlinks').innerHTML = hits.length ? 'Verweise auf diese Seite: ' + hits.map(q => `<a data-go="${q.id}">${esc(q.title || 'Unbenannte Seite')}</a>`).join('') : '';
}
$('#backlinks').addEventListener('click', e => { const a = e.target.closest('[data-go]'); if (a) go(a.dataset.go); });
function fitCanvas() {
  let w = 0, hh = 0;
  for (const el of $$('.block', canvas)) { w = Math.max(w, el.offsetLeft + el.offsetWidth); hh = Math.max(hh, el.offsetTop + el.offsetHeight); }
  for (const s of pageOf().strokes) for (let i = 0; i < s.p.length; i += 2) { if (s.p[i] > w) w = s.p[i]; if (s.p[i + 1] > hh) hh = s.p[i + 1]; }
  w = Math.max(w + 300, Math.ceil(scroller.clientWidth / Z)); hh = Math.max(hh + 500, Math.ceil(innerHeight * .7 / Z));
  canvas.style.width = w + 'px'; canvas.style.height = hh + 'px';
  zoombox.style.width = Math.ceil(w * Z) + 'px'; zoombox.style.height = Math.ceil(hh * Z) + 'px';
}
// Zoom: hält den Punkt unter (cx, cy) fest
function setZoom(z, cx, cy, quick) {
  z = Math.max(.4, Math.min(4, z)); if (Math.abs(z - Z) < .004) return;
  const sr = scroller.getBoundingClientRect(), r = canvas.getBoundingClientRect();
  if (cx == null) { cx = sr.left + sr.width / 2; cy = sr.top + sr.height / 2; }
  const px = (cx - r.left) / Z, py = (cy - r.top) / Z;
  Z = z; canvas.style.transform = z === 1 ? '' : `scale(${z})`;
  if (quick) { zoombox.style.width = Math.ceil(Math.max(canvas.offsetWidth * Z, scroller.clientWidth)) + 'px'; zoombox.style.height = Math.ceil(canvas.offsetHeight * Z) + 'px'; } // während der Geste: nur die Fläche anpassen
  else fitCanvas();
  const n = canvas.getBoundingClientRect();
  scroller.scrollLeft += n.left + px * z - cx; scroller.scrollTop += n.top + py * z - cy;
  $('#zoomLbl').textContent = Math.round(z * 100) + ' %';
}
scroller.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); setZoom(Z * Math.exp(-e.deltaY / 200), e.clientX, e.clientY); }, { passive: false });
// Zoom während einer Geste: höchstens einmal pro Bild, die Seite wird erst am Ende neu vermessen
let zq = null, zEndT = null;
function zoomSoon(z, x, y) { const first = !zq; zq = { z, x, y }; if (first) requestAnimationFrame(() => { const q = zq; zq = null; if (q) setZoom(q.z, q.x, q.y, true); }); }
function zoomDone() { clearTimeout(zEndT); zEndT = setTimeout(() => { const q = zq; zq = null; if (q) setZoom(q.z, q.x, q.y, true); fitCanvas(); }, 60); } // letzten Schritt nie verlieren
// Zwei-Finger-Zoom: nur die Notizseite vergrößern, nie die ganze App (Leisten, Navigation).
// Safari (iPad, iPhone, Mac-Trackpad) meldet die Geste als gesture*-Ereignis – abfangen verhindert den Seiten-Zoom des Browsers.
// In Safari steuert allein diese Geste den Zoom (in jedem Modus); andere Browser nutzen die Fingerabstände weiter unten.
let GESTURES = 'ongesturestart' in window; // let: im Test umschaltbar
let gz = null, zoomBy = null; // zoomBy: wer die laufende Geste steuert ('g' Safari-Geste, 'p' Fingerabstand) – nie beide
const onPage = t => t instanceof Node && scroller.contains(t);
document.addEventListener('gesturestart', e => {
  e.preventDefault();
  gz = onPage(e.target) && !penActive() && !ignored.size ? { z: Z, x: e.clientX, y: e.clientY, at: Date.now(), sl: scroller.scrollLeft, st: scroller.scrollTop } : null; // Handballen beim Schreiben zoomt nicht
  if (gz) { if (live && live.type !== 'pen') dropStroke(); pan = null; pendTouch = null; }
}, { passive: false });
document.addEventListener('gesturechange', e => {
  e.preventDefault(); if (!gz || zoomBy === 'p') return;
  if (penActive()) { gz = null; return; }
  zoomBy = 'g';
  if (canvas.classList.contains('drawing')) { scroller.scrollLeft -= e.clientX - gz.x; scroller.scrollTop -= e.clientY - gz.y; } // im Zeichenmodus verschiebt sonst niemand die Seite
  gz.x = e.clientX; gz.y = e.clientY;
  zoomSoon(gz.z * e.scale, e.clientX, e.clientY);
}, { passive: false });
document.addEventListener('gestureend', e => { e.preventDefault(); if (gz && zoomBy === 'g') zoomDone(); gz = null; if (zoomBy === 'g') zoomBy = null; }, { passive: false });
// Andere Browser mit Touch (z. B. Chrome auf Android): Abstand der zwei Finger auswerten
if (!('ongesturestart' in window)) {
  let tz = null;
  const two = e => { const [a, b] = e.touches; return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }; };
  scroller.addEventListener('touchstart', e => { if (e.touches.length === 2 && !pinch) { tz = { ...two(e), z: Z }; e.preventDefault(); } }, { passive: false });
  scroller.addEventListener('touchmove', e => { if (!tz || e.touches.length !== 2 || pinch) return; e.preventDefault(); const t = two(e); scroller.scrollLeft -= t.x - tz.x; scroller.scrollTop -= t.y - tz.y; tz.x = t.x; tz.y = t.y; zoomSoon(tz.z * t.d / tz.d, t.x, t.y); }, { passive: false });
  scroller.addEventListener('touchend', e => { if (e.touches.length < 2 && tz) { tz = null; zoomDone(); } });
}
addEventListener('resize', () => state && fitCanvas());
// linke obere Ecke des sichtbaren Bereichs in Seiten-Koordinaten
function viewPos() { const r = canvas.getBoundingClientRect(), sr = scroller.getBoundingClientRect(); return [Math.max(0, (sr.left - r.left) / Z) + 48, Math.max(20, (sr.top - r.top) / Z + 40)]; }
titleEl.addEventListener('input', () => { const p = pageOf(); p.title = titleEl.value; document.title = (p.title || 'Unbenannte Seite') + ' – Notizwerk'; touch(p); });
titleEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return; e.preventDefault();
  const first = $('.block .bb', canvas); focusEnd(first || $('.bb', newBlock(48, 24)));
});
function focusEnd(bb) { bb.focus(); const r = document.createRange(); r.selectNodeContents(bb); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
function caretIn(node) { const r = document.createRange(); r.selectNodeContents(node); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
function newBlock(x, y, html = '<div><br></div>', w = 460) {
  const b = { id: uid(), x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)), w, html };
  pageOf().blocks.push(b); const el = blockEl(b); canvas.append(el); return el;
}
function removeBlock(el, withUndo) {
  const p = pageOf(), i = p.blocks.findIndex(b => b.id === el.dataset.id); if (i < 0) return el.remove();
  const b = p.blocks.splice(i, 1)[0]; el.remove();
  if (withUndo) { touch(p); fitCanvas(); toast('Kasten gelöscht', 'Rückgängig', () => { if (pageOf() !== p) return; p.blocks.push(b); canvas.append(blockEl(b)); touch(p); fitCanvas(); }); }
}
function syncBlock(bb) {
  const el = bb.closest('.block'), b = el && blockData(el); if (!b) return;
  b.html = htmlOf(bb); touch(pageOf()); fitCanvas();
}
function activeBB() {
  const s = getSelection(); if (!s.rangeCount || !s.anchorNode) return null;
  const n = s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement; return n?.closest('.bb') || null;
}
const selEl = () => { const n = getSelection().anchorNode; return n ? (n.nodeType === 1 ? n : n.parentElement) : null; };
const pt = e => { const r = canvas.getBoundingClientRect(); return [Math.round((e.clientX - r.left) / Z * 10) / 10, Math.round((e.clientY - r.top) / Z * 10) / 10]; };

// Klick ins Leere → neuer Textkasten
canvas.addEventListener('mousedown', e => {
  if (mode !== 'text' || e.target !== canvas || e.button !== 0 || window.nwRO) return;
  e.preventDefault(); const [x, y] = pt(e);
  focusEnd($('.bb', newBlock(x - 10, y - 14)));
});
canvas.addEventListener('focusout', e => {
  const bb = e.target.closest?.('.bb'); if (!bb) return;
  setTimeout(() => { const el = bb.closest('.block'); if (overlay.classList.contains('open') || menuEl) return; if (el && el.isConnected && !el.contains(document.activeElement) && isEmpty(bb)) removeBlock(el, false); }, 0);
});
// Verschieben / Breite
canvas.addEventListener('pointerdown', e => {
  const bh = e.target.closest('.bh'), br = e.target.closest('.br'); if ((!bh && !br) || e.target.closest('.bx')) return;
  e.preventDefault(); const el = e.target.closest('.block'), b = blockData(el); if (!b) return;
  const sx = e.clientX, sy = e.clientY, ox = b.x, oy = b.y, ow = b.w; let moved = false;
  const mv = ev => {
    moved = true;
    if (bh) { b.x = Math.max(0, Math.round(ox + (ev.clientX - sx) / Z)); b.y = Math.max(0, Math.round(oy + (ev.clientY - sy) / Z)); el.style.left = b.x + 'px'; el.style.top = b.y + 'px'; }
    else { b.w = Math.max(140, Math.round(ow + (ev.clientX - sx) / Z)); el.style.width = b.w + 'px'; }
  };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); if (moved) { touch(pageOf()); fitCanvas(); } };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});
canvas.addEventListener('click', e => {
  const bx = e.target.closest('.bx'); if (bx) return removeBlock(bx.closest('.block'), true);
  const cl = e.target.closest('.cloze,.cover'); if (cl && study) { cl.classList.toggle('revealed'); return; }
  const a = e.target.closest('a');
  if (a?.classList.contains('plink')) { e.preventDefault(); if (findPage(a.dataset.page)) go(a.dataset.page); else toast('Diese Seite gibt es nicht mehr.'); return; }
  if (a?.href) { e.preventDefault(); if (e.metaKey || e.ctrlKey) window.open(a.href, '_blank', 'noopener'); else toast('Link öffnen: Strg/⌘ + Klick'); return; }
  const li = e.target.tagName === 'LI' && e.target.closest('ul.todo') ? e.target : null;
  if (li && e.offsetX < 26) { li.classList.toggle('done'); syncBlock(li.closest('.bb')); }
});
canvas.addEventListener('mousedown', e => { if (study && e.target.closest('.cloze')) e.preventDefault(); });

// Tippen
canvas.addEventListener('input', e => {
  const bb = e.target.closest?.('.bb'); if (!bb) return;
  if (!bb.firstChild || bb.innerHTML === '<br>') { bb.innerHTML = '<div><br></div>'; caretIn(bb.firstChild); }
  if (e.inputType === 'insertParagraph') selEl()?.closest('li.done')?.classList.remove('done');
  if (e.inputType === 'insertText') { if (!mdShortcut(bb)) wikiLink(); }
  syncBlock(bb);
});
function wikiLink() {
  const s = getSelection(), n = s.anchorNode; if (!n || n.nodeType !== 3) return;
  const before = n.data.slice(0, s.anchorOffset), m = before.match(/\[\[([^\[\]]{1,80})\]\]$/); if (!m) return;
  const title = m[1].trim(); if (!title) return;
  let pg = null; for (const x of allPages()) if (x.page.title.toLowerCase() === title.toLowerCase()) { pg = x.page; break; }
  if (!pg) { pg = addPage(title); toast(`Neue Seite „${title}“ angelegt`); }
  const r = document.createRange(); r.setStart(n, before.length - m[0].length); r.setEnd(n, before.length); s.removeAllRanges(); s.addRange(r);
  exec('insertHTML', `<a class="plink" data-page="${pg.id}">${esc(pg.title)}</a>&nbsp;`);
  renderNav();
}
function mdShortcut(bb) {
  const s = getSelection(); if (!s.isCollapsed) return false;
  let blk = s.anchorNode; while (blk && blk !== bb && !(blk.nodeType === 1 && /^(DIV|P)$/.test(blk.tagName))) blk = blk.parentNode;
  if (!blk || blk === bb || blk.closest('li,td,th,blockquote,pre')) return false;
  const r = document.createRange(); r.setStart(blk, 0); r.setEnd(s.anchorNode, s.anchorOffset);
  const t = r.toString(); if (t.length > 4 || !/[ \u00a0]$/.test(t)) return false;
  const k = { '#': 'h1', '##': 'h2', '###': 'h3', '>': 'blockquote', '-': 'ul', '*': 'ul', '1.': 'ol', '[]': 'todo', '```': 'pre' }[t.slice(0, -1)];
  if (!k) return false;
  r.deleteContents(); if (!blk.textContent && !blk.querySelector('br')) blk.append(document.createElement('br'));
  const c = document.createRange(); c.setStart(blk, 0); c.collapse(true); s.removeAllRanges(); s.addRange(c);
  if (k === 'ul') exec('insertUnorderedList'); else if (k === 'ol') exec('insertOrderedList'); else if (k === 'todo') toggleTodo(); else exec('formatBlock', k);
  syncBlock(bb); return true;
}
canvas.addEventListener('keydown', e => {
  const bb = e.target.closest?.('.bb'); if (!bb) return;
  if (e.key === 'Backspace' && isEmpty(bb)) { e.preventDefault(); removeBlock(bb.closest('.block'), false); return; }
  if (e.key === 'Tab') {
    e.preventDefault(); const el = selEl(), cell = el?.closest('td,th');
    if (cell) {
      const cells = $$('td,th', cell.closest('table')); let i = cells.indexOf(cell) + (e.shiftKey ? -1 : 1);
      if (i >= cells.length) { const tr = cell.parentNode, nr = tr.cloneNode(true); $$('td,th', nr).forEach(c => c.innerHTML = '<br>'); tr.after(nr); cells.push(...nr.cells); syncBlock(bb); }
      if (i >= 0) caretIn(cells[i]);
    } else if (el?.closest('li')) exec(e.shiftKey ? 'outdent' : 'indent');
    else if (!e.shiftKey) exec('insertText', '    ');
  }
});
canvas.addEventListener('paste', e => {
  const bb = e.target.closest?.('.bb'); if (!bb) return; e.preventDefault();
  const cd = e.clipboardData, files = [...cd.files].filter(f => f.type.startsWith('image/'));
  if (files.length) return files.forEach(f => insertImage(f));
  const html = cd.getData('text/html');
  if (html) exec('insertHTML', sanitize(html, true)); else exec('insertText', cd.getData('text/plain'));
});
// Bilder
async function fileToDataURL(file) {
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
  if (file.size < 350e3 || file.type === 'image/gif') return url;
  const img = new Image(); await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  const k = Math.min(1, 1600 / Math.max(img.width, img.height)), c = document.createElement('canvas'), ctx = c.getContext('2d');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); ctx.drawImage(img, 0, 0, c.width, c.height);
  const webp = c.toDataURL('image/webp', .82); if (webp.startsWith('data:image/webp')) return webp;
  // Safari kann kein WebP schreiben und würde ein riesiges PNG liefern → JPEG auf weißem Grund
  ctx.globalCompositeOperation = 'destination-over'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', .8);
}
async function insertImage(file, pos) {
  if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.type)) return toast('Dieses Bildformat wird nicht unterstützt.');
  const bb = !pos && activeBB(), range = bb && getSelection().getRangeAt(0).cloneRange();
  let url, tag; try { url = await fileToDataURL(file); tag = await imgHtml(url, file); } catch { return toast('Bild konnte nicht gelesen werden.'); }
  if (bb && bb.isConnected) { bb.focus(); const s = getSelection(); s.removeAllRanges(); s.addRange(range); exec('insertHTML', tag); decorate(bb); syncBlock(bb); return; }
  const [x, y] = pos || viewPos();
  const el = newBlock(x, y, `<div>${tag}</div><div><br></div>`, 420);
  const im = $('img', el); const fin = () => fitCanvas(); im.complete ? fin() : im.onload = fin; touch(pageOf());
}
$('#imgFile').onchange = e => { [...e.target.files].forEach(f => insertImage(f)); e.target.value = ''; };
canvas.addEventListener('dragover', e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
canvas.addEventListener('drop', e => {
  const all = [...e.dataTransfer.files], files = all.filter(f => f.type.startsWith('image/')), rest = all.filter(f => !f.type.startsWith('image/')); if (!all.length) return;
  e.preventDefault(); const [x, y] = pt(e); files.forEach((f, i) => insertImage(f, [x + i * 24, y + i * 24]));
  if (rest.length) addFiles(rest); // PDFs und andere Dateien: mit Nachfrage bzw. als Anhang
});

// ---------- Zeichnen ----------
const SHAPES = { line: 'Linie', arrow: 'Pfeil', rect: 'Rechteck', ellipse: 'Ellipse' };
const SVGNS = 'http://www.w3.org/2000/svg';
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100;
function pathD(p, poly) {
  if (p.length === 2) return `M${p[0]} ${p[1]}l.01 0`;
  let d = `M${p[0]} ${p[1]}`;
  if (poly) { for (let i = 2; i < p.length; i += 2) d += ` L${p[i]} ${p[i + 1]}`; return d; }
  for (let i = 2; i < p.length - 2; i += 2) d += ` Q${p[i]} ${p[i + 1]} ${r2((p[i] + p[i + 2]) / 2)} ${r2((p[i + 1] + p[i + 3]) / 2)}`;
  return d + ` L${p[p.length - 2]} ${p[p.length - 1]}`;
}
// Druck (Apple Pencil): s.pr hält je Punkt den Druck 0…1. Gezeichnet wird in Stufen,
// jede Stufe ist ein Pfad mit eigener Strichstärke; runde Enden machen die Übergänge weich.
const LV = 12, prLv = v => Math.round(Math.max(0, Math.min(1, v)) * (LV - 1));
const lvW = (w, l) => r2(w * (.4 + 1.5 * l / (LV - 1)));
function segD(p, i) {
  const n = p.length / 2, x = p[2 * i], y = p[2 * i + 1];
  if (n === 1) return `M${x} ${y}l.01 0`;
  const ax = i ? r2((p[2 * i - 2] + x) / 2) : x, ay = i ? r2((p[2 * i - 1] + y) / 2) : y;
  const bx = i < n - 1 ? r2((x + p[2 * i + 2]) / 2) : x, by = i < n - 1 ? r2((y + p[2 * i + 3]) / 2) : y;
  return `M${ax} ${ay}Q${x} ${y} ${bx} ${by}`;
}
// Strich: { c Farbe, w Stärke, o Deckkraft, p [x,y,…], pr Druck je Punkt, k:'poly' = gerade Kanten (Formen) }
// Striche werden nie verändert, sondern ersetzt – so bleibt „Rückgängig“ billig.
function strokeEl(s) {
  if (s.pr) {
    const g = document.createElementNS(SVGNS, 'g'), ds = [];
    for (let i = 0; i < s.pr.length; i++) { const l = prLv(s.pr[i]); ds[l] = (ds[l] || '') + segD(s.p, i); }
    g.setAttribute('stroke', s.c === 'auto' ? 'currentColor' : s.c);
    ds.forEach((d, l) => { const el = document.createElementNS(SVGNS, 'path'); el.setAttribute('d', d); el.setAttribute('stroke-width', lvW(s.w, l)); g.append(el); });
    return g;
  }
  const el = document.createElementNS(SVGNS, 'path');
  el.setAttribute('d', pathD(s.p, s.k === 'poly')); el.setAttribute('stroke', s.c === 'auto' ? 'currentColor' : s.c); el.setAttribute('stroke-width', s.w); if (s.o) el.setAttribute('stroke-opacity', s.o);
  return el;
}
function renderInk() { ink.replaceChildren(...pageOf().strokes.map(strokeEl)); }
// Abdeckungen: Rechtecke über Handschrift oder PDF-Folien, die beim Abfragen verdeckt werden. { id, x, y, w, h }
function renderCovers() {
  $$('.cover', canvas).forEach(e => e.remove());
  for (const c of pageOf().covers || []) {
    const el = document.createElement('div'); el.className = 'cover'; el.dataset.id = c.id;
    Object.assign(el.style, { left: +c.x + 'px', top: +c.y + 'px', width: +c.w + 'px', height: +c.h + 'px' }); canvas.append(el);
  }
}
function finishCover([x0, y0], [x1, y1]) {
  const p = pageOf(), w = Math.abs(x1 - x0), hh = Math.abs(y1 - y0);
  if (w < 8 && hh < 8) { // angetippt: Abdeckung an dieser Stelle entfernen
    const hit = [...(p.covers || [])].reverse().find(c => x0 >= c.x && x0 <= c.x + c.w && y0 >= c.y && y0 <= c.y + c.h); if (!hit) return;
    p.covers = p.covers.filter(c => c !== hit); renderCovers(); touch(p); return;
  }
  p.covers = [...(p.covers || []), { id: uid(), x: Math.round(Math.min(x0, x1)), y: Math.round(Math.min(y0, y1)), w: Math.round(w), h: Math.round(hh) }];
  renderCovers(); touch(p);
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy; let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
// Überflüssige Punkte auf geraden Stücken entfernen (hält die Notizen klein), Kurven und Ecken bleiben.
function thin(p, eps = .2, gap = 3) {
  const n = p.length / 2; if (n < 4) return [...Array(n).keys()];
  const keep = new Uint8Array(n), todo = [[0, n - 1]]; keep[0] = keep[n - 1] = 1;
  while (todo.length) {
    const [a, b] = todo.pop(); let m = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { const d = segDist(p[2 * i], p[2 * i + 1], p[2 * a], p[2 * a + 1], p[2 * b], p[2 * b + 1]); if (d > m) { m = d; mi = i; } }
    if (m > eps) { keep[mi] = 1; todo.push([a, mi], [mi, b]); }
  }
  const out = []; let lx = p[0], ly = p[1];
  for (let i = 0; i < n; i++) {
    const x = p[2 * i], y = p[2 * i + 1];
    if (keep[i] || Math.hypot(x - lx, y - ly) >= gap) { out.push(i); lx = x; ly = y; }
  }
  return out;
}
function thinStroke(s) {
  const ix = s.k === 'poly' ? thin(s.p, .05, 1e9) : thin(s.p), out = { ...s, p: [] };
  for (const i of ix) out.p.push(s.p[2 * i], s.p[2 * i + 1]);
  if (s.pr) out.pr = ix.map(i => s.pr[i]);
  return out;
}
function near(s, x, y, r) {
  const q = s.p; if (q.length === 2) return Math.hypot(x - q[0], y - q[1]) < r;
  for (let i = 0; i < q.length - 2; i += 2) if (segDist(x, y, q[i], q[i + 1], q[i + 2], q[i + 3]) < r) return true;
  return false;
}
function eraseAt([x, y]) {
  const p = pageOf(), part = state.ui.pen.erase === 'part', out = []; let hit = false;
  for (const s of p.strokes) {
    const r = 7 + s.w / 2;
    if (!near(s, x, y, r)) { out.push(s); continue; }
    hit = true; if (!part) continue;
    // Teilradierer: Strich fein abtasten, Punkte unter dem Radierer entfernen, Rest in Stücken behalten
    const q = s.p, d = [q[0], q[1]], dp = s.pr && [s.pr[0]];
    for (let i = 2; i < q.length; i += 2) {
      const ax = q[i - 2], ay = q[i - 1], n = Math.max(1, Math.ceil(Math.hypot(q[i] - ax, q[i + 1] - ay) / 2));
      for (let k = 1; k <= n; k++) { const t = k / n; d.push(r1(ax + (q[i] - ax) * t), r1(ay + (q[i + 1] - ay) * t)); if (dp) dp.push(r2(s.pr[i / 2 - 1] + (s.pr[i / 2] - s.pr[i / 2 - 1]) * t)); }
    }
    let run = null; const flush = () => { if (run && run.p.length >= 4) out.push(thinStroke(run)); run = null; };
    for (let i = 0; i < d.length; i += 2) {
      if (Math.hypot(d[i] - x, d[i + 1] - y) < r) { flush(); continue; }
      if (!run) { run = { ...s, p: [] }; if (dp) run.pr = []; }
      run.p.push(d[i], d[i + 1]); if (dp) run.pr.push(dp[i / 2]);
    }
    flush();
  }
  if (hit) { p.strokes = out; setSel(null); renderInk(); touch(p); }
}
function shapePts(kind, x0, y0, x, y, w) {
  if (kind === 'line' || kind === 'arrow') {
    const len = Math.hypot(x - x0, y - y0), st = Math.PI / 12; let a = Math.atan2(y - y0, x - x0); const sa = Math.round(a / st) * st;
    if (Math.abs(a - sa) < .06) { a = sa; x = r1(x0 + len * Math.cos(a)); y = r1(y0 + len * Math.sin(a)); } // rastet bei 0°, 15°, 30° … ein
    if (kind === 'line') return [x0, y0, x, y];
    const hd = Math.min(len * .5, 9 + w * 2.5), pt = d => [r1(x - hd * Math.cos(a + d)), r1(y - hd * Math.sin(a + d))];
    return [x0, y0, x, y, ...pt(-.45), x, y, ...pt(.45)];
  }
  if (kind === 'rect') return [x0, y0, x, y0, x, y, x0, y, x0, y0];
  const cx = (x0 + x) / 2, cy = (y0 + y) / 2, rx = Math.abs(x - x0) / 2, ry = Math.abs(y - y0) / 2, out = [];
  for (let i = 0; i <= 48; i++) out.push(r1(cx + rx * Math.cos(i * Math.PI / 24)), r1(cy + ry * Math.sin(i * Math.PI / 24)));
  return out;
}

// Lasso: Auswahl von Strichen – verschieben, vergrößern, färben, kopieren, löschen
let sel = null;
const selbox = h('<div id="selbox" hidden><div class="selbar"></div><i class="selh" title="Größe ändern"></i></div>'); canvas.append(selbox);
function setSel(list) {
  sel = list && list.length ? { list } : null; selbox.hidden = !sel; if (!sel) return;
  let a = 1e9, b = 1e9, c = -1e9, d = -1e9;
  for (const s of list) { const m = s.w / 2 + 6; for (let i = 0; i < s.p.length; i += 2) { a = Math.min(a, s.p[i] - m); b = Math.min(b, s.p[i + 1] - m); c = Math.max(c, s.p[i] + m); d = Math.max(d, s.p[i + 1] + m); } }
  sel.box = { x: a, y: b, w: c - a, h: d - b };
  Object.assign(selbox.style, { left: a + 'px', top: b + 'px', width: c - a + 'px', height: d - b + 'px' });
}
function selReplace(fn) {
  const p = pageOf(), map = new Map(sel.list.map(s => [s, fn(s)]));
  p.strokes = p.strokes.map(s => map.get(s) || s); renderInk(); setSel([...map.values()]); touch(p); fitCanvas();
}
function selDelete() { const p = pageOf(), gone = new Set(sel.list); p.strokes = p.strokes.filter(s => !gone.has(s)); setSel(null); renderInk(); touch(p); }
function selCopy() { const p = pageOf(), c = sel.list.map(s => ({ ...s, p: s.p.map(v => v + 24) })); p.strokes = [...p.strokes, ...c]; renderInk(); setSel(c); touch(p); fitCanvas(); }
{
  const bar = $('.selbar', selbox);
  for (const c of INK) { const b = h('<button class="sw" title="Farbe ändern"></button>'); b.style.background = c === 'auto' ? 'var(--fg)' : c; b.onclick = () => selReplace(s => ({ ...s, c })); bar.append(b); }
  const cp = h('<button title="Kopie anlegen">⧉ Kopieren</button>'); cp.onclick = selCopy; bar.append(cp);
  const del = h('<button title="Auswahl löschen (Entf)">✕ Löschen</button>'); del.onclick = selDelete; bar.append(del);
}
selbox.addEventListener('pointerdown', e => {
  if (!sel || e.target.closest('.selbar')) return;
  e.preventDefault(); e.stopPropagation(); try { selbox.setPointerCapture(e.pointerId); } catch { }
  const scale = e.target.classList.contains('selh'), sx = e.clientX, sy = e.clientY, b = sel.box, st = pageOf().strokes;
  const els = sel.list.map(s => ink.children[st.indexOf(s)]).filter(Boolean); let dx = 0, dy = 0, f = 1;
  const mv = ev => {
    dx = Math.max(-b.x, (ev.clientX - sx) / Z); dy = Math.max(-b.y, (ev.clientY - sy) / Z);
    if (scale) { f = Math.max(.1, Math.max((b.w + dx) / b.w, (b.h + dy) / b.h)); selbox.style.width = b.w * f + 'px'; selbox.style.height = b.h * f + 'px'; }
    else { selbox.style.left = b.x + dx + 'px'; selbox.style.top = b.y + dy + 'px'; }
    const t = scale ? `translate(${b.x} ${b.y}) scale(${f}) translate(${-b.x} ${-b.y})` : `translate(${dx} ${dy})`;
    els.forEach(el => el.setAttribute('transform', t));
  };
  const up = () => {
    for (const t of ['pointermove', 'pointerup', 'pointercancel']) selbox.removeEventListener(t, t === 'pointermove' ? mv : up);
    if (scale ? f === 1 : !dx && !dy) return;
    selReplace(s => scale
      ? { ...s, w: r2(s.w * f), p: s.p.map((v, i) => { const o = i % 2 ? b.y : b.x; return r1(o + (v - o) * f); }) }
      : { ...s, p: s.p.map((v, i) => r1(v + (i % 2 ? dy : dx))) });
  };
  selbox.addEventListener('pointermove', mv); selbox.addEventListener('pointerup', up); selbox.addEventListener('pointercancel', up);
});
function finishLasso(q) {
  let a = 1e9, b = 1e9, c = -1e9, d = -1e9; for (let i = 0; i < q.length; i += 2) { a = Math.min(a, q[i]); c = Math.max(c, q[i]); b = Math.min(b, q[i + 1]); d = Math.max(d, q[i + 1]); }
  const st = pageOf().strokes;
  if (c - a < 8 && d - b < 8) { const s = [...st].reverse().find(s => near(s, q[0], q[1], 9 + s.w / 2)); return setSel(s ? [s] : null); } // angetippt
  const inside = (x, y) => { let n = false; for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) if ((q[i + 1] > y) !== (q[j + 1] > y) && x < (q[j] - q[i]) * (y - q[i + 1]) / (q[j + 1] - q[i + 1]) + q[i]) n = !n; return n; };
  setSel(st.filter(s => { let n = 0; for (let i = 0; i < s.p.length; i += 2) if (inside(s.p[i], s.p[i + 1])) n++; return n >= s.p.length / 2 * .6; }));
}

// Finger: zeichnen oder scrollen? Sobald ein Stift (Apple Pencil) benutzt wird, scrollt der Finger.
let fingerPref = null; try { fingerPref = localStorage.getItem('notizwerk:finger'); } catch { }
const fingerDraws = () => fingerPref !== 'scroll';
function setFinger(v) { fingerPref = v; try { localStorage.setItem('notizwerk:finger', v); } catch { } renderDrawTools(); }
// live = laufender Strich/Radierer/Lasso (ein Zeiger), pan = Finger verschiebt die Seite, pinch = zwei Finger zoomen
let stroke = null, strokePath = null, live = null, pan = null, pinch = null, penAt = 0;
const touches = new Map();
// Handballen-Erkennung (Apple Pencil):
// – Bis PALM_MS nach der letzten Stiftbewegung (auch Schweben) gilt jede Berührung als Handballen.
// – Setzt der Stift auf, werden alle schon liegenden Berührungen bis zum Abheben ignoriert.
// – Ein Finger zeichnet/verschiebt erst nach kurzer Bewegung oder Pause; was ein Handballen kurz vor dem Stift gemalt hat, wird entfernt.
const PALM_MS = 1200, HOLD_MS = 110, HOLD_PX = 6, RETRACT_MS = 600;
const ignored = new Set(), touchMade = [];
let pendTouch = null;
const penActive = () => live?.type === 'pen' || Date.now() - penAt < PALM_MS;
const bigContact = e => (e.width > 1 && e.width >= 44) || (e.height > 1 && e.height >= 44); // nur wenn der Browser echte Kontaktgrößen liefert
document.addEventListener('pointermove', e => { if (e.pointerType === 'pen') penAt = Date.now(); }, { passive: true, capture: true });
document.addEventListener('pointerdown', e => { if (e.pointerType === 'pen') penAt = Date.now(); }, { passive: true, capture: true });
for (const t of ['touchend', 'touchcancel']) document.addEventListener(t, e => {
  if (e.touches.length) return; // nichts liegt mehr auf → hängengebliebene Zustände lösen
  ignored.clear(); touches.clear(); pendTouch = null; if (pinch) { pinch = null; if (zoomBy === 'p') zoomDone(); } if (zoomBy === 'p') zoomBy = null;
}, { passive: true });
function penTakeover() {
  // Hat ein Handballen gerade erst gezoomt oder verschoben, wird das zurückgenommen
  const g = [pinch, gz, pan].find(x => x && Date.now() - x.at < RETRACT_MS * 2);
  if (g) { zq = null; if (g.z != null && Math.abs(g.z - Z) > .004) setZoom(g.z, null, null, true); scroller.scrollLeft = g.sl; scroller.scrollTop = g.st; if (g.z != null) zoomDone(); }
  pan = null; pinch = null; gz = null; pendTouch = null;
  for (const id of touches.keys()) ignored.add(id); touches.clear();
  if (live && live.type !== 'pen') dropStroke();
  const now = Date.now(), recent = new Set(touchMade.filter(t => now - t.at < RETRACT_MS).map(t => t.s)); touchMade.length = 0;
  if (recent.size) { const p = pageOf(), n = p.strokes.length; p.strokes = p.strokes.filter(s => !recent.has(s)); if (p.strokes.length !== n) { renderInk(); touch(p); } }
}
const fakeDown = (e) => ({ pointerId: e.pointerId, pointerType: e.pointerType, clientX: e.clientX, clientY: e.clientY, pressure: e.pressure, preventDefault() { } });
const ptIn = (e, r) => [r1((e.clientX - r.left) / Z), r1((e.clientY - r.top) / Z)];
const events = e => { const c = e.getCoalescedEvents?.(); return c && c.length ? c : [e]; };
// ---------- Laserpointer: leuchtende Spur, die nach kurzer Zeit verblasst – wird nie gespeichert ----------
// In gemeinsamen Notizbüchern geht jede Spur live an alle, die gerade dieselbe Seite offen haben.
const LASER_COLOR = '#ff2d55';
const Laser = (() => {
  const layer = document.createElementNS(SVGNS, 'svg'); layer.id = 'laser'; canvas.append(layer);
  const trails = new Map(), LIFE = 1100, FADE = 450; let raf = 0;
  function draw() {
    raf = 0; const now = performance.now();
    for (const [id, t] of trails) {
      while (t.pts.length > 3 && now - t.pts[2] > LIFE) t.pts.splice(0, 3); // Schweif wird kürzer
      const fade = t.done ? 1 - (now - t.end) / FADE : 1;
      if (!t.pts.length || fade <= 0) { t.g.remove(); trails.delete(id); continue; }
      let d = ''; for (let i = 0; i < t.pts.length; i += 3) d += (i ? 'L' : 'M') + t.pts[i] + ' ' + t.pts[i + 1];
      if (t.pts.length === 3) d += 'l.01 0';
      t.halo.setAttribute('d', d); t.core.setAttribute('d', d); t.g.style.opacity = Math.max(0, fade).toFixed(2);
      const L = t.pts.length; t.dot.setAttribute('cx', t.pts[L - 3]); t.dot.setAttribute('cy', t.pts[L - 2]);
    }
    if (trails.size) raf = requestAnimationFrame(draw);
  }
  function trail(id, color) {
    let t = trails.get(id); if (t) return t;
    const g = document.createElementNS(SVGNS, 'g'), mk = (tag, a) => { const e = document.createElementNS(SVGNS, tag); for (const k in a) e.setAttribute(k, a[k]); g.append(e); return e; };
    t = { g, pts: [], done: false, end: 0,
      halo: mk('path', { class: 'lz-halo', stroke: color }), core: mk('path', { class: 'lz-core', stroke: color }), dot: mk('circle', { class: 'lz-dot', r: 6, fill: color }) };
    layer.append(g); trails.set(id, t); return t;
  }
  return {
    add(id, color, pts) { const t = trail(id, color), now = performance.now(); for (let i = 0; i + 1 < pts.length; i += 2) t.pts.push(+pts[i], +pts[i + 1], now); t.done = false; if (!raf) raf = requestAnimationFrame(draw); },
    end(id) { const t = trails.get(id); if (t && !t.done) { t.done = true; t.end = performance.now(); if (!raf) raf = requestAnimationFrame(draw); } },
    clear() { for (const t of trails.values()) t.g.remove(); trails.clear(); }
  };
})();
function laserSend(force) { // eigene Spur gesammelt an die anderen (höchstens alle 40 ms)
  const lz = live?.lz; if (!lz || typeof Share === 'undefined') return;
  if (!force && Date.now() - lz.sentAt < 40) return;
  if (!lz.buf.length && !force) return;
  Share.laser(lz.id, lz.buf, !!force); lz.buf = []; lz.sentAt = Date.now();
}
function drawLive() {
  if (!live) return; live.raf = 0;
  if (live.kind === 'lasso') return strokePath.setAttribute('d', pathD(live.q, true) + 'Z');
  if (!stroke) return; const q = stroke.p;
  if (stroke.pr) { const g = strokeEl(stroke); strokePath.replaceWith(g); strokePath = g; return; }
  strokePath.setAttribute('d', live.kind === 'shape' || q.length === 2 ? pathD(q, stroke.k === 'poly') : live.d + ` L${q[q.length - 2]} ${q[q.length - 1]}`);
}
function beginStroke(e) {
  e.preventDefault(); try { ink.setPointerCapture(e.pointerId); } catch { }
  const r = canvas.getBoundingClientRect(), p = ptIn(e, r), pen = state.ui.pen;
  live = { id: e.pointerId, type: e.pointerType, r, raf: 0, min: e.pointerType === 'pen' ? .6 : 1, kind: mode === 'erase' ? 'erase' : mode === 'laser' ? 'laser' : mode === 'lasso' ? 'lasso' : mode === 'cover' ? 'cover' : mode in SHAPES ? 'shape' : 'draw' };
  setSel(null);
  if (live.kind === 'erase') return eraseAt(p);
  if (live.kind === 'laser') { live.lz = { id: uid(), buf: [...p], sentAt: 0 }; Laser.add('me' + live.lz.id, LASER_COLOR, p); laserSend(); return; }
  if (live.kind === 'lasso' || live.kind === 'cover') { live.q = p; live.o = live.c = p; strokePath = document.createElementNS(SVGNS, 'path'); strokePath.setAttribute('class', 'lasso'); ink.append(strokePath); return; }
  stroke = mode === 'marker' ? { c: pen.color === 'auto' ? '#f5c400' : pen.color, w: pen.width * 6, o: .35, p } : { c: pen.color, w: pen.width, p };
  if (live.kind === 'shape') { live.o = p.slice(); if (mode !== 'ellipse') stroke.k = 'poly'; }
  else { live.d = `M${p[0]} ${p[1]}`; if (mode === 'pen' && e.pointerType === 'pen' && e.pressure > 0) stroke.pr = [r2(e.pressure)]; }
  strokePath = strokeEl(stroke); ink.append(strokePath);
}
function dropStroke() {
  if (live) cancelAnimationFrame(live.raf);
  strokePath?.remove(); stroke = strokePath = live = null;
}
ink.addEventListener('pointerdown', e => {
  if (mode === 'text' || e.button !== 0 || window.nwRO) return;
  const type = e.pointerType;
  if (type === 'pen') {
    penAt = Date.now();
    if (fingerPref === null) { setFinger('scroll'); toast('Stift erkannt – mit dem Finger verschiebst du jetzt die Seite.'); }
    penTakeover();                                            // Handballen, der schon liegt oder eben gemalt hat, zählt nicht
    if (live) return;
    return beginStroke(e);
  }
  if (type === 'touch') {
    e.preventDefault(); try { ink.setPointerCapture(e.pointerId); } catch { }
    if (penActive() || bigContact(e) || live?.type === 'pen') { ignored.add(e.pointerId); return; } // Handballen
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size >= 2) {                                  // zwei Finger: zoomen und verschieben – nichts zeichnen
      if (live) dropStroke(); pan = null; pendTouch = null;
      { const [a, b] = [...touches.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: Z, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, at: Date.now(), sl: scroller.scrollLeft, st: scroller.scrollTop }; }
      return;
    }
    if (live) return;
    pendTouch = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, ev: fakeDown(e) }; // erst nach kurzer Bewegung/Pause loslegen
    return;
  }
  if (live) return;                                           // Maus: sofort, nur ein Strich gleichzeitig
  beginStroke(e);
});
ink.addEventListener('pointermove', e => {
  if (ignored.has(e.pointerId)) return;
  const tc = touches.get(e.pointerId); if (tc) { tc.x = e.clientX; tc.y = e.clientY; }
  if (pendTouch && e.pointerId === pendTouch.id) {
    if (penActive()) { ignored.add(e.pointerId); touches.delete(e.pointerId); pendTouch = null; return; }
    if (Math.hypot(e.clientX - pendTouch.x, e.clientY - pendTouch.y) < HOLD_PX && e.timeStamp - pendTouch.t < HOLD_MS) return;
    const p0 = pendTouch; pendTouch = null;
    if (fingerDraws() || mode === 'laser') beginStroke(p0.ev); else pan = { id: p0.id, x: p0.x, y: p0.y, vx: 0, vy: 0, t: e.timeStamp, at: Date.now(), sl: scroller.scrollLeft, st: scroller.scrollTop };
  }
  if (pinch) {
    if (!tc || touches.size < 2) return;
    if (live?.type === 'pen') { pinch = null; return; }
    if (zoomBy === 'g') return; zoomBy = 'p';
    const [a, b] = [...touches.values()], cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    scroller.scrollLeft -= cx - pinch.cx; scroller.scrollTop -= cy - pinch.cy; pinch.cx = cx; pinch.cy = cy;
    return zoomSoon(pinch.z * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d, cx, cy);
  }
  if (pan && e.pointerId === pan.id) {
    const dx = e.clientX - pan.x, dy = e.clientY - pan.y, dt = Math.max(1, e.timeStamp - pan.t);
    scroller.scrollLeft -= dx; scroller.scrollTop -= dy;
    pan.vx = .6 * pan.vx + .4 * dx / dt; pan.vy = .6 * pan.vy + .4 * dy / dt; pan.x = e.clientX; pan.y = e.clientY; pan.t = e.timeStamp;
    return;
  }
  if (!live || e.pointerId !== live.id) return;
  if (live.type === 'pen') penAt = Date.now();
  if (live.kind === 'erase') { for (const ev of events(e)) eraseAt(ptIn(ev, live.r)); return; }
  if (live.kind === 'laser') { const pts = []; for (const ev of events(e)) pts.push(...ptIn(ev, live.r)); Laser.add('me' + live.lz.id, LASER_COLOR, pts); live.lz.buf.push(...pts); laserSend(); return; }
  if (live.kind === 'cover') { const [x, y] = ptIn(e, live.r), [a, b] = live.o; live.c = [x, y]; strokePath.setAttribute('d', `M${a} ${b}H${x}V${y}H${a}Z`); return; }
  if (live.kind === 'shape') { const [x, y] = ptIn(e, live.r); stroke.p = shapePts(mode, live.o[0], live.o[1], x, y, stroke.w); }
  else {
    const q = live.kind === 'lasso' ? live.q : stroke.p;
    for (const ev of events(e)) {
      const [x, y] = ptIn(ev, live.r), n = q.length, px = q[n - 2], py = q[n - 1];
      if (Math.hypot(x - px, y - py) < live.min) continue;
      if (live.kind === 'draw' && n >= 4) live.d += ` Q${px} ${py} ${r2((px + x) / 2)} ${r2((py + y) / 2)}`;
      q.push(x, y);
      if (stroke?.pr) { const pr = stroke.pr; pr.push(r2(.6 * pr[pr.length - 1] + .4 * (ev.pressure || pr[pr.length - 1]))); }
    }
  }
  if (!live.raf) live.raf = requestAnimationFrame(drawLive);
});
function endPan(e) {
  const p = pan; pan = null; if (!p || e.type === 'pointercancel' || e.timeStamp - p.t > 60) return;
  const cl = v => Math.max(-50, Math.min(50, v * 16)); let vx = cl(p.vx), vy = cl(p.vy); // Nachlauf wie beim normalen Scrollen
  const step = () => { if (pan || live || pinch || Math.hypot(vx, vy) < .4) return; scroller.scrollLeft -= vx; scroller.scrollTop -= vy; vx *= .94; vy *= .94; requestAnimationFrame(step); };
  step();
}
const endStroke = e => {
  if (ignored.delete(e.pointerId)) return;
  if (pendTouch && e.pointerId === pendTouch.id) { // nur angetippt
    const p0 = pendTouch; pendTouch = null; touches.delete(e.pointerId);
    if (e.type !== 'pointerup' || penActive() || !(fingerDraws() || mode === 'laser')) return;
    beginStroke(p0.ev); return endStroke(e);       // Punkt setzen bzw. Antippen beim Radierer/Lasso
  }
  if (touches.delete(e.pointerId) && pinch) { if (touches.size < 2) { pinch = null; if (zoomBy === 'p') { zoomBy = null; zoomDone(); } } return; }
  if (pan && e.pointerId === pan.id) return endPan(e);
  if (!live || e.pointerId !== live.id) return;
  if (live.type === 'pen') penAt = Date.now();
  if (live.kind === 'laser') { laserSend(true); Laser.end('me' + live.lz.id); live = null; return; } // nichts speichern
  const { kind, q, o, c } = live, byTouch = live.type === 'touch'; cancelAnimationFrame(live.raf); live = null;
  if (kind === 'erase') return;
  let s = stroke; const el = strokePath; stroke = strokePath = null;
  if (kind === 'lasso') { el.remove(); return finishLasso(q); }
  if (kind === 'cover') { el.remove(); return finishCover(o, c); }
  if (!s) return;
  let mx = 0, my = 0, nx = 1e9, ny = 1e9; for (let i = 0; i < s.p.length; i += 2) { mx = Math.max(mx, s.p[i]); my = Math.max(my, s.p[i + 1]); nx = Math.min(nx, s.p[i]); ny = Math.min(ny, s.p[i + 1]); }
  if (kind === 'shape' && mx - nx < 3 && my - ny < 3) return el.remove(); // nur angetippt
  if (kind === 'draw') s = thinStroke(s);
  el.replaceWith(strokeEl(s));
  const p = pageOf(); p.strokes = [...p.strokes, s]; touch(p);
  if (byTouch) { touchMade.push({ s, at: Date.now() }); if (touchMade.length > 20) touchMade.shift(); }
  if (mx + 300 > canvas.offsetWidth || my + 500 > canvas.offsetHeight) fitCanvas();
};
ink.addEventListener('pointerup', endStroke); ink.addEventListener('pointercancel', endStroke);
// Safari: keine Lupe, kein Markieren, kein Mitscrollen, solange gezeichnet wird
for (const t of ['touchstart', 'touchmove']) ink.addEventListener(t, e => { if (mode !== 'text' && e.cancelable) e.preventDefault(); }, { passive: false });
// Stift setzt auf freier Fläche auf → sofort zeichnen, ohne erst das Werkzeug zu wählen
canvas.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'pen' || mode !== 'text' || e.target !== canvas || e.button !== 0 || window.nwRO) return;
  ACT.tab($('#tabs [data-tab=draw]'));
  if (fingerPref === null) setFinger('scroll');
  penAt = Date.now(); beginStroke(e);
});
// Zeichen-Werkzeugleiste: Werkzeuge als Symbole, darunter eine „Stiftablage“ mit frei einstellbaren Stiften und Textmarkern.
const DEFAULT_PENS = [
  { k: 'pen', c: 'auto', w: 2.5 }, { k: 'pen', c: '#3b5bdb', w: 2.5 }, { k: 'pen', c: '#e5484d', w: 2.5 }, { k: 'pen', c: '#2b9a66', w: 2.5 },
  { k: 'marker', c: '#f5c400', w: 2.5 }, { k: 'marker', c: '#22c3e6', w: 2.5 }, { k: 'marker', c: '#3ddc5a', w: 2.5 }, { k: 'marker', c: '#f29ad8', w: 2.5 }
];
// Farbpaletten wie bei OneNote: drei Reihen Stiftfarben, zwei Reihen Textmarker (+ „Weitere Farben…“)
const PEN_COLORS = ['auto', '#6b7280', '#9aa0a6', '#7a4a2a', '#b4532a', '#e8590c', '#f59f00', '#f5c400',
  '#94c11f', '#2b9a66', '#0b6e4f', '#0c8599', '#22b8cf', '#3b82f6', '#3b5bdb', '#1e2a78',
  '#6741d9', '#8e4ec6', '#c2298a', '#f06595', '#e5484d', '#b91c1c', '#7f1d1d', '#ffffff'];
const MARK_COLORS = ['#f5c400', '#ffe066', '#ff9f43', '#ffd8a8', '#ff6b6b', '#f29ad8', '#e599f7', '#c9a7ff',
  '#91a7ff', '#a5d8ff', '#22c3e6', '#66d9e8', '#3ddc5a', '#9be36b', '#c0eb75', '#ced4da'];
function pickColor(cur, fn) { // freie Farbwahl über den Farbwähler des Systems
  const inp = document.createElement('input'); inp.type = 'color'; inp.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : '#000000';
  inp.style.cssText = 'position:fixed;left:50%;top:40%;width:1px;height:1px;opacity:0;border:0;padding:0';
  inp.onchange = () => { fn(inp.value); inp.remove(); }; inp.onblur = () => setTimeout(() => inp.remove(), 1000);
  document.body.append(inp); inp.click();
}
const pens = () => { if (!Array.isArray(state.ui.pens) || !state.ui.pens.length) state.ui.pens = DEFAULT_PENS.map(p => ({ ...p })); return state.ui.pens; };
function usePen(i) { const p = pens()[i] || pens()[0]; state.ui.penIdx = pens().indexOf(p); state.ui.pen.color = p.c; state.ui.pen.width = p.w; return p.k; }
const ICONS = {
  text: '<path d="M6 5h12M12 5v14M9.5 19h5"/>',
  lasso: '<ellipse cx="12" cy="10" rx="8" ry="5.5" stroke-dasharray="2.6 2.4"/><path d="M8.5 15c-1 1.6-.6 3.3.9 4.2 1.2.7 2.6.4 3.1-.8"/>',
  laser: '<circle cx="6.5" cy="17.5" r="2.5"/><path d="M8.5 15.5 19 5M14 4.5l1.2 2.3M19.5 9l-2.3-1.2M12 8.5l-1-1.5M16 12.5l1.5 1"/>',
  cover: '<rect x="3.5" y="6" width="17" height="12" rx="2" stroke-dasharray="2.6 2.2"/><rect x="7" y="9.5" width="10" height="5" rx="1" style="fill:currentColor;stroke:none;opacity:.5"/>',
  shapes: '<rect x="3.5" y="9.5" width="10" height="10" rx="1.5"/><circle cx="15.5" cy="8.5" r="5"/>',
  finger: '<path d="M9 12V5a1.6 1.6 0 0 1 3.2 0v6"/><path d="M12.2 10.5a1.6 1.6 0 0 1 3.2 0V12"/><path d="M15.4 11.5a1.6 1.6 0 0 1 3.2 0V15a6 6 0 0 1-6 6h-.8a6 6 0 0 1-4.9-2.6l-2.4-3.5a1.6 1.6 0 0 1 2.6-1.8L9 15"/>',
  plus: '<path d="M12 5v14M5 12h14"/>'
};
const ico = (k, cls = '') => `<svg class="ico ${cls}" viewBox="0 0 24 24">${ICONS[k]}</svg>`;
// Stifte in der Ablage als plastische Grafik: runder Schaft mit Glanzlicht, Metallring, Clip, schattierte Spitze.
// Die Verläufe liegen einmal im Dokument und werden von allen Stift-Grafiken benutzt.
function penDefs() {
  if (document.getElementById('nwPenDefs')) return;
  const s = document.createElementNS(SVGNS, 'svg'); s.id = 'nwPenDefs'; s.setAttribute('width', 0); s.setAttribute('height', 0); s.setAttribute('aria-hidden', 'true'); s.style.position = 'absolute';
  s.innerHTML = `<defs>
<linearGradient id="nwRound" x1="0" x2="1"><stop offset="0" stop-color="#000" stop-opacity=".42"/><stop offset=".2" stop-color="#fff" stop-opacity=".08"/><stop offset=".33" stop-color="#fff" stop-opacity=".6"/><stop offset=".45" stop-color="#fff" stop-opacity=".1"/><stop offset=".78" stop-color="#000" stop-opacity=".14"/><stop offset="1" stop-color="#000" stop-opacity=".5"/></linearGradient>
<linearGradient id="nwMetal" x1="0" x2="1"><stop offset="0" stop-color="#596070"/><stop offset=".28" stop-color="#f3f5f9"/><stop offset=".5" stop-color="#b3b9c6"/><stop offset=".72" stop-color="#e6e9f0"/><stop offset="1" stop-color="#626879"/></linearGradient>
<linearGradient id="nwWood" x1="0" x2="1"><stop offset="0" stop-color="#b98f61"/><stop offset=".38" stop-color="#f8e4c4"/><stop offset="1" stop-color="#a77c4f"/></linearGradient>
<linearGradient id="nwDown" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".25"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".18"/></linearGradient>
</defs>`;
  document.body.append(s);
}
function penSvg(p) { // senkrechter Stift bzw. Textmarker, Spitze nach oben
  penDefs();
  const c = p.c === 'auto' ? 'var(--fg)' : p.c;
  if (p.k === 'marker') return `<svg class="pensvg" viewBox="0 0 28 64">
<path d="M8 15V8.6L20 3.4V15Z" fill="${c}"/><path d="M8 15V8.6L20 3.4V15Z" fill="url(#nwRound)"/><path d="M8 8.6 20 3.4v1.8L8 10.4Z" fill="#fff" opacity=".45"/>
<rect x="5" y="13.5" width="18" height="7.5" rx="2" fill="${c}"/><rect x="5" y="13.5" width="18" height="7.5" rx="2" fill="url(#nwRound)"/><rect x="5" y="13.5" width="18" height="7.5" rx="2" fill="#000" opacity=".12"/>
<rect x="3.5" y="20" width="21" height="44" rx="5" fill="${c}"/><rect x="3.5" y="31" width="21" height="11" fill="#fff" opacity=".6"/><rect x="3.5" y="20" width="21" height="44" rx="5" fill="url(#nwRound)"/><rect x="3.5" y="20" width="21" height="44" rx="5" fill="url(#nwDown)"/></svg>`;
  const band = Math.round(3 + p.w * 1.4); // breiterer Farbring = dickerer Strich
  return `<svg class="pensvg" viewBox="0 0 28 64">
<path d="M8.4 19.5 14 3.2l5.6 16.3Z" fill="url(#nwWood)"/><path d="M8.4 19.5 14 3.2l5.6 16.3Z" fill="url(#nwRound)" opacity=".7"/><path d="M12.2 8.4 14 3.2l1.8 5.2q-1.8 .9-3.6 0Z" fill="${c}"/>
<rect x="6" y="18.5" width="16" height="5" rx="1.2" fill="url(#nwMetal)"/>
<rect x="6" y="23" width="16" height="41" rx="2.6" fill="${c}"/><rect x="6" y="24" width="16" height="${band}" fill="#fff" opacity=".22"/><rect x="6" y="23" width="16" height="41" rx="2.6" fill="url(#nwRound)"/><rect x="6" y="23" width="16" height="41" rx="2.6" fill="url(#nwDown)"/>
<rect x="17.4" y="27" width="2.8" height="21" rx="1.4" fill="url(#nwMetal)"/><circle cx="18.8" cy="28.4" r="1.6" fill="url(#nwMetal)"/></svg>`;
}
const ERASER = `<svg class="pensvg" viewBox="0 0 28 64">
<path d="M6 19V9.5a5.5 5.5 0 0 1 5.5-5.5h5a5.5 5.5 0 0 1 5.5 5.5V19Z" fill="#f28ea1"/><path d="M6 19V9.5a5.5 5.5 0 0 1 5.5-5.5h5a5.5 5.5 0 0 1 5.5 5.5V19Z" fill="url(#nwRound)"/>
<rect x="5" y="17.5" width="18" height="12" rx="1.6" fill="url(#nwMetal)"/><path d="M5 21.5h18M5 25.5h18" stroke="#000" stroke-opacity=".2" stroke-width=".8"/>
<rect x="5.5" y="29" width="17" height="35" rx="3" fill="#434a60"/><rect x="5.5" y="29" width="17" height="35" rx="3" fill="url(#nwRound)"/></svg>`;
function penMenu(anchor, i) {
  const p = pens()[i], W = p.k === 'marker' ? [['Schmal', 1.5], ['Mittel', 2.5], ['Breit', 4]] : [['Sehr fein', 1], ['Fein', 1.5], ['Mittel', 2.5], ['Dick', 4.5], ['Sehr dick', 7]];
  const upd = ch => { Object.assign(p, ch); usePen(i); renderDrawTools(); save(); };
  menu(anchor, [
    { head: p.k === 'marker' ? 'Textmarker' : 'Stift' },
    { swatches: p.k === 'marker' ? MARK_COLORS : PEN_COLORS, sel: p.c, fn: c => upd({ c }) },
    { label: 'Weitere Farben…', fn: () => pickColor(p.c, c => upd({ c })) },
    '-',
    ...W.map(([label, w]) => ({ label, checked: p.w === w, fn: () => upd({ w }) })),
    '-',
    { label: p.k === 'marker' ? 'Zum Stift machen' : 'Zum Textmarker machen', fn: () => { upd({ k: p.k === 'marker' ? 'pen' : 'marker', c: p.k === 'marker' ? 'auto' : MARK_COLORS[0], w: 2.5 }); setMode(p.k); } },
    pens().length > 1 && { label: 'Aus der Ablage entfernen', danger: true, fn: () => { pens().splice(i, 1); usePen(Math.min(i, pens().length - 1)); setMode(pens()[state.ui.penIdx].k); save(); } }
  ]);
}
function setMode(m) {
  if (m === 'pen' || m === 'marker') { let i = state.ui.penIdx ?? 0; if (pens()[i]?.k !== m) i = Math.max(0, pens().findIndex(p => p.k === m)); m = usePen(i); }
  mode = m; canvas.classList.toggle('drawing', m !== 'text'); setSel(null);
  renderDrawTools();
  if (m !== 'text') { getSelection().removeAllRanges(); document.activeElement?.blur?.(); }
}
function renderDrawTools() {
  const box = $('#drawbar'); if (!box) return;
  const tool = (m, k, title) => `<button class="tool${mode === m ? ' on' : ''}" data-act="mode" data-mode="${m}" title="${title}">${ico(k)}</button>`;
  const drawing = mode === 'pen' || mode === 'marker';
  const hint = { laser: 'Zeigen, ohne zu zeichnen – verblasst von selbst' + (nbOf().shared ? ', alle auf dieser Seite sehen es' : ''), lasso: 'Striche einkreisen oder antippen', cover: 'Rechteck ziehen · antippen löscht · verdeckt beim Abfragen', erase: (state.ui.pen.erase === 'part' ? 'Radiert nur ein Stück' : 'Radiert ganze Striche') + ' · nochmal tippen für Optionen' }[mode] || (drawing ? 'Gewählten Stift nochmal tippen: Farbe und Stärke' : '');
  box.innerHTML = tool('text', 'text', 'Tippen und Auswählen (Esc)') + tool('lasso', 'lasso', 'Lasso: Gezeichnetes auswählen, verschieben, vergrößern')
    + tool('laser', 'laser', 'Laserpointer: zeigen, ohne zu zeichnen – andere auf der Seite sehen es live')
    + tool('cover', 'cover', 'Abdecken: Rechteck über Handschrift oder Folie – wird beim Abfragen verdeckt')
    + '<span class="sep"></span><div class="rack">'
    + `<button class="penbtn eraser${mode === 'erase' ? ' on' : ''}" data-act="mode" data-mode="erase" title="Radierer (nochmal tippen: ganzer Strich oder nur ein Stück)">${ERASER}</button>`
    + pens().map((p, i) => `<button class="penbtn${drawing && state.ui.penIdx === i ? ' on' : ''}" data-act="pen" data-i="${i}" title="${p.k === 'marker' ? 'Textmarker' : 'Stift'} (nochmal tippen: Farbe und Stärke)">${penSvg(p)}</button>`).join('')
    + `</div><button class="tool" data-act="addpen" title="Stift hinzufügen">${ico('plus')}</button>`
    + `<span class="sep"></span><button class="tool wide${mode in SHAPES ? ' on' : ''}" data-act="shapes" title="Formen: Linie, Pfeil, Rechteck, Ellipse">${ico('shapes')}<small>▾</small></button>`
    + `<button class="tool${fingerDraws() ? ' on' : ''}" data-act="finger" title="${fingerDraws() ? 'Finger zeichnet – tippen, damit der Finger die Seite verschiebt' : 'Finger verschiebt die Seite – tippen, damit der Finger zeichnet'}">${ico('finger')}</button>`
    + (hint ? `<span class="hint">${hint}</span>` : '');
}

// ---------- Formatierung ----------
function css(cmd, v) { exec('styleWithCSS', true); exec(cmd, v); exec('styleWithCSS', false); }
function toggleTodo() {
  const bb = activeBB(); if (!bb) return;
  const ul = selEl()?.closest('li')?.closest('ul,ol');
  if (ul?.classList.contains('todo')) { ul.classList.remove('todo'); $$('li.done', ul).forEach(l => l.classList.remove('done')); exec('insertUnorderedList'); }
  else { if (!ul || ul.tagName === 'OL') { if (ul) exec('insertOrderedList'); exec('insertUnorderedList'); } selEl()?.closest('ul')?.classList.add('todo'); }
  syncBlock(bb);
}
function setTag(tag) {
  const bb = activeBB(); if (!bb) return toast('Erst in eine Zeile klicken.');
  const blk = selEl().closest('li,div,p,h1,h2,h3,blockquote'); if (!blk || blk === bb || !bb.contains(blk)) return;
  if (!tag || blk.dataset.tag === tag) delete blk.dataset.tag; else blk.dataset.tag = tag;
  syncBlock(bb);
}
function toggleCloze() {
  const bb = activeBB(), s = getSelection(); if (!bb) return toast('Erst Text markieren, dann „Lücke“.');
  const inC = selEl().closest('.cloze');
  if (inC) { inC.replaceWith(...inC.childNodes); syncBlock(bb); return; }
  if (s.isCollapsed) return toast('Erst Text markieren, dann „Lücke“.');
  exec('insertHTML', `<span class="cloze">${esc(s.toString())}</span>`); syncBlock(bb);
}
function withSelection(fn) {
  const bb = activeBB(), range = bb && getSelection().getRangeAt(0).cloneRange();
  return async (...a) => { if (!bb || !bb.isConnected) return toast('Erst in einen Textkasten klicken.'); bb.focus(); const s = getSelection(); s.removeAllRanges(); s.addRange(range); await fn(bb, ...a); syncBlock(bb); };
}
const ACT = {
  nav: () => document.body.classList.toggle('nonav'),
  focus: () => document.body.classList.toggle('nonav'),
  share: () => sharePage(),
  mode: b => { if (b.dataset.mode === 'erase' && mode === 'erase') return menu(b, [{ head: 'Radierer' }, ...[['stroke', 'Ganzen Strich löschen'], ['part', 'Nur ein Stück wegradieren']].map(([k, label]) => ({ label, checked: (state.ui.pen.erase || 'stroke') === k, fn: () => { state.ui.pen.erase = k; renderDrawTools(); save(); } }))]); setMode(b.dataset.mode); },
  pen: b => { const i = +b.dataset.i; if ((mode === 'pen' || mode === 'marker') && state.ui.penIdx === i) return penMenu(b, i); state.ui.penIdx = i; setMode(pens()[i].k); save(); },
  addpen: () => { if (pens().length >= 12) return toast('Die Ablage ist voll (12 Stifte).'); pens().push({ k: 'pen', c: '#8e4ec6', w: 2.5 }); state.ui.penIdx = pens().length - 1; setMode('pen'); save(); setTimeout(() => { const el = $(`#drawbar .penbtn[data-i="${state.ui.penIdx}"]`); if (el) penMenu(el, state.ui.penIdx); }, 0); },
  finger: () => setFinger(fingerDraws() ? 'scroll' : 'draw'),
  tab: b => {
    const t = b.dataset.tab;
    $$('#tabs [data-tab]').forEach(x => x.classList.toggle('on', x === b)); $$('.rb').forEach(r => r.hidden = r.dataset.rb !== t);
    if (t === 'draw') { if (mode === 'text') setMode('pen'); } else if (mode !== 'text') setMode('text');
  },
  shapes: b => menu(b, Object.entries(SHAPES).map(([k, label]) => ({ label, checked: mode === k, fn: () => setMode(k) }))),
  undo: () => Hist.undo(), redo: () => Hist.redo(),
  zoomin: () => setZoom(Z * 1.25), zoomout: () => setZoom(Z / 1.25), zoom0: () => setZoom(1),
  newpage: () => newPage(),
  sync: () => Sync.dialog(),
  bold: () => exec('bold'), italic: () => exec('italic'), underline: () => exec('underline'), strike: () => exec('strikeThrough'),
  ul: () => exec('insertUnorderedList'), ol: () => exec('insertOrderedList'), todo: toggleTodo,
  clear: () => exec('removeFormat'),
  para: b => menu(b, [['Text', 'div'], ['Überschrift 1', 'h1'], ['Überschrift 2', 'h2'], ['Überschrift 3', 'h3'], ['Zitat', 'blockquote'], ['Code', 'pre']].map(([label, t]) => ({ label, fn: () => exec('formatBlock', t) }))),
  color: b => menu(b, [{ head: 'Textfarbe' }, { swatches: TEXTCOLORS, fn: c => css('foreColor', c) }, { label: 'Formatierung entfernen', fn: () => exec('removeFormat') }]),
  hilite: b => menu(b, [{ head: 'Hervorheben' }, { swatches: HILITES, fn: c => css('hiliteColor', c) }, { label: 'Keine Hervorhebung', fn: () => css('hiliteColor', 'transparent') }]),
  tag: b => menu(b, [...Object.entries(TAGS).map(([k, label]) => ({ label, fn: () => setTag(k) })), '-', { label: 'Kategorie entfernen', fn: () => setTag(null) }, { label: 'Alle Kategorien suchen …', fn: () => palette({ query: '#' }) }]),
  link: async () => {
    const run = withSelection((bb, url) => { const s = getSelection(); if (s.isCollapsed) exec('insertHTML', `<a href="${esc(url)}">${esc(url)}</a>&nbsp;`); else exec('createLink', url); });
    let url = await ask('Webadresse', 'https://', 'Verlinken'); if (!url || url === 'https://') return;
    if (!/^(https?:|mailto:)/i.test(url)) url = 'https://' + url;
    run(url);
  },
  plink: () => { const run = withSelection((bb, id) => { const x = findPage(id); exec('insertHTML', `<a class="plink" data-page="${id}">${esc(x.page.title || 'Unbenannte Seite')}</a>&nbsp;`); renderNav(); }); palette({ onPick: id => run(id), placeholder: 'Seite zum Verlinken suchen …' }); },
  table: () => { if (!activeBB()) return toast('Erst in einen Textkasten klicken.'); const row = '<tr>' + '<td><br></td>'.repeat(3) + '</tr>'; exec('insertHTML', `<table><tbody>${row.repeat(3)}</tbody></table><div><br></div>`); },
  image: () => $('#imgFile').click(),
  cloze: toggleCloze,
  study: b => { study = !study; b.classList.toggle('on', study); canvas.classList.toggle('study', study); $$('.revealed', canvas).forEach(e => e.classList.remove('revealed')); toast(study ? 'Lernmodus an – Lücken anklicken zum Aufdecken' : 'Lernmodus aus'); },
  search: () => palette(),
  paper: b => { const p = pageOf(); menu(b, [['Blanko', 'blank'], ['Liniert', 'lines'], ['Kariert', 'grid'], ['Punkte', 'dots']].map(([label, v]) => ({ label, checked: (p.paper || 'blank') === v, fn: () => { p.paper = v; canvas.dataset.paper = v; save(); } }))); },
  theme: () => { const cur = document.documentElement.dataset.theme; state.ui.theme = cur === 'dark' ? 'light' : 'dark'; applyTheme(); save(); },
  file: b => menu(b, [
    { label: 'Seite als Markdown exportieren', fn: exportMd },
    { label: 'Drucken / als PDF sichern', fn: () => print() },
    '-',
    { label: 'Backup speichern (alle Notizen)', fn: () => download(`notizwerk-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(state), 'application/json') },
    { label: 'Backup laden …', fn: () => $('#jsonFile').click() },
    '-',
    { label: `Papierkorb (${state.trash.length})`, fn: showTrash }
  ])
};
$('#toolbar').addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
$('#toolbar').addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (b) ACT[b.dataset.act]?.(b); });
document.addEventListener('selectionchange', () => {
  if (!activeBB()) return;
  for (const [a, c] of [['bold', 'bold'], ['italic', 'italic'], ['underline', 'underline'], ['strike', 'strikeThrough']]) $(`[data-act=${a}]`).classList.toggle('on', document.queryCommandState(c));
});
function applyTheme() { const t = state.ui.theme; document.documentElement.dataset.theme = t === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : t; }
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => state && applyTheme());

// ---------- Suche ----------
function palette({ onPick, placeholder, query = '' } = {}) {
  const box = h(`<div class="palette"><input placeholder="${esc(placeholder || 'Alle Notizen durchsuchen …')}"><div class="res"></div><div class="hint">↑↓ wählen · Enter öffnen · # zeigt markierte Zeilen · Esc schließt</div></div>`);
  const inp = $('input', box), res = $('.res', box); let items = [], idx = 0;
  const mark = (text, words) => { let out = esc(text); for (const w of words) if (w) out = out.replace(new RegExp(esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `<mark>${m}</mark>`); return out; };
  const run = () => {
    const raw = inp.value.trim(), q = raw.toLowerCase(); items = []; idx = 0;
    if (q.startsWith('#')) {
      const want = q.slice(1);
      for (const x of allPages()) if (!isLocked(x.sec)) for (const b of x.page.blocks) {
        if (!b.html.includes('data-tag')) continue;
        for (const el of parser.parseFromString(b.html, 'text/html').querySelectorAll('[data-tag]')) {
          const label = TAGS[el.dataset.tag] || el.dataset.tag;
          if (!want || el.dataset.tag.startsWith(want) || label.toLowerCase().includes(want)) items.push({ x, score: x.page.updated, title: esc(label), snip: esc(el.textContent.slice(0, 120)) });
        }
      }
    } else {
      const words = q.split(/\s+/).filter(Boolean);
      for (const x of allPages()) {
        if (isLocked(x.sec)) continue;
        const t = x.page.title || 'Unbenannte Seite', typed = pageText(x.page), hand = Ink.text(x.page), text = hand ? (typed + ' ✎ ' + hand).trim() : typed, tl = t.toLowerCase(), cl = text.toLowerCase();
        if (!words.every(w => tl.includes(w) || cl.includes(w))) continue;
        const ci = words.length ? cl.indexOf(words.find(w => cl.includes(w)) ?? '\0') : -1;
        const from = Math.max(0, ci - 30), snip = ci >= 0 ? (from ? '…' : '') + text.slice(from, from + 110) : text.slice(0, 90);
        items.push({ x, score: (words.length && words.every(w => tl.includes(w)) ? 1e15 : 0) + x.page.updated, title: mark(t, words), snip: mark(snip, words) });
      }
    }
    items.sort((a, b) => b.score - a.score); items = items.slice(0, 40);
    if (raw && !q.startsWith('#')) items.push({ create: raw });
    draw();
  };
  const draw = () => {
    res.innerHTML = items.length ? items.map((it, i) => it.create
      ? `<div class="it${i === idx ? ' on' : ''}" data-i="${i}"><b>+ Neue Seite „${esc(it.create)}“ anlegen</b></div>`
      : `<div class="it${i === idx ? ' on' : ''}" data-i="${i}"><span class="path">${esc(it.x.nb.name)} › ${esc(it.x.sec.name)}</span><b>${it.title}</b><small>${it.snip || '&nbsp;'}</small></div>`).join('')
      : '<div class="none">Nichts gefunden.</div>';
    $('.it.on', res)?.scrollIntoView({ block: 'nearest' });
  };
  const pick = it => {
    if (!it) return; closeOverlay();
    const id = it.create ? addPage(it.create).id : it.x.page.id;
    if (onPick) onPick(id); else go(id);
  };
  inp.addEventListener('input', run);
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(items.length - 1, idx + 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(0, idx - 1); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(items[idx]); }
  });
  res.addEventListener('click', e => { const it = e.target.closest('.it'); if (it) pick(items[+it.dataset.i]); });
  openOverlay(box); inp.value = query; inp.focus(); run();
}

// ---------- Papierkorb, Export, Import ----------
function showTrash() {
  const box = h('<div class="modal"><h3>Papierkorb</h3><div class="trash"></div><div class="row"><button class="ghost" data-a="empty">Papierkorb leeren</button><button class="primary" data-a="close">Fertig</button></div></div>');
  const draw = () => {
    $('.trash', box).innerHTML = state.trash.length ? state.trash.map(t => `<div class="tr"><div><b>${esc(t.page.title || 'Unbenannte Seite')}</b><small>${esc(t.where)} · gelöscht ${fmtDate(t.at)}</small></div><button class="ghost" data-r="${t.page.id}">Wiederherstellen</button><button data-d="${t.page.id}" title="Endgültig löschen">×</button></div>`).join('') : '<p>Der Papierkorb ist leer.</p>';
  };
  box.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.r) { closeOverlay(); restoreTrash(b.dataset.r); }
    else if (b.dataset.d) { state.trash = state.trash.filter(t => t.page.id !== b.dataset.d); save(); draw(); }
    else if (b.dataset.a === 'close') closeOverlay();
    else if (b.dataset.a === 'empty' && state.trash.length) { if (await confirmBox('Papierkorb leeren?', `${state.trash.length} Seite(n) werden endgültig gelöscht.`, 'Endgültig löschen')) { state.trash = []; save(); } showTrash(); }
  });
  draw(); openOverlay(box);
}
function md(n) {
  if (n.nodeType === 3) return n.data.replace(/ /g, ' ');
  if (n.nodeType !== 1) return '';
  const kids = (x = n) => [...x.childNodes].map(md).join('');
  switch (n.tagName) {
    case 'BR': return '\n';
    case 'B': case 'STRONG': return `**${kids()}**`;
    case 'I': case 'EM': return `*${kids()}*`;
    case 'S': case 'STRIKE': return `~~${kids()}~~`;
    case 'H1': return `\n## ${kids()}\n\n`;
    case 'H2': return `\n### ${kids()}\n\n`;
    case 'H3': return `\n#### ${kids()}\n\n`;
    case 'A': return n.dataset.page ? `[[${n.textContent}]]` : `[${kids()}](${n.getAttribute('href') || ''})`;
    case 'IMG': return '![Bild](bild)';
    case 'LI': {
      const p = n.parentNode, pre = p.tagName === 'OL' ? ([...p.children].indexOf(n) + 1) + '. ' : p.classList.contains('todo') ? (n.classList.contains('done') ? '- [x] ' : '- [ ] ') : '- ';
      return pre + kids().trim().replace(/\n/g, '\n  ') + '\n';
    }
    case 'UL': case 'OL': return '\n' + kids() + '\n';
    case 'BLOCKQUOTE': return '\n' + kids().trim().split('\n').map(l => '> ' + l).join('\n') + '\n\n';
    case 'PRE': return '\n```\n' + n.textContent + '\n```\n\n';
    case 'TABLE': { const rows = [...n.rows].map(r => '| ' + [...r.cells].map(c => kids(c).trim().replace(/\n/g, ' ')).join(' | ') + ' |'); if (rows.length) rows.splice(1, 0, '|' + ' --- |'.repeat(n.rows[0].cells.length)); return '\n' + rows.join('\n') + '\n\n'; }
    case 'SPAN': return n.classList.contains('math') ? `$${n.dataset.tex || n.textContent}$` : n.classList.contains('cloze') ? `{{${kids()}}}` : kids();
    case 'DIV': case 'P': return (n.dataset.tag ? `**${TAGS[n.dataset.tag]}:** ` : '') + kids() + '\n';
    default: return kids();
  }
}
function exportMd() {
  const p = pageOf(), blocks = [...p.blocks].sort((a, b) => a.y - b.y || a.x - b.x);
  const body = blocks.map(b => md(parser.parseFromString(b.html, 'text/html').body).trim()).join('\n\n');
  download((p.title || 'Unbenannte Seite').replace(/[\\/:*?"<>|]/g, '_') + '.md', `# ${p.title || 'Unbenannte Seite'}\n\n${body}\n`.replace(/\n{3,}/g, '\n\n'), 'text/markdown');
}
$('#jsonFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  let data; try { data = JSON.parse(await f.text()); if (!Array.isArray(data.notebooks)) throw 0; } catch { return toast('Das ist keine gültige Notizwerk-Backup-Datei.'); }
  if (!await confirmBox('Backup laden?', 'Alle aktuellen Notizen werden durch den Inhalt des Backups ersetzt. Gemeinsame Notizbücher bleiben, wie sie sind.', 'Ersetzen')) return;
  loadBackup(data, true);
};
// keepShared: gemeinsame Notizbücher nicht zurückdrehen – sonst verlören auch die anderen Mitglieder ihren neueren Stand
function loadBackup(data, keepShared) {
  if (keepShared) {
    const shared = state.notebooks.filter(n => n.shared), ids = new Set(shared.map(n => n.id));
    data.notebooks = data.notebooks.filter(n => !ids.has(n.id)); data.notebooks.forEach(n => delete n.shared);
    if (!data.notebooks.length) data.notebooks.push(mkNotebook('Mein Notizbuch'));
    data.notebooks.push(...shared);
  }
  data = normalise(data);
  const clean = p => p.blocks.forEach(b => { b.html = sanitize(String(b.html || '')); });
  for (const nb of data.notebooks) for (const s of nb.sections) s.pages.forEach(clean);
  data.trash = data.trash.filter(t => t && t.page && Array.isArray(t.page.blocks)); data.trash.forEach(t => clean(t.page));
  state = data; unlocked.clear(); applyTheme(); renderDrawTools(); render(); save(); Hist.reset(); toast('Backup geladen');
}

// ---------- Tastatur & Start ----------
addEventListener('keydown', e => {
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (mod && k === 'k') { e.preventDefault(); palette(); }
  else if (e.key === 'Escape') { if (menuEl) closeMenu(); else if (overlay.classList.contains('open')) closeOverlay(); else if (mode !== 'text') setMode('text'); }
  else if (mod && (k === 'z' || k === 'y') && !e.target.closest?.('.bb,input,textarea')) { e.preventDefault(); if (k === 'y' || e.shiftKey) Hist.redo(); else Hist.undo(); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !e.target.closest?.('.bb,input,textarea')) { e.preventDefault(); selDelete(); }
  else if (e.altKey && e.code === 'KeyN') { e.preventDefault(); newPage(); }
});
addEventListener('pagehide', () => { if (saveT) flush(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saveT) flush(); });
(async () => {
  if (document.readyState === 'loading') await new Promise(r => addEventListener('DOMContentLoaded', r)); // erst wenn alle Skripte geladen sind
  state = normalise(await DB.get('state'));
  navigator.storage?.persist?.();
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) $$('kbd').forEach(k => k.textContent = k.textContent.replace('⌘', 'Strg+'));
  if (innerWidth <= 820) document.body.classList.add('nonav');
  applyTheme(); renderDrawTools(); render(); $('#saveState').textContent = 'Gespeichert';
  handleClip();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
  if (typeof Sync !== 'undefined') { await Sync.start(); Drive.start(); if (typeof Share !== 'undefined') Share.start(); }
})();
