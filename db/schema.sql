-- GSL Marketing Mirror — Intelligence layer schema (Supabase / Postgres)
-- Run this once in Supabase → SQL Editor. It is safe to re-run (IF NOT EXISTS everywhere).
--
-- Powers: snapshot history (anomaly baselines & trend memory), the CMO Morning Brief /
-- daily insights, generated alerts, and the advisory recommendation ledger.
-- All access is server-side via the SERVICE ROLE key, so Row Level Security is left OFF
-- (these tables are never queried directly from the browser).

-- ── 1. Snapshot history ──────────────────────────────────────────────────────
-- One row per nightly capture of the compact dashboard snapshot (the same JSON the
-- assistant is grounded in). Lets the engine compare "today vs. baseline".
create table if not exists snapshots (
  id          bigint generated always as identity primary key,
  captured_at timestamptz not null default now(),
  date_range  text        not null default 'last_30d',
  -- Flattened headline metrics for fast trend/anomaly queries without parsing JSON:
  spend       numeric,
  impressions bigint,
  clicks      bigint,
  leads       bigint,
  cpl         numeric,
  ctr         numeric,
  -- Full compact snapshot for the LLM and for per-campaign drill-down:
  payload     jsonb       not null
);
create index if not exists snapshots_captured_at_idx on snapshots (captured_at desc);

-- ── 2. Insights / digests ────────────────────────────────────────────────────
-- One row per generated brief (daily "Morning Brief", weekly market watch, on-demand critique).
create table if not exists insights (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),
  kind         text        not null,          -- 'morning_brief' | 'weekly_market' | 'critique' | 'ad_hoc'
  title        text,
  summary      text,                          -- the human-readable brief (markdown)
  body         jsonb,                         -- structured sections: wins[], problems[], actions[], sources[]
  snapshot_id  bigint references snapshots(id) on delete set null,
  model        text,
  provider     text
);
create index if not exists insights_created_at_idx on insights (created_at desc);
create index if not exists insights_kind_idx        on insights (kind, created_at desc);

-- ── 3. Alerts ────────────────────────────────────────────────────────────────
-- Discrete anomaly/threshold flags the dashboard can badge and the cron job can push to Slack.
create table if not exists alerts (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  severity    text        not null default 'medium', -- 'high' | 'medium' | 'low'
  metric      text,                          -- e.g. 'cpl', 'spend', 'ctr', 'frequency'
  entity      text,                          -- campaign / vertical name the alert is about
  message     text        not null,
  detail      jsonb,                         -- { current, baseline, deltaPct, ... }
  status      text        not null default 'open', -- 'open' | 'ack' | 'resolved'
  insight_id  bigint references insights(id) on delete set null
);
create index if not exists alerts_status_idx on alerts (status, created_at desc);

-- ── 4. Recommendation ledger (advisory) ──────────────────────────────────────
-- Every suggestion the AI makes, tracked so we can later measure whether acted-on ideas worked.
-- Advisory-only: a human sets accepted/rejected; no automatic write-back to Meta.
create table if not exists recommendations (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),
  mode         text,                         -- 'critic' | 'strategist' | 'market'
  entity       text,                         -- campaign / vertical the rec targets
  action       text        not null,         -- what the AI suggests doing
  rationale    text,                         -- why, grounded in the data
  expected     text,                         -- expected impact (e.g. "~40 more leads / ₹300 lower CPL")
  status       text        not null default 'proposed', -- 'proposed' | 'accepted' | 'rejected' | 'done'
  outcome      text,                         -- filled in later: did it work?
  insight_id   bigint references insights(id) on delete set null
);
create index if not exists recommendations_status_idx on recommendations (status, created_at desc);

-- ── 5. Employee goals (quarterly OKRs) ───────────────────────────────────────
-- Each row is one goal owned by an employee for a given quarter. target/current drive a progress
-- bar; status is set by the owner. Grouped in the UI by employee and quarter.
create table if not exists goals (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  employee    text        not null,            -- goal owner (name or email)
  quarter     text        not null,            -- e.g. 'Q3 2026'
  objective   text        not null,            -- the goal / objective
  category    text,                            -- vertical or function (STEM, Social, Content…)
  metric      text,                            -- what's measured (Leads, CPL, Followers…)
  unit        text,                            -- ₹ / % / leads / followers …
  target      numeric,                         -- the number to hit
  current     numeric default 0,               -- progress so far
  status      text        not null default 'on_track', -- on_track | at_risk | done | missed | planned
  due_date    date,
  notes       text
);
create index if not exists goals_employee_quarter_idx on goals (employee, quarter);
create index if not exists goals_quarter_idx on goals (quarter, created_at desc);

-- ── 6. Competitor watchlist + daily snapshots (movement tracking) ─────────────
-- The watchlist lives here (not the browser) so the nightly cron can read it and snapshot each
-- competitor's public numbers, then diff day-over-day to detect movements.
create table if not exists competitors (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  name       text        not null,
  website    text, youtube text, rss text,
  instagram  text, facebook text, x text, linkedin text
);

create table if not exists competitor_snapshots (
  id             bigint generated always as identity primary key,
  competitor_id  bigint references competitors(id) on delete cascade,
  captured_at    timestamptz not null default now(),
  captured_day   date        not null default ((now() at time zone 'utc')::date),
  subscribers    text,
  avg_views      numeric,
  posts_per_week numeric,
  news_mentions  integer,
  blog_posts     integer,
  payload        jsonb
);
create index if not exists competitor_snapshots_idx on competitor_snapshots (competitor_id, captured_at desc);
-- One snapshot per competitor per day (the cron/view checks before inserting).
create unique index if not exists competitor_snapshots_day_uidx on competitor_snapshots (competitor_id, captured_day);

-- ── 7. Creative & content requests (intake from Sales / Ops / other teams) ────
-- Each row is one brief raised via the Requests tab. Content requests route to Joanna, design
-- requests to Haris (assignee is set on insert). On submit the API also opens a Jira task for the
-- owner and stores its key/url back here (jira_key / jira_url) so the tab can deep-link the ticket.
create table if not exists requests (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  type        text        not null default 'design',   -- 'design' | 'content'
  title       text        not null,                    -- short summary of the ask
  requester   text,                                    -- "brief given by"
  contact     text,                                    -- phone or email
  team        text,                                    -- requesting team (Sales / Operations / …)
  program     text,                                    -- vertical / program the brief is for
  purpose     text,                                    -- what it's for (Demos, Event, Bootcamp…) or content type
  audience    text,                                    -- comma-separated: Students, Teachers, Parents…
  objective   text,                                    -- desired action (Call / Register / Email / Awareness)
  details     text,                                    -- the brief itself (what's needed, key info)
  links       text,                                    -- optional reference links
  deadline    date,                                    -- latest needed by
  priority    text        not null default 'Medium',   -- High | Medium | Low
  assignee    text,                                    -- Haris (design) | Joanna (content)
  status      text        not null default 'New',      -- New | In Progress | In Review | Delivered | On Hold
  notes       text,                                    -- internal notes by the owner
  jira_key    text,                                    -- created Jira issue key (e.g. DES-42)
  jira_url    text
);
create index if not exists requests_status_idx   on requests (status, created_at desc);
create index if not exists requests_assignee_idx on requests (assignee, created_at desc);
create index if not exists requests_type_idx     on requests (type, created_at desc);
