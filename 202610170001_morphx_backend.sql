-- Apply to the Supabase project chosen for MorphX. This adds only MorphX tables
-- and functions; it does not replace existing application tables or auth users.
begin;

create table if not exists public.morphx_workspaces (
  user_id uuid primary key references auth.users(id) on delete cascade,
  state jsonb not null default '{}'::jsonb check (jsonb_typeof(state) = 'object'),
  revision bigint not null default 0 check (revision >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.morphx_executions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id text not null,
  prompt text not null,
  reply text not null,
  status text not null check (status in ('completed', 'blocked')),
  created_at timestamptz not null default now()
);
create index if not exists morphx_executions_owner on public.morphx_executions(user_id, created_at desc);

alter table public.morphx_workspaces enable row level security;
alter table public.morphx_executions enable row level security;
revoke all on public.morphx_workspaces, public.morphx_executions from public, anon, authenticated;
grant select on public.morphx_workspaces, public.morphx_executions to authenticated;
grant select, insert, update, delete on public.morphx_workspaces, public.morphx_executions to service_role;

drop policy if exists morphx_workspace_owner_read on public.morphx_workspaces;
create policy morphx_workspace_owner_read on public.morphx_workspaces for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists morphx_execution_owner_read on public.morphx_executions;
create policy morphx_execution_owner_read on public.morphx_executions for select to authenticated using ((select auth.uid()) = user_id);

-- Only the trusted Node backend may write. It gets p_user_id from a verified
-- account session. The workspace and execution record commit in one transaction.
create or replace function public.morphx_save_workspace(
  p_user_id uuid, p_state jsonb, p_revision bigint,
  p_execution jsonb default null, p_bootstrap boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare current_row public.morphx_workspaces;
begin
  if p_state is null or jsonb_typeof(p_state) <> 'object' or p_revision is null or p_revision < 0 then
    raise exception 'Invalid workspace data' using errcode = '22023';
  end if;
  if pg_column_size(p_state) > 4000000 then
    raise exception 'Workspace is too large' using errcode = '22023';
  end if;
  insert into public.morphx_workspaces(user_id) values(p_user_id) on conflict do nothing;
  select * into current_row from public.morphx_workspaces where user_id = p_user_id for update;
  if p_bootstrap and current_row.revision > 0 then
    return jsonb_build_object('state', current_row.state, 'revision', current_row.revision);
  end if;
  if current_row.revision <> p_revision then
    raise exception 'Workspace revision conflict' using errcode = '40001';
  end if;
  update public.morphx_workspaces set state = p_state, revision = revision + 1, updated_at = now()
    where user_id = p_user_id returning * into current_row;
  if p_execution is not null then
    insert into public.morphx_executions(id, user_id, agent_id, prompt, reply, status)
    values((p_execution->>'id')::uuid, p_user_id, p_execution->>'agentId', p_execution->>'text', p_execution->>'reply', p_execution->>'status');
  end if;
  return jsonb_build_object('state', current_row.state, 'revision', current_row.revision);
end;
$$;

create or replace function public.morphx_storage_health() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('schemaVersion', 1);
$$;

revoke all on function public.morphx_save_workspace(uuid,jsonb,bigint,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.morphx_save_workspace(uuid,jsonb,bigint,jsonb,boolean) to service_role;
revoke all on function public.morphx_storage_health() from public, anon, authenticated;
grant execute on function public.morphx_storage_health() to service_role;

commit;
