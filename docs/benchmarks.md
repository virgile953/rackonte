# Benchmarks and resource use

These are measured engineering observations on one development host, not capacity guarantees.
Workloads and storage devices differ.

## Test environment

- Linux x86-64, 8 logical cores, 31 GiB RAM, local SSD.
- Bun 1.4.5, SQLite 3.54.1, WAL, WAL autocheckpoint 1000 pages.
- Phase 6.5 matrix measured 2026-12-14 against three isolated Git worktrees:
  - `baseline`: the preserved pre-refactoring state, commit `6c6c90c`.
  - `phase6`: the Phase 6 refactored state, commit `ae3cd51`.
  - `current`: Phase 6.5, branch `refactor/opensource-phase-6-5`.

Every run used a fresh temporary SQLite database, the same synthetic snapshot generator, the same
five query iterations and the same host. Accelerated ingestion means calling the production telemetry
service directly; it is not a real-time capacity guarantee.

## Ingestion and queries

Command (replace `bun run benchmark` with `bun run scripts/benchmark-phase65.ts` inside a worktree):

```bash
BENCH_MACHINES=20 BENCH_SAMPLES=500 BENCH_QUERY_ITERATIONS=5 \
  BENCH_LABEL=current-20 bun run benchmark
```

Samples were 500 per machine for 5, 20 and 50 machines, 200 for 100 machines and 100 for 250 machines.
The table shows one run per cell; treat differences under roughly 5% as noise until repeated.

| Tree     | Machines | Snapshots | Snapshots/s | Ingest p50/p95 µs | Overview ms | History 1h ms | History 24h ms | DB+WAL MB | RSS delta MB |
| -------- | -------: | --------: | ----------: | ----------------: | ----------: | ------------: | -------------: | --------: | -----------: |
| baseline |        5 |     2,500 |         923 |     1,026 / 1,281 |        2.20 |          1.91 |           1.90 |      7.04 |           42 |
| phase6   |        5 |     2,500 |         923 |     1,035 / 1,276 |        2.05 |          1.96 |           1.88 |      7.10 |           41 |
| current  |        5 |     2,500 |         941 |     1,000 / 1,289 |        2.19 |          1.94 |           1.97 |      7.05 |           43 |
| baseline |       20 |    10,000 |         929 |     1,065 / 1,156 |        6.35 |          2.24 |           1.89 |     14.06 |           58 |
| phase6   |       20 |    10,000 |         921 |     1,074 / 1,177 |        6.35 |          2.01 |           1.88 |     14.11 |           60 |
| current  |       20 |    10,000 |         940 |     1,055 / 1,129 |        6.67 |          2.23 |           1.96 |     14.11 |           59 |
| baseline |       50 |    25,000 |         901 |     1,102 / 1,169 |       16.26 |          2.04 |           2.01 |     28.23 |           66 |
| phase6   |       50 |    25,000 |         907 |     1,097 / 1,153 |       15.47 |          2.02 |           1.98 |     28.25 |           75 |
| current  |       50 |    25,000 |         936 |     1,064 / 1,128 |       15.53 |          2.39 |           2.05 |     28.27 |           64 |
| baseline |      100 |    20,000 |         921 |     1,083 / 1,121 |       29.94 |          0.94 |           0.88 |     23.30 |           61 |
| phase6   |      100 |    20,000 |         890 |     1,123 / 1,167 |       29.64 |          0.94 |           0.87 |     23.27 |           57 |
| current  |      100 |    20,000 |         948 |     1,051 / 1,095 |       29.17 |          0.94 |           0.90 |     23.28 |           52 |
| baseline |      250 |    25,000 |         911 |     1,095 / 1,143 |       72.58 |          0.57 |           0.54 |     28.12 |          154 |
| phase6   |      250 |    25,000 |         910 |     1,094 / 1,139 |       73.19 |          0.57 |           0.53 |     28.10 |          136 |
| current  |      250 |    25,000 |         937 |     1,065 / 1,105 |       73.02 |          0.54 |           0.56 |     28.18 |          118 |

Phase 6.5 is within noise of Phase 6 at 5–50 machines and 2–5% faster in accelerated ingestion at 100
and 250 machines. Query latency, database growth and RSS are effectively unchanged. The largest
observable cost is the overview query, which scales at roughly 0.29 ms per machine (about 73 ms at 250
machines). History stays around 2 ms for 50 machines because automatic resolution downsamples longer
windows; the 24-hour query returns fewer points than the one-hour query at 100–250 machines.

Rollups processed 36–348 ms and retention 1.6–7.5 ms per run. Raw storage is roughly 1.2–1.5 KB per
wide snapshot including the WAL; the 4 MB WAL is a steady floor, not proportional to these run sizes.

## Bounded reliability simulation

Command:

```bash
bun run benchmark:soak --machines 20 --seconds 30 --dashboards 2 --reconnect 5
# Equivalent environment variables remain supported:
# SOAK_MACHINES=20 SOAK_SECONDS=30 SOAK_DASHBOARD_CLIENTS=2 SOAK_RECONNECT_INTERVAL=5 \
#   bun run benchmark:soak
```

The soak test starts a real server on loopback with a temporary database, enrolls ten synthetic agents
through the public API and inserts additional machines directly to avoid the ten-per-hour enrollment
rate limit. Every agent opens a real WebSocket, announces, and sends one telemetry batch per second.
Dashboard clients subscribe and reconnect. The loop issues overview, machine list, network and
per-machine history/latest requests every second, samples child RSS and database/WAL size, and
reconnects an agent every five seconds.

Before the measured workload starts, the harness verifies that every synthetic machine has both
acknowledged and persisted at least one sample. After the workload it stops generating samples and
waits up to a bounded drain limit (`--drain-ms` or `SOAK_DRAIN_MS`, default 10 seconds) for pending
acknowledgements. Reconnects wait briefly for in-flight acknowledgements; any in-flight sample dropped
by an intentional reconnect is recorded explicitly as an expected omission. The final report
distinguishes generated, transmitted, acknowledged, persisted, duplicate, expected-omission and
unexplained-missing samples, with per-machine discrepancies. For this controlled lossless local
test the harness requires exact persistence accounting, zero unexplained missing samples, zero
duplicates, an empty drain and at least one generated and persisted sample; a zero-sample run cannot
report success.

| Metric (20 machines, 30 s)      |                 Result |
| ------------------------------- | ---------------------: |
| HTTP requests / errors          |                161 / 0 |
| HTTP p50 / p95 / p99            | 1.34 / 8.74 / 15.51 ms |
| Telemetry sent / persisted rows |              600 / 600 |
| Persisted machines              |                     20 |
| WebSocket messages / errors     |              1,789 / 0 |
| Agent / dashboard reconnects    |                  5 / 3 |
| Peak / final server RSS         |           151 / 123 MB |
| Peak database / WAL             |         1.16 / 4.01 MB |
| Server exit                     |              clean (0) |

This is a short smoke test, not evidence of multi-day reliability. It does not exercise live
configuration updates because the current server has no settings publisher, and it does not run
external speedtests, SSH provisioning or synthetic monitors. Run it with a longer `SOAK_SECONDS` on
the target host before relying on memory or connection bounds; `SOAK_SECONDS` accepts up to 86400 and
`SOAK_MACHINES` up to 500. An optional overnight workload uses the same isolated harness, for example
`bun run benchmark:soak --machines 20 --seconds 28800 --dashboards 2 --reconnect 60 --drain-ms 15000`.

## Live real-agent run

A compiled agent monitored the development machine against a real server and SQLite database for
22+ minutes. These historical figures were measured with the removed legacy Bun agent, which had
higher resident memory than the current static Go agent, and are retained as a conservative upper
bound for a 1 GiB VPS:

| Component                    |        Observed |
| ---------------------------- | --------------: |
| Central server RSS           |          ~99 MB |
| Central server CPU           |           ~0.3% |
| Agent RSS                    |          ~73 MB |
| Agent CPU                    |           ~0.1% |
| SQLite DB + WAL after 22 min | 1.7 MB + 4.1 MB |

## Frontend

- Current production build: 1,071 KB JavaScript (313.9 KB gzip). Vite warns about the chunk size;
  the bundle is a single-page app and is cached by the browser.
- Live charts keep bounded per-machine windows; they do not refetch full history for each sample.
- WebSocket fan-out sends telemetry only to subscribed dashboard clients and disconnects clients with
  more than 1.5 MB buffered.

## Agent overhead considerations

- Static hardware inventory is sent at startup and daily, not on every snapshot.
- Expensive collectors (filesystem, updates, Docker, systemd, temperatures) have slower intervals.
- The process collector reads `/proc/<pid>/stat` and an executable basename only. Command-line
  arguments, environment variables and application logs are never collected. Live output is capped
  at 160 processes, durable history at 48 processes per minute.
- On a 445-process development host, 30 collections over 2.5 minutes used ~409 ms of CPU time total
  (0.27% of one core) and returned about 90 rows per sample. The measuring process's RSS rose by
  ~18 MB from its pre-collection baseline; this is a short-run observation, not a memory guarantee.
- Docker and updates are optional and disabled by default in SSH provisioning.

Process history is deliberately bounded: at most 48 rows per machine per minute, or 69,120 rows per
machine per day, and it follows the 24-hour raw retention window. The durable live JSON snapshot is
written at most every 15 seconds while an in-memory copy serves the five-second table refresh. Six
machines therefore cap process history at roughly 415,000 rows/day before retention, rather than one
row per process per five-second sample.

Re-run the benchmark after schema, index or protocol changes. Do not publish new numbers without
recording the host, workload and command used.

## Centralized configuration benchmark

`bun run benchmark:configuration` measures the centralized configuration service against an
isolated temporary SQLite database with synthetic machines. It refuses `NODE_ENV=production` and
never contacts agents or networks. Parameters are environment-configurable:

- `BENCH_CONFIG_FLEETS=10,50,100,250` (fleet sizes)
- `BENCH_CONFIG_PROFILES=5`, `BENCH_CONFIG_OVERRIDE_RATIO=0.25`,
  `BENCH_CONFIG_ONLINE_RATIO=0.85`
- `BENCH_CONFIG_ITERATIONS=5` (read/preview median/p95/p99 samples; apply operations use two
  samples and are marked accordingly)
- `BENCH_CONFIG_MODE=all|fleet|retention|combined`
- `BENCH_CONFIG_RETENTION=50x200,100x250,250x250` (machines × revisions per machine)
- `BENCH_CONFIG_COMBINED_SECONDS=15`
- `BENCH_CONFIG_OUTPUT=json|text`

Workload distribution: 5 reusable profiles, about 85% online, 20% local, ~6% unsupported agents
without `monitoring_config.v1`, and 25% of machines carrying per-machine overrides. Measured
operations include overview, machine configuration/history, pure effective resolution, global and
profile preview/apply, machine override preview/apply, bulk profile assign/override/reset, rollback
preview/apply, reconnect/duplicate-ack reconciliation, semantic no-ops, revision pruning and a
combined telemetry/config workload. HTTP latency and real WebSocket transport are intentionally not
included in this in-process suite (the existing soak benchmark measures HTTP/agent transport).

Measured on 2026-12-14: Linux x64, 8 logical CPUs, Bun 1.4.5, temporary SQLite in WAL mode.
Values below are medians (ms) unless noted; full JSON includes p95/p99, writes, revision counts,
database sizes and RSS.

| Fleet | Overview | Machine config | Global preview / apply | Profile preview / apply | Machine preview / apply | Bulk profile preview / apply | Bulk override / reset | Reconnect / duplicate ack (writes) |        RSS / DB |
| ----: | -------: | -------------: | ---------------------: | ----------------------: | ----------------------: | ---------------------------: | --------------------: | ---------------------------------: | --------------: |
|    10 |     4.43 |           0.70 |           5.27 / 18.61 |            3.60 / 10.83 |             1.57 / 2.35 |                  2.79 / 4.36 |           4.66 / 5.00 |                    0.59 / 0.26 (0) | 123 MB / 3.0 MB |
|    50 |    19.21 |           0.67 |          23.78 / 80.61 |           15.15 / 28.31 |             1.35 / 2.10 |                10.16 / 14.76 |         18.24 / 18.37 |                    0.46 / 0.24 (0) | 124 MB / 5.2 MB |
|   100 |    39.02 |           0.58 |         48.56 / 162.66 |           31.40 / 56.72 |             1.45 / 2.43 |                21.11 / 30.44 |         35.83 / 36.19 |                    1.74 / 0.34 (0) | 140 MB / 5.2 MB |
|   250 |    89.32 |           0.54 |        118.18 / 387.60 |          76.27 / 136.63 |             1.39 / 3.27 |                44.59 / 64.02 |         70.39 / 70.88 |                    0.53 / 0.28 (0) | 160 MB / 6.3 MB |

Semantic no-op checks (all four fleets): profile metadata rename changed one profile row, version
incremented and created **0 revisions**; equivalent machine override returned `changed: false` with
**0 row changes and 0 revisions**; repeated equivalent config ack wrote **0 rows**; 5 repeated
synchronized reconnect prepare/confirm cycles wrote **0 rows and emitted 0 delivery events**.

Revision retention (`pruneRevisions(200)`; protected desired/applied/last-failure revisions were
outside the newest 200 to verify preservation):

| Workload  | Before |  After | Deleted |  Duration | Protected present |
| --------- | -----: | -----: | ------: | --------: | ----------------- |
| 50 × 200  | 10,000 | 10,000 |       0 |  10.56 ms | 5, 10, 200        |
| 100 × 250 | 25,000 | 20,200 |   4,800 |  42.96 ms | 5, 10, 250        |
| 250 × 250 | 62,500 | 50,500 |  12,000 | 111.56 ms | 5, 10, 250        |

Combined 15-second workload (10 managed machines, 150 telemetry ticks/schema batches, 150 profile/
override config updates, reconnects and duplicate acks): **1,500/1,500 telemetry generated,
accepted and persisted, 0 duplicates/missing**; **332 config deliveries and 332 acknowledgements**,
all 10 machines finished `synchronized`; config delivery latency median **9.10 ms**, p95
**18.83 ms**, p99 **70.95 ms**; telemetry tick latency median **8.35 ms**, p95 **33.57 ms**; max
observed event-loop timer delay **2.9 ms**; RSS **121 MB**; SQLite **2.1 MB**. This is a 15-second
local workload, not an overnight soak/reliability guarantee. No baseline before these stabilization
changes was measured for this new benchmark; no before/after speedup is claimed. The no-op write
fixes are verified structurally by zero-write tests/counters above (duplicate acks and synchronized
reconnects previously wrote rows on every occurrence).

## Peak memory during deployment

On the live 1 GiB Oracle host, the server cgroup reported a 315 MiB startup peak and about 90 MiB
steady-state current memory. The agent cgroup reported a 192 MiB peak during startup/collectors and a
54 MiB RSS at steady state. The agent unit therefore uses a 256 MiB cgroup limit rather than a value
close to the startup peak.

## Production regression and fixes (2026-12-01)

The 1 GiB Oracle host exposed a different bottleneck from the synthetic benchmark: a synchronous
`VACUUM INTO` plus `PRAGMA integrity_check` plus a whole-file SHA-256 blocked the Bun event loop while
copying a 552 MB database. HTTP requests took hundreds of seconds (one `/latest` request took 427 s),
and agents timed out on telemetry acknowledgements.

Changes made and verified on the production host:

| Change                                                                         | Result                                                            |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Backup moved to a separate Bun child process; streamed SHA-256                 | 489 MB backup completed in 849 s with the API responsive          |
| Composite `(machine_id, snapshot_sequence)` indexes on sample tables           | `EXPLAIN QUERY PLAN` uses the new index for latest-sample lookups |
| Raw network samples only for accounting/ethernet/wireless/Tailscale interfaces | One Docker host dropped from ~33 interface rows per snapshot to 2 |
| Batch ingestion in one SQLite transaction                                      | Agent acknowledgement timeouts and reconnect loops stopped        |
| Retention deletes scoped per machine and in 5,000-row batches                  | 13,828 old raw rows removed in under a second on the next run     |

Observed after deployment (six monitored machines): no agent reconnect or acknowledgement-timeout
events for over three minutes, readiness latency 1.6 ms, server current memory ~108 MB, server CPU
~5% of one core averaged over the observation window, WAL ~4.3 MB. The machine list loaded in 763 ms
from the public HTTPS endpoint and a machine detail page made two history requests instead of a
request storm.

Redis was deliberately not added. The application is a single Bun process with one SQLite writer;
adding Redis would duplicate state, introduce cache invalidation between SQLite and Redis, and cost
another 50-100 MB on a 1 GiB host without addressing the blocking backup or write amplification.

## Windows agent 30-minute soak (2026-12-26)

Environment: real elevated Windows 11 Pro VM (VM 101, 8 logical CPUs, 8 GiB RAM), final agent
0.9.0 candidate SHA-256 `f4ac2d604b4d6c2ed09add0d2963a5b11294d316cf45e6fafa2c4fe9744c0357`
(9,543,680 bytes), native `RackonteAgent` virtual-account service and LocalSystem
`RackonteAgentUpdater` helper, isolated HTTPS development server, 5.99 s measurement cadence.
Requested duration 1,800 s; actual soak 1,800.9 s (harness run 1,822.3 s), 308 samples, 53 API
health/ready checks and 53 telemetry freshness/advance checks with **zero failures**.

| Metric                                 |   Min |   Avg | Median |   P95 |   Max |     Start → End (growth) |
| -------------------------------------- | ----: | ----: | -----: | ----: | ----: | -----------------------: |
| Agent CPU (% total machine capacity)   |     0 | 0.095 |  0.067 | 0.231 | 0.437 |                        — |
| Agent working set (MiB)                | 27.71 | 37.31 |  36.57 | 67.77 | 68.61 |   28.20 → 39.73 (+11.53) |
| Agent private bytes (MiB)              | 57.27 | 61.11 |  61.01 | 64.83 | 65.03 |    57.57 → 64.93 (+7.36) |
| Agent handles                          |   468 |     — |      — |     — |   483 |          468 → 480 (+12) |
| Agent threads                          |    23 |     — |      — |     — |    24 |             23 → 21 (−2) |
| Updater CPU (% total machine capacity) |     — | 0.050 |      — |     — | 0.163 |                        — |
| Updater working set (MiB)              | 11.64 | 21.86 |  21.30 | 53.46 | 53.68 |    11.64 → 21.37 (+9.73) |
| Updater private bytes (MiB)            | 46.87 |     — |      — |     — | 50.61 |    46.87 → 50.61 (+3.74) |
| Updater handles                        |   138 |     — |      — |     — |   168 |          138 → 168 (+30) |
| Log bytes                              |     — |     — |      — |     — | 6,827 | 4,894 → 6,827 (+1,933 B) |

Other observations: 0 WebSocket reconnects, 0 agent or updater restarts, 0 persistent child
processes (one transient `powershell.exe` during optional-provider probing), network delta
31,314,542 bytes over 30 minutes, all five core collectors advanced through real data, and
`diskio` also advanced with PDH physical-disk samples. The working-set peaks were transient
allocations that returned near baseline; private bytes stayed within a 7.4 MiB range.

An earlier run of the same soak harness on candidate `6460bb52…` measured ~12.57% total-machine
CPU (one full logical core): a closed-channel busy loop in the Windows service handler was found
and removed in `a86bcde`, and the final run above confirms the handler now sits idle (0.095% avg,
0.437% max). This is a 30-minute single-host measurement, not a long-term leak guarantee.
Detailed evidence: `.agent-progress/phase-9.5-vm-report.md` and
`/tmp/opencode/p95/final9-evidence/results-final9-soak/` (not committed).
