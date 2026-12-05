# Production Todo continuity benchmark — 2026-11-30

## Method and correction

The pre-continuity production bundle remained in packages/app/dist (index.html mtime 2026-11-30T18:33:57.714Z; session chunk session-Bj1UIPpf.js, mtime 18:33:57.592Z). Served it without rebuilding, then used the canonical performance config to build and serve the current app. The shared dirty checkout contains concurrent work, so the bundle comparison does not isolate causality of every timing difference. The benchmark uses five fresh browser contexts and four switches per trial between two simultaneously busy Sessions, persistent SSE delivering native plan snapshots, exact distinct backend registration, isolated frontend/backend ports 31988/41988, and no server reuse. It measures host-observed wall-clock event-to-render and click-to-correct-plan latency, not isolated renderer CPU time. No Goal-specific workload or full application performance certification is implied.

New reproducible benchmark: packages/app/e2e/performance/timeline/goal-todo-dock-benchmark.spec.ts.

Initial attempts failed at the session heading before any metric (proc_6ffe8939164b44a1a3daf178b19dd589, proc_7ace1096111141d5955cb6cc949e1a7f). The fixture had selected an unregistered backend in production: entry.tsx defaults to location.origin outside DEV. Explicitly seed both defaultServerUrl and persisted server list, as the existing session-timeline-benchmark.fixture.ts does. No application source modification was needed for benchmark startup. The temporary preview-only config was removed after the baseline; canonical benchmark config used for the candidate.

## Results

Baseline (preserved production bundle): proc_57861ef6404b40b0ba6646f5a88e2974, exit 0, one benchmark / five trials, 10.7s.
Candidate (fresh production build): proc_401fc0d7bf504109b3951d9612b7defe, exit 0, one benchmark / five trials, 51.0s including build. Both require the correct single dock, both Sessions busy, no other plan text on switches.

| Metric (ms) | Baseline min/median/max | Candidate min/median/max |
|---|---:|---:|
| Event-to-correct Todo dock (n=5 per variant) | 82.18 / 98.52 / 105.60 | 51.38 / 78.89 / 112.44 |
| Tab switch to correct plan (n=20 per variant) | 84.24 / 99.71 / 187.91 | 73.19 / 101.63 / 143.08 |

Todo HTTP read counts for selected/other session: baseline [[1,0],[1,0],[0,0],[1,0],[1,0]], candidate [[1,0],[1,0],[1,0],[1,0],[1,0]]. One selected-session hydration at most per trial; no unselected-session reads or navigation-driven repeated reads.

Baseline raw open ms: [83.0557,105.5951,100.5699,98.5201,82.1808].
Baseline switch ms by trial: [[143.3208,106.4369,84.2394,95.5743],[139.8748,99.7520,88.7580,87.7749],[187.9098,95.2236,125.0677,99.7135],[129.3479,99.3250,89.9606,86.0569],[135.0339,115.4977,91.7668,95.3627]].
Candidate raw open ms: [89.8440,112.4406,78.8866,51.3824,55.2937].
Candidate switch ms by trial: [[134.6833,119.2051,96.4431,84.2504],[143.0837,96.6211,114.5074,89.9129],[128.5059,101.6267,121.8275,87.8257],[115.5544,100.6379,109.0220,84.5737],[128.6297,96.1242,73.1864,83.7064]].

Focused comparison shows comparable common-path performance and bounded hydration, not a statistically established speedup. The original unrelated parent-hydration benchmark still has a fixture gap; this direct Todo benchmark supplies relevant production before/after evidence. Paused/auditing Goal correctness and deduplication verified separately in Chromium regressions.

App full typecheck: bun run typecheck (tsgo -b) from packages/app, proc_9dcddc083f1b42498ed625b7be87f04b, exit 0. No deployment, installer, Git commit/push, or live database modification.
