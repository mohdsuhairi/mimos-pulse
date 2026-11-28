-- MIMOS Pulse: Supabase schema for the Netlify (serverless) edition.
-- Run this once in the Supabase dashboard: SQL Editor > New query > paste > Run.
-- It is safe to re-run: functions are replaced, tables are created only if missing.
--
-- Security model: every table has Row Level Security switched on with NO policies,
-- so the browser can never read or write tables directly. All access goes through
-- the SECURITY DEFINER functions below, which check who is calling:
--   * trainer functions require a signed-in user (auth.uid()) who owns the data;
--   * participant functions only need the 6-digit join code and a random device id.

create extension if not exists pgcrypto;

-- ------------------------------------------------------------------ tables
create table if not exists public.presentations (
  id bigint generated always as identity primary key,
  owner uuid not null references auth.users(id) on delete cascade,
  title text not null default 'Untitled presentation',
  slides jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists presentations_owner_idx on public.presentations(owner);

create table if not exists public.live_sessions (
  id bigint generated always as identity primary key,
  presentation_id bigint references public.presentations(id) on delete cascade,
  owner uuid not null references auth.users(id) on delete cascade,
  code text not null,
  title text not null,
  slides jsonb not null,
  state jsonb not null default '{}'::jsonb,
  version integer not null default 1,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create unique index if not exists live_sessions_active_code on public.live_sessions(code) where ended_at is null;
create index if not exists live_sessions_pres_idx on public.live_sessions(presentation_id);

create table if not exists public.participants (
  session_id bigint not null references public.live_sessions(id) on delete cascade,
  pid text not null,
  name text not null,
  score integer not null default 0,
  joined_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (session_id, pid)
);

create table if not exists public.responses (
  session_id bigint not null references public.live_sessions(id) on delete cascade,
  slide_id text not null,
  pid text not null,
  data jsonb not null,
  created_at timestamptz not null default now(),
  primary key (session_id, slide_id, pid)
);

create table if not exists public.questions (
  id uuid primary key default gen_random_uuid(),
  session_id bigint not null references public.live_sessions(id) on delete cascade,
  slide_id text not null,
  pid text not null,
  author text,
  text text not null,
  voters text[] not null default '{}',
  answered boolean not null default false,
  hidden boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists questions_session_idx on public.questions(session_id, slide_id);

alter table public.presentations enable row level security;
alter table public.live_sessions enable row level security;
alter table public.participants enable row level security;
alter table public.responses enable row level security;
alter table public.questions enable row level security;
revoke all on public.presentations, public.live_sessions, public.participants, public.responses, public.questions from anon, authenticated;

-- ------------------------------------------------------------------ helpers
create or replace function public._now_ms() returns bigint language sql volatile as
$$ select (extract(epoch from clock_timestamp()) * 1000)::bigint $$;

create or replace function public._uid() returns uuid language plpgsql stable as $$
declare u uuid := auth.uid();
begin
  if u is null then raise exception 'Please sign in.' using errcode = '28000'; end if;
  return u;
end $$;

create or replace function public._clean_text(t text, maxlen int) returns text language sql immutable as
$$ select left(btrim(regexp_replace(coalesce(t, ''), '\s+', ' ', 'g')), maxlen) $$;

create or replace function public._active(p_code text) returns public.live_sessions language sql stable as
$$ select * from public.live_sessions where code = regexp_replace(coalesce(p_code, ''), '\D', '', 'g') and ended_at is null limit 1 $$;

create or replace function public._owned_active(p_code text) returns public.live_sessions language plpgsql stable as $$
declare l public.live_sessions;
begin
  l := public._active(p_code);
  if l.id is null or l.owner <> public._uid() then raise exception 'This session is not available.'; end if;
  return l;
end $$;

create or replace function public._slide(l public.live_sessions) returns jsonb language sql stable as
$$ select l.slides -> coalesce((l.state ->> 'current')::int, 0) $$;

create or replace function public._valid_slides(p jsonb) returns jsonb language plpgsql immutable as $$
begin
  if p is null or jsonb_typeof(p) <> 'array' then raise exception 'Slides must be a list.'; end if;
  if jsonb_array_length(p) > 100 then raise exception 'A presentation can have at most 100 slides.'; end if;
  if length(p::text) > 400000 then raise exception 'This presentation is too large.'; end if;
  return p;
end $$;

-- Effective quiz phase (an open quiz whose timer has run out counts as closed).
create or replace function public._quiz_phase(l public.live_sessions, slide_id text) returns jsonb language plpgsql stable as $$
declare q jsonb := coalesce(l.state -> 'quiz' -> slide_id, '{"phase":"ready"}'::jsonb);
begin
  if q ->> 'phase' = 'open' and public._now_ms() > (q ->> 'endsAt')::bigint + 500 then
    q := q || '{"phase":"closed"}'::jsonb;
  end if;
  return q;
end $$;

create or replace function public._leaderboard(p_session bigint, p_limit int) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object('rank', rn, 'name', name, 'score', score) order by rn), '[]'::jsonb)
  from (select name, score, row_number() over (order by score desc, joined_at) rn
        from public.participants where session_id = p_session and score > 0) t
  where rn <= p_limit
$$;

-- Scores = sum of points of answers on revealed quiz slides.
create or replace function public._recompute_scores(l public.live_sessions) returns void language plpgsql as $$
begin
  update public.participants p set score = coalesce((
    select sum(coalesce((r.data ->> 'points')::int, 0)) from public.responses r
    where r.session_id = l.id and r.pid = p.pid
      and (l.state -> 'quiz' -> r.slide_id ->> 'phase') = 'revealed'), 0)
  where p.session_id = l.id;
end $$;

-- Questions as participants see them (no device ids).
create or replace function public._qa_list(l public.live_sessions, p_slide text, p_pid text) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'text', text, 'author', author, 'votes', cardinality(voters), 'answered', answered,
      'voted', p_pid = any(voters), 'mine', pid = p_pid, 'at', (extract(epoch from created_at) * 1000)::bigint)
    order by answered, cardinality(voters) desc, created_at), '[]'::jsonb)
  from public.questions where session_id = l.id and slide_id = p_slide and not hidden
$$;

create or replace function public._participant_view(l public.live_sessions, p_pid text) returns jsonb language plpgsql stable as $$
declare
  s jsonb := public._slide(l);
  v jsonb;
  mine jsonb;
  q jsonb;
  me public.participants;
  my_rank int;
begin
  v := jsonb_build_object('title', l.title, 'index', coalesce((l.state ->> 'current')::int, 0),
    'count', jsonb_array_length(l.slides), 'locked', coalesce((l.state ->> 'locked')::boolean, false),
    'v', l.version, 'now', public._now_ms());
  if s is null then return v; end if;
  v := v || jsonb_build_object('slide', s - 'correct');
  select data into mine from public.responses where session_id = l.id and slide_id = s ->> 'id' and pid = p_pid;
  v := v || jsonb_build_object('mine', coalesce(mine - 'points' - 'ms', 'null'::jsonb));
  select * into me from public.participants where session_id = l.id and pid = p_pid;
  if me.score > 0 then
    select count(*) + 1 into my_rank from public.participants where session_id = l.id and score > me.score;
  end if;
  if s ->> 'type' = 'quiz' then
    q := public._quiz_phase(l, s ->> 'id');
    v := v || jsonb_build_object('quiz', jsonb_build_object('phase', q ->> 'phase',
      'startedAt', q -> 'startedAt', 'endsAt', q -> 'endsAt'));
    if q ->> 'phase' = 'revealed' then
      v := jsonb_set(v, '{quiz}', (v -> 'quiz') || jsonb_build_object('correct', s -> 'correct',
        'score', coalesce(me.score, 0), 'gained', coalesce((mine ->> 'points')::int, 0), 'rank', my_rank));
    end if;
  elsif s ->> 'type' = 'qa' then
    v := v || jsonb_build_object('questions', public._qa_list(l, s ->> 'id', p_pid));
  elsif s ->> 'type' = 'leaderboard' then
    v := v || jsonb_build_object('rank', my_rank, 'score', coalesce(me.score, 0));
  end if;
  return v;
end $$;

create or replace function public._bump(p_id bigint) returns void language sql as
$$ update public.live_sessions set version = version + 1 where id = p_id $$;

-- ------------------------------------------------------------------ trainer: presentations
create or replace function public.list_presentations() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', p.id, 'title', p.title, 'slideCount', jsonb_array_length(p.slides),
      'updatedAt', (extract(epoch from p.updated_at) * 1000)::bigint,
      'liveCode', (select code from live_sessions l where l.presentation_id = p.id and l.ended_at is null limit 1),
      'runs', (select count(*) from live_sessions l where l.presentation_id = p.id)) order by p.updated_at desc)
    from presentations p where p.owner = _uid()), '[]'::jsonb);
end $$;

create or replace function public.get_presentation(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare p presentations;
begin
  select * into p from presentations where id = p_id and owner = _uid();
  if p.id is null then raise exception 'Presentation not found.'; end if;
  return jsonb_build_object('id', p.id, 'title', p.title, 'slides', p.slides);
end $$;

create or replace function public.create_presentation(p_title text, p_slides jsonb) returns bigint
language plpgsql volatile security definer set search_path = public as $$
declare new_id bigint;
begin
  insert into presentations (owner, title, slides)
  values (_uid(), coalesce(nullif(_clean_text(p_title, 120), ''), 'Untitled presentation'), _valid_slides(coalesce(p_slides, '[]')))
  returning id into new_id;
  return new_id;
end $$;

create or replace function public.save_presentation(p_id bigint, p_title text, p_slides jsonb) returns void
language plpgsql volatile security definer set search_path = public as $$
begin
  update presentations set title = coalesce(nullif(_clean_text(p_title, 120), ''), 'Untitled presentation'),
    slides = _valid_slides(p_slides), updated_at = now()
  where id = p_id and owner = _uid();
  if not found then raise exception 'Presentation not found.'; end if;
end $$;

create or replace function public.duplicate_presentation(p_id bigint) returns bigint
language plpgsql volatile security definer set search_path = public as $$
declare new_id bigint;
begin
  insert into presentations (owner, title, slides)
  select owner, left(title || ' (copy)', 120),
    coalesce((select jsonb_agg(e || jsonb_build_object('id', substr(md5(random()::text), 1, 12)) order by o)
              from jsonb_array_elements(slides) with ordinality as x(e, o)), '[]'::jsonb)
  from presentations where id = p_id and owner = _uid()
  returning id into new_id;
  if new_id is null then raise exception 'Presentation not found.'; end if;
  return new_id;
end $$;

create or replace function public.delete_presentation(p_id bigint) returns void
language plpgsql volatile security definer set search_path = public as $$
begin
  delete from presentations where id = p_id and owner = _uid();
end $$;

-- ------------------------------------------------------------------ trainer: live sessions
create or replace function public.start_session(p_id bigint) returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  p presentations;
  l live_sessions;
  new_code text;
begin
  select * into p from presentations where id = p_id and owner = _uid();
  if p.id is null then raise exception 'Presentation not found.'; end if;
  if jsonb_array_length(p.slides) = 0 then raise exception 'Add at least one slide first.'; end if;
  select * into l from live_sessions where presentation_id = p.id and ended_at is null limit 1;
  if l.id is not null then
    -- Resume, picking up any edits made since the session started.
    update live_sessions set slides = p.slides, title = p.title, version = version + 1,
      state = jsonb_set(state, '{current}', to_jsonb(least(coalesce((state ->> 'current')::int, 0), jsonb_array_length(p.slides) - 1)))
    where id = l.id;
    return l.code;
  end if;
  loop
    new_code := lpad((floor(random() * 900000) + 100000)::int::text, 6, '0');
    exit when not exists (select 1 from live_sessions where code = new_code and ended_at is null);
  end loop;
  insert into live_sessions (presentation_id, owner, code, title, slides, state)
  values (p.id, p.owner, new_code, p.title, p.slides,
          '{"current":0,"showResults":true,"locked":false,"quiz":{},"hidden":{}}');
  return new_code;
end $$;

-- Everything the presenter screen needs, polled about once a second.
create or replace function public.presenter_poll(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  l live_sessions := _owned_active(p_code);
  s jsonb := _slide(l);
  sid text := s ->> 'id';
begin
  return jsonb_build_object(
    'id', l.id, 'code', l.code, 'title', l.title, 'slides', l.slides, 'state', l.state, 'v', l.version,
    'now', _now_ms(),
    'joined', (select count(*) from participants where session_id = l.id),
    'online', (select count(*) from participants where session_id = l.id and last_seen > now() - interval '25 seconds'),
    'quiz', case when s ->> 'type' = 'quiz' then _quiz_phase(l, sid) end,
    'responses', coalesce((select jsonb_agg(jsonb_build_object('pid', pid, 'data', data))
                           from responses where session_id = l.id and slide_id = sid), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'text', text, 'author', author,
                             'votes', cardinality(voters), 'answered', answered, 'hidden', hidden,
                             'at', (extract(epoch from created_at) * 1000)::bigint))
                           from questions where session_id = l.id and slide_id = sid), '[]'::jsonb),
    'leaderboard', _leaderboard(l.id, 10));
end $$;

create or replace function public.presenter_cmd(p_code text, p_cmd text, p_args jsonb default '{}'::jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  l live_sessions := _owned_active(p_code);
  s jsonb := _slide(l);
  sid text := s ->> 'id';
  st jsonb := l.state;
  q jsonb;
  t bigint := _now_ms();
  i int;
  k text;
begin
  case p_cmd
  when 'goto' then
    i := (p_args ->> 'index')::int;
    if i is null or i < 0 or i >= jsonb_array_length(l.slides) then raise exception 'No such slide.'; end if;
    st := st || jsonb_build_object('current', i, 'locked', false);
  when 'toggle' then
    k := p_args ->> 'key';
    if k not in ('showResults', 'locked') then raise exception 'Unknown option.'; end if;
    st := st || jsonb_build_object(k, not coalesce((st ->> k)::boolean, false));
  when 'quizStart' then
    if s ->> 'type' <> 'quiz' then raise exception 'Not a quiz slide.'; end if;
    delete from responses where session_id = l.id and slide_id = sid;
    st := jsonb_set(st, array['quiz', sid], jsonb_build_object('phase', 'open', 'startedAt', t + 3000,
      'endsAt', t + 3000 + coalesce((s ->> 'timeLimit')::int, 20) * 1000));
  when 'quizClose' then
    q := _quiz_phase(l, sid);
    if q ->> 'phase' = 'open' then st := jsonb_set(st, array['quiz', sid], q || '{"phase":"closed"}'); end if;
    if q ->> 'phase' = 'closed' then st := jsonb_set(st, array['quiz', sid], q); end if;
  when 'quizReveal' then
    q := _quiz_phase(l, sid);
    if q ->> 'phase' in ('open', 'closed') then
      -- Correct answers earn 50% to 100% of the points; faster answers earn more.
      update responses r set data = r.data || jsonb_build_object('points',
        case when (r.data ->> 'choice')::int = (s ->> 'correct')::int then
          round(coalesce((s ->> 'points')::int, 1000) * (1 - least(1, greatest(0,
            coalesce((r.data ->> 'ms')::numeric, 0) / (coalesce((s ->> 'timeLimit')::int, 20) * 1000))) / 2))::int
        else 0 end)
      where r.session_id = l.id and r.slide_id = sid;
      st := jsonb_set(st, array['quiz', sid], q || '{"phase":"revealed"}');
    end if;
  when 'reset' then
    delete from responses where session_id = l.id and slide_id = sid;
    delete from questions where session_id = l.id and slide_id = sid;
    st := jsonb_set(st, '{quiz}', coalesce(st -> 'quiz', '{}') - sid);
    st := jsonb_set(st, '{hidden}', coalesce(st -> 'hidden', '{}') - sid);
  when 'hide' then
    if s ->> 'type' = 'qa' then
      update questions set hidden = true where session_id = l.id and id::text = p_args ->> 'id';
    else
      st := jsonb_set(st, array['hidden', sid],
        coalesce(st -> 'hidden' -> sid, '[]'::jsonb) || to_jsonb(left(p_args ->> 'id', 60)));
    end if;
  when 'answered' then
    update questions set answered = not answered where session_id = l.id and id::text = p_args ->> 'id';
  when 'end' then
    update live_sessions set ended_at = now(), version = version + 1 where id = l.id;
    return jsonb_build_object('ok', true, 'sessionId', l.id);
  else
    raise exception 'Unknown command.';
  end case;
  update live_sessions set state = st, version = version + 1 where id = l.id returning * into l;
  perform _recompute_scores(l);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.list_sessions(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'code', l.code,
      'startedAt', (extract(epoch from l.started_at) * 1000)::bigint,
      'endedAt', (extract(epoch from l.ended_at) * 1000)::bigint,
      'participants', (select count(*) from participants x where x.session_id = l.id)) order by l.id desc)
    from live_sessions l where l.presentation_id = p_id and l.owner = _uid()), '[]'::jsonb);
end $$;

-- Full data for the results page and CSV export.
create or replace function public.session_results(p_session bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare l live_sessions;
begin
  select * into l from live_sessions where id = p_session and owner = _uid();
  if l.id is null then raise exception 'Session not found.'; end if;
  return jsonb_build_object('id', l.id, 'title', l.title, 'code', l.code, 'slides', l.slides, 'state', l.state,
    'startedAt', (extract(epoch from l.started_at) * 1000)::bigint,
    'endedAt', (extract(epoch from l.ended_at) * 1000)::bigint,
    'participants', coalesce((select jsonb_agg(jsonb_build_object('pid', pid, 'name', name, 'score', score))
                              from participants where session_id = l.id), '[]'::jsonb),
    'responses', coalesce((select jsonb_agg(jsonb_build_object('slideId', slide_id, 'pid', pid, 'data', data))
                           from responses where session_id = l.id), '[]'::jsonb),
    'questions', coalesce((select jsonb_agg(jsonb_build_object('slideId', slide_id, 'id', id, 'pid', pid, 'text', text,
                             'author', author, 'votes', cardinality(voters), 'answered', answered, 'hidden', hidden,
                             'at', (extract(epoch from created_at) * 1000)::bigint) order by created_at)
                           from questions where session_id = l.id), '[]'::jsonb),
    'leaderboard', _leaderboard(l.id, 1000));
end $$;

-- ------------------------------------------------------------------ participants (no account)
create or replace function public.join_session(p_code text, p_pid text, p_name text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  l live_sessions := _active(p_code);
  nm text := coalesce(nullif(_clean_text(p_name, 24), ''), 'Guest');
begin
  if l.id is null then return jsonb_build_object('error', 'That code is not active. Check the code on the screen.'); end if;
  if p_pid !~ '^[A-Za-z0-9]{8,40}$' then return jsonb_build_object('error', 'Please reload the page.'); end if;
  insert into participants (session_id, pid, name) values (l.id, p_pid, nm)
  on conflict (session_id, pid) do update set name = excluded.name, last_seen = now();
  return _participant_view(l, p_pid);
end $$;

-- Phones poll this every ~2 seconds. If nothing changed it returns only {"v": n}.
create or replace function public.participant_poll(p_code text, p_pid text, p_v int) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare l live_sessions := _active(p_code);
begin
  if l.id is null then return jsonb_build_object('ended', true); end if;
  update participants set last_seen = now()
  where session_id = l.id and pid = p_pid and last_seen < now() - interval '10 seconds';
  if p_v = l.version then return jsonb_build_object('v', l.version, 'now', _now_ms()); end if;
  return _participant_view(l, p_pid);
end $$;

create or replace function public.submit_response(p_code text, p_pid text, p_slide text, p_data jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  l live_sessions := _active(p_code);
  s jsonb;
  typ text;
  prev jsonb;
  d jsonb;
  q jsonb;
  n int;
  t bigint := _now_ms();
  txt text;
  items jsonb;
  choices int[];
begin
  if l.id is null then return jsonb_build_object('error', 'Session ended.'); end if;
  if not exists (select 1 from participants where session_id = l.id and pid = p_pid) then
    return jsonb_build_object('error', 'Please join again.');
  end if;
  s := _slide(l);
  typ := s ->> 'type';
  if s is null or s ->> 'id' <> p_slide or typ not in ('poll', 'quiz', 'wordcloud', 'open', 'scale') then
    return jsonb_build_object('error', 'This question is no longer open.');
  end if;
  if coalesce((l.state ->> 'locked')::boolean, false) then return jsonb_build_object('error', 'Voting is closed.'); end if;
  select data into prev from responses where session_id = l.id and slide_id = p_slide and pid = p_pid;
  n := jsonb_array_length(coalesce(s -> 'options', '[]'));

  if typ = 'poll' then
    select array_agg(distinct c) into choices from (
      select (x #>> '{}')::int c from jsonb_array_elements(coalesce(p_data -> 'choices', '[]')) x
      where (x #>> '{}') ~ '^\d+$') y where c < n;
    if choices is null then return jsonb_build_object('error', 'Please choose an answer.'); end if;
    if not coalesce((s ->> 'allowMultiple')::boolean, false) then choices := choices[1:1]; end if;
    d := jsonb_build_object('choices', to_jsonb(choices));
  elsif typ = 'quiz' then
    q := _quiz_phase(l, p_slide);
    if q ->> 'phase' <> 'open' then return jsonb_build_object('error', 'Time is up.'); end if;
    if t < (q ->> 'startedAt')::bigint - 300 then return jsonb_build_object('error', 'Wait for the countdown.'); end if;
    if prev is not null then return jsonb_build_object('error', 'You already answered.'); end if;
    if coalesce(p_data ->> 'choice', '') !~ '^\d+$' or (p_data ->> 'choice')::int >= n then
      return jsonb_build_object('error', 'Please choose an answer.');
    end if;
    d := jsonb_build_object('choice', (p_data ->> 'choice')::int, 'ms', greatest(0, t - (q ->> 'startedAt')::bigint));
  elsif typ in ('wordcloud', 'open') then
    txt := _clean_text(p_data ->> 'text', case when typ = 'wordcloud' then 30 else 500 end);
    if txt = '' then return jsonb_build_object('error', 'Type an answer first.'); end if;
    items := coalesce(prev -> 'items', '[]');
    if jsonb_array_length(items) >= coalesce((s ->> 'maxEntries')::int, 1) then
      return jsonb_build_object('error', 'You have used all your entries.');
    end if;
    d := jsonb_build_object('items', items || to_jsonb(txt), 'at', t);
  else -- scale
    select jsonb_agg(case when (p_data -> 'ratings' ->> (o - 1)::int) ~ '^\d+$'
                           and (p_data -> 'ratings' ->> (o - 1)::int)::int between (s ->> 'min')::int and (s ->> 'max')::int
                          then to_jsonb((p_data -> 'ratings' ->> (o - 1)::int)::int) else 'null'::jsonb end order by o)
      into d from jsonb_array_elements(s -> 'statements') with ordinality x(e, o);
    if d is null or not exists (select 1 from jsonb_array_elements(d) e where e <> 'null'::jsonb) then
      return jsonb_build_object('error', 'Please rate at least one statement.');
    end if;
    d := jsonb_build_object('ratings', d);
  end if;

  insert into responses (session_id, slide_id, pid, data) values (l.id, p_slide, p_pid, d)
  on conflict (session_id, slide_id, pid) do update set data = excluded.data, created_at = now();
  return jsonb_build_object('ok', true, 'mine', d - 'ms' - 'points');
end $$;

create or replace function public.ask_question(p_code text, p_pid text, p_text text, p_anonymous boolean) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  l live_sessions := _active(p_code);
  s jsonb;
  txt text := _clean_text(p_text, 280);
  who text;
begin
  if l.id is null then return jsonb_build_object('error', 'Session ended.'); end if;
  s := _slide(l);
  if s ->> 'type' <> 'qa' then return jsonb_build_object('error', 'Questions are not open.'); end if;
  if coalesce((l.state ->> 'locked')::boolean, false) then return jsonb_build_object('error', 'Questions are closed.'); end if;
  if txt = '' then return jsonb_build_object('error', 'Type a question first.'); end if;
  select name into who from participants where session_id = l.id and pid = p_pid;
  if who is null then return jsonb_build_object('error', 'Please join again.'); end if;
  if (select count(*) from questions where session_id = l.id and pid = p_pid) >= 10 then
    return jsonb_build_object('error', 'Question limit reached.');
  end if;
  insert into questions (session_id, slide_id, pid, author, text)
  values (l.id, s ->> 'id', p_pid,
          case when coalesce((s ->> 'allowAnonymous')::boolean, true) and p_anonymous then null else who end, txt);
  perform _bump(l.id);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.toggle_vote(p_code text, p_pid text, p_question uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare l live_sessions := _active(p_code);
begin
  if l.id is null then return jsonb_build_object('error', 'Session ended.'); end if;
  if not exists (select 1 from participants where session_id = l.id and pid = p_pid) then
    return jsonb_build_object('error', 'Please join again.');
  end if;
  update questions set voters = case when p_pid = any(voters) then array_remove(voters, p_pid) else voters || p_pid end
  where id = p_question and session_id = l.id and slide_id = _slide(l) ->> 'id';
  if not found then return jsonb_build_object('error', 'Question not found.'); end if;
  perform _bump(l.id);
  return jsonb_build_object('ok', true);
end $$;

-- ------------------------------------------------------------------ permissions
revoke all on all functions in schema public from public, anon, authenticated;
grant execute on function
  public.list_presentations(), public.get_presentation(bigint), public.create_presentation(text, jsonb),
  public.save_presentation(bigint, text, jsonb), public.duplicate_presentation(bigint), public.delete_presentation(bigint),
  public.start_session(bigint), public.presenter_poll(text), public.presenter_cmd(text, text, jsonb),
  public.list_sessions(bigint), public.session_results(bigint)
  to authenticated;
grant execute on function
  public.join_session(text, text, text), public.participant_poll(text, text, int),
  public.submit_response(text, text, text, jsonb), public.ask_question(text, text, text, boolean),
  public.toggle_vote(text, text, uuid)
  to anon, authenticated;
