-- Run this whole file in Supabase Dashboard > SQL Editor.
create extension if not exists pgcrypto;

create table if not exists public.quizzes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  source_name text,
  question_count integer not null default 0,
  questions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.attempts (
  id uuid primary key default gen_random_uuid(),
  quiz_id uuid not null references public.quizzes(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  score integer not null default 0,
  total integer not null default 0,
  answers jsonb not null default '[]'::jsonb,
  completed_at timestamptz not null default now()
);

create index if not exists quizzes_user_created_idx on public.quizzes(user_id, created_at desc);
create index if not exists attempts_user_completed_idx on public.attempts(user_id, completed_at desc);
create index if not exists attempts_quiz_idx on public.attempts(quiz_id);

alter table public.quizzes enable row level security;
alter table public.attempts enable row level security;

drop policy if exists "Users manage own quizzes" on public.quizzes;
create policy "Users manage own quizzes" on public.quizzes
for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "Users manage own attempts" on public.attempts;
create policy "Users manage own attempts" on public.attempts
for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

grant select, insert, update, delete on public.quizzes to authenticated;
grant select, insert, update, delete on public.attempts to authenticated;
