'use strict';
/* Notizwerk – Erweiterungen: Rückgängig, Versionen, PDF-Folien, Texterkennung, Anhänge,
   Tonaufnahmen, Formeln, Web-Clipper, Teilen, Unterabschnitte und Abschnittssperre. */

const CDN = 'https://cdnjs.cloudflare.com/ajax/libs/';
const scripts = {};
const loadScript = url => scripts[url] ||= new Promise((res, rej) => { const s = document.createElement('script'); s.src = url; s.onload = res; s.onerror = () => { delete scripts[url]; rej(new Error('offline')); }; document.head.append(s); });
function progress(text) { // Hinweis, der stehen bleibt, bis er geschlossen wird
  const t = h('<div class="toast"><span></span></div>'); t.firstChild.textContent = text; $('#toasts').append(t);
  return { set: x => t.firstChild.textContent = x, done: () => t.remove() };
}
const fmtSize = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const lockedNow = () => document.body.classList.contains('locked') && (toast('Dieser Abschnitt ist gesperrt.'), true);

// ---------- Rückgängig / Wiederholen ----------
// Jeder Schritt hält die Struktur (Notizbücher → Abschnitte → Seiten, flach kopiert) und den Inhalt der gerade gezeigten Seite.
const Hist = (() => {
  let stack = [], idx = -1, t = null, busy = false, last = null;
  const snapPage = p => ({ ref: p, id: p.id, title: p.title, paper: p.paper, blocks: p.blocks.map(b => ({ ...b })), strokes: p.strokes.slice(), covers: (p.covers || []).slice() });
  const samePage = (a, b) => a.ref === b.ref && a.title === b.title && a.paper === b.paper && a.blocks.length === b.blocks.length && a.strokes.length === b.strokes.length
    && a.covers.length === b.covers.length && a.covers.every((c, i) => c === b.covers[i])
    && a.strokes.every((s, i) => s === b.strokes[i]) && a.blocks.every((x, i) => { const y = b.blocks[i]; return x.id === y.id && x.x === y.x && x.y === y.y && x.w === y.w && x.html === y.html; });
  function take(page) {
    const struct = state.notebooks.map(n => ({ n, name: n.name, color: n.color, secs: n.sections.map(s => ({ s, name: s.name, color: s.color, lvl: s.lvl || 0, lock: s.lock || '', pages: s.pages.slice(), lvls: s.pages.map(p => p.lvl || 0) })) }));
    const key = JSON.stringify([struct.map(x => [x.n.id, x.name, x.color, x.secs.map(y => [y.s.id, y.name, y.color, y.lvl, y.lock, y.pages.map(p => p.id), y.lvls])]), state.trash.map(x => x.page.id)]);
    return { page: snapPage(page), struct, key, trash: state.trash.slice(), ui: { nb: state.ui.nb, sec: state.ui.sec, page: state.ui.page } };
  }
  function commit() {
    clearTimeout(t); t = null; if (busy || !state) return;
    const s = take(last || pageOf()), prev = stack[idx];
    if (prev && prev.key === s.key && samePage(prev.page, s.page)) return;
    if (prev && prev.key === s.key && prev.page.ref !== s.page.ref) s.nav = true;       // nur die Seite gewechselt
    if (prev && prev.page.ref === s.page.ref && !samePage(prev.page, s.page)) Versions.note(prev.page);
    stack.length = idx + 1; stack.push(s); if (stack.length > 150) stack.shift(); idx = stack.length - 1;
  }
  function apply(s) {
    busy = true; clearTimeout(t); t = null;
    const stay = state.ui.page === s.ui.page, sl = scroller.scrollLeft, st = scroller.scrollTop;
    state.notebooks = s.struct.map(x => {
      x.n.name = x.name; x.n.color = x.color;
      x.n.sections = x.secs.map(y => { Object.assign(y.s, { name: y.name, color: y.color, lvl: y.lvl, lock: y.lock, pages: y.pages.slice() }); y.s.pages.forEach((p, i) => p.lvl = y.lvls[i]); return y.s; });
      return x.n;
    });
    state.trash = s.trash.slice();
    const p = s.page.ref;
    if (!samePage(snapPage(p), s.page)) Object.assign(p, { title: s.page.title, paper: s.page.paper, blocks: s.page.blocks.map(b => ({ ...b })), strokes: s.page.strokes.slice(), covers: s.page.covers.slice(), updated: Date.now() });
    Object.assign(state.ui, s.ui);
    last = null; render(); if (stay) scroller.scrollTo(sl, st); save();
    busy = false; last = pageOf();
  }
  return {
    mark() { if (busy) return; clearTimeout(t); t = setTimeout(commit, 350); },
    flush: commit,
    leave() { if (t) commit(); },
    enter() { last = pageOf(); commit(); },
    reset() { clearTimeout(t); t = null; stack = []; idx = -1; last = null; if (state) commit(); },
    undo() { commit(); if (idx <= 0) return toast('Nichts mehr rückgängig zu machen.'); idx--; while (idx > 0 && stack[idx + 1].nav) idx--; apply(stack[idx]); },
    redo() { commit(); if (idx >= stack.length - 1) return toast('Nichts zu wiederholen.'); idx++; apply(stack[idx]); }
  };
})();
function pageLeaving() { Hist.leave(); }
function pageShown() { setSel(null); Laser.clear(); Hist.enter(); if (typeof Share !== 'undefined') Share.page(); }

// ---------- Versionsverlauf (pro Gerät) ----------
// Bevor eine Seite geändert wird, wird ihr alter Stand aufgehoben – höchstens alle 10 Minuten einer.
const Versions = {
  lastAt: {},
  async note(snap) {
    const now = Date.now(), id = snap.id;
    if (now - (this.lastAt[id] || 0) < 10 * 60e3 || (!snap.title && !snap.blocks.length && !snap.strokes.length)) return;
    this.lastAt[id] = now;
    try {
      let list = (await DB.get('ver:' + id)) || [];
      if (list.length && now - list[list.length - 1].at < 10 * 60e3) return;
      const size = snap.blocks.reduce((n, b) => n + b.html.length, 0) + snap.strokes.reduce((n, s) => n + s.p.length * 6, 0);
      list.push({ at: now, title: snap.title, paper: snap.paper, blocks: snap.blocks, strokes: snap.strokes, covers: snap.covers });
      list = list.slice(size > 2e6 ? -3 : -15);     // große Seiten (PDF-Folien): nur wenige Stände
      await DB.set('ver:' + id, list);
    } catch (e) { console.warn('Version nicht gespeichert', e); }
  },
  async show() {
    if (lockedNow()) return;
    const p = pageOf(), list = ((await DB.get('ver:' + p.id)) || []).slice().reverse();
    const box = h('<div class="modal"><h3>Frühere Versionen dieser Seite</h3><div class="vers"></div><p>Aufgehoben wird der Stand vor einer Änderung, höchstens alle 10 Minuten – nur auf diesem Gerät.</p><div class="row"><button class="primary">Fertig</button></div></div>');
    $('.vers', box).innerHTML = list.length ? list.map((v, i) => {
      const text = v.blocks.map(b => parser.parseFromString(b.html, 'text/html').body.textContent).join(' ').replace(/\s+/g, ' ').trim();
      return `<div class="tr"><div><b>Stand vom ${fmtDate(v.at)}</b><small>${esc(v.title || 'Unbenannte Seite')} · ${esc(text.slice(0, 80)) || (v.strokes.length ? 'Zeichnung' : 'leer')}</small></div><button class="ghost" data-i="${i}">Wiederherstellen</button></div>`;
    }).join('') : '<p>Für diese Seite gibt es noch keine früheren Versionen.</p>';
    box.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      const v = b.dataset.i && list[+b.dataset.i]; closeOverlay(); if (!v) return;
      Hist.flush();
      Object.assign(p, { title: v.title || '', paper: v.paper || 'blank', blocks: v.blocks.map(x => ({ ...x, html: sanitize(String(x.html || '')) })), strokes: v.strokes.slice(), covers: (v.covers || []).slice() });
      touch(p); render(); toast('Version wiederhergestellt', 'Rückgängig', () => Hist.undo());
    });
    openOverlay(box);
  }
};

// ---------- Einfügen an der Schreibmarke ----------
function htmlOf(bb) { // gespeichert wird die Formel als LaTeX-Text, nicht das gerenderte Bild
  let root = bb;
  if (bb.querySelector('.math,img[data-att]')) {
    root = bb.cloneNode(true); for (const m of $$('.math', root)) m.textContent = m.dataset.tex || '';
    for (const i of $$('img[data-att]', root)) { i.removeAttribute('src'); i.removeAttribute('style'); i.removeAttribute('class'); }
  }
  return root.innerHTML.replace(/cloze revealed/g, 'cloze');
}
function placer(w = 460) { // merkt sich die Schreibmarke; fügt später dort ein oder legt einen neuen Kasten an
  const bb = activeBB(), sl = getSelection(), range = bb && sl.rangeCount ? sl.getRangeAt(0).cloneRange() : null;
  return html => {
    if (bb && bb.isConnected && range) { bb.focus(); sl.removeAllRanges(); sl.addRange(range); exec('insertHTML', html); decorate(bb); syncBlock(bb); return; }
    const [x, y] = viewPos(); newBlock(x, y, `<div>${html}</div><div><br></div>`, w); touch(pageOf()); fitCanvas();
  };
}

// ---------- Formeln (LaTeX, dargestellt mit KaTeX als MathML) ----------
const KATEX = CDN + 'KaTeX/0.16.9/katex.min.js';
function renderMath(m) {
  const done = () => { try { m.innerHTML = katex.renderToString(m.dataset.tex || '', { output: 'mathml', throwOnError: false }); } catch { m.textContent = m.dataset.tex || ''; } };
  if (window.katex) done(); else loadScript(KATEX).then(done, () => { });
}
function decorate(el) { for (const m of $$('.math', el)) renderMath(m); for (const i of $$('img[data-att]', el)) { if (i.dataset.ar) i.style.aspectRatio = i.dataset.ar; i.style.width = '100%'; lazy.observe(i); } }

// ---------- PDF-Folien als Hintergrund ----------
const PDFJS = CDN + 'pdf.js/3.11.174/';
async function pdfLib() { await loadScript(PDFJS + 'pdf.min.js'); pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js'; }
// Ausdruck: Auf der Notizseite steht pro PDF-Seite nur ein Verweis (Datei + Seitenzahl + erkannter Text).
// Das PDF selbst liegt einmal als Anhang vor; jedes Gerät zeichnet die Seiten daraus selbst.
async function insertPdf(file) {
  if (lockedNow()) return;
  const note = progress('PDF wird gelesen …');
  try {
    await pdfLib();
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise, n = pdf.numPages, W = 720, id = uid();
    await DB.set('att:' + id, { name: file.name, type: 'application/pdf', size: file.size, blob: file, book: Share.bookFolder() });
    pdfs.set(id, Promise.resolve(pdf));
    const page = pageOf(); if (!page.title) page.title = file.name.replace(/\.pdf$/i, '');
    let y = 24;
    for (const b of page.blocks) { const el = $(`.block[data-id="${b.id}"]`, canvas); y = Math.max(y, b.y + (el ? el.offsetHeight : 60) + 28); }
    for (const s of page.strokes) for (let i = 1; i < s.p.length; i += 2) y = Math.max(y, s.p[i] + 28);
    for (let i = 1; i <= n; i++) {
      if (i % 10 === 0) note.set(`PDF wird eingefügt … Seite ${i} von ${n}`);
      const pg = await pdf.getPage(i), vp = pg.getViewport({ scale: 1 }), ar = r2(vp.width / vp.height);
      const text = (await pg.getTextContent()).items.map(t => t.str).join(' ').replace(/\s+/g, ' ').trim().slice(0, 5000);
      page.blocks.push({ id: uid(), x: 40, y, w: W, html: `<div><img data-att="${id}" data-pg="${i}" data-ar="${ar}" alt="${esc(text)}"></div>` });
      y += Math.round((W - 22) / ar) + 30;
    }
    page.updated = Date.now(); save(); if (pageOf() === page) renderPage(); renderNav(); Files.queue(id, file.size);
    toast(`${n} ${n === 1 ? 'Seite' : 'Seiten'} eingefügt – im Reiter „Zeichnen“ kannst du darauf schreiben`);
  } catch (e) { console.error(e); toast(e.message === 'offline' ? 'Für PDFs wird beim ersten Mal eine Internetverbindung gebraucht.' : 'Das PDF konnte nicht gelesen werden.'); }
  note.done();
}
$('#pdfFile').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) insertPdf(f); };

// ---------- Texterkennung in Bildern (läuft auf dem Gerät) und Handschrift (mit Drive dort, sonst auf dem Gerät) ----------
async function ocrPage() {
  if (lockedNow()) return;
  await Promise.all($$('.bb img[data-att]', canvas).map(showImg));
  const imgs = $$('.bb img', canvas).filter(i => !i.alt && i.src); const p = pageOf(), hand = !!Ink.key(p); if (!imgs.length && !hand) return toast('Auf dieser Seite gibt es keine Handschrift und kein Bild ohne erkannten Text.');
  const note = progress('Texterkennung wird geladen …'); let found = 0, ht = null, worker = null;
  try {
    if (hand && Drive.on() && !secOf().lock) { note.set('Handschrift wird erkannt …'); ht = await Ink.read(p, b => Drive.ocr(b)).catch(e => (console.warn(e), null)); }
    if (imgs.length || (hand && ht === null)) {
      await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
      worker = await Tesseract.createWorker(['deu', 'eng']);
    }
    if (hand && ht === null) { note.set('Handschrift wird erkannt …'); ht = await Ink.read(p, async b => (await worker.recognize(b)).data.text); }
    for (let i = 0; i < imgs.length; i++) {
      note.set(`Text wird erkannt … Bild ${i + 1} von ${imgs.length}`);
      const text = (await worker.recognize(imgs[i].src)).data.text.replace(/\s+/g, ' ').trim().slice(0, 5000);
      if (text && imgs[i].isConnected) { imgs[i].alt = text; found++; syncBlock(imgs[i].closest('.bb')); }
    }
    await worker?.terminate();
    if (hand) toast(ht ? `Handschrift erkannt: „${ht.slice(0, 80)}${ht.length > 80 ? '…' : ''}“ – die Suche findet sie jetzt.` : 'In der Handschrift wurde kein Text erkannt.');
    if (imgs.length) toast(found ? `Text in ${found} ${found === 1 ? 'Bild' : 'Bildern'} erkannt – die Suche findet ihn jetzt.` : 'In den Bildern wurde kein Text gefunden.');
  } catch (e) { console.error(e); toast('Die Texterkennung konnte nicht geladen werden (Internet nötig).'); }
  note.done();
}

// ---------- Google Drive als Ablage ----------
// Die Verbindung gilt für das Konto, nicht für das Gerät: Das Dauer-Token liegt in Supabase (Tabelle nw_google),
// die Edge-Function "gdrive" tauscht es gegen kurzlebige Zugriffstoken. Die App sieht nur Dateien, die sie selbst angelegt hat.
const Drive = (() => {
  const cfg = () => window.NOTIZWERK_GOOGLE || {}, api = () => localStorage.getItem('nw:gapi') || 'https://www.googleapis.com';
  // immer dieselbe Rücksprung-Adresse – auch wenn die App über …/index.html (Dock, Home-Bildschirm) geöffnet wurde
  const here = () => location.origin + location.pathname.replace(/index\.html$/, '');
  let tok = null, folderId = null;
  const on = () => localStorage.getItem('nw:gdrive') === '1';
  const setOn = v => { v ? localStorage.setItem('nw:gdrive', '1') : localStorage.removeItem('nw:gdrive'); if (!v) { tok = null; folderId = null; } };
  async function token() {
    if (tok && tok.exp - Date.now() > 60e3) return tok.t;
    const j = await Sync.fn('gdrive', { action: 'token' }); if (j === null) return null;        // nicht angemeldet
    if (!j.access_token) { setOn(false); return null; }
    tok = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; setOn(true); return tok.t;
  }
  async function g(path, opt = {}) {
    const t = await token(); if (!t) return null;
    const r = await fetch(path.startsWith('http') ? path : api() + path, { ...opt, headers: { Authorization: 'Bearer ' + t, ...(opt.headers || {}) } });
    if (r.status === 401) tok = null;
    if (!r.ok) throw new Error('Google Drive: HTTP ' + r.status);
    return r;
  }
  const list = async q => { const r = await g('/drive/v3/files?fields=files(id)&q=' + encodeURIComponent(q + ' and trashed=false')); return r ? (await r.json()).files || [] : null; };
  const find = async id => { const f = await list(`appProperties has { key='nwid' and value='${id}' }`); return f && f[0] ? f[0].id : null; };
  async function folder() {
    if (folderId) return folderId;
    const f = await list("appProperties has { key='nw' and value='root' } and mimeType='application/vnd.google-apps.folder'");
    if (f && f[0]) return folderId = f[0].id;
    const r = await g('/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Notizwerk', mimeType: 'application/vnd.google-apps.folder', appProperties: { nw: 'root' } }) });
    return folderId = (await r.json()).id;
  }
  async function put(id, blob, name) { // true = liegt in Drive, null = nicht verbunden
    if (!await token()) return null;
    if (await find(id)) return true;
    return upload({ name: name || id, appProperties: { nwid: id } }, blob);
  }
  async function upload(info, blob) {
    const type = blob.type || 'application/octet-stream', meta = JSON.stringify({ ...info, parents: [await folder()] });
    if (blob.size <= 4e6) { // klein: ein einziger Aufruf
      const b = 'nw' + uid() + uid(), body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`, blob, `\r\n--${b}--`]);
      await g('/upload/drive/v3/files?uploadType=multipart&fields=id', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
    } else {                // groß: erst anmelden, dann die Daten schicken
      const r = await g('/upload/drive/v3/files?uploadType=resumable&fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type }, body: meta });
      const loc = r.headers.get('Location'); if (!loc) throw new Error('Google Drive: keine Upload-Adresse');
      await g(loc, { method: 'PUT', headers: { 'Content-Type': type }, body: blob });
    }
    return true;
  }
  async function get(id) { const fid = await find(id); if (!fid) return null; return (await g(`/drive/v3/files/${fid}?alt=media`)).blob(); }
  // Automatische Sicherungen (siehe Backup)
  async function backups() { const r = await g('/drive/v3/files?pageSize=100&orderBy=createdTime%20desc&fields=files(id,name,createdTime,size)&q=' + encodeURIComponent("appProperties has { key='nw' and value='backup' } and trashed=false")); return r ? (await r.json()).files || [] : null; }
  const read = async fid => { const r = await g(`/drive/v3/files/${fid}?alt=media`); return r ? r.json() : null; };
  const trash = fid => g('/drive/v3/files/' + fid, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"trashed":true}' });
  // Texterkennung: Drive wandelt das Bild in ein Google-Dokument um und erkennt dabei den Text; das Hilfsdokument wird sofort wieder gelöscht.
  async function ocr(blob) {
    if (!await token()) return null;
    const b = 'nw' + uid() + uid(), meta = JSON.stringify({ name: 'Notizwerk-Texterkennung', mimeType: 'application/vnd.google-apps.document', parents: [await folder()] });
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${blob.type}\r\n\r\n`, blob, `\r\n--${b}--`]);
    const up = await g('/upload/drive/v3/files?uploadType=multipart&fields=id&ocrLanguage=de', { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
    if (!up) return null;
    const { id } = await up.json();
    try { const r = await g(`/drive/v3/files/${id}/export?mimeType=text/plain`); return r ? await r.text() : null; }
    finally { await g('/drive/v3/files/' + id, { method: 'DELETE' }).catch(e => console.warn('Hilfsdokument:', e)); }
  }
  function connect() {
    if (!cfg().clientId) return toast('Google Drive ist noch nicht eingerichtet.');
    const state = uid() + uid(); localStorage.setItem('nw:gstate', state);
    location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: cfg().clientId, redirect_uri: here(), response_type: 'code', scope: 'https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: 'consent', state });
  }
  async function finish(code, state) { // Rückkehr von Google: Code gegen Token tauschen (macht die Edge-Function)
    if (state !== localStorage.getItem('nw:gstate')) return toast('Die Verbindung mit Google Drive wurde abgebrochen.');
    localStorage.removeItem('nw:gstate');
    try {
      const j = await Sync.fn('gdrive', { action: 'connect', code, redirect_uri: here() });
      if (!j?.access_token) throw new Error(j === null ? 'Bitte zuerst bei Notizwerk-Sync anmelden.' : 'keine Antwort');
      tok = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; setOn(true);
      toast('Google Drive ist verbunden – Dateien, Fotos und PDFs liegen ab jetzt dort.'); Files.run();
    } catch (e) { console.warn(e); toast('Google Drive konnte nicht verbunden werden: ' + e.message); }
  }
  async function start() {
    const q = new URLSearchParams(location.search);
    if (q.get('code') || q.get('error')) { history.replaceState(null, '', location.pathname); if (q.get('code')) return finish(q.get('code'), q.get('state')); toast('Die Verbindung mit Google Drive wurde abgebrochen' + (q.get('error') === 'access_denied' ? '.' : ': ' + q.get('error'))); }
    if (cfg().clientId && Sync.loggedIn) token().catch(() => { }); // ist das Konto (vielleicht auf einem anderen Gerät) schon verbunden?
  }
  function panel(el) {
    if (!cfg().clientId) { el.innerHTML = '<p style="font-size:12px"><b>Google Drive:</b> noch nicht eingerichtet. Dateien liegen im Supabase-Speicher.</p>'; return; }
    el.innerHTML = on()
      ? '<p style="font-size:12px"><b>Google Drive: verbunden.</b> Dateien, Fotos und PDFs liegen im Drive-Ordner „Notizwerk“. <button type="button" class="ghost" data-g="off" style="padding:2px 8px">Trennen</button></p>'
        + `<p style="font-size:12px"><b>Bildqualität in Drive:</b> <select data-q style="font:inherit;padding:2px 4px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:inherit">${Object.entries(IMGQ).map(([k, q]) => `<option value="${k}"${k === imgQ() ? ' selected' : ''}>${q.label}</option>`).join('')}</select><br>Gilt für neu eingefügte Bilder auf diesem Gerät.</p>`
        + `<p style="font-size:12px"><label><input type="checkbox" data-hw${state.ui.hw === false ? '' : ' checked'}> <b>Handschrift automatisch durchsuchbar machen</b></label><br>Dafür wird das Geschriebene als Bild kurz in dein Google Drive geladen, dort erkannt und das Bild wieder gelöscht. Gesperrte Abschnitte sind ausgenommen.</p>`
      : '<p style="font-size:12px"><b>Google Drive: nicht verbunden.</b> Verbinde es einmal – das gilt dann für alle deine Geräte. <button type="button" class="ghost" data-g="on" style="padding:2px 8px">Verbinden</button></p>';
    const sel = $('[data-q]', el); if (sel) sel.onchange = () => { state.ui.imgq = sel.value; save(); toast('Bildqualität: ' + IMGQ[sel.value].label); };
    const hw = $('[data-hw]', el); if (hw) hw.onchange = () => { state.ui.hw = hw.checked; save(); };
    el.onclick = async e => {
      const b = e.target.closest('[data-g]'); if (!b) return;
      if (b.dataset.g === 'on') return connect();
      if (!await confirmBox('Google Drive trennen?', 'Die Dateien bleiben in deinem Drive. Fotos und PDFs, die dort liegen, lassen sich danach aber nur noch auf Geräten öffnen, die sie schon geladen haben. Die automatische Sicherung hört auf.', 'Trennen')) return;
      try { await Sync.fn('gdrive', { action: 'disconnect' }); } catch (e) { console.warn(e); }
      setOn(false); localStorage.removeItem('nw:lastbackup'); toast('Google Drive getrennt.');
    };
  }
  return { on, put, get, start, panel, token, upload, backups, read, trash, ocr };
})();

// ---------- Automatische Sicherung ----------
// Einmal pro Woche landet der ganze Notizbestand als JSON-Datei im Drive-Ordner „Notizwerk“ (egal, welches Gerät gerade offen ist).
// Die letzten KEEP Sicherungen bleiben, ältere wandern in den Drive-Papierkorb.
const Backup = {
  EVERY: 7 * 864e5, KEEP: 8, busy: false, next: 0,
  async make() {
    if (this.busy) throw new Error('Es läuft schon eine Sicherung.'); this.busy = true;
    try {
      const d = new Date(), p2 = n => String(n).padStart(2, '0');
      const name = `Notizwerk-Sicherung ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}-${p2(d.getMinutes())}.json`;
      if (!await Drive.token()) throw new Error('Google Drive ist nicht verbunden.');
      await Drive.upload({ name, appProperties: { nw: 'backup' } }, new Blob([JSON.stringify(state)], { type: 'application/json' }));
      localStorage.setItem('nw:lastbackup', Date.now());
      for (const f of ((await Drive.backups()) || []).slice(this.KEEP)) await Drive.trash(f.id).catch(e => console.warn('Alte Sicherung:', e));
    } finally { this.busy = false; }
  },
  async run() { // nur nach erfolgreichem Abgleich – sonst könnte ein frisches, noch leeres Gerät sichern
    if (this.busy || Date.now() < this.next || !navigator.onLine || Sync.status !== 'ok') return;
    if (!Drive.on()) {
      if (localStorage.getItem('nw:lastbackup')) { this.next = Date.now() + 864e5; toast('Automatische Sicherung pausiert: Google Drive ist nicht mehr verbunden (☁ Synchron → Verbinden).'); }
      return;
    }
    this.next = Date.now() + 36e5; // bei Fehlern in einer Stunde noch einmal
    try {
      const list = await Drive.backups(); if (!list) return;
      if (list[0]) localStorage.setItem('nw:lastbackup', Date.parse(list[0].createdTime));
      if (!list[0] || Date.now() - Date.parse(list[0].createdTime) >= this.EVERY) await this.make();
    } catch (e) { console.warn('Automatische Sicherung:', e); }
  },
  async show() {
    const box = h('<div class="modal"><h3>Automatische Sicherungen</h3><p>Einmal pro Woche werden alle Notizen in deinem Google Drive (Ordner „Notizwerk“) gesichert. Die letzten 8 Sicherungen bleiben erhalten.</p><div class="vers"><p>Wird geladen …</p></div><div class="row"><button class="ghost" data-now>Jetzt sichern</button><button class="primary" data-x>Fertig</button></div></div>');
    const out = $('.vers', box), now = $('[data-now]', box); let list = [];
    const draw = async () => {
      try {
        list = await Drive.backups();
        if (!list) { now.disabled = true; out.innerHTML = '<p>Dafür muss Google Drive verbunden sein: oben auf ☁ tippen, anmelden und bei Google Drive „Verbinden“ wählen.</p>'; return; }
        out.innerHTML = list.length ? list.map((f, i) => `<div class="tr"><div><b>${fmtDate(f.createdTime)}</b><small>${fmtSize(+f.size || 0)}</small></div><button class="ghost" data-i="${i}">Wiederherstellen</button></div>`).join('') : '<p>Noch keine Sicherung vorhanden.</p>';
      } catch (e) { console.warn(e); out.innerHTML = '<p>Die Sicherungen konnten nicht geladen werden (Internet nötig).</p>'; }
    };
    box.addEventListener('click', async e => {
      const b = e.target.closest('button'); if (!b) return;
      if ('x' in b.dataset) return closeOverlay();
      if ('now' in b.dataset) {
        now.disabled = true; now.textContent = 'Sichert …';
        try { await this.make(); toast('Alle Notizen gesichert.'); } catch (e) { toast('Sicherung fehlgeschlagen: ' + e.message); }
        now.textContent = 'Jetzt sichern'; now.disabled = false; return draw();
      }
      const f = list[+b.dataset.i]; if (!f) return;
      if (!await confirmBox('Sicherung wiederherstellen?', `Deine Notizen werden auf allen Geräten durch den Stand vom ${fmtDate(f.createdTime)} ersetzt. Der jetzige Stand wird vorher gesichert. Gemeinsame Notizbücher bleiben, wie sie sind.`, 'Wiederherstellen')) return;
      const note = progress('Sicherung wird geladen …');
      try {
        const data = await Drive.read(f.id); if (!Array.isArray(data?.notebooks)) throw new Error('Die Datei ist beschädigt.');
        await this.make(); // erst lesen, dann sichern: Das Aufräumen darf die gewählte Sicherung nicht vorher treffen
        loadBackup(data, true);
      } catch (e) { console.warn(e); toast('Nicht wiederhergestellt: ' + e.message); }
      note.done();
    });
    openOverlay(box); draw();
  }
};
setInterval(() => Backup.run(), 60e3); setTimeout(() => Backup.run(), 15e3);

// ---------- Handschrift durchsuchbar machen ----------
// Der erkannte Text liegt nur auf dem Gerät (IndexedDB "inktext": Seite → { k Prüfsumme der Striche, t Text }) und wird nur für die Suche benutzt.
const Ink = {
  map: {}, busy: false, next: 0, keys: new WeakMap(),
  ready: DB.get('inktext').then(m => { if (m) Ink.map = m; }),
  strokes: p => p.strokes.filter(s => !s.o && s.k !== 'poly'), // ohne Textmarker und Formen
  key(p) {
    const c = this.keys.get(p.strokes); if (c && c.n === p.strokes.length) return c.k;
    let x = 7, n = 0; for (const s of this.strokes(p)) { n++; for (const v of s.p) x = (Math.imul(x, 31) + Math.round(v * 10)) | 0; }
    const k = n ? n + '.' + x : ''; this.keys.set(p.strokes, { n: p.strokes.length, k }); return k;
  },
  text(p) { return p.strokes.length ? this.map[p.id]?.t || '' : ''; },
  images(p) { // schwarze Schrift auf Weiß, lange Seiten in überlappenden Stücken
    const list = this.strokes(p).map(s => { let a = 1e9, b = 1e9, c = -1e9, d = -1e9; for (let i = 0; i < s.p.length; i += 2) { a = Math.min(a, s.p[i]); c = Math.max(c, s.p[i]); b = Math.min(b, s.p[i + 1]); d = Math.max(d, s.p[i + 1]); } return { s, a, b, c, d }; });
    if (!list.length) return [];
    const x0 = Math.min(...list.map(l => l.a)) - 20, x1 = Math.max(...list.map(l => l.c)) + 20, y0 = Math.min(...list.map(l => l.b)) - 20, y1 = Math.max(...list.map(l => l.d)) + 20;
    const z = Math.min(2, 3600 / (x1 - x0)), H = 1500, out = [];
    for (let y = y0; y < y1; y += H - 100) {
      const part = list.filter(l => l.d >= y && l.b <= y + H);
      if (part.length) out.push(() => {
        const c = document.createElement('canvas'); c.width = Math.ceil((x1 - x0) * z); c.height = Math.ceil(Math.min(H, Math.max(60, y1 - y)) * z);
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.scale(z, z); g.translate(-x0, -y); g.lineCap = g.lineJoin = 'round'; g.strokeStyle = '#000';
        for (const { s } of part) { g.lineWidth = Math.max(1.5, Math.min(4, s.w)); g.stroke(new Path2D(pathD(s.p))); }
        return new Promise(r => c.toBlob(b => { c.width = c.height = 0; r(b); }, 'image/png'));
      });
      if (y + H >= y1) break;
    }
    return out;
  },
  async read(p, recognize) { // recognize(blob) → Text oder null (nicht verfügbar)
    const k = this.key(p), parts = [];
    for (const make of this.images(p)) { const t = await recognize(await make()); if (t == null) return null; parts.push(t); }
    const t = parts.join(' ').replace(/\uFEFF|_{4,}/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 20000);
    this.map[p.id] = { k, t }; await DB.set('inktext', this.map); return t;
  },
  async run() { // im Hintergrund, nur mit Google Drive und erst, wenn eine Seite eine Minute ruht
    if (this.busy || Date.now() < this.next || !Drive.on() || !navigator.onLine || document.hidden || state.ui.hw === false || Sync.status !== 'ok') return;
    this.busy = true;
    try {
      await this.ready; let n = 0; const alive = new Set(), todo = [];
      for (const { sec, page } of allPages()) { alive.add(page.id); if (!sec.lock && this.key(page) && this.map[page.id]?.k !== this.key(page) && Date.now() - page.updated > 60e3) todo.push(page); }
      for (const id of Object.keys(this.map)) if (!alive.has(id)) delete this.map[id];
      for (const p of todo) { if (n++ >= 5 || await this.read(p, b => Drive.ocr(b)) === null) break; }
    } catch (e) { console.warn('Handschrifterkennung:', e); this.next = Date.now() + 30 * 60e3; }
    this.busy = false;
  }
};
setInterval(() => Ink.run(), 60e3); setTimeout(() => Ink.run(), 20e3);

// Ablage: Google Drive, wenn verbunden – sonst der Supabase-Speicher (bis 50 MB je Datei).
const Store = {
  async put(id, blob, name, book) {
    if (book) return blob.size > Files.MAX ? true : Sync.file(id, blob, 'book/' + book);
    if (Drive.on()) return Drive.put(id, blob, name); return blob.size > Files.MAX ? true : Sync.file(id, blob);
  },
  async get(id) {
    let b = null; if (Drive.on()) b = await Drive.get(id).catch(e => (console.warn(e), null));
    b = b || await Sync.file(id).catch(() => null);
    if (!b && typeof Share !== 'undefined') for (const f of Share.folders()) { b = await Sync.file(id, undefined, 'book/' + f).catch(() => null); if (b) break; }
    return b;
  }
};

// ---------- Ausgelagerte Bilder und PDF-Seiten anzeigen ----------
// <img data-att="ID"> = Foto, <img data-att="ID" data-pg="3"> = Seite 3 eines PDFs. Das Bild entsteht erst auf dem Gerät.
const blobs = new Map(), urls = new Map(), pdfs = new Map();
function attBlob(id) { // lokal vorhanden? sonst aus der Ablage holen und hier aufheben
  if (!blobs.has(id)) blobs.set(id, (async () => {
    const r = await DB.get('att:' + id).catch(() => null); if (r?.blob) return r.blob;
    const b = await Store.get(id).catch(() => null);
    if (b) DB.set('att:' + id, { name: '', type: b.type, size: b.size, blob: b }).catch(() => { }); else blobs.delete(id);
    return b;
  })());
  return blobs.get(id);
}
async function pdfPage(id, blob, n) {
  await pdfLib();
  if (!pdfs.has(id)) pdfs.set(id, blob.arrayBuffer().then(d => pdfjsLib.getDocument({ data: d }).promise));
  const pg = await (await pdfs.get(id)).getPage(n), vp = pg.getViewport({ scale: 1400 / pg.getViewport({ scale: 1 }).width }), c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await pg.render({ canvasContext: ctx, viewport: vp }).promise;
  const out = await new Promise(r => c.toBlob(r, 'image/jpeg', .85)); c.width = c.height = 0; return URL.createObjectURL(out);
}
function showImg(img) {
  const id = img.dataset.att, pg = +img.dataset.pg || 0, key = id + ':' + pg;
  if (!urls.has(key)) urls.set(key, attBlob(id).then(b => b ? (pg ? pdfPage(id, b, pg) : URL.createObjectURL(b)) : null).catch(e => (console.warn(e), null)).then(u => { if (!u) urls.delete(key); return u; }));
  return urls.get(key).then(u => { img.classList.toggle('missing', !u); if (u && img.src !== u) img.src = u; return !!u; });
}
const lazy = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { lazy.unobserve(e.target); showImg(e.target); } }, { root: scroller, rootMargin: '1200px' });
canvas.addEventListener('click', async e => { // fehlendes Bild antippen = noch einmal versuchen
  const i = e.target.closest?.('img.missing'); if (!i) return;
  if (!await showImg(i)) toast(navigator.onLine ? 'Dieses Bild liegt noch nicht in der Ablage – es wird vom anderen Gerät noch hochgeladen.' : 'Ohne Internet kann das Bild nicht geladen werden.');
});
// Neues Foto: mit Google Drive wird es ausgelagert, sonst steht es wie bisher direkt in der Notiz.
// Bildqualität für Drive (pro Gerät). px = längste Seite, q = Kompression; Original = Datei unverändert.
const IMGQ = {
  orig: { label: 'Original (volle Qualität)', short: 'in Originalqualität' },
  high: { label: 'Hoch – 2400 px, ca. 0,5–1 MB', short: 'in hoher Qualität (2400 px)', px: 2400, q: .85 },
  mid:  { label: 'Mittel – 1600 px, ca. 0,2–0,5 MB', short: 'in mittlerer Qualität (1600 px)', px: 1600, q: .8 },
  low:  { label: 'Klein – 1000 px, ca. 0,1 MB', short: 'in kleiner Qualität (1000 px)', px: 1000, q: .75 }
};
const imgQ = () => IMGQ[state.ui.imgq] ? state.ui.imgq : 'orig';
async function shrink(file, px, q) { // längste Seite auf px, WebP – Safari kann das nicht schreiben, dann JPEG
  const url = URL.createObjectURL(file), im = new Image(); im.src = url; await im.decode(); URL.revokeObjectURL(url);
  const k = Math.min(1, px / Math.max(im.width, im.height)), c = document.createElement('canvas'), x = c.getContext('2d');
  c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); x.drawImage(im, 0, 0, c.width, c.height);
  let b = await new Promise(r => c.toBlob(r, 'image/webp', q));
  if (!b || b.type !== 'image/webp') { x.globalCompositeOperation = 'destination-over'; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); b = await new Promise(r => c.toBlob(r, 'image/jpeg', q)); }
  c.width = c.height = 0; return b.size < file.size ? b : file; // nie größer als das Original
}
// Mit Drive wird das Bild in der gewählten Qualität abgelegt (orig = die eingefügte Datei), ohne Drive die verkleinerte Fassung in der Notiz.
async function imgHtml(dataUrl, orig) {
  const book = Share.bookFolder();
  if (!Drive.on() && !book) return `<img src="${dataUrl}">`;
  const keep = orig && /^image\/(png|jpe?g|gif|webp)$/.test(orig.type), Q = IMGQ[book && imgQ() === 'orig' ? 'high' : imgQ()];
  const blob = keep ? (Q.px && orig.type !== 'image/gif' ? await shrink(orig, Q.px, Q.q) : orig) : await (await fetch(dataUrl)).blob(), im = new Image(); im.src = dataUrl; await im.decode();
  const base = keep && orig.name ? orig.name.replace(/\.[^.]+$/, '') : 'Bild ' + fmtDate(Date.now()).replace(/[.:]/g, '-');
  const name = base + '.' + ({ 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png', 'image/gif': 'gif' }[blob.type] || 'jpg');
  const id = uid(); await DB.set('att:' + id, { name, type: blob.type, size: blob.size, blob, book });
  Files.queue(id, blob.size);
  return `<img data-att="${id}" data-ar="${r2(im.width / im.height)}">`;
}

// ---------- Dateianhänge und Tonaufnahmen ----------
// Die Datei liegt lokal in IndexedDB (att:<id>) und wird zusätzlich in den Cloud-Speicher hochgeladen.
// Andere Geräte laden sie beim ersten Öffnen herunter.
const Files = {
  MAX: 50e6, busy: false,
  async queue(id, size) {
    if (size > this.MAX && !Drive.on()) return toast('Größer als 50 MB – ohne Google Drive bleibt diese Datei nur auf diesem Gerät.');
    await DB.set('att-pending', [...((await DB.get('att-pending')) || []), id]); this.run();
  },
  async run() { // lädt alles hoch, was noch aussteht; bricht ab, wenn nicht angemeldet oder offline
    if (this.busy || !navigator.onLine || typeof Sync === 'undefined') return; this.busy = true;
    try {
      if (!await DB.get('att-migrated')) { // einmalig: Anhänge aus der Zeit vor der Synchronisation nachreichen
        const ids = new Set(); for (const { page } of allPages()) for (const b of page.blocks) for (const m of b.html.matchAll(/data-att="([a-z0-9]+)"/gi)) ids.add(m[1]);
        const have = []; for (const id of ids) { const r = await DB.get('att:' + id); if (r?.blob && (r.size <= this.MAX || Drive.on())) have.push(id); }
        await DB.set('att-pending', [...new Set([...((await DB.get('att-pending')) || []), ...have])]); await DB.set('att-migrated', true);
      }
      for (const id of (await DB.get('att-pending')) || []) {
        const r = await DB.get('att:' + id);
        if (r?.blob && !await Store.put(id, r.blob, r.name, r.book)) break;
        await DB.set('att-pending', ((await DB.get('att-pending')) || []).filter(x => x !== id));
      }
    } catch (e) { console.warn('Anhang-Upload:', e); }
    this.busy = false;
  }
};
setInterval(() => Files.run(), 60e3); addEventListener('online', () => Files.run()); setTimeout(() => Files.run(), 4000);
const attHtml = (id, label) => `<span class="att" data-att="${id}" contenteditable="false">${esc(label)}</span>&nbsp;`;
function pick(title, opts) { // Auswahl-Dialog; liefert den Schlüssel der gewählten Möglichkeit oder null
  return new Promise(res => {
    let done = false; const fin = v => { if (done) return; done = true; res(v); closeOverlay(); };
    const box = h(`<div class="modal"><h3>${esc(title)}</h3>${opts.map(o => `<button class="choice" data-k="${o.k}"><b>${esc(o.label)}</b><small>${esc(o.text)}</small></button>`).join('')}<div class="row"><button class="ghost">Abbrechen</button></div></div>`);
    box.onclick = e => { const b = e.target.closest('button'); if (b) fin(b.dataset.k || null); };
    openOverlay(box, () => fin(null));
  });
}
// Fragt bei PDFs und Fotos, ob der Inhalt sichtbar auf die Seite soll oder nur ein Link zur Datei.
async function addFiles(files, put = placer()) {
  if (lockedNow()) return;
  for (const f of files) {
    if (f.size > 300e6) { toast(`„${f.name}“ ist zu groß (höchstens 300 MB).`); continue; }
    const head = `„${f.name}“ (${fmtSize(f.size)}) einfügen`, local = f.size > Files.MAX && !Drive.on() ? ' Über 50 MB: bleibt ohne Google Drive nur auf diesem Gerät.' : '';
    let how = 'att';
    const shared = Share.bookFolder(), drive = Drive.on() && !shared;
    const where = shared ? ' Gespeichert wird die Datei im gemeinsamen Notizwerk-Speicher, damit alle Mitglieder sie sehen.' : drive ? ' Gespeichert wird die Datei in deinem Google Drive (Ordner „Notizwerk“).' : ' Gespeichert wird die Datei im Notizwerk-Speicher (Supabase).';
    if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) how = await pick(head, [
      { k: 'print', label: 'Als Ausdruck', text: 'Jede Seite ist auf der Notizseite zu sehen. Du kannst darauf schreiben, der Text ist durchsuchbar.' + where + local },
      { k: 'att', label: 'Nur als Link', text: 'In der Notiz steht ein kleiner Eintrag, das PDF öffnet sich beim Antippen.' + where + local }]);
    else if (/^image\/(png|jpe?g|gif|webp)$/.test(f.type)) how = await pick(head, [
      { k: 'img', label: 'Als Bild anzeigen', text: drive
        ? `Das Bild ist wie ein Ausdruck auf der Seite zu sehen, du kannst darauf schreiben. Es wird ${IMGQ[imgQ()].short} in deinem Google Drive (Ordner „Notizwerk“) gespeichert – ändern unter ☁ Synchron.`
        : 'Das Bild ist wie ein Ausdruck auf der Seite zu sehen, du kannst darauf schreiben. Es wird dafür verkleinert (meist 0,1–0,5 MB) und mit der Notiz gespeichert.' },
      { k: 'att', label: 'Nur als Link', text: 'In der Notiz steht nur ein kleiner Eintrag, das Bild öffnet sich beim Antippen in Originalgröße.' + where + local }]);
    if (!how) continue;
    if (how === 'print') { await insertPdf(f); continue; }
    if (how === 'img') { await insertImage(f); continue; }
    const id = uid();
    try { await DB.set('att:' + id, { name: f.name, type: f.type, size: f.size, blob: f, book: Share.bookFolder() }); } catch { toast('Die Datei konnte nicht gespeichert werden.'); continue; }
    put(attHtml(id, `📎 ${f.name} (${fmtSize(f.size)})`)); Files.queue(id, f.size);
  }
}
$('#anyFile').onchange = e => { const files = [...e.target.files], put = placer(); e.target.value = ''; addFiles(files, put); };
let rec = null;
async function toggleRecording(b) {
  if (rec) return rec.mr.stop();
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return toast('Dieser Browser kann keine Tonaufnahmen machen.');
  let stream; try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return toast('Kein Zugriff auf das Mikrofon.'); }
  const mr = new MediaRecorder(stream, { audioBitsPerSecond: 32000 }), chunks = [], // Sprachqualität: 90 Minuten ≈ 22 MB
     t0 = Date.now(), mm = s => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  mr.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  mr.onstop = async () => {
    clearInterval(rec.tick); rec = null; stream.getTracks().forEach(t => t.stop()); b.textContent = '● Aufnahme'; b.classList.remove('on');
    const blob = new Blob(chunks, { type: mr.mimeType || 'audio/mp4' }), id = uid(), secs = Math.round((Date.now() - t0) / 1000);
    try { await DB.set('att:' + id, { name: `Aufnahme ${fmtDate(t0)}`, audio: true, type: blob.type, size: blob.size, blob, book: Share.bookFolder() }); } catch { return toast('Die Aufnahme konnte nicht gespeichert werden.'); }
    placer()(attHtml(id, `🎙 Aufnahme ${fmtDate(t0)} · ${mm(secs)}`)); Files.queue(id, blob.size);
  };
  mr.start(5000); b.classList.add('on');
  rec = { mr, tick: setInterval(() => b.textContent = '■ Stopp ' + mm(Math.round((Date.now() - t0) / 1000)), 500) };
  toast('Aufnahme läuft – zum Beenden noch einmal auf den Knopf tippen.');
}
addEventListener('beforeunload', e => { if (rec) { e.preventDefault(); e.returnValue = ''; } });
async function openAtt(id, label = '') {
  let r = null; try { r = await DB.get('att:' + id); } catch { }
  if (!r?.blob) { // auf diesem Gerät noch nicht vorhanden → aus der Cloud holen und hier aufheben
    const note = progress('Datei wird geladen …'); let blob = null;
    try { blob = await Store.get(id); } catch (e) { console.warn(e); }
    note.done();
    if (!blob) return toast(navigator.onLine ? 'Diese Datei ist (noch) nicht in der Cloud – sie liegt nur auf dem Gerät, auf dem sie eingefügt wurde.' : 'Ohne Internet kann die Datei nicht geladen werden.');
    r = { name: label.replace(/^\S+\s/, '').replace(/\s\([\d,]+ (MB|KB)\)$/, '') || 'Datei', audio: label.startsWith('🎙'), type: blob.type, size: blob.size, blob };
    try { await DB.set('att:' + id, r); } catch { }
  }
  const url = URL.createObjectURL(r.blob);
  if (r.audio || /^audio\//.test(r.type)) {
    $('#player')?.remove();
    const box = h('<div id="player"><audio controls autoplay></audio><button title="Schließen">✕</button></div>');
    $('audio', box).src = url; $('button', box).onclick = () => { box.remove(); URL.revokeObjectURL(url); };
    document.body.append(box); return;
  }
  const a = document.createElement('a'); a.href = url; a.download = r.name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 30e3);
}
canvas.addEventListener('click', async e => {
  const att = e.target.closest('.att'); if (att) { e.preventDefault(); return openAtt(att.dataset.att, att.textContent); }
  const m = e.target.closest('.math'); if (!m || study) return;
  const bb = m.closest('.bb'), tex = await ask('Formel bearbeiten (LaTeX) – leer lassen zum Entfernen', m.dataset.tex || '', 'Übernehmen'); if (tex === null) return;
  if (tex) { m.dataset.tex = tex; renderMath(m); } else m.remove();
  syncBlock(bb);
});

// ---------- Web-Clipper: Lesezeichen, das Titel, Adresse und markierten Text als neue Seite ablegt ----------
function handleClip() {
  if (!location.hash.startsWith('#clip=')) return;
  let c; try { c = JSON.parse(decodeURIComponent(location.hash.slice(6))); } catch { return; }
  history.replaceState(null, '', location.pathname + location.search);
  const p = addPage(String(c.t || 'Web-Notiz').slice(0, 200)), url = String(c.u || '');
  const text = String(c.s || '').slice(0, 20000).split(/\n+/).filter(l => l.trim()).map(l => `<div>${esc(l)}</div>`).join('');
  p.blocks.push({ id: uid(), x: 48, y: 30, w: 640, html: (/^https?:/i.test(url) ? `<div><a href="${esc(url)}">${esc(url)}</a></div><div><br></div>` : '') + (text || '<div><br></div>') });
  go(p.id); toast('Web-Notiz als neue Seite angelegt');
}
addEventListener('hashchange', () => state && handleClip());
function clipperDialog() {
  const app = location.origin + location.pathname;
  const js = `javascript:(()=>{const s=String(getSelection()).slice(0,6000);open(${JSON.stringify(app)}+'#clip='+encodeURIComponent(JSON.stringify({t:document.title,u:location.href,s})))})()`;
  const box = h('<div class="modal"><h3>Web-Clipper</h3><p>Ziehe diesen Knopf in die Lesezeichenleiste deines Browsers. Auf einer Webseite markierst du dann Text und klickst das Lesezeichen – Notizwerk legt daraus eine neue Seite mit Titel, Adresse und Text an.</p><a class="clip">＋ In Notizwerk merken</a><p>Auf iPhone und iPad ist das umständlich. Dort einfach Text kopieren und in eine Seite einfügen.</p><div class="row"><button class="primary">Fertig</button></div></div>');
  const a = $('.clip', box); a.href = js; a.onclick = e => { e.preventDefault(); toast('Nicht klicken, sondern in die Lesezeichenleiste ziehen.'); };
  $('.primary', box).onclick = closeOverlay; openOverlay(box);
}

// ---------- Teilen: die Seite als eigenständige Datei weitergeben ----------
async function sharePage() {
  if (lockedNow()) return;
  const p = pageOf(), title = p.title || 'Unbenannte Seite';
  // ausgelagerte Bilder und PDF-Seiten werden für die Datei fest eingebettet
  await Promise.all($$('.bb img[data-att]', canvas).map(i => showImg(i).then(() => i.decode()).catch(() => { })));
  const blocks = p.blocks.map(b => {
    const pos = `left:${+b.x || 0}px;top:${+b.y || 0}px;width:${+b.w || 300}px`;
    const bb = $(`.block[data-id="${CSS.escape(String(b.id))}"] .bb`, canvas); if (!bb || !bb.querySelector('img[data-att]')) return `<div class="b" style="${pos}">${sanitize(b.html)}</div>`;
    const c = bb.cloneNode(true), live = $$('img[data-att]', bb);
    $$('img[data-att]', c).forEach((im, k) => {
      const src = live[k]; im.removeAttribute('class'); if (!src.naturalWidth) return;
      const cv = document.createElement('canvas'), f = Math.min(1, 1400 / src.naturalWidth); cv.width = src.naturalWidth * f; cv.height = src.naturalHeight * f;
      cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height); im.src = cv.toDataURL('image/jpeg', .8);
    });
    for (const m of $$('.math', c)) m.textContent = m.dataset.tex || '';
    return `<div class="b" style="${pos}">${c.innerHTML}</div>`;
  }).join('');
  const html = `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>
<style>body{font:15px/1.55 system-ui,sans-serif;margin:24px;color:#1f2328}h1.t{font-weight:400;margin:0 0 4px}small.t{color:#6b7280}.pg{position:relative;margin-top:18px;width:${canvas.offsetWidth}px;height:${canvas.offsetHeight}px}.b{position:absolute;padding:4px 10px}.b img{max-width:100%}
.b table{border-collapse:collapse;width:100%}.b td,.b th{border:1px solid #ddd;padding:4px 8px}.b ul.todo{list-style:none;padding-left:0}.b ul.todo li::before{content:"☐ "}.b ul.todo li.done::before{content:"☑ "}.b .att{background:#eee;border-radius:6px;padding:1px 8px}
svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible;color:#1f2328;pointer-events:none}svg path{fill:none;stroke-linecap:round;stroke-linejoin:round}</style>
<h1 class="t">${esc(title)}</h1><small class="t">Aus Notizwerk · ${fmtDate(Date.now())}</small><div class="pg">${blocks}<svg>${p.strokes.map(s => strokeEl(s).outerHTML).join('')}</svg></div></html>`;
  const name = title.replace(/[\\/:*?"<>|]/g, '_') + '.html', file = new File([html], name, { type: 'text/html' });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title }); } catch { } }
  else { download(name, html, 'text/html'); toast('Seite als Datei gespeichert – die kannst du verschicken.'); }
}

// ---------- Unterabschnitte und Abschnittssperre ----------
async function pwHash(salt, pw) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + pw)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function unlockSection(s) {
  const pw = await ask(`Passwort für „${s.name}“`, '', 'Entsperren', 'password'); if (pw === null) return false;
  const [salt, hash] = s.lock.split(':');
  if (await pwHash(salt, pw) !== hash) { toast('Falsches Passwort.'); return false; }
  unlocked.add(s.id); render(); return true;
}
function secExtra(s) {
  const secs = nbOf().sections, i = secs.indexOf(s), setLvl = v => { s.lvl = v; renderNav(); save(); };
  return [
    { label: 'Abschnitt abfragen', fn: () => { if (s !== secOf()) selectSection(s.id); quiz(s); } },
    !s.lvl && i > 0 && { label: 'Zum Unterabschnitt machen →', fn: () => setLvl(1) },
    !!s.lvl && { label: '← Höher stufen', fn: () => setLvl(0) },
    !s.lock && !nbOf().shared && { label: 'Mit Passwort sperren …', fn: async () => {
      if (!crypto?.subtle) return toast('Die Sperre braucht eine sichere Verbindung (https).');
      const pw = await ask('Neues Passwort für diesen Abschnitt', '', 'Weiter', 'password'); if (!pw) return;
      if (await ask('Passwort wiederholen', '', 'Sperren', 'password') !== pw) return toast('Die Passwörter stimmen nicht überein.');
      const salt = uid(); s.lock = salt + ':' + await pwHash(salt, pw); render(); save();
      toast('Abschnitt gesperrt. Achtung: Das ist ein Sichtschutz, keine Verschlüsselung.');
    } },
    !!s.lock && isLocked(s) && { label: 'Entsperren …', fn: () => unlockSection(s) },
    !!s.lock && !isLocked(s) && { label: 'Jetzt sperren', fn: () => { unlocked.delete(s.id); render(); } },
    !!s.lock && { label: 'Sperre entfernen …', fn: async () => { if (isLocked(s) && !await unlockSection(s)) return; s.lock = ''; unlocked.delete(s.id); render(); save(); toast('Sperre entfernt'); } }
  ];
}
$('#unlockBtn').onclick = () => unlockSection(secOf());

// ---------- Abschnitts-Abfrage ----------
// Jede Lücke (getippter Text) und jede Abdeckung (Handschrift, Folien) wird zu einer Frage.
function quizItems(sec) {
  const out = [];
  for (const page of sec.pages) {
    const list = [];
    for (const b of page.blocks) {
      if (!b.html.includes('cloze')) continue;
      const body = parser.parseFromString(b.html, 'text/html').body;
      for (const c of $$('.cloze', body)) {
        const root = c.parentElement.closest('li,div,p,h1,h2,h3,td,th,blockquote,pre') || body, mine = $$('.cloze', root), clone = root.cloneNode(true);
        $$('.cloze', clone).forEach((x, j) => { x.className = j === mine.indexOf(c) ? 'qgap' : 'qother'; });
        list.push({ type: 'text', page, y: b.y, x: b.x, html: root === body ? clone.innerHTML : clone.outerHTML, answer: c.textContent.trim() });
      }
    }
    for (const c of page.covers || []) list.push({ type: 'cover', page, y: c.y, x: c.x, cover: c });
    out.push(...list.sort((p, q) => p.y - q.y || p.x - q.x));
  }
  return out;
}
// Ausschnitt einer (beliebigen) Seite rund um eine Abdeckung – alle Abdeckungen verdeckt, Lücken ebenso.
function clipEl(page, cov) {
  const M = 50, rx = Math.max(0, cov.x - M), ry = Math.max(0, cov.y - M), rw = cov.x - rx + cov.w + M, rh = cov.y - ry + cov.h + M;
  const W = Math.min(680, innerWidth * .92 - 40), k = Math.min(1.6, W / rw);
  const outer = h('<div class="qclip"><div class="qpage"></div></div>'), inner = outer.firstChild;
  outer.style.width = Math.round(rw * k) + 'px'; outer.style.height = Math.round(rh * k) + 'px';
  Object.assign(inner.style, { width: rx + rw + 200 + 'px', height: ry + rh + 200 + 'px', transform: `scale(${k}) translate(${-rx}px, ${-ry}px)` });
  for (const b of page.blocks) { const el = blockEl(b); $('.bb', el).contentEditable = 'false'; inner.append(el); $$('img[data-att]', el).forEach(showImg); }
  const svg = document.createElementNS(SVGNS, 'svg'); svg.append(...page.strokes.map(strokeEl)); inner.append(svg);
  for (const c of page.covers || []) {
    const el = document.createElement('div'); el.className = 'cover' + (c === cov ? ' qtarget' : '');
    Object.assign(el.style, { left: c.x + 'px', top: c.y + 'px', width: c.w + 'px', height: c.h + 'px' }); inner.append(el);
  }
  return outer;
}
function quiz(sec = secOf()) {
  if (isLocked(sec)) return toast('Dieser Abschnitt ist gesperrt – erst entsperren.');
  Hist.flush(); const all = quizItems(sec);
  if (!all.length) return toast('In diesem Abschnitt gibt es noch nichts abzufragen. Markiere Text und tippe auf „Lücke“ – oder ziehe im Reiter „Zeichnen“ mit „Abdecken“ ein Rechteck über Handschrift oder eine Folie.');
  const box = h('<div class="modal quiz" tabindex="-1"></div>');
  let list = [], i = 0, wrong = [], keys = null;
  const pages = new Set(all.map(x => x.page)).size;
  function start() {
    box.className = 'modal quiz';
    box.innerHTML = `<h3>${esc(sec.name)} abfragen</h3><p>${all.length} ${all.length === 1 ? 'Frage' : 'Fragen'} auf ${pages} ${pages === 1 ? 'Seite' : 'Seiten'}</p>
      <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" data-mix> Reihenfolge mischen</label>
      <div class="row"><button class="ghost" data-a="close">Abbrechen</button><button class="primary" data-a="go">Los geht's</button></div>`;
  }
  function run(items) {
    list = items.slice(); if (box.querySelector('[data-mix]')?.checked || run.mix) { run.mix = true; for (let j = list.length - 1; j > 0; j--) { const r = Math.floor(Math.random() * (j + 1)); [list[j], list[r]] = [list[r], list[j]]; } }
    i = 0; wrong = []; ask();
  }
  function ask() {
    if (i >= list.length) return result();
    const it = list[i]; box.className = 'modal quiz';
    box.innerHTML = `<div class="qhead"><i>${esc(it.page.title || 'Unbenannte Seite')}</i> · Frage ${i + 1} von ${list.length}</div><div class="qbody"></div>
      <div class="row"><button class="ghost" data-a="close" style="margin-right:auto">Beenden</button><button class="primary" data-a="show">Aufdecken</button></div>`;
    const body = $('.qbody', box);
    if (it.type === 'text') { body.innerHTML = `<div class="bb qtext">${it.html}</div>`; decorate(body); $$('img[data-att]', body).forEach(showImg); }
    else body.append(clipEl(it.page, it.cover));
    box.focus();
  }
  function reveal() {
    box.classList.add('revealed'); $('.qtarget', box)?.classList.add('revealed');
    $('.row', box).innerHTML = '<button class="ghost" data-a="close" style="margin-right:auto">Beenden</button><button class="ghost no" data-a="no">✗ Nicht gewusst</button><button class="primary" data-a="yes">✓ Gewusst</button>';
  }
  function result() {
    const n = list.length, ok = n - wrong.length; box.className = 'modal quiz';
    box.innerHTML = `<h3>Fertig! ${ok} von ${n} gewusst.</h3>${wrong.length ? '<p>Nicht gewusst (antippen öffnet die Seite):</p><ul class="qres">' + wrong.map((w, j) => `<li data-w="${j}"><i>${esc(w.page.title || 'Unbenannte Seite')}:</i> ${w.type === 'text' ? esc(w.answer) : 'Abdeckung (Handschrift/Folie)'}</li>`).join('') + '</ul>' : '<p>Alles gewusst. 🎉</p>'}
      <div class="row" style="flex-wrap:wrap">${wrong.length ? '<button class="ghost" data-a="wrong">Nur die falschen wiederholen</button>' : ''}<button class="ghost" data-a="again">Alle nochmal</button><button class="primary" data-a="close">Schließen</button></div>`;
  }
  box.addEventListener('click', e => {
    const li = e.target.closest('[data-w]'); if (li) { const w = wrong[+li.dataset.w]; closeOverlay(); return go(w.page.id); }
    const b = e.target.closest('[data-a]'); if (!b) return;
    const a = b.dataset.a;
    if (a === 'close') closeOverlay();
    else if (a === 'go') run(all);
    else if (a === 'show') reveal();
    else if (a === 'yes' || a === 'no') { if (a === 'no') wrong.push(list[i]); i++; ask(); }
    else if (a === 'wrong') run(wrong);
    else if (a === 'again') run(all);
  });
  keys = e => { // Leertaste/Enter: aufdecken bzw. gewusst · 1 oder ←: nicht gewusst · 2 oder →: gewusst
    if (!overlay.contains(box) || e.target.closest?.('input')) return;
    const show = $('[data-a=show]', box), yes = $('[data-a=yes]', box), no = $('[data-a=no]', box);
    if ((e.key === ' ' || e.key === 'Enter') && (show || yes)) { e.preventDefault(); (show || yes).click(); }
    else if ((e.key === '1' || e.key === 'ArrowLeft') && no) { e.preventDefault(); no.click(); }
    else if ((e.key === '2' || e.key === 'ArrowRight') && yes) { e.preventDefault(); yes.click(); }
  };
  addEventListener('keydown', keys);
  start(); openOverlay(box, () => removeEventListener('keydown', keys)); box.focus();
}

// ---------- Menüs ----------
Object.assign(ACT, {
  quiz: () => quiz(),
  pdf: () => $('#pdfFile').click(),
  attach: () => lockedNow() || $('#anyFile').click(),
  audio: b => lockedNow() || toggleRecording(b),
  ocr: ocrPage,
  formula: async () => {
    if (lockedNow()) return;
    const put = placer(), tex = await ask('Formel in LaTeX-Schreibweise, z. B. \\frac{a}{b} oder x^2', '', 'Einfügen'); if (!tex) return;
    put(`<span class="math" data-tex="${esc(tex)}" contenteditable="false">${esc(tex)}</span>&nbsp;`);
  },
  file: b => menu(b, [
    { label: 'Seite teilen …', fn: sharePage },
    { label: 'Seite als Markdown exportieren', fn: () => lockedNow() || exportMd() },
    { label: 'Drucken / als PDF sichern', fn: () => print() },
    '-',
    { label: 'Frühere Versionen dieser Seite …', fn: () => Versions.show() },
    { label: `Papierkorb (${state.trash.length})`, fn: showTrash },
    '-',
    { label: 'Automatische Sicherungen …', fn: () => Backup.show() },
    { label: 'Backup speichern (alle Notizen)', fn: () => download(`notizwerk-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(state), 'application/json') },
    { label: 'Backup laden …', fn: () => $('#jsonFile').click() },
    '-',
    { label: 'Web-Clipper einrichten …', fn: clipperDialog }
  ])
});
