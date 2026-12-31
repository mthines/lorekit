-- 00137 — raise the free plan's request limits so fair use is not refused.
--
-- WHY. Fair use was being refused. One shared read-only token (a public MCP
-- client's built-in knowledge) spent its 5,000 daily requests by about midday
-- UTC on most days of 24-30 December, and every user of that client got 429s
-- until 00:00. The per-user 120/min also sat BELOW the per-token 240/min, so on
-- MCP a token could never reach its own limit.
--
--   requests_per_minute        120 ->    600   two tokens at full speed; above the
--                                              one measured CLI bulk run (475/min),
--                                              though one token still stops at 300
--   token_requests_per_minute  240 ->    300   half an account's minute. Requests
--                                              refused over MCP still count toward
--                                              it, so a token over 600/min also gets
--                                              the account's other MCP calls refused
--   token_requests_per_day   5,000 -> 10,000   about 3x the largest day of any
--                                              account but the runaway one (3,364, 30 days)
--
-- A heavier token is raised for its owner with `user_limits`, not here.
--
-- Only the `free` row changes. `user_limits` overrides keep winning.

update plans
   set requests_per_minute = 600,
       token_requests_per_minute = 300,
       token_requests_per_day = 10000,
       description = 'Free plan: up to 5000 stored memories, 600 requests per minute.'
 where name = 'free';
