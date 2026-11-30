-- Notizwerk: geteilte Notizbücher (Mitglieder, Einladungen, Live-Zusammenarbeit).
-- Einmal im SQL-Editor ausführen; kann gefahrlos mehrfach ausgeführt werden.

-- 1) Tabellen
create table if not exists public.nw_books (
  id         text        primary key,
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  struct     jsonb       not null default '{}'::jsonb,   -- Name, Farbe, Abschnitte, Seitenreihenfolge
  rev        bigint      not null default 1,
  updated_at timestamptz not null default clock_timestamp()
);
create table if not exists public.nw_members (
  book_id text not null references public.nw_books (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role    text not null check (role in ('owner', 'edit', 'read')),
  name    text not null default '',
  primary key (book_id, user_id)
);
create index if not exists nw_members_user on public.nw_members (user_id);
create table if not exists public.nw_spages (
  book_id    text        not null references public.nw_books (id) on delete cascade,
  id         text        not null,
  status     text        not null default 'live' check (status in ('live', 'gone')),
  body       jsonb,
  rev        bigint      not null default 1,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (book_id, id)
);
create index if not exists nw_spages_book_updated on public.nw_spages (book_id, updated_at);
create table if not exists public.nw_invites (
  token      text        primary key,
  book_id    text        not null references public.nw_books (id) on delete cascade,
  role       text        not null check (role in ('edit', 'read')),
  created_by uuid        not null default auth.uid(),
  expires_at timestamptz not null default now() + interval '14 days'
);
-- Ein Link gilt für höchstens max_uses neue Mitglieder (uses zählt mit)
alter table public.nw_invites add column if not exists uses int not null default 0;
alter table public.nw_invites add column if not exists max_uses int not null default 10 check (max_uses between 1 and 50);

-- 2) Rolle des angemeldeten Kontos in einem Notizbuch (null = kein Mitglied)
create or replace function public.nw_role(book text)
returns text language sql stable security definer set search_path = public as $$
  select role from public.nw_members where book_id = book and user_id = auth.uid()
$$;
revoke all on function public.nw_role(text) from public, anon;
grant execute on function public.nw_role(text) to authenticated;

-- 3) Zugriffsregeln: nur Mitglieder sehen etwas, nur Besitzer und Bearbeiter schreiben
alter table public.nw_books   enable row level security;
alter table public.nw_members enable row level security;
alter table public.nw_spages  enable row level security;
alter table public.nw_invites enable row level security;
revoke all on public.nw_books, public.nw_members, public.nw_spages, public.nw_invites from anon;

drop policy if exists "nw_books lesen" on public.nw_books;
drop policy if exists "nw_books ändern" on public.nw_books;
drop policy if exists "nw_books löschen" on public.nw_books;
create policy "nw_books lesen"   on public.nw_books for select to authenticated using (public.nw_role(id) is not null);
create policy "nw_books ändern"  on public.nw_books for update to authenticated using (public.nw_role(id) in ('owner', 'edit')) with check (public.nw_role(id) in ('owner', 'edit'));
create policy "nw_books löschen" on public.nw_books for delete to authenticated using (owner = (select auth.uid()));
-- Ändern nur für Aufbau und Version – nicht "owner" (sonst könnte sich ein Bearbeiter zum Besitzer machen und das Buch löschen)
revoke update on public.nw_books from authenticated;
grant select, delete on public.nw_books to authenticated;
grant update (struct, rev, updated_at) on public.nw_books to authenticated;

drop policy if exists "nw_members lesen" on public.nw_members;
drop policy if exists "nw_members entfernen" on public.nw_members;
create policy "nw_members lesen"     on public.nw_members for select to authenticated using (public.nw_role(book_id) is not null);
create policy "nw_members entfernen" on public.nw_members for delete to authenticated
  using (role <> 'owner' and (user_id = (select auth.uid()) or public.nw_role(book_id) = 'owner'));
grant select, delete on public.nw_members to authenticated;

drop policy if exists "nw_spages lesen" on public.nw_spages;
drop policy if exists "nw_spages anlegen" on public.nw_spages;
drop policy if exists "nw_spages ändern" on public.nw_spages;
create policy "nw_spages lesen"   on public.nw_spages for select to authenticated using (public.nw_role(book_id) is not null);
create policy "nw_spages anlegen" on public.nw_spages for insert to authenticated with check (public.nw_role(book_id) in ('owner', 'edit'));
create policy "nw_spages ändern"  on public.nw_spages for update to authenticated using (public.nw_role(book_id) in ('owner', 'edit')) with check (public.nw_role(book_id) in ('owner', 'edit'));
grant select, insert, update on public.nw_spages to authenticated;

drop policy if exists "nw_invites verwalten" on public.nw_invites;
create policy "nw_invites verwalten" on public.nw_invites for all to authenticated
  using (public.nw_role(book_id) = 'owner') with check (public.nw_role(book_id) = 'owner' and created_by = (select auth.uid()));
grant select, insert, delete on public.nw_invites to authenticated;

-- 4) Funktionen
-- Notizbuch teilen: legt das geteilte Notizbuch an, das eigene Konto wird Besitzer
create or replace function public.nw_create_book(book text, st jsonb, nm text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'nicht angemeldet'; end if;
  insert into public.nw_books (id, owner, struct, rev) values (book, auth.uid(), st, 1);
  insert into public.nw_members (book_id, user_id, role, name) values (book, auth.uid(), 'owner', left(coalesce(nm, ''), 40));
end $$;
revoke all on function public.nw_create_book(text, jsonb, text) from public, anon;
grant execute on function public.nw_create_book(text, jsonb, text) to authenticated;

-- Einladung annehmen (schon angemeldet)
create or replace function public.nw_join(tok text, nm text)
returns text language plpgsql security definer set search_path = public as $$
declare b text; r text;
begin
  if auth.uid() is null then raise exception 'nicht angemeldet'; end if;
  select i.book_id, i.role into b, r from public.nw_invites i where i.token = tok and i.expires_at > now();
  if b is null then raise exception 'Diese Einladung ist ungültig oder abgelaufen.'; end if;
  if exists (select 1 from public.nw_members m where m.book_id = b and m.user_id = auth.uid()) then
    update public.nw_members m set name = left(coalesce(nm, ''), 40) where m.book_id = b and m.user_id = auth.uid();
    return b;
  end if;
  update public.nw_invites i set uses = i.uses + 1 where i.token = tok and i.uses < i.max_uses;
  if not found then raise exception 'Diese Einladung wurde schon zu oft benutzt.'; end if;
  insert into public.nw_members (book_id, user_id, role, name) values (b, auth.uid(), r, left(coalesce(nm, ''), 40));
  return b;
end $$;

-- Für die Edge-Function nw-join (Service-Schlüssel): eine Nutzung des Links verbrauchen
create or replace function public.nw_invite_take(tok text)
returns table (b_id text, b_role text) language sql security definer set search_path = public as $$
  update public.nw_invites i set uses = i.uses + 1
  where i.token = tok and i.expires_at > now() and i.uses < i.max_uses
  returning i.book_id, i.role
$$;
revoke all on function public.nw_invite_take(text) from public, anon, authenticated;
grant execute on function public.nw_invite_take(text) to service_role;
revoke all on function public.nw_join(text, text) from public, anon;
grant execute on function public.nw_join(text, text) to authenticated;

-- Seiten speichern: schreibt nur, wenn niemand dazwischen gespeichert hat (base = zuletzt gesehene Version)
create or replace function public.nw_push_spages(book text, items jsonb)
returns table (id text, rev bigint) language plpgsql security invoker set search_path = public as $$
#variable_conflict use_column
begin
  return query
  insert into public.nw_spages as t (book_id, id, status, body, rev, updated_at)
  select book, i ->> 'id', i ->> 'status', i -> 'body', (i ->> 'base')::bigint + 1, clock_timestamp()
  from jsonb_array_elements(items) as i
  on conflict (book_id, id) do update
    set status = excluded.status, body = excluded.body, rev = excluded.rev, updated_at = clock_timestamp()
    where t.rev = excluded.rev - 1
  returning t.id, t.rev;
end $$;
revoke all on function public.nw_push_spages(text, jsonb) from public, anon;
grant execute on function public.nw_push_spages(text, jsonb) to authenticated;

-- Aufbau (Abschnitte, Seitenreihenfolge) speichern, ebenfalls nur ohne Zwischenstand
create or replace function public.nw_push_struct(book text, st jsonb, base bigint)
returns bigint language sql security invoker set search_path = public as $$
  update public.nw_books set struct = st, rev = rev + 1, updated_at = clock_timestamp()
  where id = book and rev = base returning rev
$$;
revoke all on function public.nw_push_struct(text, jsonb, bigint) from public, anon;
grant execute on function public.nw_push_struct(text, jsonb, bigint) to authenticated;

-- 5) Live-Kanäle (Realtime): nur Mitglieder dürfen den Kanal "nwbook:<id>" hören.
--    Senden: Anwesenheit (presence) alle Mitglieder, Änderungen (broadcast) nur Besitzer und Bearbeiter –
--    die Absender-ID in einer Nachricht kann man fälschen, die Rolle hier nicht.
drop policy if exists "nw live lesen" on realtime.messages;
drop policy if exists "nw live senden" on realtime.messages;
create policy "nw live lesen" on realtime.messages for select to authenticated
  using (realtime.topic() like 'nwbook:%' and public.nw_role(substr(realtime.topic(), 8)) is not null);
create policy "nw live senden" on realtime.messages for insert to authenticated
  with check (realtime.topic() like 'nwbook:%' and (
    (realtime.messages.extension = 'presence' and public.nw_role(substr(realtime.topic(), 8)) is not null)
    or public.nw_role(substr(realtime.topic(), 8)) in ('owner', 'edit')));

-- 6) Dateien geteilter Notizbücher: Ordner "book/<id>" im Speicher nw-files
drop policy if exists "nw-files buch lesen" on storage.objects;
drop policy if exists "nw-files buch anlegen" on storage.objects;
drop policy if exists "nw-files buch ändern" on storage.objects;
create policy "nw-files buch lesen" on storage.objects for select to authenticated
  using (bucket_id = 'nw-files' and (storage.foldername(name))[1] = 'book' and public.nw_role((storage.foldername(name))[2]) is not null);
create policy "nw-files buch anlegen" on storage.objects for insert to authenticated
  with check (bucket_id = 'nw-files' and (storage.foldername(name))[1] = 'book' and public.nw_role((storage.foldername(name))[2]) in ('owner', 'edit'));
create policy "nw-files buch ändern" on storage.objects for update to authenticated
  using (bucket_id = 'nw-files' and (storage.foldername(name))[1] = 'book' and public.nw_role((storage.foldername(name))[2]) in ('owner', 'edit'))
  with check (bucket_id = 'nw-files' and (storage.foldername(name))[1] = 'book' and public.nw_role((storage.foldername(name))[2]) in ('owner', 'edit'));
