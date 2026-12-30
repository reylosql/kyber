-- Callsheet: a film crew's day board.
create extension if not exists kyber;

-- `app` is the login the server uses. `authenticated` is the role each query runs as.
do $$ begin
  if not exists (select from pg_roles where rolname = 'app') then
    create role app login password 'app';
  end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end $$;
grant authenticated to app;

create table crews (
  id text primary key,
  name text not null,
  place int not null
);

create table people (
  id text primary key,
  name text not null,
  job text not null,
  lead boolean not null default false
);

create table members (
  crew_id text not null references crews on delete cascade,
  person_id text not null references people on delete cascade,
  primary key (crew_id, person_id)
);
create index on members (person_id);

create table jobs (
  id uuid primary key,
  crew_id text not null references crews,
  title text not null check (length(title) between 1 and 200),
  status text not null default 'todo' check (status in ('todo', 'doing', 'done')),
  rank double precision not null default 0,
  owner_id text references people,
  urgent boolean not null default false,
  created_at timestamptz not null default now()
);
create index on jobs (crew_id);
create index on jobs (owner_id);

create table notes (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references jobs on delete cascade,
  person_id text references people,
  body text not null check (length(body) between 1 and 2000),
  at timestamptz not null default now()
);
create index on notes (job_id, at, id);

create table activity (
  id bigint generated always as identity primary key,
  crew_id text not null references crews on delete cascade,
  person_id text references people,
  verb text not null,
  title text not null,
  at timestamptz not null default now()
);
create index on activity (crew_id, id desc);

-- One row for each open tab. Unlogged, so moving around the board costs no disk writes.
create unlogged table presence (
  tab_id uuid primary key,
  socket_id uuid not null,
  person_id text not null,
  job_id uuid
);
create index on presence (job_id);
select kyber.track('presence');

-- Who is asking, from the signed session. Null for somebody at a psql prompt.
create function me() returns text language sql stable
  return nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub';

alter table crews enable row level security;
alter table people enable row level security;
alter table members enable row level security;
alter table jobs enable row level security;
alter table notes enable row level security;
alter table activity enable row level security;
alter table presence enable row level security;

create policy everyone on people for select to authenticated using (true);
create policy everyone on members for select to authenticated using (true);
create policy leads_add on members for insert to authenticated
  with check (exists (select from people where id = (select me()) and lead));
create policy leads_remove on members for delete to authenticated
  using (exists (select from people where id = (select me()) and lead));

create policy my_crews on crews for select to authenticated
  using (id in (select crew_id from members where person_id = (select me())));
create policy my_crews on jobs for all to authenticated
  using (crew_id in (select crew_id from members where person_id = (select me())));
create policy my_crews on activity for select to authenticated
  using (crew_id in (select crew_id from members where person_id = (select me())));

create policy readable_jobs on notes for select to authenticated
  using (job_id in (select id from jobs));
create policy as_myself on notes for insert to authenticated
  with check (person_id = (select me()) and job_id in (select id from jobs));

create policy visible_jobs on presence for select to authenticated
  using (job_id is null or job_id in (select id from jobs));
create policy server_cleans_up on presence for all to app using (true);
create policy my_tabs on presence for all to authenticated
  using (person_id = (select me())) with check (person_id = (select me()));

grant usage on schema public to authenticated;
grant select on crews, people, members, jobs, notes, activity, presence to authenticated;
grant insert, delete on members to authenticated;
grant insert, update, delete on jobs, presence to authenticated;
grant insert on notes to authenticated;
grant select, delete on presence to app;
grant select on people to app;

-- The feed writes itself, so a change made in psql shows up in it too.
create function record_job() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into activity (crew_id, person_id, verb, title) values (new.crew_id, me(), 'added', new.title);
  elsif tg_op = 'DELETE' then
    insert into activity (crew_id, person_id, verb, title) values (old.crew_id, me(), 'struck', old.title);
  elsif new.status <> old.status then
    insert into activity (crew_id, person_id, verb, title)
    values (new.crew_id, me(), case new.status when 'todo' then 'put back' when 'doing' then 'started' else 'wrapped' end, new.title);
  elsif new.owner_id is distinct from old.owner_id and new.owner_id is not null then
    insert into activity (crew_id, person_id, verb, title) values (new.crew_id, me(), 'handed over', new.title);
  end if;
  return null;
end $$;
create trigger record_job after insert or update or delete on jobs for each row execute function record_job();
