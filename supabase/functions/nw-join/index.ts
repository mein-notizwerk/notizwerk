// Notizwerk – Einladung annehmen ohne bestehendes Konto.
//   info   → Name des Notizbuchs und wer einlädt (für die Begrüßung)
//   signup → legt mit einer gültigen Einladung ein Konto an und macht es zum Mitglied
// Die Registrierung bleibt sonst abgeschaltet: Ohne gültigen Einladungslink entsteht hier kein Konto.
// "Verify JWT" muss für diese Funktion aus sein (Aufruf ohne Anmeldung).
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const body = await req.json().catch(() => ({}));
    const token = String(body.token || '');
    if (!/^[a-z0-9]{16,64}$/i.test(token)) return json({ message: 'Diese Einladung ist ungültig.' }, 404);
    const { data: inv } = await admin.from('nw_invites').select('book_id, role, expires_at, created_by, uses, max_uses').eq('token', token).maybeSingle();
    if (!inv || new Date(inv.expires_at) < new Date()) return json({ message: 'Diese Einladung ist ungültig oder abgelaufen.' }, 404);
    if (inv.uses >= inv.max_uses) return json({ message: 'Diese Einladung wurde schon zu oft benutzt. Bitte frag nach einem neuen Link.' }, 404);

    if (body.action === 'info') {
      const { data: book } = await admin.from('nw_books').select('struct').eq('id', inv.book_id).maybeSingle();
      const { data: by } = await admin.from('nw_members').select('name').eq('book_id', inv.book_id).eq('user_id', inv.created_by).maybeSingle();
      return json({ book: book?.struct?.name || 'Notizbuch', by: by?.name || '', role: inv.role });
    }

    if (body.action === 'signup') {
      const email = String(body.email || '').trim().toLowerCase(), password = String(body.password || ''), name = String(body.name || '').trim().slice(0, 40);
      if (!name) return json({ message: 'Bitte gib deinen Namen an.' }, 400);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ message: 'Bitte gib eine gültige E-Mail-Adresse an.' }, 400);
      if (password.length < 8) return json({ message: 'Das Passwort muss mindestens 8 Zeichen haben.' }, 400);
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error || !data?.user) {
        const taken = /registered|exists|already/i.test(error?.message || '');
        return json({ message: taken ? 'Mit dieser E-Mail gibt es schon ein Konto – bitte „Ich habe schon ein Konto“ wählen.' : 'Konto konnte nicht angelegt werden.' }, 400);
      }
      // Nutzung erst jetzt verbrauchen (atomar); war der Link inzwischen aufgebraucht, das neue Konto wieder entfernen
      const { data: took } = await admin.rpc('nw_invite_take', { tok: token });
      if (!took?.length) {
        await admin.auth.admin.deleteUser(data.user.id);
        return json({ message: 'Diese Einladung wurde schon zu oft benutzt. Bitte frag nach einem neuen Link.' }, 404);
      }
      const { error: e2 } = await admin.from('nw_members').insert({ book_id: took[0].b_id, user_id: data.user.id, role: took[0].b_role, name });
      if (e2) return json({ message: 'Beitritt fehlgeschlagen.' }, 500);
      return json({ ok: true });
    }
    return json({ message: 'unbekannte Aktion' }, 400);
  } catch (e) {
    console.error(e);
    return json({ message: 'Interner Fehler.' }, 500);
  }
});
