'use strict';
/* Notizwerk – geteilte Notizbücher: Mitglieder, Einladungen, Abgleich und Live-Zusammenarbeit.
   Ein geteiltes Notizbuch hat nb.shared = { role: 'owner' | 'edit' | 'read' }. Seine Seiten liegen in nw_spages,
   der Aufbau (Abschnitte, Reihenfolge) in nw_books.struct. Gleichzeitige Änderungen werden pro Element
   zusammengeführt (Textkasten, Strich, Abdeckung), live verteilt über einen Realtime-Kanal je Notizbuch. */
const Share = (() => {
  const POLL = 30e3, POLL_OPEN = 8e3, PUSH_DELAY = 1200, LIVE_DELAY = 120;
  // Jedes Gerät (jeder geöffnete Tab) hat eine eigene Kennung – so sieht man auch die eigenen anderen Geräte live
  const DEV = uid() + uid();
  const PALETTE = ['#e5484d', '#e8890c', '#2b9a66', '#0c8599', '#3b5bdb', '#8e4ec6', '#c2298a', '#a16207'];
  // Vergleich unabhängig von der Feldreihenfolge (Postgres sortiert die Felder gespeicherter Objekte um)
  const key = x => JSON.stringify(x ?? null, (k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort().reduce((o, kk) => (o[kk] = v[kk], o), {}) : v);
  const clone = x => JSON.parse(JSON.stringify(x));
  const enc = encodeURIComponent;
  let me = null, meta = { books: {} }, started = false, busy = false, again = false, pushT = null, liveT = null, applying = false;
  const members = new Map();   // bookId → [{ user_id, role, name }]
  const chans = new Map();     // bookId → Realtime-Kanal
  const presence = new Map();  // bookId → Map(userId → { n, c, p, e, t })
  const sent = new Map();      // pageId → zuletzt live verteilter Stand
  const sentStruct = new Map();// bookId → zuletzt verteilter Aufbau (JSON)
  const dirty = new Set();     // Seiten-IDs mit eigenen, noch nicht gespeicherten Änderungen
  let structDirty = new Set(); // Buch-IDs mit eigenem, noch nicht gespeichertem Aufbau
  let myEdit = null;           // { id, t } – Textkasten, in dem ich gerade schreibe

  const books = () => state.notebooks.filter(n => n.shared);
  const bookById = id => books().find(n => n.id === id);
  const curBook = () => { const nb = nbOf(); return nb.shared ? nb : null; };
  const colorOf = id => PALETTE[[...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];
  const myName = () => { try { return localStorage.getItem('nw:name') || ''; } catch { return ''; } };
  const setMyName = n => { try { localStorage.setItem('nw:name', n); } catch { } };
  const canEdit = nb => nb?.shared && nb.shared.role !== 'read';
  const B = id => meta.books[id] ||= { cursor: null, rev: 0, struct: null, revs: {} };
  const saveMeta = () => DB.set('share', { ...meta, dirty: [...dirty], structDirty: [...structDirty] });
  // Stand einmal laden, bevor je gespeichert wird. Die Merker für eigene Änderungen gehören dazu:
  // Sonst ginge offline Geschriebenes nach einem Neuladen nie an die anderen.
  let metaLoad = null;
  const loadMeta = () => metaLoad ||= DB.get('share').catch(() => null).then(m => {
    meta = Object.assign({ books: {} }, m || {});
    for (const id of meta.dirty || []) dirty.add(id);
    for (const id of meta.structDirty || []) structDirty.add(id);
  });
  const mark = (set, id) => { if (set.has(id)) return; set.add(id); loadMeta().then(saveMeta).catch(e => console.warn('Teilen:', e)); };
  const api = (path, opt) => Sync.call(path, opt);
  const rpc = (name, body) => api('/rest/v1/rpc/' + name, { method: 'POST', body });

  // ---------- Seiten: Form, Unterschiede, Zusammenführen ----------
  function ensureIds(p) { for (const s of p.strokes) if (!s.id) s.id = uid(); for (const c of p.covers || []) if (!c.id) c.id = uid(); }
  const strip = p => ({ id: p.id, title: p.title || '', lvl: p.lvl || 0, paper: p.paper || 'blank', created: p.created, updated: p.updated, blocks: p.blocks, strokes: p.strokes, covers: p.covers || [] });
  // Daten anderer Mitglieder: IDs nur aus Buchstaben/Ziffern, Zahlen als Zahlen (sonst ließe sich HTML einschleusen)
  const cleanId = v => String(v ?? '').replace(/[^a-z0-9]/gi, '').slice(0, 40) || 'x';
  const num = v => (Number.isFinite(+v) ? +v : 0);
  const lvl = v => Math.min(3, Math.max(0, v | 0));
  const cleanBlock = b => ({ ...b, id: cleanId(b?.id), x: num(b?.x), y: num(b?.y), w: num(b?.w) || 300, html: sanitize(String(b?.html || '')) });
  const cleanItem = x => ({ ...x, id: cleanId(x?.id) });
  function norm(body) { // Seite aus der Cloud → sicher für die Anzeige
    const p = Object.assign(mkPage(''), body || {});
    p.id = cleanId(p.id); p.lvl = lvl(p.lvl); p.title = String(p.title || '');
    p.blocks = (Array.isArray(p.blocks) ? p.blocks : []).map(cleanBlock);
    p.strokes = (Array.isArray(p.strokes) ? p.strokes : []).map(cleanItem); p.covers = (Array.isArray(p.covers) ? p.covers : []).map(cleanItem);
    return p;
  }
  function mergeList(b = [], l = [], r = []) { // pro Element (id): eigene Änderung gewinnt, sonst die andere
    const Bm = new Map(b.map(x => [x.id, x])), Lm = new Map(l.map(x => [x.id, x])), Rm = new Map(r.map(x => [x.id, x])), out = [];
    for (const x of r) {
      const xb = Bm.get(x.id), xl = Lm.get(x.id);
      if (!xl) { if (xb && key(xb) === key(x)) continue; out.push(x); continue; } // hier gelöscht, dort unverändert → weg
      out.push(xb && key(xl) !== key(xb) ? xl : x);
    }
    for (const x of l) if (!Rm.has(x.id)) { const xb = Bm.get(x.id); if (!xb || key(xb) !== key(x)) out.push(x); } // neu hier (oder dort gelöscht, hier geändert)
    return out;
  }
  function mergePage(b, l, r) {
    const pick = k => (b && key(l[k]) !== key(b[k])) ? l[k] : r[k];
    return { ...r, id: l.id, title: pick('title'), paper: pick('paper'), lvl: pick('lvl'), created: l.created || r.created, updated: Math.max(l.updated || 0, r.updated || 0),
      blocks: mergeList(b?.blocks, l.blocks, r.blocks), strokes: mergeList(b?.strokes, l.strokes, r.strokes), covers: mergeList(b?.covers, l.covers || [], r.covers || []) };
  }
  function diffPage(a, c) { // Unterschied zweier Stände (für die Live-Verteilung)
    const d = {}, by = list => new Map((list || []).map(x => [x.id, x]));
    if (!a || a.title !== c.title) d.t = c.title;
    if (!a || a.paper !== c.paper) d.pp = c.paper;
    for (const [k, nk] of [['blocks', 'b'], ['strokes', 's'], ['covers', 'c']]) {
      const A = by(a?.[k]), C = by(c[k]), up = [], del = [];
      for (const [id, x] of C) if (!A.has(id) || key(A.get(id)) !== key(x)) up.push(x);
      for (const id of A.keys()) if (!C.has(id)) del.push(id);
      if (up.length) d[nk + 'u'] = up; if (del.length) d[nk + 'd'] = del;
    }
    return Object.keys(d).length ? d : null;
  }
  function applyDiff(p, d) {
    if ('t' in d) p.title = String(d.t ?? ''); if ('pp' in d) p.paper = d.pp;
    for (const [k, nk] of [['blocks', 'b'], ['strokes', 's'], ['covers', 'c']]) {
      if (!d[nk + 'u'] && !d[nk + 'd']) continue;
      const del = new Set(d[nk + 'd'] || []), up = new Map((Array.isArray(d[nk + 'u']) ? d[nk + 'u'] : []).map(x => k === 'blocks' ? cleanBlock(x) : cleanItem(x)).map(x => [x.id, x]));
      const list = (p[k] || []).filter(x => !del.has(x.id)).map(x => up.has(x.id) ? up.get(x.id) : x);
      for (const [id, x] of up) if (!list.some(y => y.id === id)) list.push(x);
      p[k] = list;
    }
  }
  // Seite im Bild aktualisieren, ohne den Kasten anzufassen, in dem ich gerade schreibe
  function patchView(before, p) {
    if (pageOf() !== p) return;
    const A = new Map(before.blocks.map(b => [b.id, b])), C = new Map(p.blocks.map(b => [b.id, b]));
    for (const el of $$('.block', canvas)) if (!C.has(el.dataset.id) && !el.contains(document.activeElement)) el.remove();
    for (const [id, b] of C) {
      const el = $(`.block[data-id="${id}"]`, canvas);
      if (!el) { canvas.append(blockEl(b)); continue; }
      if (key(A.get(id)) === key(b)) continue;
      Object.assign(el.style, { left: b.x + 'px', top: b.y + 'px', width: b.w + 'px' });
      if (!el.contains(document.activeElement)) { $('.bb', el).innerHTML = b.html; decorate(el); }
    }
    if (key(before.strokes) !== key(p.strokes)) { renderInk(); if (typeof strokePath !== 'undefined' && strokePath && !strokePath.isConnected) ink.append(strokePath); }
    if (key(before.covers) !== key(p.covers)) renderCovers();
    if (titleEl !== document.activeElement) titleEl.value = p.title;
    canvas.dataset.paper = p.paper || 'blank'; refreshLinks(); fitCanvas(); applyLocks();
  }

  // ---------- Aufbau eines geteilten Notizbuchs ----------
  const structOf = nb => ({ name: nb.name, color: nb.color, sections: nb.sections.map(s => ({ id: s.id, name: s.name, color: s.color, lvl: s.lvl || 0, pages: s.pages.map(p => p.id) })) });
  function mergeStruct(b, l, r) {
    if (!b) return r;
    const pick = (xb, xl, xr, k) => (xb && xl && key(xl[k]) !== key(xb[k])) ? xl[k] : xr[k];
    const locs = st => { const m = new Map(); for (const s of st?.sections || []) s.pages.forEach((p, i) => m.set(p, { sec: s.id, i })); return m; };
    const LB = locs(b), LL = locs(l), LR = locs(r);
    const SB = new Map(b.sections.map(s => [s.id, s])), SL = new Map(l.sections.map(s => [s.id, s])), SR = new Map(r.sections.map(s => [s.id, s]));
    const secs = [];
    for (const s of r.sections) { const sb = SB.get(s.id), sl = SL.get(s.id); if (sb && !sl) continue; secs.push({ id: s.id, name: pick(sb, sl, s, 'name'), color: pick(sb, sl, s, 'color'), lvl: pick(sb, sl, s, 'lvl'), pages: [] }); }
    for (const s of l.sections) if (!SR.has(s.id) && !SB.has(s.id)) secs.push({ id: s.id, name: s.name, color: s.color, lvl: s.lvl, pages: [] });
    if (!secs.length) secs.push({ id: uid(), name: 'Allgemein', color: r.color, lvl: 0, pages: [] });
    const slots = new Map(secs.map(s => [s.id, []]));
    for (const id of new Set([...LL.keys(), ...LR.keys()])) {
      const xb = LB.get(id), xl = LL.get(id), xr = LR.get(id);
      if (xb && (!xl || !xr)) continue; // auf einer Seite gelöscht
      const useL = xl && (!xr || (xb ? xl.sec !== xb.sec || xl.i !== xb.i : false));
      const at = useL ? xl : xr;
      (slots.get(at.sec) || slots.get(secs[0].id)).push([at.i + (useL ? .5 : 0), id]);
    }
    for (const s of secs) s.pages = slots.get(s.id).sort((a, c) => a[0] - c[0]).map(x => x[1]);
    return { name: pick(b, l, r, 'name'), color: pick(b, l, r, 'color'), sections: secs };
  }
  function buildBook(nb, st, pool) { // Abschnitte aus dem Aufbau und den vorhandenen Seiten neu zusammensetzen
    const oldSecs = new Map(nb.sections.map(s => [s.id, s])), used = new Set();
    nb.name = st.name || nb.name; nb.color = st.color || nb.color;
    nb.name = String(nb.name || 'Notizbuch'); nb.color = String(nb.color || '');
    nb.sections = (Array.isArray(st.sections) ? st.sections : []).map(s => ({ id: cleanId(s.id), name: String(s.name || 'Abschnitt'), color: String(s.color || ''), lvl: lvl(s.lvl), last: oldSecs.get(cleanId(s.id))?.last,
      pages: (Array.isArray(s.pages) ? s.pages : []).map(id => { const p = pool.get(id); if (!p || used.has(id)) return null; used.add(id); return p; }).filter(Boolean) }));
    if (!nb.sections.length) nb.sections.push({ id: uid(), name: 'Allgemein', color: nb.color, lvl: 0, pages: [] });
    for (const [id, p] of pool) if (!used.has(id)) nb.sections[0].pages.push(p); // Seite ohne Platz im Aufbau → in den ersten Abschnitt
    for (const s of nb.sections) if (!s.pages.length) s.pages.push(mkPage(''));
  }

  // ---------- Abgleich mit der Datenbank ----------
  const baseKey = id => 'sb:' + id;
  async function syncBook(nb) {
    const b = B(nb.id), pool = new Map(), changedPages = new Set();
    for (const s of nb.sections) for (const p of s.pages) { ensureIds(p); pool.set(p.id, p); }
    // 1) neue Seitenstände holen
    let since = b.cursor ? new Date(Date.parse(b.cursor) - 10e3).toISOString() : null, max = b.cursor;
    const take = async rows => {
      for (const r of rows) {
        if (!max || Date.parse(r.updated_at) > Date.parse(max)) max = r.updated_at;
        if ((b.revs[r.id] || 0) >= +r.rev) continue;
        const local = pool.get(r.id);
        if (r.status === 'gone') { pool.delete(r.id); dirty.delete(r.id); delete b.revs[r.id]; DB.set(baseKey(r.id), null).catch(() => { }); continue; }
        const remote = norm(r.body), base = (await DB.get(baseKey(r.id)).catch(() => null))?.page;
        let next = remote;
        if (local && dirty.has(r.id) && canEdit(nb)) next = mergePage(base, strip(local), remote);
        b.revs[r.id] = +r.rev; await DB.set(baseKey(r.id), { page: clone(strip(remote)) }).catch(() => { });
        if (local) { const before = clone(strip(local)); Object.assign(local, next); sent.set(local.id, clone(strip(local))); if (key(before) !== key(strip(local))) changedPages.add(local.id), patchView(before, local); }
        else { const p = norm(next); pool.set(p.id, p); sent.set(p.id, clone(strip(p))); }
      }
    };
    for (;;) {
      const rows = await api(`/rest/v1/nw_spages?book_id=eq.${enc(nb.id)}&select=id,status,body,rev,updated_at&order=updated_at.asc&limit=100` + (since ? `&updated_at=gt.${enc(since)}` : ''));
      await take(rows); if (rows.length < 100) break; since = rows[rows.length - 1].updated_at;
    }
    b.cursor = max;
    // 2) Aufbau holen und zusammenführen
    const [bk] = await api(`/rest/v1/nw_books?id=eq.${enc(nb.id)}&select=struct,rev`);
    if (!bk) return 'gone';
    let target = structOf(nb);
    if (+bk.rev > b.rev) {
      target = structDirty.has(nb.id) && b.struct ? mergeStruct(b.struct, target, bk.struct) : bk.struct;
      const missing = target.sections.flatMap(s => s.pages).filter(id => !pool.has(id));
      if (missing.length) await take(await api(`/rest/v1/nw_spages?book_id=eq.${enc(nb.id)}&id=in.(${missing.map(enc).join(',')})&select=id,status,body,rev,updated_at`));
      b.struct = clone(bk.struct); b.rev = +bk.rev;
    }
    const before = key(structOf(nb));
    buildBook(nb, target, pool);
    if (key(structOf(nb)) !== before || changedPages.size) Hist.reset();
    sentStruct.set(nb.id, key(structOf(nb)));
    if (!canEdit(nb)) { for (const id of pool.keys()) dirty.delete(id); structDirty.delete(nb.id); return; } // nur die Merker dieses Buchs
    // 3) eigene Seiten speichern (nur wenn niemand dazwischen gespeichert hat; sonst nächste Runde zusammenführen)
    const ids = new Set([...pool.keys()].filter(id => dirty.has(id) || !(id in b.revs)));
    const items = [];
    for (const id of ids) { const p = pool.get(id); if (p) items.push({ id, status: 'live', body: strip(p), base: b.revs[id] || 0 }); }
    for (const id of Object.keys(b.revs)) if (!pool.has(id)) items.push({ id, status: 'gone', body: null, base: b.revs[id] });
    for (let i = 0; i < items.length; i += 20) {
      const part = items.slice(i, i + 20), ok = new Map((await rpc('nw_push_spages', { book: nb.id, items: part }) || []).map(r => [r.id, +r.rev]));
      for (const it of part) {
        if (!ok.has(it.id)) { again = true; continue; }
        if (it.status === 'gone') { delete b.revs[it.id]; DB.set(baseKey(it.id), null).catch(() => { }); }
        else { b.revs[it.id] = ok.get(it.id); await DB.set(baseKey(it.id), { page: clone(it.body) }).catch(() => { }); }
        if (key(pool.get(it.id) && strip(pool.get(it.id))) === key(it.body)) dirty.delete(it.id);
      }
    }
    // 4) eigenen Aufbau speichern
    const st = structOf(nb);
    const pushed = items.length > 0;
    if (key(st) !== key(b.struct)) {
      const rev = await rpc('nw_push_struct', { book: nb.id, st, base: b.rev });
      if (rev) { b.rev = +rev; b.struct = clone(st); structDirty.delete(nb.id); } else again = true;
    } else structDirty.delete(nb.id);
    if (pushed || !structDirty.has(nb.id) && key(st) !== sentStruct.get(nb.id + ':db')) { chans.get(nb.id)?.bcast('op', { u: me?.id, dv: DEV, k: 'saved' }); sentStruct.set(nb.id + ':db', key(st)); }
  }
  async function refreshBooks() { // Mitgliedschaften laden: neue Notizbücher anlegen, entfernte entfernen
    const rows = await api(`/rest/v1/nw_members?user_id=eq.${enc(me.id)}&select=book_id,role,name`);
    const mine = new Map(rows.map(r => [r.book_id, r]));
    for (const nb of books()) if (!mine.has(nb.id)) dropBook(nb, 'Du bist nicht mehr Mitglied von „' + nb.name + '“.');
    for (const [id, r] of mine) {
      let nb = bookById(id);
      if (!nb) {
        const local = state.notebooks.find(n => n.id === id); // gerade selbst geteilt
        nb = local || { id, name: 'Geteiltes Notizbuch', color: COLORS[4], sections: [] };
        if (!local) { delete meta.books[id]; state.notebooks.push(nb); } // Buch fehlt hier: alles neu holen, fehlende Seiten nicht als gelöscht melden
      }
      nb.shared = { role: r.role };
      if (r.name && !myName()) setMyName(r.name);
    }
    if (mine.size) {
      const all = await api(`/rest/v1/nw_members?book_id=in.(${[...mine.keys()].map(enc).join(',')})&select=book_id,user_id,role,name`);
      members.clear(); for (const m of all) (members.get(m.book_id) || members.set(m.book_id, []).get(m.book_id)).push(m);
    }
    for (const nb of books()) live(nb);
  }
  function dropBook(nb, msg) {
    chans.get(nb.id)?.leave(); chans.delete(nb.id); presence.delete(nb.id);
    for (const s of nb.sections) for (const p of s.pages) { dirty.delete(p.id); DB.set(baseKey(p.id), null).catch(() => { }); }
    structDirty.delete(nb.id); delete meta.books[nb.id];
    state.notebooks = state.notebooks.filter(n => n !== nb); ensure();
    if (state.ui.nb === nb.id) selectNotebook(state.notebooks[0].id); else renderNav();
    save(); saveMeta(); if (msg) toast(msg);
  }
  async function syncAll() {
    if (busy) { again = true; return; }
    if (!Sync.loggedIn || !navigator.onLine) return;
    busy = true;
    try {
      me = await Sync.session(); if (!me) return;
      await refreshBooks();
      for (const nb of books()) { applying = true; try { if (await syncBook(nb) === 'gone') dropBook(nb, '„' + nb.name + '“ wurde gelöscht.'); } finally { applying = false; } }
      await saveMeta(); await DB.set('state', state); renderNav();
    } catch (e) { console.warn('Teilen:', e); }
    finally { busy = false; if (again) { again = false; setTimeout(syncAll, 800); } }
  }

  // ---------- Live: Realtime-Kanal je Notizbuch (Phoenix-Protokoll von Supabase Realtime) ----------
  const RT = (() => {
    let ws = null, open = false, ref = 0, hb = null, retry = 0, lastMsg = 0;
    const topics = new Map();
    const send = (topic, event, payload, join_ref) => { if (!open) return false; ws.send(JSON.stringify({ topic, event, payload, ref: String(++ref), join_ref })); return true; };
    async function join(topic) {
      const ch = topics.get(topic), s = await Sync.session().catch(() => null); if (!s || !ch) return;
      ch.jref = String(ref + 1);
      send(topic, 'phx_join', { config: { broadcast: { self: false, ack: false }, presence: { key: DEV, enabled: true }, private: true }, access_token: s.token }, ch.jref);
    }
    function connect() {
      if (ws || !topics.size) return;
      const c = Sync.conf(); if (!c.url) return;
      ws = new WebSocket(c.url.replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + enc(c.key) + '&vsn=1.0.0');
      ws.onopen = () => { open = true; retry = 0; lastMsg = Date.now(); for (const t of topics.keys()) join(t); hb = setInterval(() => send('phoenix', 'heartbeat', {}), 20e3); };
      ws.onmessage = e => { lastMsg = Date.now(); let m; try { m = JSON.parse(e.data); } catch { return; } const ch = topics.get(m.topic); if (!ch) return;
        if (m.event === 'phx_reply' && m.ref === ch.jref) {
          ch.joined = m.payload?.status === 'ok';
          if (ch.joined) { ch.tries = 0; ch.onJoin?.(); }
          else { console.warn('Live-Kanal:', JSON.stringify(m.payload)); ch.tries = (ch.tries || 0) + 1; setTimeout(() => topics.has(m.topic) && !ch.joined && join(m.topic), Math.min(30e3, 2000 * ch.tries)); } // z. B. direkt nach der Anmeldung: erneut versuchen
        }
        else if (m.event === 'phx_error' || m.event === 'phx_close') { ch.joined = false; setTimeout(() => topics.has(m.topic) && join(m.topic), 3000); }
        else ch.on(m); };
      ws.onclose = () => { open = false; clearInterval(hb); ws = null; for (const ch of topics.values()) ch.joined = false; if (topics.size) setTimeout(connect, Math.min(30e3, 1000 * 2 ** retry++)); };
      ws.onerror = () => { try { ws.close(); } catch { } };
    }
    setInterval(async () => { // Zugangstoken auffrischen
      if (!open) return; const s = await Sync.session().catch(() => null); if (!s) return;
      for (const [t, ch] of topics) send(t, 'access_token', { access_token: s.token }, ch.jref);
    }, 15 * 60e3);
    // iPad/iPhone legen die Verbindung im Hintergrund oft still, ohne sie sauber zu schließen:
    // Kommt länger nichts an (auch keine Antwort auf das Lebenszeichen), wird neu verbunden.
    const kick = () => { if (!topics.size) return; if (!ws) { retry = 0; connect(); } else if (open && Date.now() - lastMsg > 30e3) { try { ws.close(); } catch { } } };
    setInterval(() => { if (open && Date.now() - lastMsg > 45e3) { try { ws.close(); } catch { } } }, 10e3);
    addEventListener('online', kick); addEventListener('focus', kick); addEventListener('pageshow', kick);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
    return {
      sub(topic, on, onJoin) {
        const ch = { on, onJoin, joined: false }; topics.set(topic, ch); if (open) join(topic); else connect();
        return {
          get joined() { return ch.joined; },
          bcast: (event, payload) => ch.joined && send(topic, 'broadcast', { type: 'broadcast', event, payload }, ch.jref),
          track: payload => ch.joined && send(topic, 'presence', { type: 'presence', event: 'track', payload }, ch.jref),
          leave: () => { send(topic, 'phx_leave', {}, ch.jref); topics.delete(topic); }
        };
      }
    };
  })();
  const roleOf = (bookId, userId) => (members.get(bookId) || []).find(m => m.user_id === userId)?.role;
  function live(nb) {
    if (chans.has(nb.id)) return;
    const pres = new Map(); presence.set(nb.id, pres);
    const metas = {}; // Presence-Rohdaten: Schlüssel → Liste
    const refreshPres = () => { pres.clear(); for (const [k, list] of Object.entries(metas)) if (list.length && k !== DEV) pres.set(k, list[list.length - 1]); showPeople(); applyLocks(); checkClash(); };
    const ch = RT.sub('realtime:nwbook:' + nb.id, m => { // Kanal heißt für die Regeln "nwbook:<id>", Supabase stellt "realtime:" voran
      if (m.event === 'broadcast') onOp(nb, m.payload?.payload);
      else if (m.event === 'presence_state') { for (const k in metas) delete metas[k]; for (const [k, v] of Object.entries(m.payload || {})) metas[k] = v.metas || []; refreshPres(); }
      else if (m.event === 'presence_diff') {
        for (const [k, v] of Object.entries(m.payload?.leaves || {})) { const refs = new Set((v.metas || []).map(x => x.phx_ref)); metas[k] = (metas[k] || []).filter(x => !refs.has(x.phx_ref)); }
        for (const [k, v] of Object.entries(m.payload?.joins || {})) metas[k] = [...(metas[k] || []), ...(v.metas || [])];
        refreshPres();
      }
    }, () => { track(); syncSoon(300); }); // nach (Wieder-)Beitritt: verpasste Änderungen aus der Datenbank holen
    chans.set(nb.id, ch);
  }
  function track() { // eigene Anwesenheit: Name, Farbe, Seite, Kasten
    for (const nb of books()) {
      const ch = chans.get(nb.id); if (!ch?.joined) continue;
      const here = curBook() === nb;
      ch.track({ u: me?.id, n: myName() || me?.email?.split('@')[0] || 'Jemand', c: colorOf(me?.id || ''), p: here ? pageOf().id : null, e: here && myEdit ? myEdit.id : null, t: myEdit?.t || Date.now() });
    }
  }
  function onOp(nb, op) {
    if (!op || !op.u || op.dv === DEV || (!op.dv && op.u === me?.id)) return; // nur eigene Nachrichten dieses Geräts überspringen
    if (roleOf(nb.id, op.u) === 'read') return; // Nur-Lesen-Mitglieder dürfen nichts ändern
    if (op.k === 'lz') { // Laserpointer der anderen: nur anzeigen, nie speichern
      if (pageOf().id !== op.p || curBook() !== nb) return;
      const id = 'lz' + String(op.dv || op.u) + String(op.id || ''), c = presence.get(nb.id)?.get(op.dv)?.c || '#ff2d55';
      const pts = (Array.isArray(op.pts) ? op.pts : []).slice(0, 4000).map(Number).filter(Number.isFinite);
      if (pts.length >= 2) Laser.add(id, c, pts); if (op.end) Laser.end(id);
      return;
    }
    if (op.k === 'saved') return syncSoon(300);
    if (op.k === 'st' || op.k === 'new') return syncSoon(2500);
    if (op.k !== 'pd') return;
    let p = null; for (const s of nb.sections) for (const q of s.pages) if (q.id === op.p) p = q;
    if (!p) return syncSoon(600);
    ensureIds(p);
    const before = clone(strip(p));
    applying = true;
    try {
      applyDiff(p, op.d); p.updated = Math.max(p.updated || 0, op.at || Date.now());
      const s = sent.get(p.id); if (s) applyDiff(s, op.d); else sent.set(p.id, clone(strip(p)));
      patchView(before, p);
      if (pageOf() === p) Hist.reset();
      save(); clearTimeout(navT); navT = setTimeout(renderNav, 400);
    } finally { applying = false; }
  }
  function sendLive() { // eigene Änderungen an der aktuellen Seite sofort an die anderen
    const nb = curBook(); if (!canEdit(nb)) return;
    const ch = chans.get(nb.id), p = pageOf(); ensureIds(p);
    const cur = strip(p), prev = sent.get(p.id), d = diffPage(prev, cur);
    if (d && ch?.joined) { ch.bcast('op', { u: me?.id, dv: DEV, k: prev ? 'pd' : 'new', p: p.id, d, at: Date.now() }); sent.set(p.id, clone(cur)); }
    const st = key(structOf(nb));
    if (sentStruct.get(nb.id) !== st) { if (ch?.joined) ch.bcast('op', { u: me?.id, dv: DEV, k: 'st' }); sentStruct.set(nb.id, st); mark(structDirty, nb.id); }
  }
  const syncSoon = ms => { clearTimeout(pushT); pushT = setTimeout(syncAll, ms); };

  // ---------- Wer ist da, wer schreibt wo ----------
  function showPeople() {
    const box = $('#people'); if (!box) return;
    const nb = curBook(), pres = nb && presence.get(nb.id);
    if (!pres || !pres.size) { box.innerHTML = ''; return; }
    box.innerHTML = [...pres.values()].map(x => `<span class="who${x.p === pageOf().id ? ' here' : ''}" style="--c:${esc(x.c)}" title="${x.u && x.u === me?.id ? 'Du – anderes Gerät' : esc(x.n)}${x.p === pageOf().id ? ' – auf dieser Seite' : ''}">${esc((x.n || '?').trim().slice(0, 1).toUpperCase())}</span>`).join('');
  }
  function applyLocks() {
    for (const el of $$('.block.rlock', canvas)) { el.classList.remove('rlock'); el.removeAttribute('data-who'); el.style.removeProperty('--who'); const bb = $('.bb', el); if (bb && !window.nwRO) bb.contentEditable = 'true'; }
    const nb = curBook(), pres = nb && presence.get(nb.id); if (!pres) return;
    for (const x of pres.values()) {
      if (x.p !== pageOf().id || !x.e) continue;
      const el = $(`.block[data-id="${x.e}"]`, canvas); if (!el || el.contains(document.activeElement)) continue;
      el.classList.add('rlock'); el.dataset.who = (x.n || 'Jemand') + ' schreibt …'; el.style.setProperty('--who', x.c); $('.bb', el).contentEditable = 'false';
    }
  }
  function checkClash() { // beide im selben Kasten: wer später kam, macht Platz
    const nb = curBook(), pres = nb && presence.get(nb.id); if (!pres || !myEdit) return;
    for (const x of pres.values()) if (x.p === pageOf().id && x.e === myEdit.id && x.t < myEdit.t) {
      document.activeElement?.blur?.(); toast(`${x.n} schreibt gerade in diesem Kasten.`); return;
    }
  }
  let editT = null;
  canvas.addEventListener('focusin', e => {
    const bb = e.target.closest?.('.bb'); if (!bb || !curBook()) return;
    clearTimeout(editT); const id = bb.closest('.block').dataset.id;
    if (myEdit?.id !== id) { myEdit = { id, t: Date.now() }; track(); }
  });
  canvas.addEventListener('focusout', e => {
    if (!e.target.closest?.('.bb') || !curBook()) return;
    clearTimeout(editT); editT = setTimeout(() => { if (!canvas.contains(document.activeElement)) { myEdit = null; track(); } }, 700);
  });

  // ---------- Teilen, Einladen, Beitreten ----------
  async function askName() {
    const n = await ask('Dein Name (sehen die anderen im Notizbuch)', myName(), 'Weiter'); if (!n) return null;
    setMyName(n.slice(0, 40)); return n.slice(0, 40);
  }
  async function shareNotebook(nb) {
    if (!Sync.loggedIn) return toast('Zum Teilen erst unter ☁ bei Notizwerk-Sync anmelden.');
    if (nb.sections.some(s => s.lock)) return toast('Gesperrte Abschnitte lassen sich nicht teilen – erst die Sperre entfernen.');
    if (!await confirmBox(`„${nb.name}“ teilen?`, 'Das Notizbuch wird zu einem gemeinsamen Notizbuch. Danach kannst du Leute per Link einladen. Bilder und Dateien darin liegen ab dann im Notizwerk-Speicher, nicht in deinem Google Drive.', 'Teilen')) return;
    const name = await askName(); if (!name) return;
    try {
      me = await Sync.session();
      for (const s of nb.sections) for (const p of s.pages) { ensureIds(p); dirty.add(p.id); }
      await rpc('nw_create_book', { book: nb.id, st: structOf(nb), nm: name });
      nb.shared = { role: 'owner' }; B(nb.id).rev = 1; B(nb.id).struct = structOf(nb);
      save(); renderNav(); await syncAll(); toast('Notizbuch geteilt – jetzt Leute einladen.');
      moveFiles(nb);
      dialog(nb);
    } catch (e) { console.warn(e); toast('Teilen hat nicht geklappt: ' + e.message); }
  }
  async function moveFiles(nb) { // vorhandene Anhänge/Bilder in den gemeinsamen Speicher kopieren, damit alle sie sehen
    const ids = new Set();
    for (const s of nb.sections) for (const p of s.pages) for (const b of p.blocks) for (const m of b.html.matchAll(/data-att="([a-z0-9]+)"/gi)) ids.add(m[1]);
    if (!ids.size) return;
    const note = progress(`Dateien werden für die anderen bereitgestellt … 0 von ${ids.size}`); let n = 0, miss = 0;
    for (const id of ids) {
      try {
        const r = await DB.get('att:' + id).catch(() => null), blob = r?.blob || await Store.get(id);
        if (!blob || blob.size > Files.MAX) { miss++; continue; }
        await Sync.file(id, blob, 'book/' + nb.id); await DB.set('att:' + id, { ...(r || { name: '', type: blob.type, size: blob.size }), blob, book: nb.id });
      } catch (e) { console.warn(e); miss++; }
      note.set(`Dateien werden für die anderen bereitgestellt … ${++n} von ${ids.size}`);
    }
    note.done(); if (miss) toast(`${miss} Datei(en) konnten nicht bereitgestellt werden (nicht auf diesem Gerät oder größer als 50 MB).`);
  }
  async function dialog(nb) {
    if (!nb.shared) return shareNotebook(nb);
    const owner = nb.shared.role === 'owner', box = h('<div class="modal sharebox"><h3></h3><div class="mlist">Lädt …</div><div class="inv"></div><div class="row"><button class="ghost" data-x="leave" style="margin-right:auto"></button><button class="primary" data-x="close">Fertig</button></div></div>');
    $('h3', box).textContent = `„${nb.name}“ – gemeinsam`;
    $('[data-x=leave]', box).textContent = owner ? 'Notizbuch löschen …' : 'Notizbuch verlassen';
    const draw = async () => {
      let list = []; try { list = await api(`/rest/v1/nw_members?book_id=eq.${enc(nb.id)}&select=user_id,role,name`); members.set(nb.id, list); } catch (e) { $('.mlist', box).textContent = 'Konnte Mitglieder nicht laden.'; return; }
      const R = { owner: 'Besitzer', edit: 'darf bearbeiten', read: 'nur lesen' };
      $('.mlist', box).innerHTML = list.map(m => `<div class="mem"><span class="who" style="--c:${colorOf(m.user_id)}">${esc((m.name || '?').slice(0, 1).toUpperCase())}</span><b>${esc(m.name || 'Ohne Namen')}${m.user_id === me?.id ? ' (du)' : ''}</b><small>${R[m.role]}</small>${owner && m.role !== 'owner' ? `<button class="ghost" data-rm="${m.user_id}">Entfernen</button>` : ''}</div>`).join('');
    };
    if (owner) $('.inv', box).innerHTML = '<p><b>Jemanden einladen</b><br>Erzeugt einen Link (14 Tage gültig). Wer ihn öffnet, kann sich ein Konto anlegen und ist dann Mitglied.</p><div class="row" style="justify-content:flex-start"><button class="ghost" data-inv="edit">Link: darf bearbeiten</button><button class="ghost" data-inv="read">Link: nur lesen</button></div><div class="link"></div>';
    box.addEventListener('click', async e => {
      const t = e.target.closest('button'); if (!t) return;
      if (t.dataset.x === 'close') return closeOverlay();
      if (t.dataset.rm) { if (!await confirmBox('Mitglied entfernen?', 'Die Person sieht das Notizbuch danach nicht mehr.', 'Entfernen')) return dialog(nb); await api(`/rest/v1/nw_members?book_id=eq.${enc(nb.id)}&user_id=eq.${enc(t.dataset.rm)}`, { method: 'DELETE' }).catch(err => toast(err.message)); return dialog(nb); }
      if (t.dataset.inv) {
        const token = [...crypto.getRandomValues(new Uint8Array(24))].map(b => (b % 36).toString(36)).join(''); // ~124 Bit aus sicherem Zufall
        try { await api('/rest/v1/nw_invites', { method: 'POST', body: { token, book_id: nb.id, role: t.dataset.inv } }); } catch (err) { return toast('Link konnte nicht erstellt werden: ' + err.message); }
        const url = location.origin + location.pathname.replace(/index\.html$/, '') + '#join=' + token;
        $('.link', box).innerHTML = `<input readonly><div class="row" style="justify-content:flex-start"><button class="primary" data-copy>Kopieren</button>${navigator.share ? '<button class="ghost" data-send>Senden …</button>' : ''}</div><p style="font-size:12px">${t.dataset.inv === 'edit' ? 'Darf bearbeiten' : 'Nur lesen'} · gültig 14 Tage · für bis zu 10 Personen</p>`;
        const inp = $('.link input', box); inp.value = url; inp.select();
        return;
      }
      if ('copy' in t.dataset) { const v = $('.link input', box).value; try { await navigator.clipboard.writeText(v); toast('Link kopiert'); } catch { $('.link input', box).select(); toast('Bitte Link markieren und kopieren.'); } return; }
      if ('send' in t.dataset) { navigator.share({ title: `Einladung zu „${nb.name}“`, text: `Komm in mein Notizwerk-Notizbuch „${nb.name}“:`, url: $('.link input', box).value }).catch(() => { }); return; }
      if (t.dataset.x === 'leave') {
        if (owner) {
          if (!await confirmBox(`„${nb.name}“ für alle löschen?`, 'Das gemeinsame Notizbuch wird für alle Mitglieder gelöscht. Das lässt sich nicht rückgängig machen.', 'Für alle löschen')) return;
          try { await api(`/rest/v1/nw_books?id=eq.${enc(nb.id)}`, { method: 'DELETE' }); closeOverlay(); dropBook(nb, 'Notizbuch gelöscht.'); } catch (err) { toast(err.message); }
        } else {
          if (!await confirmBox(`„${nb.name}“ verlassen?`, 'Du siehst das Notizbuch danach nicht mehr – bis dich jemand neu einlädt.', 'Verlassen')) return;
          try { await api(`/rest/v1/nw_members?book_id=eq.${enc(nb.id)}&user_id=eq.${enc(me.id)}`, { method: 'DELETE' }); closeOverlay(); dropBook(nb, 'Notizbuch verlassen.'); } catch (err) { toast(err.message); }
        }
      }
    });
    openOverlay(box); me = me || await Sync.session(); draw();
  }
  async function join(token) {
    const fn = (body) => fetch(Sync.conf().url + '/functions/v1/nw-join', { method: 'POST', headers: { apikey: Sync.conf().key, 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...body }) }).then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.message || 'HTTP ' + r.status); return j; });
    const enter = async () => {
      const name = myName() || await askName(); if (!name) return;
      try { me = await Sync.session(); const book = await rpc('nw_join', { tok: token, nm: name }); await syncAll(); const nb = bookById(book); if (nb) selectNotebook(nb.id); toast('Willkommen im gemeinsamen Notizbuch!'); }
      catch (e) { toast(e.message); }
    };
    if (Sync.loggedIn) return enter();
    let info; try { info = await fn({ action: 'info' }); } catch (e) { return toast(e.message); }
    const f = h(`<form class="modal"><h3>Einladung zu „${esc(info.book)}“</h3><p>${info.by ? esc(info.by) + ' lädt dich ein' : 'Du bist eingeladen'} – ${info.role === 'read' ? 'zum Lesen' : 'zum gemeinsamen Bearbeiten'}. Leg dir dafür ein Notizwerk-Konto an.</p>
      <input name="name" placeholder="Dein Name" autocomplete="name" required><input name="email" type="email" placeholder="E-Mail" autocomplete="username" required><input name="pw" type="password" placeholder="Passwort (mind. 8 Zeichen)" autocomplete="new-password" minlength="8" required>
      <p class="err" style="color:var(--danger)"></p><div class="row" style="flex-wrap:wrap"><button type="button" class="ghost" data-have style="margin-right:auto">Ich habe schon ein Konto</button><button class="primary">Konto anlegen und beitreten</button></div></form>`);
    f.name.value = myName(); let have = false;
    $('[data-have]', f).onclick = () => { have = !have; f.name.hidden = have; f.name.required = !have; f.pw.autocomplete = have ? 'current-password' : 'new-password'; $('.primary', f).textContent = have ? 'Anmelden und beitreten' : 'Konto anlegen und beitreten'; $('[data-have]', f).textContent = have ? 'Neues Konto anlegen' : 'Ich habe schon ein Konto'; };
    f.onsubmit = async e => {
      e.preventDefault(); $('.err', f).textContent = ''; $$('button', f).forEach(b => b.disabled = true);
      try {
        const email = f.email.value.trim(), pw = f.pw.value;
        if (!have) { setMyName(f.name.value.trim().slice(0, 40)); await fn({ action: 'signup', email, password: pw, name: f.name.value.trim() }); }
        await Sync.login(email, pw); closeOverlay();
        if (have) await enter(); else { await syncAll(); const nb = books()[0]; if (nb) selectNotebook(nb.id); toast('Willkommen im gemeinsamen Notizbuch!'); }
      } catch (err) { $('.err', f).textContent = /invalid login|invalid_grant|credentials/i.test(err.message) ? 'E-Mail oder Passwort falsch.' : err.message; $$('button', f).forEach(b => b.disabled = false); }
    };
    openOverlay(f); f.name.focus();
  }

  // ---------- Anbindung an die App ----------
  function local() { // jede eigene Änderung (aus save())
    if (applying) return;
    const nb = curBook(); if (!nb) return;
    if (!canEdit(nb)) return;
    mark(dirty, pageOf().id);
    clearTimeout(liveT); liveT = setTimeout(sendLive, LIVE_DELAY);
    syncSoon(PUSH_DELAY);
  }
  function page() { // neue Seite angezeigt
    const nb = curBook(); window.nwRO = !!nb && !canEdit(nb);
    document.body.classList.toggle('readonly', window.nwRO);
    if (window.nwRO) { $$('.bb', canvas).forEach(b => b.contentEditable = 'false'); titleEl.readOnly = true; } else titleEl.readOnly = false;
    if (nb) { ensureIds(pageOf()); if (!sent.has(pageOf().id)) sent.set(pageOf().id, clone(strip(pageOf()))); }
    myEdit = null; track(); showPeople(); applyLocks();
  }
  function laser(id, pts, end) { // eigene Laserspur an alle auf derselben Seite
    const nb = curBook(); if (!canEdit(nb)) return;
    const ch = chans.get(nb.id); if (!ch?.joined) return;
    ch.bcast('op', { u: me?.id, dv: DEV, k: 'lz', p: pageOf().id, id, pts: pts.map(v => Math.round(v * 10) / 10), end });
  }
  function menuItems(nb) {
    if (!nb.shared) return [{ label: '👥 Teilen …', fn: () => shareNotebook(nb) }];
    return [{ label: nb.shared.role === 'owner' ? '👥 Mitglieder und Einladen …' : '👥 Mitglieder …', fn: () => dialog(nb) }];
  }
  function bookFolder() { const nb = curBook(); return nb ? nb.id : null; }
  async function start() {
    if (started) return; started = true;
    await loadMeta();
    const m = location.hash.match(/^#join=([a-z0-9]+)/i);
    if (m) { history.replaceState(null, '', location.pathname + location.search); setTimeout(() => join(m[1]), 600); }
    syncAll();
    let tick = 0;
    setInterval(() => { tick += POLL_OPEN; if (document.hidden) return; if (curBook() || tick >= POLL) { tick = 0; syncAll(); } }, POLL_OPEN);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncAll(); });
    addEventListener('online', () => syncAll());
  }
  return { start, local, page, menuItems, laser, dialog, bookFolder, sync: syncAll, books, folders: () => books().map(n => n.id),
    _t: { mergePage, mergeList, mergeStruct, diffPage, applyDiff, info: () => ({ myEdit, me: me?.id, pres: [...presence].map(([k, v]) => [k, [...v]]), chans: [...chans].map(([k, c]) => [k, c.joined]) }) } };
})();
