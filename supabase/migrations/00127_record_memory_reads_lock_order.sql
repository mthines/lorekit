-- 00127 — `lorekit_record_memory_reads`: lock the rows in one order.
--
-- WHY. On 2026-11-30 from ~13:00 UTC, `CALL lorekit_record_memory_reads` went
-- from ~85 calls/h at ~1.5 s to 600/h, with a third of the calls cancelled by
-- the 8 s statement timeout (SQLSTATE 57014) and hundreds of lessons' counters
-- lost. The cause is lock ORDER, not statement cost.
--
-- The function (00104) updates every returned row in one statement,
-- `update memories ... from unnest(p_memory_ids)`, and then upserts the
-- `memory_read_daily` rows. Row locks are taken in the order the planner walks
-- the id array, which is the order the caller's list was RANKED in. Every list
-- and search returns largely the same hot rows (the global lessons ride along
-- on every session) but in a different order per request, so two concurrent
-- calls take overlapping locks in opposite orders: a lock-order deadlock.
-- Postgres only notices after `deadlock_timeout` (1 s), aborts one side (its
-- counters are swallowed by the `exception when others` below), and the other
-- calls queue behind the survivor until the 8 s timeout cancels them. One burst
-- of parallel `lorekit list` calls was enough to start it.
--
-- WHAT. Take the `memories` row locks first, in primary-key order, with
-- `for update`; then run the same update. Insert the rollup rows from a
-- de-duplicated, id-ordered set, so the rollup upserts also lock in one order
-- and an id repeated in the array no longer makes the upsert fail ("cannot
-- affect row a second time"): under 00104 that error was swallowed by the
-- handler below, which also rolled back the counter update before it, so the
-- whole call recorded nothing.
--
-- Measured on a local Postgres 17, 12 concurrent clients, 100 hot ids per
-- call, 8 s statement timeout, `memories` with the production index set:
--
--                      p50      p95      57014   deadlocks  reads counted
--   00104 function     6021 ms  8002 ms  120/300   75        200 / 30000
--   this function        99 ms   160 ms    0/300    0      30000 / 30000
--
-- NOT CHANGED. Signature, security definer, the read_count / last_read_at /
-- last_opened_at / opened_count semantics, the swallow-all-errors contract and
-- the HOT-update property from 00124 (the update still touches only
-- non-indexed columns).

create or replace function lorekit_record_memory_reads(
  p_memory_ids uuid[],
  p_read_kind  text,
  p_client     text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  -- Resolved ONCE, outside the statements: a targeted agent open is a property
  -- of the call, not of a row.
  v_opened boolean := p_read_kind = 'targeted' and p_client in ('mcp', 'cli');
begin
  if p_memory_ids is null or array_length(p_memory_ids, 1) is null then
    return;
  end if;

  -- Lock the rows in ONE global order (primary key), whatever order the caller
  -- ranked them in. Two concurrent calls over overlapping ids then queue in the
  -- same order and cannot deadlock; the second one waits for the first's
  -- (millisecond) transaction instead of 1 s of deadlock detection.
  perform 1
    from (select id from memories where id = any(p_memory_ids) order by id for update) locked;

  update memories m
     set read_count = m.read_count + 1,
         last_read_at = now(),
         last_opened_at = case when v_opened then now() else m.last_opened_at end,
         opened_count   = m.opened_count + case when v_opened then 1 else 0 end
   where m.id = any(p_memory_ids);

  -- Same rollup upsert as 00104, over distinct ids in id order: one lock order
  -- here too, and a repeated id counts once instead of failing the statement.
  insert into memory_read_daily (memory_id, day, read_kind, count)
  select ids.id, (now() at time zone 'UTC')::date, p_read_kind, 1
    from (select distinct unnest(p_memory_ids) as id) ids
   order by ids.id
  on conflict (memory_id, day, read_kind)
  do update set count = memory_read_daily.count + 1;
exception
  when others then
    -- Never let a counter write break the read it is measuring.
    return;
end;
$$;

comment on function lorekit_record_memory_reads(uuid[], text, text) is
  'Increments memories.read_count/.last_read_at and today''s memory_read_daily
   row (UTC day, keyed by read_kind) for every memory id a read call actually
   returned. Also sets memories.last_opened_at (00099) and increments
   memories.opened_count (00104) when read_kind = targeted AND client in
   (mcp, cli). Locks the memories rows in primary-key order first (00127) so
   concurrent calls over overlapping ids cannot deadlock, whatever order each
   call ranked them in. Swallows its own errors: a counter must never break the
   read it is measuring.';
