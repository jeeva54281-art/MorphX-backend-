begin;

create table public.morphx_agent_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  request_key text not null check (length(request_key) between 16 and 128),
  agent_id text not null check (agent_id ~ '^[a-z0-9-]{1,80}$'),
  prompt text not null check (length(prompt) between 1 and 12000),
  status text not null default 'queued' check (status in
    ('queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted')),
  lease_token uuid,
  lease_until timestamptz,
  cancel_requested_at timestamptz,
  result jsonb,
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, request_key)
);

create unique index morphx_agent_jobs_one_active
  on public.morphx_agent_jobs (user_id) where status in ('queued', 'running');
create index morphx_agent_jobs_dequeue
  on public.morphx_agent_jobs (created_at, id) where status = 'queued';
create index morphx_agent_jobs_expire
  on public.morphx_agent_jobs (lease_until) where status = 'running';

alter table public.morphx_agent_jobs enable row level security;
revoke all on public.morphx_agent_jobs from public, anon, authenticated;
grant select on public.morphx_agent_jobs to service_role;

create function public.morphx_enqueue_agent_job(p_user uuid, p_key text, p_agent text, p_prompt text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  job public.morphx_agent_jobs;
begin
  perform 1 from public.morphx_workspaces where user_id = p_user for update;
  if not found then raise exception 'workspace_required' using errcode = 'P0002'; end if;

  select * into job from public.morphx_agent_jobs where user_id = p_user and request_key = p_key;
  if found then
    if job.agent_id <> p_agent or job.prompt <> p_prompt then
      raise exception 'idempotency_conflict' using errcode = '23505';
    end if;
    return case when job.id is not null then to_jsonb(job) end;
  end if;

  if exists (select 1 from public.morphx_agent_jobs where user_id = p_user and status in ('queued', 'running')) then
    raise exception 'account_job_busy' using errcode = '23505';
  end if;

  insert into public.morphx_agent_jobs(user_id, request_key, agent_id, prompt)
    values (p_user, p_key, p_agent, p_prompt) returning * into job;
  return case when job.id is not null then to_jsonb(job) end;
end;
$$;

create function public.morphx_claim_agent_job()
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  job public.morphx_agent_jobs;
begin
  update public.morphx_agent_jobs
    set status = case when cancel_requested_at is null then 'interrupted' else 'cancelled' end,
        error_code = case when cancel_requested_at is null then 'dispatch_uncertain' end,
        lease_token = null, lease_until = null, updated_at = now()
    where status = 'running' and lease_until <= now();

  update public.morphx_agent_jobs
    set status = 'running', lease_token = gen_random_uuid(), lease_until = now() + interval '4 minutes',
        updated_at = now()
    where id = (
      select id from public.morphx_agent_jobs
        where status = 'queued' order by created_at, id for update skip locked limit 1
    )
    returning * into job;
  return case when job.id is not null then to_jsonb(job) end;
end;
$$;

create function public.morphx_cancel_agent_job(p_user uuid, p_job uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  job public.morphx_agent_jobs;
begin
  update public.morphx_agent_jobs
    set status = case when status = 'queued' then 'cancelled' else status end,
        cancel_requested_at = coalesce(cancel_requested_at, now()), updated_at = now()
    where user_id = p_user and id = p_job and status in ('queued', 'running')
    returning * into job;
  if not found then
    select * into job from public.morphx_agent_jobs where user_id = p_user and id = p_job;
  end if;
  return case when job.id is not null then to_jsonb(job) end;
end;
$$;

create function public.morphx_finish_agent_job(
  p_job uuid, p_lease uuid, p_status text, p_revision bigint,
  p_state jsonb, p_execution jsonb, p_result jsonb, p_error text
)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  job public.morphx_agent_jobs;
  saved jsonb;
begin
  select * into job from public.morphx_agent_jobs where id = p_job for update;
  if not found or job.status <> 'running' or job.lease_token is distinct from p_lease
      or job.lease_until <= now() then return; end if;

  if job.cancel_requested_at is not null then
    p_status := 'cancelled';
  elsif p_status = 'completed' then
    begin
      saved := public.morphx_save_workspace(job.user_id, p_state, p_revision, p_execution, false);
    exception when serialization_failure then
      p_status := 'failed';
      p_error := 'revision_conflict';
    end;
  elsif p_status not in ('failed', 'interrupted') then
    raise exception 'invalid_job_status' using errcode = '22023';
  end if;

  update public.morphx_agent_jobs
    set status = p_status, lease_token = null, lease_until = null, updated_at = now(),
        result = case when p_status = 'completed' then p_result || saved end,
        error_code = case when p_status in ('failed', 'interrupted') then p_error end
    where id = job.id;
end;
$$;

revoke all on function public.morphx_enqueue_agent_job(uuid, text, text, text),
  public.morphx_claim_agent_job(),
  public.morphx_cancel_agent_job(uuid, uuid),
  public.morphx_finish_agent_job(uuid, uuid, text, bigint, jsonb, jsonb, jsonb, text)
  from public, anon, authenticated;

grant execute on function public.morphx_enqueue_agent_job(uuid, text, text, text),
  public.morphx_claim_agent_job(),
  public.morphx_cancel_agent_job(uuid, uuid),
  public.morphx_finish_agent_job(uuid, uuid, text, bigint, jsonb, jsonb, jsonb, text)
  to service_role;

commit;
