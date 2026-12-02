# Workbook: WhatsApp version recovery, saved version and canary

Branch: `claude/tender-gates-ss1qmg` · Every agent updates its stage with
`node scripts/build-summary.mjs record <stage> <status> "<detail>"` and commits it with the work.

| Stage | Status | Detail | Commit | Updated |
| --- | --- | --- | --- | --- |
| Design | skip | no UI; ported from EzyChat Cloud | f76e8cc | 2026-12-01 |
| Dev | done | 405 recovery fixes, saved version, canary (wa + server) | f76e8cc | 2026-12-01 |
| Unit tests | pass | packages/wa 325 tests, server wa-canary 8, pack-contract; CI green on 3 OS, changed-lines coverage 92.2 % | f76e8cc | 2026-12-01 |
| E2E | pass | npm run e2e --trace off in the cloud container: 196 passed, 32 skipped (3.6 min) | f76e8cc | 2026-12-01 |
| Dev Build | pass | real WhatsApp, no number linked: seeded refused version -> 405 -> recovered in 2 s -> QR; wa canary ok after 2 min (docs/dev-build-checks.md) | f76e8cc | 2026-12-01 |
| Screen review | skip | no screen changed | f76e8cc | 2026-12-01 |

## Log

- 2026-12-01 Unit tests: pass — packages/wa 325 tests, server wa-canary 8, pack-contract; CI green on 3 OS, changed-lines coverage 92.2 % (f76e8cc)
- 2026-12-01 E2E: pass — npm run e2e --trace off in the cloud container: 196 passed, 32 skipped (3.6 min) (f76e8cc)
- 2026-12-01 Dev Build: pass — real WhatsApp, no number linked: seeded refused version -> 405 -> recovered in 2 s -> QR; wa canary ok after 2 min (docs/dev-build-checks.md) (f76e8cc)
- 2026-12-01 Screen review: skip — no screen changed (f76e8cc)
- 2026-12-01 Dev: done — 405 recovery fixes, saved version, canary (wa + server) (f76e8cc)
- 2026-12-01 Design: skip — no UI; ported from EzyChat Cloud (f76e8cc)
