# Workbook: File handles and group write switch

Branch: `feat/ai-file-handles` · Every agent updates its stage with
`node scripts/build-summary.mjs record <stage> <status> "<detail>"` and commits it with the work.

| Stage | Status | Detail | Commit | Updated |
| --- | --- | --- | --- | --- |
| Design | done | Design-only (mock-index order 54, like agent-name-link-to-setup): one switch row, Allow in group chats with an info tip, under a change tool that is on, on the existing partner Settings card; no new screen or flow. Design-system patterns Switch and InfoTip; screenshots docs/screenshots/connectors/partner-kedai-settings-*. | 1f6e8c1 | 2026-12-02 |
| Dev | todo |  |  |  |
| Unit tests | pass | web connectors suite 183 passed; server group guards, file handles, turn files tests | 1f6e8c1 | 2026-12-02 |
| E2E | pass | npm run e2e: 196 passed, 32 skipped on d4c6b15 (handle listing on extension tools) | d4c6b15 | 2026-12-03 |
| Dev Build | done | Mock-model Dev Build (5 rows) and real-model AI eval 100/100 vs main 83/100 in docs/dev-build-checks.md | 949c431 | 2026-12-02 |
| Screen review | pass | Partner connector Settings card (the only screen #439 changes): Allow in group chats off, on and its hint; desktop 1280 + mobile 360, light + dark; screenshots in docs/screenshots/connectors/group-switch/. No overflow or page errors; the switch shows only for a data-changing tool that is on; plain wording with an InfoTip; no findings, no code change. | d04537f8 | 2026-12-03 |

## Log

- 2026-12-02 Design: done — Design-only (mock-index order 54, like agent-name-link-to-setup): one switch row, Allow in group chats with an info tip, under a change tool that is on, on the existing partner Settings card; no new screen or flow. Design-system patterns Switch and InfoTip; screenshots docs/screenshots/connectors/partner-kedai-settings-*. (1f6e8c1)
- 2026-12-02 Screen review: done — partner-kedai-settings re-shot (node e2e/partner-screens.mjs, mock model, fake WhatsApp) at 1280 and 360 px, light: switch row visible under Create quotation, label wraps to two lines at 360 px, no overflow or page errors. Review fix: the label row is 44 px on touch (pointer-coarse:min-h-11). Dark: same tokens, shot by the script, not re-read by hand. Owner has not seen the shots yet. (1f6e8c1)
- 2026-12-02 Unit tests: pass — web connectors suite 183 passed; server group guards, file handles, turn files tests (1f6e8c1)
- 2026-12-02 Dev Build: done — e2e/devbuild-partner-check.mjs on a fresh mock-model Dev Build with the partner test server: 0 FAIL; e2e/partner-screens.mjs ran to the settings shots (1f6e8c1)
- 2026-12-02 E2E: pass — npm run e2e (Playwright, fake WhatsApp, mock AI): 196 passed, 32 skipped, 0 failed (949c431)
- 2026-12-02 Dev Build: done — Mock-model Dev Build (5 rows) and real-model AI eval 100/100 vs main 83/100 in docs/dev-build-checks.md (949c431)
- 2026-12-02 Screen review: done — Partner Settings card, Allow in group chats switch: off at start, save, reload; 1280 and 360 px with touch (44 px label row), no overflow or page errors; light only (949c431)
- 2026-12-03 E2E: pass — npm run e2e: 196 passed, 32 skipped on d4c6b15 (handle listing on extension tools) (d4c6b15)
- 2026-12-03 Screen review: pass — Partner connector Settings card (the only screen #439 changes): Allow in group chats off, on and its hint; desktop 1280 + mobile 360, light + dark; screenshots in docs/screenshots/connectors/group-switch/. No overflow or page errors; the switch shows only for a data-changing tool that is on; plain wording with an InfoTip; no findings, no code change. (d04537f8)
