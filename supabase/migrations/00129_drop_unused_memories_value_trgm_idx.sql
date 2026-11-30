-- 00129 — drop `memories_value_trgm_idx`, the GIN trigram index on `memories.value`.
--
-- WHY. It was added in 00013 for the Explorer's `value ilike '%q%'` substring
-- search. In production (2026-11-30) it is 123 MB for ~9 MB of text, it has never
-- been scanned (`idx_scan = 0` over the ~3 h since the last restart, while the
-- other `memories` indexes show scans), and the planner does not choose it for
-- the search query: a read-only EXPLAIN for the largest tenant (3,502 rows,
-- 4.4 MB of text) picks `memories_user_created_at_id_idx` with a Filter on
-- `value`, with or without the trigram index available.
--
-- What it costs. `lorekit_record_memory_reads` updates every row a list returns.
-- Rows are ~1.5 KB and a bulk read touches whole pages, so `fillfactor = 85`
-- leaves room for about one new version per page: 78% of those updates are not
-- HOT (reproduced locally: 22% HOT) and write a new entry into every index,
-- including three GIN indexes. For this one, a 1.5 KB `value` is ~1,400 trigram
-- keys per update. Each non-HOT update also leaves dead entries, so autovacuum
-- of `memories` fires about every 15 minutes (9 runs in 2.5 h) and, on a 1 GB
-- instance, takes minutes (observed: 187 s, still vacuuming indexes). During
-- those minutes planning alone took 5.5 s. With every other index unchanged:
--
--   200-row counter update, 20 calls, checkpoint before each run, A/B twice
--                         ms/call      WAL KB/call
--   with value_trgm       89 - 136     4,861 - 6,902
--   without               23 - 42      1,671 - 2,534       (3.3-3.9x, 2.7-2.9x)
--
-- With the index gone `memories` is ~122 MB in total against 224 MB of
-- `shared_buffers`, so the whole table fits in cache.
--
-- WHAT STAYS. `memories_key_trgm_idx` (used: 77 scans), `memories_fts_idx` and every
-- btree. Substring search on `value` keeps working: the list RPC's
-- `m.key ilike '%q%' or m.value ilike '%q%'` is unchanged and filters the caller's
-- rows (a tenant is capped at 5,000 active rows, ~7 MB of text at most); measured
-- on production-shaped data (16 MB heap, 32 MB TOAST, 5,000-row tenant): common
-- term 29-44 ms before, 17-20 ms after; rare term 4.5 ms before, 32 ms after.
--
-- LOCKS. `drop index` takes ACCESS EXCLUSIVE on `memories`, and an autovacuum of it
-- can be running. Autovacuum cancels itself when a conflicting lock waits, but the
-- wait must not stall requests for long or fail the deploy: lock_timeout is 1 s per
-- attempt and the drop is retried every 3 s, up to 20 times (~80 s), before the
-- migration fails and the deploy stops. No rewrite, no backfill.
--
-- UNDO. `create index memories_value_trgm_idx on memories using gin (value gin_trgm_ops);`
-- (a plain build locks writes on `memories` for the build; ~seconds at this size).

set local lock_timeout = '1s';

do $$
declare
  v_attempt integer;
  v_done    boolean := false;
begin
  for v_attempt in 1 .. 20 loop
    begin
      drop index if exists memories_value_trgm_idx;
      v_done := true;
      exit;
    exception when lock_not_available then
      perform pg_sleep(3);
    end;
  end loop;

  if not v_done then
    raise exception 'could not drop memories_value_trgm_idx: memories stayed locked for ~80 s';
  end if;
end;
$$;
