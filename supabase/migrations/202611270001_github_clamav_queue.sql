-- Asynchronous ClamAV scanning through GitHub-hosted runners.
create table if not exists public.malware_scan_jobs (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null unique references public.products(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued','processing','completed','failed')),
  attempts integer not null default 0 check (attempts >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz
);
create index if not exists malware_scan_jobs_queue_idx
  on public.malware_scan_jobs(status, created_at);
alter table public.malware_scan_jobs enable row level security;
revoke all on public.malware_scan_jobs from anon, authenticated;
grant all on public.malware_scan_jobs to service_role;

create or replace function public.claim_next_malware_scan_job()
returns table(job_id uuid, product_id uuid, storage_path text)
language plpgsql security definer set search_path=public
as $$
begin
  update public.malware_scan_jobs
     set status='failed', last_error='Worker lease expired after maximum attempts'
   where status='processing' and claimed_at < now() - interval '30 minutes' and attempts >= 3;

  return query
  with candidate as (
    select j.id
      from public.malware_scan_jobs j
     where j.attempts < 3
       and (j.status='queued' or (j.status='processing' and j.claimed_at < now() - interval '30 minutes'))
     order by j.created_at
     for update skip locked
     limit 1
  ), claimed as (
    update public.malware_scan_jobs j
       set status='processing', attempts=j.attempts+1, claimed_at=now(), last_error=null
      from candidate c
     where j.id=c.id
     returning j.id, j.product_id
  )
  select c.id, p.id, p.storage_path
    from claimed c join public.products p on p.id=c.product_id;
end;
$$;
revoke all on function public.claim_next_malware_scan_job() from public, anon, authenticated;
grant execute on function public.claim_next_malware_scan_job() to service_role;
