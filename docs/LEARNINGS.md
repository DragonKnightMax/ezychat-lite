# Learnings

Rules learned from building and running EzyChat Lite, so agents (and humans) don't repeat mistakes.
This file is a compact summary; the dated incident history lives in git (`git log -p docs/LEARNINGS.md`).

**Adding a lesson:** add one short rule bullet to the matching section (`rule — why`), or sharpen an
existing bullet instead of adding a near-duplicate. A Stop hook (`.claude/hooks/learnings-gate.mjs`)
blocks a code-changing session until this file changes. Promote anything that changes _how_ agents work
into AGENTS.md.

## Working method

- The owner's test environment `start.ps1` serves the main folder's branch only. To hand over a branch that lives in
  a worktree, run the same server command from the worktree (`--data D:\dev\test-env\lite\data --port 7491 --fake-wa
--mode dev`, plus `--max-agents 2` for a multi-agent path) after checking the branch adds no migration to that kept
  data. Point the owner to `claude-test-login.txt` for the login; never repeat it in chat. `npm run e2e` in that
  worktree rebuilds the `apps/web/dist` the owner's build serves: with changed web code that blanks the owner's page,
  so restart the owner's build after the e2e round (unchanged web code gives the same files), and open the page once
  yourself before you tell the owner to test.

- A change that touches many places (8+ files or 400+ lines, docs and lockfiles excluded; the `review-nudge` hook
  says so) gets `/code-review` before its PR, its findings fixed or reported in the PR; merging still waits for the
  owner's explicit request.
- Do not edit, rename or check out files while a full `npm test` / `test:coverage` run is in progress: tests that
  migrate a data dir mid-run see two schema versions ("duplicate column") and the result proves nothing. Run it again
  on the final tree before reporting it.
- Before you call a PR a break of an owner rule, read that rule in `origin/main`'s `AGENTS.md`: memory notes and older
  checkouts lag rule changes ("No tracking in Lite" became "Anonymous usage stats only" with #285).
- A new connector modelled on an existing one fails SonarCloud's 3 % new-code duplication gate (tests count too) when
  its tool wrapper, account-card texts, picker waiting card or route-test setup are copied: put each in one shared helper
  (`connectors/tool-run.ts`, `googleAccountTexts`, `PickerWaiting`, `connectorTestApp`) and move the older connector onto
  it in the same PR. Read the duplicated blocks with `api/duplications/show?key=<project>:<path>&pullRequest=<n>`.
  A same-shaped test added to each connector's test file (8 lines ×2) also fails it: write it once as a loop over
  the connectors. Find the files with `api/measures/component_tree?metricKeys=new_duplicated_lines&strategy=leaves`.
- A time-based cache of counted data (`cachedReport`) also keys on whether the database changed (SQLite
  `total_changes()` + `PRAGMA data_version`, both free): a TTL alone serves a count from before the newest write, which
  users see as missing data and the full e2e as an order-dependent flake (L-23).
- WhatsApp's message `timestamp` is a few seconds older than our own `created_at` for the same live message: never
  compare one with the other as if they were the same clock without a small grace (`LINK_GRACE_MS` in Reports, L-24).
- `.partial()` keeps a zod `.default()`: a PATCH schema built from a response schema with a defaulted field fills that
  field on every patch. Re-declare such fields `.optional()` in the patch body (e.g. `SettingsPatchBody.usageStats`).
- A scanning regex over customer text must be linear on WhatsApp's longest message (65,536 characters): an unbounded
  run that can start at any letter (`[\w.]+@`) or a `[…]+$` trim is quadratic, so cap the run (a mailbox name is ≤ 64)
  or trim with a loop, and pin it with a timing test on the longest message (L-27: 2 s → 13 ms). To time it in a Dev
  Build, pick a Live translate target the text is not guessed to be in (else it is `same_language` and the scan never
  runs) and use `e2e/devbuild-translate-check.mjs` against the mock-model `agents-devbuild.ts`.
- Before timing a flagged regex, trace what really reaches it: a cap on the way in (Safety cuts text to 4,000
  characters) makes a 2 s bench harmless, while a loader with no cap (`customerTexts`: up to 200 whole messages) makes a
  harmless-looking trim the real stall (L-29).
- A lazy group followed by an optional tail anchored at the line end (`(.+?)[ \t]*#*[ \t]*$`) is cubic, not quadratic:
  2,000 characters take seconds. Model output is customer-steerable input too (AI replies pass through
  `toWhatsAppText`). Replace such a pattern with a scan and pin it with a seeded fuzz against the old pattern on short
  strings plus a timing test (L-30). The mock-model Dev Build (`agents-devbuild.ts`) replaces the provider's whole
  `generate`, so `ai/agent/turn.ts` post-processing (`AiDecision.parse`, `toWhatsAppText`) never runs there: pin it in
  `turn.test.ts` with `MockLanguageModelV4` instead.
- A core-tier fix with no Dev Build row tops out at 65 (`risk:human`), and `merge-gate.mjs` accepts only `MERGE OK` or
  the owner's word, so a clean independent review does not let a tech-debt run merge it. Before picking such an item,
  check that a Dev Build check can reach the changed path; otherwise expect it to wait for the owner (L-30).
- A redaction pattern must not be made linear with a lookbehind start anchor (`(?<![\w.+-])…@`) or a length cap: both leave
  an address unredacted (one glued to the previous match, or the start of an over-long run). Use `address-scan.ts`
  (scan from each `@`, same matches as the plain pattern; L-28).
- SonarCloud flags a scanning regex with two adjacent overlapping quantifiers as super-linear (S8786), e.g.
  `matchAll(/(name)\s*\(/g)` or `[\d,\s]*\s*`: match the token alone and check what follows with `slice`/`startsWith`,
  and trim before a plain-value regex instead of allowing spaces twice. A copy of an existing pattern counts as new code
  and is flagged again: export a helper from the file that has it, without editing that line. `.sort()` without a
  compare function (S2871) is Critical and fails the reliability gate on its own. The Sonar project key is
  `ossmalaysia_wa-team-inbox` (the PR check's link shows it).
- SonarCloud fails the security rating on a literal bidi control character in source (S6389: write `\u202e`, not the
  character; an editor or the agent's file-writing tool may turn the escape into the character, so scan new test
  files for U+200E/F, U+202A–202E, U+2066–2069, U+FEFF before pushing) and on a JSON key containing "password" (S2068,
  even a translation key, or a demo user's `password:` literal in an `e2e/*.mjs` script). Name such keys after what they
  mean (`unlockCodeInMessage`); a capture script creates extra users with `randomBytes` secrets or `DEMO_ADMIN`.
- A passed SonarCloud gate can still carry new issues: read them from the public API
  (`sonarcloud.io/api/issues/search?componentKeys=ossmalaysia_wa-team-inbox&pullRequest=<n>&issueStatuses=OPEN,CONFIRMED`)
  and fix them in the same PR. One more branch in a long event handler (e.g. the adapter's `onConnectionUpdate`) passes
  the 15-point complexity limit (S3776, Critical): put the new branch's work in its own method.
- In a Playwright Test spec, `browser.newContext()` inherits the project's `storageState`: a second person's context
  starts signed in as the saved admin, so `/login` redirects and the sign-in waits until the test times out. Pass
  `storageState: { cookies: [], origins: [] }` for a fresh sign-in.
- A user created or reset over the API answers 403 `Password change required` on every call until
  `POST /api/auth/change-password`: a role check (agent refused a locked file) then "passes" for the wrong reason.
  Assert the error code (`safety_locked`, …) and a positive control (a clean file the agent may download), never the status alone.
- Never name a module constant after a global (`URL`, `Map`, `Set`, `Buffer`): `const URL = /…/` made every
  `new URL()` in that file throw, the `try` swallowed it, and link checks silently answered "safe". A rule that
  fails closed to "nothing found" needs a test with a positive case.
- A scoring rubric gives "not needed" items their full points only where the item guards a risk the change
  cannot have (no screen → no screen review); a bonus that only one tier can earn (the real-part test for
  critical) scores 0 elsewhere, or every small change jumps to 100. Pin the worked examples in tests.
- A UI rubric scored by Jev from a reviewer's evidence keeps any dimension with one medium problem near 3,
  whatever level the reviewer suggests, and each fresh reviewer finds new medium problems, so a Jev average gate
  stalls near 3.6. Fix every medium problem each round, but gate on the review itself (no high problem, every
  reviewer level ≥ 4) with a cap of a few rounds; leftover problems go to the feature's design.md follow-ups.
- Ask for a mock confirmation with the key screenshots in front of the owner (send the image files, one per
  screen and state), not only a folder path: the owner confirms what they saw, and record the confirmation
  in `design.md` only after that reply.

- Hand-written request signing (SigV4 and the like) is tested against the vendor's published test vectors, not only
  against our own fake: a fake built from the same code agrees with any bug. Keep the signer's optional headers
  switchable so the official vectors can run unchanged.
- `npx prettier --write packages/server/test/*.test.ts` rewrites unrelated files that were not formatted on `main`:
  run Prettier on the files you changed by name, then check `git status` for files you did not mean to touch.
- Research a vendor API from the vendor's own docs source when its site refuses automated readers (403): eStream's
  `github.com/eStreamSoftware/docs-sqlacc` (Docusaurus source + screenshots) gave the SQL Account API host, SigV4
  region/service and paging that `sql.com.my` and the wiki would not serve. Mark third-party API references as
  unconfirmed in the design and leave what no official source shows as owner questions, never as guessed endpoints.
  Ask the owner early for the vendor's own API collection (a Postman export from inside the product): it settled
  the host, the balance fields and where phones live, which no public page did. Check whether list answers carry
  detail rows; when they do not (SQL Account lists master fields only), a lookup index needs paced per-record reads.
- Repo scripts read GitHub through `gh api` REST only (cloud sessions answer every GraphQL call, `gh repo view` and
  `gh pr view` included, with 403; review threads come from `pulls/<n>/ccr/review_threads`). There `gh auth status`
  reports the token invalid while `gh api` works: test with a real `gh api` call, not `auth status`.
- In a cloud container `npm run e2e` finds no browser when the repo's Playwright wants a newer Chromium revision than
  `/opt/pw-browsers` holds (the config then falls back to a Chrome that is not there): link the wanted folders to the
  installed ones (`chromium-<wanted>` and `chromium_headless_shell-<wanted>`), never `playwright install`. A WhatsApp
  change can get a real check there without a phone: a Dev Build without `--fake-wa` on temp data reaches registration
  and a QR, so a seeded old `wa_web_version` shows the 405 recovery and the canary. Run the release review a few
  seconds after a push: at once, it can still score the old head.
- McAfee's allowlisting form refuses a cloud container (403 "Access Denied" from its edge before the form loads): the
  submit runs on the owner's PC, and a cloud session reports the files as "Not submitted", never works around it.
  A cloud session also cannot merge here (the GitHub connection answers 403 or 404): ask the owner to click merge.
- A version bump inside a feature PR changes `package.json`, which resets the release review's recorded e2e, Dev
  Build and real-part evidence: run those checks after the bump, or bump in a separate release PR.

- A bug report with a screenshot of the live app shows real customers: rebuild the case with demo names,
  companies and numbers in tests, docs and commits; grep the branch for the real values before pushing.

- A UI/UX finding comes from the screen, never from the API: Try it returned `business_rule` over HTTP,
  but the page already showed "matches your hand-off rules", so a reported "raw codes" problem was wrong.
  Look at (or read) the rendered page before putting a screen problem in a review.
- An edition feature built in the core still runs in Lite: report "no visible change" apart from "same
  code path", and for a new core migration check before merge that the previous release still opens the
  migrated data dir (downgrade), or say it is untested.
- Dev Build check scripts (`e2e/devbuild-*.mjs`) assume a fresh data dir: run each once per new temp
  folder; a second run on the same data reports false FAILs (duplicate rows, existing chats).
- When the owner confirms a mock but leaves its open questions unanswered, do not block: write the default
  for each in `design.md` as "my call", build to it, and keep each easy to change; list them in the report.
- Console output meant for the owner (and pasted into chat) fits ~80 columns: wider tables wrap and
  become unreadable; put long names on their own lines and keep one short line per item. Lead with
  the decision (ready / needs you) but never hide the evidence: show every checkpoint, even when green.
- Before the owner hand-tests on `D:\dev\test-env\lite`, check that it runs (port 7491, started after the
  branch build) and read the feature's state in its data: that data is an updated install, so a feature
  that starts off after an update is hidden there until an admin turns it on. Its admin is `jazz`; the
  password is only the owner's (`claude-test-login.txt` beside it; never paste it in chat). `--reset-admin` opens
  `app.db` without the data lock, so it works while the server runs. The web has no button for a customer message:
  give the owner a DevTools console `fetch('/api/dev/fake-incoming', …)` line (signed in, same origin) for each test.
  `start.ps1` builds whatever the primary checkout has checked out, often another session's branch: for a
  given commit, detach a spare clean worktree at it (`npm ci` when the lockfile moved) and start a copy of
  the script pointed there. When the branch adds a migration, copy `data/` to a backup folder first: the
  permanent data then has a schema that `main` does not know.
- A project skill (`.claude/skills/<name>/`) is a slash command only in checkouts that contain it:
  on a feature branch it is not live in the owner's main checkout until merged — say so.
- Progress the owner asks about comes from committed records (the feature workbook, the Dev Build
  log), never from an agent's memory of the session: record each stage when it finishes, mark
  stages that do not apply as `skip` with the reason (MCP-only: no design, screen review or UI e2e),
  and show `build-summary.mjs <PR>` in every "done / ready to merge" report, not prose. Stage keys are
  `design|dev|unit|e2e|devbuild|screen`. A plan ledger under `.superpowers/` is git-ignored and deleted
  at the end: copy its rulings and deferred findings into the workbook first. `build-summary.mjs record` rewrites
  the workbook and keeps only the text above the stage table and the `## Log` part: design notes kept in a
  workbook go between the branch line and the table, or the next record deletes them. Commit a workbook edit
  before any `git checkout -- <file>` that undoes a trial run, or the edit is lost with it.
- A web rebuild under a running Dev Build leaves a blank page ("Failed to load module script … MIME type
  text/html": the old page asks for script files the build removed): restart the Dev Build after every
  `npm run build -w @ezychat/web`, and run its check again on the new data.
- Run the Dev Build check yourself, unasked, before calling a feature working: green unit/e2e tests
  with a test client missed whether a real client works end to end (MCP access was nearly reported
  done without Claude Code ever connecting). Check scripts confirm the effect (audit row, empty
  list, a 401), never "nothing left to click": a list counted before it loads reads as success.
  Time-based features (peaks, waits, trends) need Dev Build data spread over days with a planted
  pattern; the demo data is seeded within minutes, so it cannot show the feature working.
- A new test must be seen failing for the right reason: timing thresholds pass on a fast machine
  (test the observable fallback instead), and vitest does not type-check, so a not-yet-exported
  constant yields `undefined`/`NaN` and a vacuous pass — assert the inputs are what you meant.
  Run the package's `tsc --noEmit` after every test edit too, before pushing: green tests can still fail CI's typecheck.
- Before designing a change, grep `AGENTS.md` for the subsystem's terms (e.g. "profile", "prompt"):
  recent features leave placement rules in the architecture paragraphs, not only in Working rules.
- Before production UI work, commit a complete interactive HTML mock in `docs/features/<feature>/mock/`
  and a screen/state checklist plus owner confirmation in `design.md`; include Settings and entry
  points, not only the final screen. Verify 1280/360 px with worst-case demo data and use the confirmed
  mock as the implementation reference. Inspect related existing features and record their source
  screens/components and reused behaviours in `design.md`; copy actual labels from `i18n/locales/en`
  so the mock stays grounded in the app. Images and ignored scratch files alone are not a durable reference.
- Feature mocks evolve cumulatively: clone the latest owner-confirmed interactive app mock from
  `docs/features/mock-index.json`, preserve existing flows, record the source revision, and advance
  the baseline only after the owner confirms the complete enhancement; an unconfirmed demo is not
  a baseline for the next feature. Fetch and re-read `latestConfirmed` and the folder list on
  `origin/main` before committing a mock: a PR that merged meanwhile can move the baseline and the
  retention target. Rebase by patching your file deltas onto a fresh copy of the new baseline.
- A `latestConfirmed.gitRevision` from a squash-merged PR is often not in `main`'s history (`git show` says "bad
  object"): clone the folder from `main`, record the folder's last commit there (`git log -1 -- <folder>`) as the
  baseline revision, and say in `design.md` why it differs. In a cloud container the repo's `@playwright/test` may want a
  browser that is not installed: run mock shot scripts with `PW_CHROMIUM=/opt/pw-browsers/chromium-*/chrome-linux*/chrome`.
- A route that raises `bodyLimit` above the app's 1 MB checks the session in `onRequest`, never `preHandler`: Fastify
  reads and parses the body before `preHandler`, so anyone without a session could send large bodies. Prove it with a
  non-JSON large body that answers 401, not 400.
- A git worktree must not symlink the whole `node_modules` of the main checkout: `node_modules/@ezychat/*` are relative
  links, so they resolve to the **main checkout's** packages and tests silently run against old shared/server code.
  Make a real `node_modules` folder, link each third-party entry, and link `@ezychat/*` to the worktree's own packages.
  Rebase onto `origin/main` before you write a confirmation's `gitRevision`: a rebase rewrites the
  hash of the mock commit, and the recorded revision must exist on the pushed branch. A branch stacked on
  an open PR rewrites it again when the base merges: update the revision after that last rebase.
  A `gitRevision` in the index is often a branch commit that the squash merge left out of `main`'s history:
  `git fetch origin <sha>` before `git archive <sha> docs/features/<feature>/mock`.
- Two confirmed mocks built in parallel from one baseline merge by patch, not by hand: `diff -ruN` the shared baseline
  against the sibling mock, rewrite the headers to relative paths, `patch -p1` onto your clone, then merge the
  rejected catalog JSON key by key (add missing keys only) and fix the few `.rej` code hunks by hand.
- A mock for a new role or permission the server does not know yet: create real users with an existing role and mark
  them through a `/api/mock/<feature>` stand-in route; every mock-only access filter (e.g. `mock/inboxes` `canOpen`)
  must be bypassed for the new role, or its screens come up empty for a reason the design does not have.
- When the owner cuts a mock's scope, restore each touched file from the baseline mock folder (`cp` from the source
  feature, drop the added files and catalog keys) and rebuild the smaller change, instead of editing the old feature out:
  leftovers (routes, keys, guards) survive a patch-out and drift from the design.
- Mock dialogs fade in: wait about 400 ms after a dialog or sheet appears before its screenshot, or the capture shows
  a faint, half-transparent card that reads like a z-index bug.
- Screenshot of a state the page adds below the first screen: the app scrolls inside its own container, so
  `fullPage` captures only the viewport. Scroll the element into view (`scrollIntoViewIfNeeded`) and open the image
  before handing it over: all six first shots of a new notice showed the page without it.
- Copy is for a business owner (owner rule, design-system "Writing"): few plain words, the reason and the next action;
  technical terms (AI connection, Business API, auto-block, where files are kept) go behind an `InfoTip`.
- Format only the mock files you changed (`npx prettier --write <paths>`), never a mock's whole `src/`: the
  cloned baseline is frozen by hash (`snapshot.mjs --check`) and Prettier rewrites inherited shadcn files. If it
  happens, restore every file outside your delta list with `git checkout -- <file>` and run the check again.
- Mock seeds that show AI replies: the seeded AI member is off, so the AI service cancels its queued replies
  ("AI reply cancelled"); set the chat's `assigned_to` in the database (an assignment event triggers the same
  cancel) and mark the seeded replies sent. In the cloud container run shot scripts with
  `PW_CHROMIUM` set to the browser binary (`/opt/pw-browsers/chromium-<rev>/chrome-linux64/chrome`; the
  `/opt/pw-browsers/chromium` folder alone fails to launch; no Edge there).
- Mock seeds that place a message at a clock time ("yesterday 8:30") must compute it in the business zone
  (`ai_timezone`, UTC+8), not with `setHours`: the cloud container runs in UTC, so a local-time seed shows 16:30 in
  the Asia/Kuala_Lumpur screenshots. Browser-side seeds may use local time (the shot context sets `timezoneId`).
- Merging two confirmed sibling mocks (same baseline): `git merge-file <ours> <base> <theirs>` per changed file;
  catalog JSON conflicts are usually both sides appending keys at one spot, so keep both and re-check `JSON.parse`.
- Mock shot scripts: wait for a locator, never `waitForLoadState('networkidle')` (the Socket.IO connection keeps
  the page busy, so every step burns the 30 s timeout). The setup wizard's step lives in React state: creating the
  first admin through `/api/setup/admin` drops the page straight into the inbox, so walk the account step in the UI
  once per fresh server and vary viewport and colour scheme on that one page.
- On the owner's PC the nvm default can be Node 20 (vitest then dies with exit 3221225477). Put a 22+ install first
  in `PATH` for that one command (`$env:PATH = "D:\nvm\v24.13.0;" + $env:PATH`); never `nvm use`, which switches
  Node for every session and the live apps.
- Run tests on the Node version CI uses (`setup-node` 22 = the newest 22.x; 22.23.4 on 2026-10-30). On Node 22.22.0
  a worker's `execArgv: ['--import', 'tsx']` does not apply tsx's hooks, so the document parser worker
  (`ai/knowledge-worker.ts`) answers "Cannot read this document": 4 server tests and the `ai-member.spec` file upload
  fail while CI is green. Check `node -v` before calling such a failure the branch's or the machine's. `npm run e2e`
  in the cloud container also needs the Playwright build it expects: link `/opt/pw-browsers/chromium-<wanted>` (and
  `chromium_headless_shell-<wanted>`) to the installed one. To stop a mock runner, find its PID in
  `/proc/*/cmdline`; `pkill -f <its path>` also matches the shell running the command and kills it. So does a `/proc` loop whose
  pattern appears literally in the same command (a heredoc that writes the restart script counts): split the pattern
  (`PAT="mobile-redes""ign/mock/run"`) and run the restart script in its own call.
- Bootstrap replicas from actual frontend source and check frozen hashes; allowlist enhancement
  deltas so redesigned existing screens cannot silently become the next reference. Normalize text
  hashes to LF so Git checkout line endings do not look like UI drift.
- Keep only the five newest feature mock folders in the working tree; prune older clean, committed
  folders in the next feature change and retain exact revision/path references so confirmed
  baselines can be recovered from git history without inventing approval.
- Debug from evidence: read the server log (whole files, merged across rotations and sorted by time) and
  the DB before proposing a cause; if the failure isn't logged, add structured logging first, reproduce,
  then read it. Browser errors reach the log through `/api/client-errors` and route `ErrorBoundary`s.
- When a screen breaks only in the app window, suspect the PWA service-worker cache first (F12,
  Ctrl+Shift+R). The same applies to a mock the owner opens on a reused `localhost` port: an older app's
  `sw.js` keeps serving its build (`/assets/index-*.js` instead of Vite's modules), so the new feature is
  missing. Check `navigator.serviceWorker.controller` in their browser before doubting the mock.
- Before building UI for existing data, check the live data for why the current UI is empty; prefer making
  the data appear over adding UI.
- Re-fetch `main` and re-verify paths and conventions right before planning or executing a plan; plans in
  this repo go stale within hours. A cloud checkout's `origin/main` ref can be days behind its own detached
  HEAD: `git fetch origin main` before `git checkout -b … origin/main`, or the branch starts on an old release.
- Reshape existing data once at startup, before any service runs; runtime code only routes and resolves.
- Evals and tests must assert the business outcome (chat handed to the team, order not lost), not only the
  agent's words.
- When fixing await-in-loop findings, preserve dependent scenario order with explicit awaited calls
  and keep polling deadline-bounded; parallel execution can invalidate assignment checks.
- Mocks cannot prove provider-side behaviour (prompt caching, headers): confirm with one live call on a
  Dev Build (never customer data), then pin the stable value in a unit test.
- A feature that reacts to inbound media must ship with a way to simulate that media on `--fake-wa`
  (`/api/dev/fake-incoming` `media`), or the owner cannot test it end to end on a Dev Build.
- Record protocol facts from the package that really implements them, with the source file; never copy
  tokens from local caches.
- A fake of an outside service must model the effects of our own writes (Google free/busy counts the events
  we add): a fake that ignored them hid a retry bug the unit tests passed; the Dev Build check found it.
- A fake of a list or search API must page like the real one (`per_page`, `sort`, mixed item kinds): a fake that
  returned everything hid "filter after one page" bugs (GitHub's issue list hid issues behind 30 pull requests).
  Filter in the request (search qualifiers), never in a page after it.
- A new button in the chat list header must fit the 360 px list beside Ask Ezy, Admin and the account menu: make it
  icon-only with `aria-label` + `title`, and measure the header children's right edges in the screen script (a mock
  made before a later header button looks fine and still overflows in the app).
- A Dev Build screen script that starts several chats runs into the product's own per-person limits (New chat: 5 an
  hour): spread the runs over several seeded users instead of loosening the limit.
- Two feature branches that clone the same mock baseline both prune the oldest folder and collide on merge: keep
  both feature folders, renumber the later one, archive the next oldest, and note in `latestConfirmed` which
  parallel feature's screens the next clone must add.
- Bringing a parallel confirmed mock into a new clone: per differing file run `git merge-file <latest> <shared
baseline> <parallel>` (the shared baseline folder is still in the tree), merge catalogs by key, then
  `snapshot.mjs --check`. A confirmed baseline may already fail its own `--check`: record that drift as inherited
  (copied unchanged) instead of re-hashing it away. When the shared baseline folder is already pruned, read it from
  its recorded revision (`git fetch --depth=1 origin <sha>` in a shallow cloud clone, then `git show <sha>:<path>`).
- Before pruning a feature folder for retention, `git grep` for imports of it outside `docs/features` and run the
  `scripts/*.test.mjs` suite: `template-store/publisher/` is live tooling (`scripts/template-store.test.mjs` imports
  it), so prune the next oldest mock instead.
- Mock state keyed by a message id the team sends (marks, labels) must follow the id change: a queued send is stored
  as `local-<clientId>` and renamed to WhatsApp's id when sent (`message:status` with `newId`), so key it by
  `clientId` until then, or the mark vanishes from the sent bubble.
- Shot scripts that create server-side records (chats, audit rows) need a fresh runner per run, or the second run
  meets its own earlier data (a "new" number is already a chat). Restart the runner before each full run. Within one run, a step that "creates" a value must use one no seed has (a seeded
  tag turned "Add “Wholesale”" into a plain pick), and steps reset persisted list filters (session storage) before the next.
- A "real" Dev Build check of a signed remote list (connectors, templates) with `--fake-wa`: the server downloads
  nothing unless the `*_LIST_URL` env is set, so set it to the production URL (assert it equals the built-in constant)
  and no test key. Compare the published `minAppVersion` with the branch version first: entries for the next release
  are hidden on the current one, so check both (the build as is, and `WATI_VERSION=<release>`).

- Retention counts every feature folder in `docs/features/` (except the README, index and live tooling), also one
  that has no entry in `mock-index.json` (ask-ezy-setup had none): date it with `git log --diff-filter=A`, and before
  pruning point AGENTS.md and code links at its lasting doc or a `git show <rev>:<path>` reference.
- Phone shot scripts (`isMobile`, `hasTouch`) press the composer's Send button: Enter adds a new line on touch, so a
  step that waits for what Enter opens times out only in the 360 px pass.
- Touch gestures (swipe rows, press and hold) read the drag offset from a ref on pointer up, never from state: events
  that arrive in one task (fast swipes, scripted pointer events) reach the handler before React renders the last move,
  so a state read sees 0 and the swipe does nothing. Reset the offset on every pointer down and up.
- Before designing storage for "X on a new kind of record" (tags on groups), read the table's key and the read
  model: `customer_tags` is keyed by `chat_jid` with no type check, so groups needed no table or migration, only
  `rowToChat` stopped hiding them. A mock stand-in that writes the real table then proves filter, search and
  suggestions without new server code.
- Check `docs/design-system.md` token values against `apps/web/src/index.css` before quoting them in a mock or a
  review: the file named 16 px `--radius-lg` while the CSS maps `--radius-lg` to 10 px; a reference page that reads
  the tokens from the loaded stylesheets (mock `/design-system`) keeps the two honest.
- A phone-only redesign renders the phone parts through one `usePhone()` (`max-width: 767px`, the inbox's `md` split)
  and keeps the desktop render path byte-for-byte; the mock's shot script asserts the phone header is absent at 1280 px.

- A new server-side refusal (a size limit, a window) needs a way through in every UI path that can hit it, not only
  in the new dialog: the forward dialog offered "send as file", but the composer's 70 MB video on a linked phone just
  failed until a Dev Build check with a real-sized file found it. Test limits with files at the real size.
- Hunting an e2e flake with `--repeat-each` shares one signed-in user and one server: a per-user rate limit (reactions: 30 a minute) turns the repeats into 429s that look like the flake. Read the failing trace's `.network` for 4xx before blaming timing; cap repeats so the user's requests stay under the limit.
- After typing into a filter backed by `useDeferredValue`, an e2e spec waits for the filtered result (`toHaveCount`)
  before clicking a match: the list renders the unfiltered rows first, and under full-suite load the click resolves
  them (group-info's hidden-number member hit a strict-mode violation on 6 rows). When a spec fails only in the full
  run, work out which rows the wrong locator saw before blaming the branch's diff.
- A screen change ships with at least one e2e spec that clicks it, not only component tests: the "?" tips
  (#227) and the "Closing chats" switch (#230) reached `main` with unit tests only, so a regression run found
  no browser test for them. A switch on a shared Lite agent runs in the desktop project only and restores the
  value it found in `finally`.
- A Playwright element screenshot of a card taller than the window comes out blank below the fold in the app and its
  mocks (the page scrolls inside its own container, not the document): grow the viewport height for the shot, then
  restore it (`ai-models-shots.mjs`).
- Before pruning a feature folder for retention, `grep -rn "features/<name>"` across code, tests and AGENTS.md: if code
  cites its design, move `design.md` to a lasting `docs/<name>.md` (with a decision log) and repoint the comments; leave
  numbered SQL migrations untouched.
- Before designing a model or provider choice, list every AI call and what it really sends per connection: ChatGPT
  `draft` calls hard-code `low` reasoning even on the main model, so "same as today" defaults must say so.

## Multi-agent process

- A message from another session can arrive long after it was sent: before acting on it, read the PR's current
  state (merged, head, conflicts) and do only what is still open.
- A change to an owner rule (e.g. "No tracking in Lite") needs the owner's own words in the session doing it: child
  cloud sessions refuse approvals relayed by another session. When the owner approves in the main session, do the
  work there (or in a fork of it), not in a child.
- A small core-tier fix with full coverage scores only 55 (`NOT READY`): plan the Dev Build row (+10) and the
  workbook E2E stage (+10) before pushing, so `MERGE OK` needs no second wait on CI.
- `build-summary.mjs record` takes the short stage keys (`design dev unit e2e devbuild screen`), and release-review
  counts a stage only when the code diff at its `--sha` equals the head's: re-record with `--sha <head>` after a
  docs-only commit, or the stages show as `✗ missing`. The same holds for the commit cited in a
  `docs/dev-build-checks.md` row: cite the commit that already contains a new check script, not the one before it;
  a row with no commit in backticks never counts. Record screen and devbuild only on a commit after the last UI fix.
- Never rebase, stash or switch branches in a checkout where subagents are still writing files: commit each finished
  agent's files first, and rebase onto a newly merged base only after the last agent has handed back.
- AGENTS.md is the single source of truth (CLAUDE.md imports it); edit rules there.
- Child cloud sessions refuse a merge or CI-gate change that another session relays to them, even when it quotes
  the owner. Brief children to stop at a green PR and report to `@parent`; the main session, which holds the
  owner's own words, merges (or pushes the gate change) and then archives the child.
- Before merging a PR, wait for every check on its current head, SonarCloud included: CI jobs finish before
  SonarCloud reports, and a merge on green jobs alone shipped a quality-gate failure that needed a follow-up PR. Re-read
  the head SHA right before the merge (pass it as `expectedHeadSha`), because a child session may still be pushing.
- Cloud sessions cannot push git tags (the git proxy answers 403 on tag refs) or run `gh release edit`. Release
  from the cloud with **Release (approved)** (`release-approve.yml`, `docs/release.md` §4): after the release PR
  merges and the owner says "release", dispatch it with `version` and `confirm`; it tags, builds and holds a complete
  draft. **Promote release** (`promote-release.yml`, §3) publishes it once McAfee clears every installer.
- To hold installed Lite apps on a version, keep the newer release a **draft**: the updater reads the whole release
  list (never `releases/latest`) and a 0.x install takes published pre-releases, so `make_latest=false` or a
  pre-release holds nothing. Check what the real client reads before choosing a GitHub release flag.
- Test a workflow's `run:` steps with a fake `gh` on PATH that serves fixtures, each step in its own `bash -e`; copy
  the scripts, never symlink them (a symlinked `argv[1]` fails `import.meta.url` main checks, so the CLI silently
  does nothing and every check "passes").
- A tag (or any push) made with `GITHUB_TOKEN` starts no `on: push` workflow; only `workflow_dispatch` and
  `repository_dispatch` are allowed from it. A workflow that tags must start the tag's workflows itself
  (`gh workflow run <file> --ref v<version> -f ref=v<version>`, `actions: write`). Workflow inputs reach shells only
  through `env:` after a strict format check (`^[0-9]+\.[0-9]+\.[0-9]+$`), never as `${{ inputs.* }}` in `run:`.
- A job's `environment:` that does not exist yet is created **unprotected** on its first run: never present an
  environment as an approval gate unless its required reviewers are set; put the real gate in the workflow (dispatch
  on `main`, a `confirm` input, strict checks). Agents start `release-approve.yml` only when the owner says "release".
- `/security-review` in a fresh cloud clone fails on `origin/HEAD...`: run `git remote set-head origin main` first.
- Any edit to a workflow makes SonarCloud re-flag its old workflow-level write permissions (S8233, Security C fails
  the gate): when touching a workflow, set `permissions: {}` at the top and give each job only what it needs.
- An edition's AI-agent limit defaults to its `maxInboxes` (`ai/service.ts`: `config.maxAgents ?? maxInboxes`), so
  Enterprise (10 numbers) has had 10 agents since core 0.1.73 without passing `maxAgents`. Before saying an edition
  lacks a feature, read the core default as well as the options the edition passes.
- Order the end checks: independent (security) review first, its fixes, then e2e + workbook record. A fix
  commit after the e2e round changes the PR's own code, so the release review drops the e2e evidence and the
  2–3 minute round runs twice.
- Small changes are done directly. Large multi-part work runs through the Workflow tool with as many
  parallel agents as the work allows, with disjoint file ownership and a time budget; only the
  orchestrator commits; agents don't `npm install` unless they own that package.json.
  A hub file two agents of one wave both need (e.g. `apps/web/src/api/queries.ts`) stays with one owner;
  the other puts its new code in a new file that imports from the hub.
- Never `git stash` in a checkout another agent is editing (to compare with HEAD): it removes their
  uncommitted work until the pop. Compare with `git show HEAD:<file>` or a separate worktree.
- Subagents run only their own unit tests and package typecheck; one consolidated
  typecheck/test/lint/build/e2e run at the end. Prefer few wide waves and one integration pass.
- Agents use temp data dirs (`--data <scratchpad>`), never the real app data folder.
- Tools that fan out per file (e.g. graphify) must be batched, not one agent per file.
- Research on another repo starts with `git fetch` and searches `origin/<default>` (a local checkout can
  be hundreds of commits behind); never report "X does not exist" without naming the ref searched.
- Run Prettier on the files you changed, never on a whole folder: parts of the tree are not
  Prettier-clean on `main`, so a folder run rewrites files another agent or nobody owns.
- Workflow/subagents start in the session's primary checkout: when work lives in another worktree, give
  its absolute path and require `cd <worktree> && …` for every command, plus disjoint file ownership.
- A parallel agent can test against a sibling component another agent has not written yet with
  `vi.mock('<path>', () => ({ … }))` (a factory), so its tests run before the real file lands.
- On this PC (about 31 GB, often < 8 GB free) run at most 2 coding agents at a time and give them
  `vitest --pool=forks --maxWorkers=2`: 5 parallel agents stalled for an hour; waves of 2 finished.
- Never ask each agent for its own UX review or full screenshot run: parallel Chrome runs of 100+ shots
  took 40–60 min per agent on a low-memory PC. Agents build; the main agent reviews and captures once.
- Agents that don't commit can't know the confirmed mock's git revision: after committing, the
  orchestrator replaces their placeholder in `mock-index.json` / `design.md` with the SHA (grep for it).
- Put shared UI pieces and helpers (a badge, a query-refresh helper) in the Interfaces of the first task
  that needs them: parallel agents with disjoint files otherwise each write a private copy.
- A scripted rename to a shared function's name can make a same-named local wrapper call itself
  (`const f = () => f(qc)`); grep the new name in each touched file before typechecking.
- Every response shape that two parallel agents share goes in `packages/shared` before they start: a zod schema
  written only on the web side hid a server/web mismatch (`tools` as a count vs a list of names).
- The Stop hook commits on every stop while subagents write: snapshot commits during parallel work carry `[skip ci]` so CI and its failure notices don't fire on half-written code; SonarCloud still runs on them, so read its issue list only on the integrated head.

## Git, GitHub and CI

- The merge rule is enforced twice: AGENTS.md text and the PreToolUse hook `.claude/hooks/merge-gate.mjs` (denies the CLI
  merge command, GitHub auto-merge and pushes to main; allows the MCP merge only on the owner's newest-message merge word
  or `MERGE OK` risk:auto/pipeline). The hook matches Bash text, so even a heredoc that merely contains the command is
  refused: write such text with Edit/Write. The gate's own files are `security: true` in `components.json`, so changing
  them is always `risk:human`; never weaken the hook or its map entries to reach `MERGE OK`.
- `gh pr merge --match-head-commit` takes the full 40-character SHA only (a short one fails "Could not coerce …
  to GitObjectID"): pass `gh pr view <n> --json headRefOid --jq .headRefOid`, the head the merge check scored.
- Many open PRs on this repo (squash only, branches must be up to date): one PR at a time costs a full CI run per merge.
  Merge them into one combined branch one by one (typecheck after each), run the full checks once, open one PR. After
  a line-by-line union of CHANGELOG, move every PR's entries back under `[Unreleased]`: a PR cut before a release
  lands its lines in the released section. Two PRs may take the same migration number: keep the one already applied
  on an owner install and renumber the other (file, its `repo.ts` comment, AGENTS.md, the lite-import test). A typecheck per
  merge is not enough: run the full unit suite on the combined branch (each PR passed alone, yet #347's new chat-keyed
  `github_activity` was missing from #352's `chats/delete.ts` plan, caught only by `chat-delete-coverage.test.ts`).
  To reuse a conflict resolution from the combined branch on one PR's own branch, first `git diff origin/main
<other PR> -- <file>` for every other PR in the combination: a copied file carries their lines into this PR.
  Resolve conflicts only in the Bash or PowerShell tool, never in the context-mode sandbox (`ctx_execute`): there
  `git show :2:<file> > /tmp/o` wrote empty files, the `merge-file --union` result was empty, and #240 merged with
  `docs/LEARNINGS.md` and `docs/dev-build-checks.md` at 0 lines. After any scripted resolution, run
  `git diff --numstat origin/main -- <files>` before the commit: a docs file that loses every line is never right.
  Count lines with `wc -l` (Bash), not PowerShell `Measure-Object -Line`: it skips blank lines (2,262 read as 2,173).
  `--union` on a table that one side reformatted keeps both copies of every changed row: insert the new rows by hand.
- An unmerged build installed on the owner's live data freezes the migrations it carries: from then on never
  renumber or change them on that branch (later parts take the next number), or the official release cannot
  upgrade that install. Build such an installer from a clean worktree of one commit, never from a folder another
  agent is editing, and give it a prerelease version below the next release (`0.1.32-dev.1`).

- A test that scans the whole repository does it in one native call (`git grep`), not file by file in JS: the
  read loop passed locally and timed out at 5 s on a busy macOS runner.
- Never hide `git push` errors (`2>$null`), and compare the remote branch with the local head before `gh pr create`: a refused
  push followed by `--head <name>` opens the PR on another session's branch of that name. Release branches are shared names
  (`chore/release-<version>`): check `git ls-remote origin <branch>` first.
- Parallel feature PRs that add a migration must agree on numbers up front: `migrate.test.ts` rejects a gap or duplicate, so the PR that merges second renumbers, stays red on that test until the first lands, then merges `main` and extends the lite-import "older Lite" drop list with the first PR's tables; conflicts in `chats/merge.ts` (each feature's `chat_jid` table) and `CHANGELOG.md` keep both sides. Two mocks cloned from one baseline merge as a two-way rename (AU/UA/DD for every file): restore each folder from its own branch, then apply the five-folder retention.

- A PR whose CI never starts (no workflow run for the branch) usually has a merge conflict (`mergeable_state: dirty`):
  `pull_request` runs need the merge commit. Merge main, then re-run e2e and the Dev Build check on the new head,
  because release-review counts a stage only at a commit with the head's code diff.
- In a fresh cloud clone `/security-review` fails on `origin/HEAD...`: run `git remote set-head origin main` first, and
  review only your own commits (`git show <sha>`) when the base moved.
- A change for another repository that a cloud session may not attach (add_repo refused) ships as a `git apply`-ready
  patch in the feature folder (`publisher/*.patch`, checked by applying it to an empty repo) plus the owner's steps.
- A test server that serves a payload and its signature in two requests must build them once (per version), never per
  request with a clock in the signed body: a second boundary between the two fetches fails the signature check on CI
  only (`e2e/partner-mcp/server.mjs` signed list).
- `npm ci` in a Linux cloud session marks `apps/desktop/scripts/fetch-*.mjs` executable (mode-only diff): reset them with
  `chmod 644` instead of committing the mode change, and check `git status` before every commit in a fresh checkout.
- A Cloudflare Workers Builds check that fails at "Initializing build environment… Build failed to initialize and was
  timed out" never ran your code: read the build log (Cloudflare connector, Builds API `/builds/builds/<id>/logs`) before
  blaming a binding or token, and retry the build; prove the config with `npx wrangler deploy --dry-run` locally.
- A PR head with no `Test (…)` runs (only SonarCloud) usually means the PR conflicts with `main` (`mergeable_state:
dirty`): GitHub creates no `pull_request` run until the base is merged in. Check the head's runs before scoring or
  merging; fix the conflict, never push an empty commit.
- CI's `Test (windows-latest)` job runs `npm run e2e:electron-links` on every non-docs PR: the release review counts
  that step on the head as the desktop link check, so never ask the owner to run it by hand.
- Two branches that each add a feature mock folder while pruning the same old one conflict as hundreds of
  rename/rename pairs: restore each new folder whole from its own side (`git rm -r --cached`, then
  `git checkout <side> -- docs/features/<name>`), rebuild `mock-index.json` from `main`'s copy plus your entry with the
  next `creationOrder`, and prune the next-oldest folder. Resolving them file by file with `--ours/--theirs` puts some
  files in the wrong folder.
- In a cloud shell, `pkill -f <pattern>` / `kill $(pgrep -f …)` also matches the shell's own command line and kills
  the tool call (exit 144): keep the server's PID from `$!` in a file and kill that. The `[a]gents` bracket trick
  does not help when the same tool call also starts or names that program.
- Updating a branch from `main` right after a release commit can move your `[Unreleased]` CHANGELOG entry into the new
  version's section with no conflict (the release only added a heading above it): read `CHANGELOG.md` after every
  merge from `main`, and before merging compare with the tag (`git show v<version>:CHANGELOG.md`).
  A long-lived branch can also land its entry in an old released section (#240 went into 0.1.66): every release PR
  checks `git diff v<prev>..main -- CHANGELOG.md` for lines added outside `[Unreleased]` and moves them in.
- A workflow run that ends in `startup_failure` with 0 jobs never reaches a log: diff the workflow against the last
  green run of it first (an action bump is the usual suspect), and dry-run release.yml with a dispatch on main
  (`publish=false`, draft only) after any action bump, before release day.
- The update helper is built by the app that is running, so an updater fix protects only updates that start from a
  version which already has it: the one update into the fixed version still runs the old helper. Say so when reporting
  an updater fix.
- A rebase conflict in an append-only log (`docs/release-review/*.md`, `docs/dev-build-checks.md`): take
  `main`'s file and insert only the lines the PR itself added (`git show <commit> -- <file>`), in date order.
  Never merge by line text (`main` realigned the table, so old rows came back twice), and never run
  `prettier --write` on `docs/release-review/log.md` (`main` keeps it unformatted; it rewrote 117 lines).
  Two new `dev-build-checks.md` sections joined this way lose the blank line between a table and the next
  paragraph; add it back before prettier, or the paragraph becomes a table row.
- Wait for PR checks with `gh pr checks <n> --watch`, not a hand-written `until … grep pending` loop: one
  ended while two jobs still ran. Right after `gh pr update-branch` the new head has no checks yet and `--watch`
  returns at once: first wait until `gh pr checks` lists checks for the new `headRefOid`. A script that merges PRs in turn must check `isDraft` and print `gh pr merge` errors: a draft PR showed
  `CLEAN` with green checks, the merge failed silently and the loop waited forever. A draft is its author's
  "not ready": ask the owner, never mark it ready yourself. Read each PR's current title, branch and file count
  just before a "merge the docs PRs" merge: another session's `claude/*` PR can grow from a mock into a feature.
- In a cloud session the permission check may refuse any force-push, including `--force-with-lease`. When a stacked
  base PR is squash-merged, merge `origin/main` into the branch instead of `rebase --onto`: it needs no force, and
  `git diff <rebased> HEAD` proves that the trees are the same. Point a confirmation `gitRevision` at main's squash commit.
- Another session may push to the same PR branch while you work on it: force-push a rebase only with
  `--force-with-lease=<branch>:<sha you rebased>`, and when a later plain push is refused, rebase your new
  commits on the remote branch, run its new tests and push again (never force over a commit you did not read).
  Fetch and read the workbook before each long check: the other session may already be running the same one.
- A test that counts "today" in the business time zone (`days: 1`, reports) with rows placed hours before
  `Date.now()` fails when CI runs just after midnight Malaysia time (about 16:00–17:00 UTC). Fix the clock in
  such tests (`vi.useFakeTimers({ toFake: ['Date'] })` + `vi.setSystemTime(<midday +08:00>)`); a red CI run
  on one such test is not a reason to doubt the PR under review.

- Merging main into a branch where two feature mocks were cloned from the same baseline can produce
  rename/rename conflicts: git writes 8-character markers (`<  nothing in CI type-checks or formats mock folders. Search with `^(<{7,8}|>{7,8})( |$)`; restore a confirmed
mock from its recorded revision (`git checkout <rev> -- docs/features/<f>/mock`), then `snapshot.mjs --check`.
- Known slow-runner timeouts on CI, also seen on `main`: `ai-agents-repo.test.ts` and `inbox-access.test.ts`
  hooks on Windows, `scripts/review/components.test.mjs` on macOS, and network timeouts in `npm ci`. Check
  the same job on the previous commit and on `main`, comment once, re-run the failed job once when the run
  has finished; a second failure is real.
- SonarCloud's gate fails a PR on script code too: run tools through `resolveTool` (`build-summary.mjs`), never a
  bare `execFileSync('git' | 'gh')` (PATH lookup, Security B), and give every `.sort()` in any code (server and web too, even of string ids) a compare function (Reliability D). Where the order is a protocol's (SigV4 canonical
  names and query keys are byte order), pass an explicit code-unit comparator, not the `localeCompare` Sonar suggests.
- `release-review.mjs --approve` writes two files that must be committed, and that push starts CI again (~15 min)
  before the final merge check can say MERGE OK: when the owner is likely to approve, push every other docs commit
  first, and tell the owner the merge waits for that CI run. Commit exactly the two paths it prints: without a
  feature folder the entry goes to `docs/release-review/log.md`, not a `review.md` (a name filter missed it once).
- The release review is the final merge check and reads only GitHub REST and git (cloud sessions block
  GraphQL; review threads come from `pulls/<n>/ccr/review_threads` there): no `GH_PATH` wrapper. GitHub's
  compare lists at most 300 files and has no file pages: take a PR's files from `pulls/<n>/files` pages and a
  commit's own diff from `git diff <merge base> <sha>` (fetch both ids; works in a shallow clone).
  It scores a PR of its checkout's repo and ignores `--repo`: run an Enterprise PR's score from an Enterprise checkout,
  and check that the output names the expected PR title or head.
- A mutation check on uncommitted code (break a line, watch the test fail) is undone from a backup copy
  or `git stash`, never `git checkout -- <file>`: that restores HEAD and deletes the new code too.
- After pushing a release tag, confirm its run exists (`gh run list --workflow <file> --branch v<version>`):
  GitHub can drop push events (no CI for the merge either). Then start it on the tag,
  `gh workflow run <file> --ref v<version>`; `refs/tags/v…` conditions (publish jobs) still pass.
- A PR with a merge conflict (`mergeable_state: dirty`) gets no `pull_request` CI at all, silently: when a
  push shows only SonarCloud, check the merge state and merge `main` first. Commit before recording a stage or
  writing a Dev Build row: `build-summary.mjs record` stores the current HEAD, and checks recorded on an
  older commit (or "uncommitted") count as ✗ missing in the release review (it reads the PR on GitHub, so push
  the records first, and put every record in one push: each push restarts CI; SonarCloud's automatic analysis now and
  then runs on no push at all (no check run, the release review says "missing: SonarCloud"): the next real push
  brings it back; never an empty commit); a Dev Build row counts only with the
  tested commit in backticks in its Build column (a branch name does not), and a later test-only commit (a
  SonarCloud duplication fix, or a change to the capture script itself) voids it too: push and settle SonarCloud
  before the Dev Build check, else re-run it and record with `--sha <head>`. Rebase onto `main` before the checks
  you record: a rebase gives every commit a new id, so the recorded ones stop counting. Merging `main` keeps them:
  evidence holds while the PR's own change to code, pipeline and test files is the same.
- `gh pr checks --watch` can return while required checks are still queued (one check, e.g. SonarCloud,
  already done): wait with `gh run watch <run id>` on the CI run of the head commit, then read every
  required check by name before a merge.
- CI docs-only fast path: `ci.yml` checks right after checkout whether every changed file is `*.md`
  (`git diff --no-renames` against the PR base or the push's `before`) and skips the later steps, never
  the job: a job skipped with `if` or a workflow filtered by `paths-ignore` never reports its required
  check (matrix names stay unexpanded), so the PR waits forever. Any unreadable diff runs the full job.
- A green `Test (*)` check can be the fast path: read the steps (`gh run view <id> --json jobs`). On a PR
  the diff is against the base, so a docs-only last commit still runs everything. CI covers lint,
  typecheck, tests, the coverage gates (Linux) and `e2e:electron-links` (Windows), not the browser e2e.
  A Markdown file a test reads (Lite `CHANGELOG.md`) counts as code.
- A critical dependency update (Electron, argon2, SQLite, fastify, electron-builder) gets its real-part test
  from a packaged build: `npm run dist -w @ezychat/desktop -- --dir --config.directories.output=release-check`,
  `node scripts/smoke-packaged.mjs apps/desktop/release-check`, then the packaged server with
  `ELECTRON_RUN_AS_NODE=1` on temp data, `--fake-wa`, port 7432 and `e2e/marketing-screenshots.mjs 7432`.
- An Electron major bump can bring a newer Node that drops old APIs (Node 23+ has no `util.isObject`): tests on
  the system Node do not see it. Run every macOS/Windows-only path's library once under the new runtime
  (`ELECTRON_RUN_AS_NODE=1 electron -e "require(…)…"`); unmaintained `sudo-prompt` broke every Mac update and
  service change in every release, because no one ran a real Mac update (now `@vscode/sudo-prompt`). A
  platform-only privileged path gets one real run on that OS before its first release.
  Never start a root helper with `nohup` on macOS: under the admin prompt (`@vscode/sudo-prompt`, no console)
  it prints "can't detach from console" and exits without running the command, so every Mac update stopped
  after the password (no `state.json`). Background with `&` and full redirection; the helper ignores `HUP`.
  A Mac that sleeps drops WhatsApp and every AI reply waits (lost sales): the server holds
  `caffeinate -i -w <pid>` (`keep-awake.ts`), which ends by itself when the server exits, even after a crash.
  A root-owned copy of a downloaded, unnotarized app keeps `com.apple.quarantine` (`ditto` keeps xattrs):
  Gatekeeper then refuses every launchd start (`OS_REASON_EXEC`, "cannot be opened" popups in a loop). Clear
  it with `xattr -dr com.apple.quarantine` after the copy. Test the Mac service with a quarantined build
  (`xattr -r -w com.apple.quarantine "0083;<hex time>;Safari;" <app>`): a local build has no flag and hides it.
  launchd has no restart limit: use `KeepAlive {SuccessfulExit false}` and exit 0 for errors a restart
  cannot fix. A platform-level `files:` in electron-builder.yml replaces the top-level list (the 32 MB
  `server.cjs.map` came back), it does not add to it.
  `launchctl bootout` returns while the job still shuts down: a `bootstrap` right after fails with
  "5: Input/output error" (reproduced with a user job), and data moved then is still open. Follow every bootout
  with a `launchctl print` wait loop (`macStopAndWait`) before bootstrap, data moves or runtime removal.
  Log it as a `real:` Dev Build row. Combine the critical updates into one PR so one smoke covers them.
  A critical `server-host` change gets the same packaged run, with the server started through the packaged
  `app.asar.unpacked/dist/server-host.cjs`. Run `prettier --write docs/dev-build-checks.md` after a new row:
  the table is realigned and the format check fails otherwise. A voice-engine update (`sherpa-onnx-node`)
  needs a real transcript from the packaged server: make speech with Windows `System.Speech` and
  `ffmpeg -c:a libopus` to Ogg/Opus, `POST /api/ai/voice/download` and wait for `model.state` `installed`
  (only then `PATCH /api/ai/voice {transcription:'local'}`), send it with `/api/dev/fake-incoming`
  (`type:'audio'`, `media.base64`) and read `transcriptStatus`/`transcript` from the chat's messages.
  For `screens.smoke.mjs` against that server add `--web-dist resources/web` (else every page is 404) and
  start it on fresh data (the smoke creates the admin once); its `oauth-authorize` FAIL there is the
  expected 409 of AI assistant access being off, not a fault.
- GitHub's compare API (`repos/…/compare/a...b`) lists at most 300 files: a full list is unknown, never
  "these are all the changes". Evidence tied to a commit must also name one of the PR's own commits
  (`compare.commits`), not just any commit in a log. A rebase gives every commit a new SHA, so it drops all recorded
  stages and Dev Build rows: rebase onto `main` first, then run and record the checks. When a rebase must come after
  them, map each old SHA to its new one by commit subject, record the stages again with `--sha <new>` and name the new
  SHA in the rows ("rebased from …"); screens taken before a later code change still count as missing, so take them
  again. Each docs commit re-pads the whole `dev-build-checks.md` table, so every replayed commit conflicts there:
  resolve by merging rows by their first cells (never "ours"/"theirs"), then look for a row that came back twice. A
  change to any `e2e/*.mjs` file counts as test code too: a one-line SonarCloud fix in an eval script after the checks
  cancelled the e2e, Dev Build and screen proofs. Read SonarCloud's findings on new scripts (taint rules such as S5145
  flag any server value in `console.log`; print fixed texts) before the final checks, not after.
- Two open PRs that both add to `CHANGELOG.md`, `docs/LEARNINGS.md` or `docs/dev-build-checks.md` conflict as soon as one
  merges: merge `main` into the other (never rebase a reviewed PR; a merge of `main` keeps its proofs), keep both
  sides, and expect one more CI run before its MERGE OK. Merge the PR whose CI is already green first.
- Dependabot opens `react` and `react-dom` as separate PRs; each fails every web test alone. `main` requires
  up-to-date branches, so each merge re-runs CI on every other PR: combine the non-critical updates into
  one PR (`npm install -w <workspace> pkg@range`, keep exact pins exact) and close the single PRs after it
  merges. Critical ones (release-review map) stay separate for the owner.
- A Dependabot alert: `npm ls <package>` shows the path. Build-only tools (electron-builder and its
  downloaders) never ship to users; for a runtime path, check that our code reaches the vulnerable
  function before treating it as urgent. Dismissing an alert is a repository setting (owner decides).

- Never put `[skip ci]` on a Lite PR: `main` requires the three `Test (*)` checks, a skipped run never reports
  them and the PR cannot merge (path filters have the same effect). Builds and releases run only on `v*` tags,
  so a doc PR never releases anyway.

- To strip a version from a file name, replace the exact version (`${f/-$version-/-}`, version from
  `package.json`), never a semver pattern: an optional pre-release group (`(-[0-9A-Za-z.]+)?-`) also
  matched `-win-` and turned `EzyChat-Lite-0.1.48-win-x64.exe` into `EzyChat-Lite-x64.exe`.

- `main` requires an up-to-date branch: after one PR merges, the next one waits a full CI round (about 11
  min, Windows the slowest). Merging several PRs, merge the one with the longest CI first and update the
  others once, never push to a PR whose merge is waiting.
- The Lite updater shows the GitHub release body as the notes: `release.yml` writes it from the
  version's `CHANGELOG.md` section (`scripts/release-notes.mjs`) and stops before the build when that
  section is missing. A draft published without it gives an empty update dialog.
- `git add -A` on a branch cut before an ignore rule landed committed `.e2e-data-multi/secret.key` (test
  data) to `main`: stage named paths only and read `git diff --cached --stat` before every commit.
- Every push to a PR branch cancels its running CI (Windows takes ~11 min): while waiting for checks,
  commit docs-only changes (LEARNINGS, workbook) locally and push them with the next code change.
- A fix for an external issue says `Refs #N`, never `Closes`/`Fixes #N`: those close the issue at merge,
  before the release. Close it after the release with a comment that links the release.
- Azure sign-in from this public repository uses GitHub OIDC (`azure/login`, `id-token: write`), never
  a stored client secret. Federated credentials match the subject exactly (no wildcards): use a GitHub
  environment whose rules allow only `v*` tags and `main`. Read the subject format first
  (`gh api repos/<repo>/actions/oidc/customization/sub`): with `use_immutable_subject` it is
  `repo:<owner>@<owner id>/<repo>@<repo id>:environment:release`, not `repo:<owner>/<repo>:…`.
- The `ossmalaysia` organization allows only GitHub-owned actions plus pinned SHAs
  (`gh api orgs/ossmalaysia/actions/permissions/selected-actions`): a workflow with any other action
  fails as `startup_failure` before a job runs. Add the exact pinned SHA (with the owner's approval)
  before merging the workflow, not after the release tag.
- A CI job that fails in `npm ci` with `node-gyp` building `better-sqlite3` (no Python/compiler on the
  runner) means its prebuilt binary download failed, not that the change broke it: check the step
  (install, before any test), then `gh run rerun <id> --failed` before investigating the code.

- Merge a stack in a squash-only repo by retargeting the top PR to `main` and squash-merging it once, then
  close the lower PRs as included. Retargeting does not start CI and `strict` needs an up-to-date branch:
  run `gh pr update-branch` and wait for the required `Test (…)` jobs, never for "any green check".

- CI runs only on pull requests to `main`: a stacked PR shows only SonarCloud. Run the consolidated
  checks locally on the top branch and say so in the PR; real CI runs after the base merges and the
  stack is retargeted.

- Auto mode blocks `gh repo create` (new upload) without the owner's direct instruction: before an
  unattended run, ask the owner to create any new repo or say "create it".

- Exclude frozen feature-mock source copies from application static analysis; otherwise cumulative
  references inflate duplication and re-report old application findings as new code. Keep production,
  tests and tooling in scope and fix their findings before releasing.

- Merge only on the owner's explicit request for that PR; never enable auto-merge. A green quality
  gate can still have open Sonar findings: inspect review comments and findings on the final commit
  before reporting readiness, and leave the PR open until the owner requests merging.
- CI runs `npm run build:core` before `npm test`: otherwise the pack contract test builds every core
  package mid-suite and starves slow Windows runners into timeouts. Do the same locally after adding a
  file to a package (e.g. a migration): a stale `dist/` fails "ships the build output". The owner test env
  (`D:\dev\test-env\lite\start.ps1`) also loads `@ezychat/shared` from `dist/`: after adding a shared export,
  `npm run build:core` first, or the server stops with "does not provide an export named …". A test that is ~0.4 s on `main` and
  times out on a branch is a branch regression (load, not flakiness): compare per-test times first.
- A test that runs every migration on a fresh SQLite file costs ~1 s per test locally and timed out (> 30 s)
  on `windows-latest` (disk sync per migration on a busy runner): build migration-only test databases with
  `new Database(':memory:')` unless the test reopens the file. Bring it to an old schema with `migrate(db, N)` and
  compare with `latestMigration()` (`src/db/migrate.ts`); never list `db/migrations`, sort file names or set
  `user_version` by hand in a test (14 drifting copies were removed, `docs/DEBT.md`).
- Push a Lite API change before the Enterprise commit that uses it: Enterprise CI builds the Lite branch
  as pushed at that moment (`LITE_REF`), so the reverse order fails its typecheck.
- Private repositories (e.g. `anchorsprint/ezychat-enterprise`) run CI only on the org's self-hosted
  runners (`[self-hosted, Linux, ARM64]`), never GitHub-hosted machines.
- Hotfixes for the released version go in a separate worktree from `origin/main` with its own
  `npm install` (`git worktree add ../wm-hotfix -b fix/<bug> origin/main`): `main` uses `@wa-team-inbox/*`
  workspace names until the `@ezychat/*` rename merges, so one `node_modules` cannot serve both branches.
- Branch from a freshly fetched `origin/main`. Stage files explicitly (never `git add -A`); leave the
  plugin-injected CLAUDE.md block out of commits. One path that no longer exists (e.g. a folder whose deletion
  is already staged) makes `git add` stage nothing: chain `git add … && git commit`, never with `;`, and read
  `git show --stat HEAD` after the commit.
- A release PR opened before later merges is rebuilt on a fresh `origin/main` (bump, `version:sync`, lockfile,
  changelog heading), never rebased; copy a single new `dev-build-checks.md` row by hand: `git apply --3way`
  of a table row garbled the whole file. Before a release, check `main`'s own CI and run e2e + links on it.
- `gh run view --log-failed` prints nothing while other jobs of the run still go: read the failed job at once with
  `gh api repos/<owner>/<repo>/actions/jobs/<jobId>/logs` (job id from `gh run view <id> --json jobs`).
- A red check on a release (version-only) PR: read `gh run view --log-failed`, compare with `main`'s run
  on the same code, then `gh run rerun <id> --failed`; fix the flaky test in its own PR. After that fix
  merges, rebase and push each red PR: a rerun tests the PR's old merge commit, without the fix. A mac DMG job
  failing with `hdiutil: couldn't eject … Resource busy` is a runner glitch: re-run that job, it adds
  the missing installer to the draft release before you publish.
- `/code-review` with no target reviews the session's checkout, not a feature worktree: pass the
  branch or path (e.g. `/code-review feat/x`) when the work lives in another worktree.
- Never hard-reset a working tree with changes you didn't make; stash or use a worktree.
- Before removing a worktree, delete its `node_modules` junctions with `[IO.Directory]::Delete(path, $false)`
  (Git follows junctions); prefer `npm ci` in new worktrees. Without it, a bare `npx prettier`/`eslint`
  there downloads other versions: for a one-file fix call the main checkout's `node_modules/.bin/<tool>`.
  A junction to another branch's install links `@ezychat/*` to that branch's sources: link only to a
  checkout on the same base, else `tsc` reports the other branch's contract changes as your errors.
- Append-only files (`LEARNINGS.md`, `CHANGELOG.md`, fixtures) conflict on every parallel branch: keep both
  sides, never `--ours`/`--theirs`, then check CHANGELOG headings for duplicates. `--theirs` on any file with a
  conflict (AGENTS.md too) also throws away the hunks git already merged from your branch: edit only the marked
  hunks, and recover from a wrong `--ours`/`--theirs` with `git checkout -m -- <file>`. Before writing a rule, also
  search the open `docs(learnings)` PRs (`gh pr diff <n>`), not only `main`: one may already hold it. Bring a long PR branch
  up to date by merging `main` into it (one resolution, squash-merged later) rather than rebasing every
  commit. After a base PR is squash-merged, replay only your own commits
  (`git rebase --onto origin/main <old base>`); a clean rebase or merge still needs a typecheck (semantic
  conflicts) and a look at the import blocks of auto-merged files (both sides adding an import from the same module
  leaves two lines that ESLint passes and SonarCloud flags, S3863), and never chain `git add`/`rebase --continue` after edits that may have failed — grep for
  conflict markers first.
- After merging `main` into the rename branch, `git grep -l "@wa-team-inbox/" -- apps packages e2e scripts`
  (not `grep -r | head`, which shows ignored release folders first): new files from `main` keep old imports.
- Publish `@ezychat/*` with npm trusted publishing (GitHub OIDC, `id-token: write`), not an `NPM_TOKEN`:
  2FA-bypass tokens lost account/package management in July 2026 and lose direct publishing around
  January 2027. OIDC cannot make a package's first publish: publish each new package once by hand with 2FA,
  then add its trusted publisher (`ossmalaysia/ezychat-lite`, `publish-packages.yml`) and set the repo
  variable `NPM_TRUSTED_PUBLISHING=true`. An OIDC publish answering `PUT 404` for a package that exists means
  its trusted publisher is missing or mistyped: have the owner compare it field by field with a package that
  publishes (workflow is the bare file name, no environment), meanwhile publish that version by hand, then
  rerun `publish-packages` for the next tag (published packages are skipped). A publish that stops halfway on
  `TLOG_CREATE_ENTRY_ERROR` (409, Sigstore says the provenance entry exists) needs only `gh run rerun <id>
--failed`, but first wait until `npm view <pkg>@<version> version` answers for each package already
  published (the skip check uses exactly that; it lags the registry list by up to a minute). A manual publish that answers
  `PUT 404` without the security-key step means the saved npm token is invalid: check `npm whoami` first and
  give the owner `npm login --auth-type=web` before the publish. An unfixed trusted publisher fails again on
  every release and leaves the core half published (Enterprise needs all pins equal): before tagging, ask
  the owner whether it is fixed and have the manual publish folder ready at the new tag. A manual publish ends
  with `PUT 202` "being processed": the version shows up about a minute later. Check the registry document
  (`https://registry.npmjs.org/@ezychat%2f<pkg>` with `Cache-Control: no-cache`), not `npm view`, which can
  answer from a cached 404 or an older version (even `--prefer-online` gave E404 minutes after a publish that
  the registry URL already served); the Enterprise
  pin bump's `npm install` fails the same way (`notarget`) until it runs with `--prefer-online`. Read the
  publish result from the `+ @ezychat/<pkg>@x` lines: grepping
  `gh run view --log` also matches the step's own script source (lines with `[36;1m`), e.g. its "dry run
  only" warning text. A CI publish can lag too: `+ @ezychat/server@x` in the log and still 404 for about
  10 minutes (the other four were there at once). Before the Enterprise pin bump, wait until the **tarball**
  `https://registry.npmjs.org/@ezychat/<pkg>/-/<pkg>-<version>.tgz` answers 200 for all five: the version
  document can list the version while its tarball still answers 404 (Enterprise CI then fails at `npm ci`).
  The Enterprise Windows installer job runs on the owner's PC: a long `gh run watch` in the background is
  stopped under memory pressure, so check the run once (`gh run view <id>`) and again later. Look at the package's Settings page first: `@ezychat/desktop` had no trusted
  publisher at all (only "Select your publisher"). npm's form allows only `npm stage publish` unless
  "Allow npm publish" is ticked; copy every field (label, org, repo, workflow, empty environment, publish
  ticked) from a package that publishes. Then `gh run rerun <publish run> --failed` on the existing tag
  publishes only the missing package and turns the publisher from "Pending validation" to "Valid" (one
  publish is due before the shown deadline); no new tag or manual publish.
  The owner does that first publish in a normal terminal: `npm login` dies in Claude Code's `!` shell (no
  stdin), and each `npm publish -w @ezychat/<pkg> --otp=<code>` needs a fresh authenticator code (shared, wa,
  server, web in that order, from a clean checkout of the release tag after `npm ci && npm run build:core`).
  With a security key, the owner runs `--auth-type=web` in their own terminal (Enter opens the browser, touch
  the key); from an agent shell it still fails with `EOTP`. With an authenticator app, show a 6-digit example
  (`--otp=482917`), not a word placeholder, which npm rejects with E400.
  Ask first whether the npm account has 2FA: publishing needs a code, so set up an authenticator app (and
  keep the recovery codes) before the publish session.
  A new package answers 404 for some minutes after `+ @scope/pkg@x` ("being processed"): trust the `+` line and
  poll the registry before calling it failed.
  The trusted-publisher form only allows `npm stage publish` unless **Allow npm publish** is ticked (staged = each
  version waits for the owner's approval); saving it asks for the owner's 2FA (security key) per package.
  A new trusted publisher stays "Pending validation" until one OIDC publish happens before its deadline
  (about two days): plan the next release tag inside that window, or the connection must be set up again.
- Core packages pin sibling `@ezychat/*` deps to the exact version: after merging a version bump from
  `main`, run `npm run version:sync` before `npm install --package-lock-only`, or npm looks the old
  version up on the registry (404). Different npm versions flip dozens of `"peer": true` lines in the
  lockfile at each release and can drop optional packages (`@napi-rs/canvas` for pdfjs): keep `main`'s
  lockfile and change only the `@ezychat/*` version strings (`docs/release.md` step 1; about 22 lines). When a merge
  must re-resolve the lockfile (Dependabot conflicts), write it with CI's npm: `npx -y npm@10.9.9 install
--package-lock-only` (CI runs Node 22 / npm 10.9.9); npm 11 on this PC left out `@emnapi/*` and CI's `npm ci` refused
  ("Missing … from lock file"). Check with `npx -y npm@10.9.9 ci --dry-run --ignore-scripts`. To hold a package back below what a
  tool accepts (vitest takes any jsdom), pin it in the root `overrides`: a version only in one workspace leaves npm
  free to hoist the newest at the root, and the tests load that one. Stop the owner test env Dev Build (and every process
  running from `node_modules`) before `npm ci`: a locked `esbuild.exe` makes it fail with EPERM after it
  deleted half of `node_modules`.
- After merging `main` (and before a release), check `CHANGELOG.md` `[Unreleased]` for duplicate
  `###` headings: two branches adding the same section merge cleanly into two copies. A branch rebased
  over a release can carry its entry into the released version's section: before a merge, check that
  `git diff origin/main...HEAD -- CHANGELOG.md` adds lines only under `[Unreleased]`.
- Migration numbers collide across parallel branches: keep `main`'s published numbers, renumber the
  unmerged branch, and test upgrades from both orders.
- Org Actions must be pinned to full SHAs and allowlisted (`gh api orgs/ossmalaysia/actions/permissions`).
  PR CI never runs `release.yml`: for actions used only there, read the breaking changes and update the
  allowlist SHA in the same change.
- CI does not run e2e: a change to routes or landing URLs must run e2e locally and update
  `e2e/responsive.spec.ts` in the same PR.
- A BLOCKED PR with green checks usually has an unresolved review thread: fix, reply, resolve. The
  Codex review lands minutes after each push: check threads before calling a PR ready.
  A clean Codex pass arrives as an issue comment ("Didn't find any major issues"), not a review or
  reaction: watch PR comments too. Its summary comment is edited in place and says "Running" until
  done: wait for its status, not for the comment to exist.
- Right after a push, `gh pr checks --watch` can see no checks yet and exit 1 ("no checks reported"):
  wait on the run instead (`gh run list --branch <b> --limit 1`, then `gh run watch <id>`). In a background
  shell without a terminal `gh run watch` can also return at once: poll `gh run view <id> --json status`, or
  `gh pr checks <pr> --json bucket` until no `pending` is left (never parse the text table: names have spaces).
  Filter with `gh … --jq`, never a piped `jq`: this PC's Git Bash has no `jq`, and a watch loop that hides stderr
  then stays silent for its whole 30 minutes while the PR finishes.
  Filter with gh's own `--jq`: the owner's PC has no `jq`, and a watcher that pipes to it stays silent.
  Right after a push, `gh pr checks` still lists the old commit's results (a stale fail or cancel): wait
  on `gh run list --branch <b> --json headSha,status` for the new head SHA, then read the checks.
- `gh pr checks --watch` and `gh run watch` can also return while a check is still pending or a job is
  still queued (seen with macOS CI and a queued self-hosted job), and right after `gh run rerun --failed`
  `gh run watch` still sees the old failed attempt and exits at once: read the final status after the wait,
  or loop until `gh run view <id> --json status` is `completed`, before merging or reporting.
  A required job `cancelled` after about 15 min with no runner and no steps never started (macOS runners
  busy): `gh run rerun <id> --failed`, not a code fault. Push every log-only commit (workbook, Dev Build row,
  review approval) in one push before that wait: each push starts all of CI again.
- Before you start a new run or a rerun, stop every old watcher or retry task: a leftover one can start an old
  run again, and that attempt can still publish. Report a release from the live files (feed, sizes,
  SHA-256), never from a run's conclusion alone.
- SonarCloud's reliability gate fails on `.map(namedFn)` (write `.map((x) => fn(x))`) and on regexes
  over user input with overlapping quantified classes (e.g. `[^@]+\.[^@]+`): keep classes disjoint.
  A migration `UPDATE`/`DELETE` needs a `WHERE` (blocker otherwise): backfills write
  `WHERE col IS NULL`. Before opening a PR, check new scripts against the S4036 and S2068 rules below, and S9382 (each `await`
  written inside a loop body is one issue: a screen script loops over sets that call one `async function captureSet`).
  After merging one PR, the next needs `gh pr update-branch` and fresh checks (main requires up-to-date).
- Solo maintainer: PRs + green CI + resolved conversations, zero required approvals; restore approval when
  another reviewer exists.
- Dependency PRs: check peer and engine ranges and SHA pins; merge only with fresh checks against `main`.
  With many open Dependabot PRs and strict up-to-date `main`, merge their branches into one `chore/deps-*` branch,
  keep exact pins exact, run the full suite + e2e once and merge that PR: one CI round instead of one per PR.
- Before releasing a structural change (renames, packaging, identity), prove the existing-user update:
  seed a temp data dir with the released packaged server, start the new packaged server on the same dir,
  diff an API snapshot (users, chats, messages, AI mode/key, settings), reuse a pre-update session
  cookie, and compare identity strings across all `dist/**` files in both `app.asar`s (e.g. `dist/service/`).
- A `v*` tag makes `release.yml` build a **draft pre-release** whose notes come from the version's
  `CHANGELOG.md` section (so write that section in plain language before tagging, with no internal status
  such as "untested against real WhatsApp" or PR numbers: those go in the PR); nothing reaches users
  until `gh release edit <tag> --draft=false --prerelease=false --latest` — all three
  flags in one call: without `--prerelease=false` GitHub answers 422 "Latest release cannot be draft or
  prerelease" and the release stays a pre-release that the updater ignores.
- Tag a release only after `git fetch` shows the merge commit on `origin/main`; never hide `gh pr merge`
  output and tag in the same command (Lite and Enterprise). A merge that has not landed yet makes the tag
  point at the old commit; cancel that run, wait for `cancelled`, then move the tag.
- Non-app downloads (e.g. voice models) are published under a non-semver tag (`models-…`) as a
  pre-release with `--latest=false`, so the in-app updater (strict semver tags) never offers them.
- When a component gains a router or data hooks, run every test that renders it (`grep -rl "<Name"`).
- Moving UI into a collapsed section (`<details>`, Advanced, "More …"): grep `e2e/` and unit tests for its
  labels and open the section first in each; agents that own the page miss specs owned by other features.
- SonarCloud's security gate fails on running a tool by bare name (S4036, PATH lookup): scripts run
  `gh`/`git` from absolute install paths or an absolute `<TOOL>_PATH` override (`scripts/build-summary.mjs`).
  An e2e check that starts a server never spawns `npx`: run `process.execPath` with `node_modules/tsx/dist/cli.mjs`
  (`e2e/start-multi-inbox.mjs`).
  It also fails on any `http://` literal (S5332): an RFC 3161 timestamp URL (signed replies, published as
  http) gets a `// NOSONAR (javascript:S5332): <reason>` on its line; everything else uses https.
  It treats `process.argv` in `e2e/` scripts as untrusted (SSRF S5144/S8703): parse the port with
  `Number()` and a range check, and `fetch` only addresses the script builds, comparing server-sent
  URLs (metadata, tunnel status) instead of calling them. A script that must follow its own tunnel
  sends every request through one helper with one reasoned `// NOSONAR (jssecurity:S5144)`.
- SonarCloud counts repeated test bodies as duplicated new code (gate ≤ 3 %): write case lists as
  `it.each` tables. A moved or reformatted file is new code too: old copy-paste between files (e.g. the
  fetch scripts' `download()`) then fails the gate, so extract the shared helper in the same change. A new
  test file modelled on a sibling (`mcp-send-file` on `mcp-send-image`) copies its setup: put that setup in one
  helper from the start and move the sibling onto it too, or the helper is the duplicate.
- `file-type` reports `.docx` only when `[Content_Types].xml` names the main part
  (`…wordprocessingml.document.main+xml`, as Word writes it); a bare test ZIP with `word/document.xml` reads
  as `application/zip`. Byte-checked upload tests need that realistic fixture.
  A new test file that copies another file's request helpers fails it too: import them from a shared
  test helper (`packages/server/test/mcp-helpers.ts` for `/mcp` calls). The same for a new dialog
  that repeats another dialog's fields (easy when porting a mock): extract one fields component
  (`admin/SendPermissionFields.tsx`).
- SonarCloud: keep data tables as one-line tuples, catalogs in JSON, avoid `password`/`pwd` in i18n keys;
  write `UPDATE` statements with an explicit `WHERE`.
- Rebasing a branch whose mock commit cloned a folder `main` has since pruned: Git pairs the clone with
  `main`'s own clones as renames (hundreds of rename/rename conflicts; `-X no-renames` and
  `merge.renames=false` do not stop it in a rebase). Resolve that commit by hand: `git rm -r docs/features`,
  `git checkout origin/main -- docs/features`, `git checkout <mock commit> -- docs/features/<feature>`, rebuild
  `mock-index.json` (renumber, prune), continue; then point the index and `design.md` at the rebased mock commit.

- `npm run coverage:changed` compares the branch's commits with `main`: before the first commit it says "no changed
  executable lines" and proves nothing. Commit, then run it. A fresh cloud checkout also needs `npm ci` before any vitest run.

## Build, tooling and Windows

- The partner-connector scripts (`e2e/devbuild-partner-check.mjs`, `e2e/partner-screens.mjs`) call the HTTPS test partner from Node, so run them with `NODE_EXTRA_CA_CERTS` set to the test server's `cert.pem` (the cli prints it) or they die with `DEPTH_ZERO_SELF_SIGNED_CERT`; the check is not re-runnable on the same data (its "off by default" steps see the earlier run's switches), so start a fresh dev server per run.
- `npm run test:coverage` on a busy Windows PC can fail a few server tests with `EPERM … wati-test-*` (a temp data
  folder still held open while `makeTestApp` makes or removes it). That is not a code failure: run those files alone
  (`npx vitest run <files>`) and let CI's three OS jobs decide; report both results.
- An MCP server that is configured (`~/.claude.json` `mcpServers`) but has no tools in the session and is not in the
  "failed to connect" list usually needs a sign-in: check its port (`Get-NetTCPConnection`) and one `tools/list`
  request; a 401 means the owner must run `/mcp` → the server → Authenticate (never sign in for them).
- The web app's main file sits near the PWA precache limit: `vite build` fails with "Assets exceeding the limit" when
  `assets/index-*.js` passes `maximumFileSizeToCacheInBytes` (3 MiB since 2026-11-14, 2.13 MB used). Check the size of
  that file after adding a page; split rarely used areas with `React.lazy` rather than raising the limit again.
- Dependabot `@ai-sdk/openai` / `@ai-sdk/anthropic` bumps fail the typecheck alone (LanguageModelV4 mismatch): take them
  with the matching `ai` bump. A major version inside a Dependabot group (jsdom 31) can pass the typecheck and break
  tests: run the failing test files and hold back that one package, not the whole group. A bump of a package that the
  root `overrides` pins fails `npm ci` on every OS ("Missing … from lock file") until the override moves too; jsdom 31
  then left 18 web tests with dialogs that never close. Run the web tests from `apps/web` (`npx vitest run`): the root
  project is named `web`, and `--project @ezychat/web` matches nothing and starts no test.
- On Windows `git worktree remove --force` can unregister a worktree and still leave its folder (`node_modules`):
  check `git worktree list`, then delete the leftover folder if it is yours.
- Edit code that holds backslashes (regex `\d`, Windows paths) with the Edit tool, not `sed` in bash: a `sed`
  replacement silently turned `/…\d{4}/` into `/…d{4}/`. After any `sed` on code, read the changed line back.

- Point a custom installer output (`-- --config.directories.output=<folder>`) outside the checkout: inside it, eslint
  scans `win-unpacked/` (8,000+ errors in Enterprise) and hides the real result. If it is already inside, lint with
  `--ignore-pattern "<folder>/**"`.

- Run `prettier --write` only on the files you changed (`git diff --name-only origin/main`), never on a folder glob:
  many files on `main` are not Prettier-clean, and a glob drags unrelated reformatting into the PR.
- PowerShell does not wait for a GUI-subsystem program (Electron, also with `ELECTRON_RUN_AS_NODE=1`) called with
  `&`, and leaves `$LASTEXITCODE` unset, so its output and exit code are lost: pipe the call (`& $exe … | Write-Output`)
  and test the generated script with the real Electron binary (`windows.test.ts`). A test that sets `$LASTEXITCODE`
  itself makes a local copy; read `$global:LASTEXITCODE`.
- To test Windows file code against a folder "being used by another process", spawn a child with that folder as its
  `cwd` (it holds the folder itself open, as an antivirus scan or a shell does); kill it and await its `exit` before
  cleanup, or `rm` fails with EBUSY. Updater helper pieces are exported constants (`WINDOWS_START_INSTALLER`,
  `WINDOWS_RESTORE_OLD_APP`) so such tests run the real PowerShell.
- Measuring a slow tunnel locally: put a proxy that delays every request (and the WebSocket upgrade) in front
  of the server; Chrome throttling does not slow the service worker's own fetches. The fake WhatsApp has no
  photos, so give contacts a photo address in a measurement-only preload. Do not use Playwright `context.route`
  for the new code (it turns off the HTTP cache and changes service worker handling), and measure only after the
  service worker controls the page: installing it through a 650 ms proxy took 16–19 s, and opens before that
  showed photo requests that an installed PWA never makes.
- A contract the publishing repo validates through `z.toJSONSchema(…, { io: 'input' })` must stay plain: a
  `.transform()` (and every check piped after it, e.g. lengths) vanishes from the schema. Clean values before
  `safeParse` instead (`cleanAgentTemplateValue`). The root `ajv` is ESLint's v6; ajv 8 is only nested, so repo
  scripts take a validator as a parameter and tests pass one built from the zod contract.
- A generated folder that a test compares byte for byte with its generator goes into `.prettierignore`; Prettier
  rewrites JSON arrays and Markdown and the drift test fails.
- In a Linux cloud session `e2e/screens-common.mjs#launchBrowser` falls back to msedge and fails: run capture scripts
  with `PW_CHROMIUM=/opt/pw-browsers/chromium-<n>/chrome-linux64/chrome`, and restart the server on fresh data after a
  failed run (the script's seed users already exist).
- A random "can't reach" from the server while the browser and curl work: test the app's own runtime
  (`ELECTRON_RUN_AS_NODE=1 <app> script.js` with `fetch`), and `curl -4` / `curl -6` on that computer. A network
  with IPv6 addresses but no IPv6 route made fetch time out (`UND_ERR_CONNECT_TIMEOUT`) at random; `runCli`
  sets `ipv4first` (`dns-order.ts`). Cloudflare turns IPv6 off only on the Enterprise plan, so fix it in the app.

- Desktop-only screens (Lite import, status window) in a Dev Build on a PC with the installed apps: run the
  window from source with `npx electron <apps/desktop> --user-data-dir=<test profile>` plus a `desktop.json`
  port of its own. An unpackaged run does not pin the installed profile, but without its own port it finds
  the installed server's health and becomes a client of that old build. The source-run shell serves the web
  from `<app>/../web/dist` (`webDistDir`): an edition that builds `dist/web` needs a link there, or `/` is 404.
- Right after a service install (data moved back to the machine folder), `/api/health` can stay silent for
  more than 3 s while `sc query` already says RUNNING: probe with a ~15 s timeout before calling it down.
- The service data folder (`C:\ProgramData\wa-team-inbox`, LocalSystem) is unreadable for a normal user: `statSync`
  there throws `EPERM` (Windows) / `EACCES`. Never fold every error into "missing" (`lite-import/detect.ts`
  `mtimeOrDenied`): a locked folder is "found, needs elevation", and the screen must say how to free it, not "not found".
- `e2e/` is in SonarCloud's sources: a script that `fetch`es a URL taken from an API answer (a sign-in link) fails the
  security gate (S5144 SSRF, rating C). In screenshot scripts answer that state in the browser with `ctx.route`
  instead of walking the sign-in flow.
- A new `e2e/*-screens.mjs` script imports `e2e/screens-common.mjs` (argv checks, demo admin, browser, sizes,
  shot helper): copying that setup from an older script made SonarCloud fail on duplication of new code (20 %,
  limit 3 %). A script that shoots the setup wizard needs fresh data on every run: `signInDemoAdmin` creates the
  admin, and `/setup` then no longer shows (a second run times out waiting for it). A desktop-only screen gets
  its bridge from `addInitScript` (`e2e/lite-protected-screens.mjs`). Grep `e2e/` for a shared module before
  copying any script's setup (older scripts such as `reply-suggestions-screens.mjs` still inline it: never copy one as a
  template) (the rule applies to Dev Build checks too: PASS/FAIL from `devbuild-client.mjs`). In a
  cloud session `launchBrowser` needs `PW_CHROMIUM=/opt/pw-browsers/chromium-*/chrome-linux64/chrome`. A script's
  fetch sends `content-type: application/json` only with a body: the server answers 400 to a bodiless DELETE with it.
  Its API calls go through `cookieSession` (`devbuild-client.mjs`): a raw `fetch(base + path)` fails SonarCloud's
  security rating (S7044/S8476, request forgery from argv input). A check that needs its own fetch (multipart upload)
  repeats that guard (port range, path pattern, `new URL(...).origin === base`), and builds its test files in code
  instead of reading a path from argv (S8707 counts reads too, not only writes). A script that sends a file's fields to
  an outside service reads that file from a fixed path, with no argument to name another, and checks a version as x.y.z
  before it reaches a URL or folder name, also when a release feed supplies it.
- Report installers to McAfee only with the `submit-installers` skill (`scripts/mcafee-submit.mjs`), never with a
  one-off script: it checks every file before the first report goes out, and it never sends the same file twice. A
  report states only what was checked: no "McAfee blocks" for a file nobody saw blocked, no signature claim for a Mac file.
- The releasing session submits the new installers to McAfee on the same "release" word; a session that stops after the
  `--dry-run` leaves the version "Not submitted" and its promote blocked for days. Check `results.json`, never the
  dry-run screenshots, before saying a file went out.
- A script that starts Windows `powershell` removes `PSModulePath` from the child's environment: PowerShell 7 passes on
  its own value, and then `Get-AuthenticodeSignature` and `Compress-Archive` do not load. Test such a script from the
  shell that its instructions name, not only from Bash.
- An antivirus "threat blocked" report on our installer: first compare the file's SHA-256 with the release digest
  (`gh api …/releases/tags/<tag>` asset `digest`; Enterprise `latest.json`) and check `Get-AuthenticodeSignature`
  (signer Anchor Sprint Pte. Ltd.). Genuine and signed means a reputation false positive (each release is a new,
  rarely downloaded hash): the fix is the vendor's false-positive form, not a build change. An allowlisting covers
  one hash only: after each Enterprise release, report the new installer when a vendor flags it, and point users
  at `ezychat.ai/guides/install-on-windows#antivirus`. McAfee: a `ti!<hash>` detection is reputation only; report
  it on its "Dispute a Detection & Allowlisting" web form. A 407 MB ZIP of the installer plus its extracted files
  failed although the page names no limit: attach the installer alone (files up to 230 MB went through) and put the
  download links and SHA-256 values in Details. The form refuses a `.dmg`: send each Mac file in its own ZIP. Do not
  ask the owner to attach: Claude in Chrome uploads 10 MB at most, but Playwright in a separate Chrome window attaches
  from disk (`setInputFiles`, about 70 s per file); a tab that reports viewport 0x0 or times out on screenshots is in
  a hidden window, so open a new tab. Other vendors: the false-positive contact list in the
  Google Threat Intelligence (VirusTotal) docs.
- McAfee's form often answers the report right after a successful one with "Time out! Please refresh the page and
  submit." (nothing was sent; the script then stops on its 480 s wait). Read `after.png` before any rerun, then rerun
  the same command: `results.json` skips what went out. From a Mac, `mcafee-submit.mjs --only mac-arm64,mac-x64`
  checks the app inside each `.dmg` and only then names the Developer ID and notarization in the report.
- A cloud container (Linux) can run `mcafee-submit.mjs` (headless Chromium from `/opt/pw-browsers/chromium` through
  `HTTPS_PROXY`, details from `MCAFEE_REPORTER_JSON`, signature by `osslsigncode`; without it the report claims none), but
  www.mcafee.com answered it with HTTP/2 INTERNAL_ERROR, 403 and timeouts (2026-11-20, edge block of the egress): that is
  not ours to work around, so a cloud dry run proves download, hash and signature only; submit from a Mac or PC.
- A GitHub release asset can answer 504 on its `releases/download/...` link for one file while the asset API
  (`Accept: application/octet-stream`) serves it and its digest matches; re-uploading with `--clobber` did not help and
  the link recovered by itself within about 15 minutes. That link is what the in-app updater downloads, so after a
  release probe every versioned file (`curl -r 0-100`, expect 206) and recheck a failing one before re-uploading.
- An antivirus that blocks the update installer (Windows Update helper `helper-error.log`: "the file contains a virus
  or potentially unwanted software") can leave `Program Files\<product>` empty: the rollback ran although nothing was
  replaced (`$replacementStarted` was set before `Start-Process`), and its `Remove-Item $installDir -Recurse` deleted
  every file, then failed on the folder itself (in use) before it copied `old-app` back. A state flag that gates a
  destructive rollback is set only after the step it describes has really started. The full copy stays in `<ProgramData>\<product>-updates\<nonce>\old-app` (signed, data
  untouched): recover by copying it back as admin and `Start-Service`, and tell the owner not to accept the update
  again (each accept repeats the failure). McAfee for home users excludes single files, and each update try uses a
  new `<nonce>` folder: update by hand instead (download the installer, verify SHA-256 and signer, exclude that file).
  A manual installer run over a service install leaves the service Stopped (it fails to restart while files are
  replaced): `Start-Service` as admin afterwards, then check `/api/health`. A VirusTotal checksum lookup of a new
  release answers "Item not found" (no evidence either way); only an upload (public and permanent: owner's yes first)
  gives a scan. Browser automation cannot upload it (10 MB limit); its URL scan rates the address only, not the file.
  A clean result does not predict the home products: Enterprise 0.1.26 scored 0/53 with "McAfee Scanner" and Trellix
  undetected while McAfee at home blocked it, and `dl.ezychat.ai` and GitHub both scored 0/93. So hosting is not
  proven as the cause, and the fix stays the vendor's dispute form plus a safe updater.
- `graphify hook install` appends `graphify-out/graph.json merge=graphify` to the tracked `.gitattributes`; here the graph is
  git-ignored, so revert that line or the primary checkout stays dirty and `git pull` stops. Its hooks skip linked
  worktrees, so the primary checkout needs a `post-merge` hook (`graphify update .`) to follow `git pull`.
- A build-time value for the packaged server (e.g. the Google "Desktop app" OAuth client) goes in as an
  esbuild `define` of a global that the code reads with `typeof X === 'undefined'`, from repository secrets
  passed only to the bundle step; the environment still wins, so Dev Builds and forks need no rebuild.
  Prove it on a real bundle by printing counts of the values, never the values. A new value also needs its
  secrets in Enterprise's `installers.yml` and repository (same core bundle), and Enterprise's own copy of
  `scripts/google-oauth-define.mjs` must read it, else Enterprise ships without it; list both repos in the PR's
  owner to-do, and before the release tag check `gh secret list` in both repos (names only).
- Playwright on this PC has no downloaded Chromium: launch `{ channel: 'chrome' }` (installed Chrome).
  A `tsx` run outside npm needs `NODE_OPTIONS=--conditions=ezychat-source`: a `--conditions` flag before
  `tsx/dist/cli.mjs` does not reach the child node, which then loads stale `dist/`. PowerShell
  `Start-Process -ArgumentList` does not quote its items: a `--data` under `%TEMP%` (`C:\Users\Jazz Tong\…`)
  splits at the space and the server exits "unexpected argument"; use a temp folder without a space (`D:\tmp\…`).
  A dev script with a 0-chat result must first assert its setup worked (the chat exists), or every
  "stays gone" check passes on nothing. Each script that creates the first admin needs its own empty `--data`: a
  second one on the same server gets 409 from `/api/setup/admin`, has no session and times out on the first page.
- In this cloud shell, killing a process by matching `/proc/*/cmdline` (or `pkill -f`) with a pattern that
  appears in your own command line kills the shell itself (exit 144) and drops the rest of the command:
  find the PID first, then kill it in a separate call.
- In a cloud container whose Playwright browser build is older than the package expects, point
  `PLAYWRIGHT_BROWSERS_PATH` at a scratch folder with symlinks named for the expected build (e.g.
  `chromium-1248` → `/opt/pw-browsers/chromium-1243`); otherwise `playwright.config.ts` falls back to the
  `chrome` channel and every e2e fails at launch. The PDF/Word parser worker tests also fail there on clean
  `main`: compare with `main` before blaming a change.
- An app window that Windows marks "not responding" while its server log stays fast is first a PC-load
  question: read `Get-WinEvent` (Application Hang 1002, service timeouts, Kernel-General 12/13 restarts) and the
  WER `ReportArchive` before reading code. On the owner's PC, never run the full suite or e2e beside the live apps
  without asking; run checks one at a time with low workers (`npm run e2e -- --workers=1`, `vitest --maxWorkers=2`).
- Stopping a background `npx tsx …` task on Windows can leave its node child listening: free the port by
  stopping the process that owns it (`Get-NetTCPConnection -LocalPort`), then delete the runner's temp data.
  The sign: the "fresh" server's task fails at once (port taken) and the check's ids continue from the last run.

- In a cloud container whose bundled Chromium build differs from the repo's Playwright, run e2e with
  `PLAYWRIGHT_BROWSERS_PATH=<tmp>` holding a `chromium-<wanted build>` symlink to the installed one; never edit
  the Playwright config for it. The document-reader worker (`knowledge-worker.ts`, `--import tsx`) only resolves
  under Node 24: on Node 22 every upload says "Cannot read this document" (4 unit tests, ai-member e2e), not a
  regression of the change under test.
- Stop a background mock or server by its pid (`ps -eo pid,args | grep "[n]ode.*run.ts"`), never
  `pkill -f <pattern>`: the pattern also matches the shell running the command and kills it (exit 144).
- `mcp-ai-setup.test.ts` "get_stats adds new customers…" also failed on clean `main` at 00:40 Malaysia time
  (2026-10-29): a run just after midnight in `ai_timezone` is not evidence against the change; compare with `main`.
- An npm package that reads its data with `node:fs` (e.g. `dictionary-en-gb`) cannot be imported in the browser:
  copy its files into `apps/web/public/<folder>` (Enterprise copies `@ezychat/web/public`, the PWA does not
  precache unknown extensions), fetch them by a literal path, and pin the copy to the package with a hash test.
- After an electron-builder update, check the Windows sign hook with a fake command, not the build log
  (26.18 stopped printing "signing with signtool.exe" but still calls the hook):
  `WIN_SIGN_MODE=command WIN_SIGN_COMMAND="node <script that appends {file} to a list> {file}"` and
  `npx electron-builder --config electron-builder.yml --dir` in `apps/desktop`; expect WinSW, cloudflared
  and the app exe.
- `npm run e2e:electron-links` in a fresh worktree needs `npm run build -w @ezychat/desktop` first (the shell
  loads `apps/desktop/dist/window.js`): without it the window never opens (`firstWindow` timeout, no other error).
  If `node_modules/electron/path.txt` is empty, run `node node_modules/electron/install.js`.
- Never name a source folder `release-*` or `release`: ESLint ignores `**/release-*/**` (installer output)
  and the files are silently not linted. Check a new folder with `npx eslint <file>` (no "File ignored" warning).
- Stopping a background `npx tsx …cli.ts` shell task on Windows leaves the Node server running on its port
  (the next server fails with `EADDRINUSE`, and scripts talk to the old one). After the stop, find the
  owner of the port and stop it only when its command line shows your own temp data folder.
- In a Node script on Windows, never call `process.exit()` while a `fetch` may still be open: Node aborts
  with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` and a non-zero code, so a `&&` chain
  stops. Set `process.exitCode` and return instead.
- Insert Markdown with the Edit tool, not `sed -i '<n>a\ …'`: each insert shifts the next line numbers (a
  second insert landed inside another bullet) and `sed` turns `\d`, `\t` in the text into escapes
  (`D:\dev\test-env` became `D:dev<TAB>est-env`).

- `scripts/pack-contract.test.mjs` reuses an existing local `dist/`: after a new migration or shared export
  it fails on the stale build. Rebuild `node scripts/build-package.mjs packages/shared` first, then
  `packages/server` (the server build compiles against shared's `dist`, not `src`).
- A new field in a shared **response** schema gets a `.default()` (empty list, `false`, `null`) or, on a type
  that code builds by hand (`Message`, `InboxCapabilities`), `.optional()` read as "absent = off": a default
  makes the inferred output type require the field and breaks every fixture here and in Enterprise. Never a
  bare required type: Enterprise web tests use fetch doubles of an older server, and a required field made
  the agent page show "Couldn't load". Run the Enterprise suite on `use-local-core.mjs` before a
  contract change ships, then `npm ci` there to restore the npm core. First check port 7434: the owner's
  Enterprise test server loads native modules from that checkout's `node_modules`, so `npm ci` deletes
  the folder and then stops on a locked `.node` file (EPERM). Ask the owner before you stop that server.
- An Enterprise Dev Build (bundled `server.cjs` on a temp folder) uses the LIVE licence portal: the owner
  registers it (real email code, real trial record). To show new core code, stop only that server, rerun
  `use-local-core.mjs` + `build:web` + `bundle:server`, and restart on the SAME data folder: the trial,
  sessions and test agents stay, so nobody registers again.
- On macOS a full menu bar (notch) hides tray icons: every tray-only action (Status & Service, updates) is also
  in the Dock menu (`app.dock.setMenu`, `tray.ts`). macOS adds Quit there itself.
- Measure before porting to Rust (or rewriting for speed): the 2026-11-07 review found only one measurable
  hot spot (the AI leak check), fixed in TypeScript. See `docs/DEBT.md` (Open) for the numbers and the
  ranked Rust candidates.
- A changed line that no test reaches may be dead: check before writing a test for it (Dream mode's 404 after
  `agentOrDefault`, which already throws for an unknown id, could never run; it now reads `agentById` and is tested).
- Changed-lines coverage counts an untested entry `main()`: put new start-up logic in an exported function
  with injectable I/O (`startArgs` in `server-host.cts`) so `main()` gains one call line, and leave
  unrelated log text alone (each touched line counts).
- Pass extra Vitest flags through the script (`npm run test:coverage -- --pool=forks --maxWorkers=2`), never a
  raw `npx vitest run --coverage`: the script's `--testTimeout=20000` keeps slow tests from false failures.
- A git worktree whose `node_modules` is a junction to the main checkout: delete the junction first
  (`[System.IO.Directory]::Delete(<link>)` removes only the link) before removing the worktree.

- A second Playwright `webServer` that serves the same `apps/web/dist` waits for the first server's
  `/api/health` (that one builds the web) instead of building again in parallel. Specs for it get their
  own project and `testIgnore` in the others. Confirm dialogs are `alertdialog`, not `dialog`.
- A fake that links at once hides a linking step: a flow that must show a QR (a new inbox) needs a fake
  that waits for its scan (`FakeWaAdapter({ awaitScan })`, `POST /api/dev/fake-link`).
- A scripted multi-file edit and its `git commit` go in one `&&` chain (or `set -e`): when an assert in
  the script fails, the next line still commits a partial change. Check `git diff --stat` first.
- Coverage instrumentation makes module loading several times slower: tests that dynamic-import an entry
  module or build a TypeScript program time out at Vitest's 5 s only under coverage. `test:coverage` uses
  `--testTimeout=20000`; parse once in `beforeAll`, import light modules statically, and set
  `reportOnFailure` so a timeout never hides the coverage numbers. A gate must fail closed: a filtered run
  (`--project`) wrote an empty report and the changed-lines check passed; it now refuses an empty report
  and a changed source file missing from it. Prove every gate with a run that must fail.
- `windows-latest` runs web tests about 5 times slower than this PC, and `npm test` keeps Vitest's 5 s limit:
  a test of 1 s or more locally can time out there. A test that renders a whole dialog and types several
  fields gets `describe(name, { timeout: 20_000 }, …)` when it is written; `userEvent.setup({ delay: null })`
  halves the time but alone did not keep a 1 s test under 5 s.

- `codex exec -i <image>` takes several values, so a prompt after it is read as a second image ("No prompt
  provided"): send the prompt on stdin (`codex exec -i icon.png < PROMPT.md`).
- Put Markdown syntax examples in CHANGELOG/docs inside backticks: Prettier rewrites a bare `**name**` or `*x*`
  as emphasis (`_name_`), which turns the sentence into nonsense.

- Owner-run PowerShell scripts: Windows PowerShell 5 with `$ErrorActionPreference = 'Stop'` stops on any native
  stderr line (e.g. npm's normal E404 for a new package). Use `Continue` and check `$LASTEXITCODE`; test the
  read-only parts yourself before handing the script over. The same goes for generated (elevated) service
  scripts: string tests passed while PS 5 rejected `Split-Path -LiteralPath $p -Parent`; run their prechecks in
  `powershell.exe` against temp folders (cut before the first privileged command).

- Stopping a background server task can leave its node child running: before a restart on the same
  `--data`, stop the process whose command line names that folder. Exit 3 can also be Windows PID reuse
  (the lock's pid now belongs to another program); start again once the old server is gone.

- Pass Windows paths (`D:/dev/...`) to Node and other native tools from Git Bash: a POSIX path like
  `/d/dev/...` inside a script string becomes `D:\d\dev\...` and fails with ENOENT.
- Never start a Dev Build on port 7420 on the dev machine: the installed EzyChat Lite service listens
  there, so test traffic could reach real data. Use 749x ports and check `/api/health` reports `mode: dev`.
  Playwright MCP screenshots save only under `.playwright-mcp/` (gitignored).
- Never use the `development` export condition for monorepo-only `src/` entries of published packages:
  Vite/Vitest enable it by default and would resolve consumers to unshipped source. Use `ezychat-source`.
- tsx ignores tsconfig `customConditions`; pass Node `--conditions=ezychat-source` (`.npmrc`
  node-options does it for npm scripts and npx). Each core package keeps its own `vitest.config.ts`
  reusing the root `sourceResolve`, or `npm test -w` resolves `@ezychat/*` to a missing or stale `dist/`.
- A file a published package ships (desktop server host, preloads, status page) is found from the package
  folder (`dirname` of the compiled module), never `app.getAppPath()`: inside another edition that is the
  edition's app, not `node_modules/@ezychat/<pkg>`. Pick paths that are identical for Lite so its layout stays.
- A build that writes into a `dist/` it never cleans ships deleted modules in `npm pack`: clean it first,
  keeping only what another script owns (desktop: `dist/server/`, `dist/package.json`). An `.mjs` bin must
  compare `realpathSync` paths to detect "run directly": npm links bins as symlinks on macOS/Linux.
- Vite library mode inlines CSS assets as base64 and our CSP has no `font-src data:`: extract fonts
  back to files. tsc keeps `@/` aliases and side-effect CSS imports in `.d.ts`: rewrite or strip them.
- Test unpublished `@ezychat/*` versions with `npm install --no-save <tgz>` of a tarball carrying the
  pinned version; never commit a `file:` dependency.
- Extension tables must not store `chat_jid` until a merge hook exists: `mergeChat` moves core tables only.
- A scratch tsx script with top-level `await` outside the repo must be `.mts` (`.ts` there builds as CJS).
- Write code containing backslashes with the Write tool, not Bash heredocs (they mangle `\\`); build
  regexes from template literals with `String.raw`.
- A stopped background shell (e.g. Claude Code's low-memory reap) can leave its `tsx` server child running:
  check the port owner (`Get-NetTCPConnection -LocalPort <port>`) before a restart, else it fails with
  EADDRINUSE; stop the old process by its PID only after you confirm its command line. Before e2e or a
  full suite, list `node.exe` processes whose command line has `mock/run.ts` or the repo path: old mock
  servers survive for days. Run coverage, e2e and electron-links as separate background commands (each
  logs its own exit), so a low-memory reap of one does not lose the others; stop a no-longer-needed Dev
  Build first, by its port owner: stopping the background shell task leaves the `tsx` server child
  running on the port and its data folder (a restart then reads the old log as "ready").
- Run `node -v` before verifying: nvm4w switches Node machine-wide and Node 20 breaks this repo (Vitest
  workers die with exit code 3221225477 before any test runs; jsdom test files fail with "Failed to start forks
  worker … reading 'bind'" while node-environment files pass, so the summary looks like a partial pass; a one-off
  script that loads `better-sqlite3` segfaults, exit 139). Put `D:\nvm\v24.13.0` first on PATH for every command, one-off scripts included,
  instead of changing the global version. A
  missing `better-sqlite3/build/` is not a failure: the module loads from its `prebuilds/`.
- "No tsconfigRootDir was set, and multiple candidate TSConfigRootDirs" on thousands of files means ESLint
  reads untracked repo copies (agent worktrees): ignore them in `eslint.config.js` (`.claude/worktrees/**`).
- In the Bash tool, `\n` or `\t` inside text that a heredoc passes to Python or sed can arrive as a real
  line break or tab (`D:\dev\test-env` → `D:\dev<TAB>est-env`): write text with escapes, regexes or
  Windows paths with the Edit tool and check the result.
- Run `npm run lint` again after the last code change, also for a script added late: e2e scripts that
  touch `document`/`window` inside `page.evaluate` need `/* global document, window -- … */` (Node globals only).
- The context-mode hook blocks `fetch('http…` inside a Bash command: put Dev Build HTTP steps in a script
  file (scratchpad or `e2e/devbuild-*.mjs`) and run that. A new migration adds its tables to the table list in
  `src/db/migrate.test.ts` (`LATEST` follows `latestMigration()`).
- A browser-side worker (e.g. the WebAssembly voice encoder) is packaged-smoke-tested by serving the
  packaged `resources/web` from the packaged server (`--web-dist`, `ELECTRON_RUN_AS_NODE=1`, `--fake-wa`)
  and driving Chrome; build with `--dir --config.directories.output=<scratch>`.
- Teammate-written data keyed by `chat_jid` never `ON DELETE CASCADE` from `chats` (like `notes`): an app
  rollback runs an older `mergeChat` that deletes chat rows without moving new tables.
- Several tables carry SQLite `CHECK` lists (e.g. `chat_events.type`): adding a value needs a table rebuild
  migration, so check `001_init.sql` before designing a new enum value.
- Write files containing regex escapes, `\n`, `\b` or Windows paths with the Write/Edit tools (or
  `String.raw`), never via Bash/Python heredocs (the Bash tool collapses `\\`); a scripted edit that
  must match a literal `\n` goes in a script file built with `chr(92)`. Then grep for U+0008 and broken literals. On Windows,
  Python writes need `PYTHONUTF8=1` and `newline='\n'` (text mode writes CRLF, like PowerShell
  `Set-Content`; `file <path>` shows it). Unicode escapes can still land as the raw invisible character
  (lint `no-irregular-whitespace`): match invisible characters with `\p{Cf}`/`\p{Cc}` classes and
  check suspicious lines with `od -c`.
- `new URL(import.meta.url).pathname` gives `/D:/…` on Windows, so a cloned mock's seed or runner fails to find its
  files: use `fileURLToPath(new URL(…, import.meta.url))` in every script that may run on the Windows dev machine.
- In PowerShell, `git commit -F - @'…'@` passes the here-string as a pathspec, not stdin: the commit fails while the
  `git add` before it already staged its files. Write multi-line commit messages with a Bash heredoc (`-F - <<'EOF'`)
  or `-m` per paragraph, and run `git add` and `git commit` of one change together.
- Git Bash's `/tmp` is not the folder Node opens (`/tmp/x` in Node is `D:\tmp\x`): pass temp files to Node with a
  Windows path in the scratchpad. Never put `;` after an `&&` chain whose first step can fail before a `git commit`: a
  failed conflict-resolution script still let `git add && git commit` record a merge with conflict markers. Check
  `git grep -nE '^(<{7,8}|>{7,8})( |$)'` before every commit that ends a merge.
- The Cloudflare Workers log tool fails on the events view (`requestId` schema error); the calculations view with a
  count grouped by `$metadata.message` works and shows which webhook paths ran.
- Multi-line scripts go in a file (PowerShell breaks `node -e`); prefer PowerShell/Grep/Read over slow Git
  Bash; prefix `git show ref:path` and any argument that starts with `/` (an API path such as `/ai/x`) with
  `MSYS_NO_PATHCONV=1` in Git Bash, or it becomes `C:/Program Files/Git/ai/x`. The user profile path has a
  space ("Jazz Tong"): always quote command substitutions, e.g. `"$(cat graphify-out/.graphify_python)"`.
  The owner name has it too, so `ls -l` columns shift in Git Bash: read sizes with `stat -c %s` or PowerShell
  `Get-ChildItem`, never `awk '{print $5}'` on `ls -l` (it reported a 1.7 MiB bundle as 0.19 MiB).
- Run `prettier --write` only on files you changed (the repo is not Prettier-clean).
- Never rebuild a web dist that any running server serves (blank page, 404 assets): stop, rebuild, start.
  A browser that hit the broken build keeps a service worker serving `index.html` for the new assets
  ("MIME type text/html"), even after the restart: unregister it and clear caches before re-checking.
  Finish browser checks before packaging.
- Delete custom build output folders (`release-*`, `dist-*`) after use; ESLint ignores them, but they
  still waste time and can confuse other tools.
- Before any desktop build, check where running instances execute from (`/api/health`,
  `sc qc wa-team-inbox`); build updates to `--config.directories.output=<new folder>`; services run only
  from a Program Files install.
- Version bumps: `npm pkg set` the root, `npm run version:sync`, edit only workspace entries in the
  lockfile, and verify `/api/health` and the UI show the new version.
- Bundled workers can break where source runs pass: a package whose `exports` lists `require`
  first with a CommonJS file inside `"type": "module"` (simple-yenc) bundles with no exports.
  Resolve such packages to their ESM build in `bundle-server.mjs` and smoke each bundled
  worker with plain node and one real job.
- macOS without a Developer ID: sign ad-hoc (`identity: '-'`), never `identity: null`; an unsealed bundle
  opens as "damaged" on Apple Silicon. Release CI runs `codesign --verify --deep --strict` on every `.app`.
  A correctly ad-hoc-signed app still shows "Not Opened … could not verify … free of malware" (expected,
  not a bug): users click Done, then System Settings → Privacy & Security → Open Anyway. Only a Developer
  ID + notarization removes that prompt. Gatekeeper checks only downloaded (quarantined) apps: a local
  build never shows the prompt, so test macOS releases from the downloaded DMG. Homebrew is no way around
  it: 5.0 removed `--no-quarantine` and disables casks that fail Gatekeeper (from September 2026).
- macOS Developer ID (Anchor Sprint Pte. Ltd., team 4N9HTT975Q): release.yml overrides the ad-hoc default
  with `-c.mac.identity=… -c.mac.hardenedRuntime=true -c.mac.notarize=true` only when `CSC_LINK` exists
  (secrets in the `release` environment; `APPLE_API_KEY` is the .p8 text, written to a temp file because
  electron-builder wants a path). Pass `CSC_LINK` only to the macOS job, or electron-builder also tries the
  .p12 on Windows. The hardened runtime needs `build/entitlements.mac.plist` (JIT and unsigned memory for V8,
  disable-library-validation for the Node-API addons, audio-input or voice notes lose the microphone).
  Verify with `spctl --assess --type execute` ("Notarized Developer ID") and `xcrun stapler validate`, and
  load every native addon inside the signed app with `ELECTRON_RUN_AS_NODE=1`.
- Packaging: asar-unpack native loaders with their `.node`; pin esbuild's `ws` build; mac builds need an
  explicit `--mac dmg:<arch>` and a native-runner smoke; smoke packaged servers with
  `ELECTRON_RUN_AS_NODE=1` on a temp data dir. A feature that adds a native module or worker is smoked
  end to end in a `--dir` packaged build (e.g. voice: copy the model in, simulate a voice note on
  `--fake-wa`, check the transcript), not just server start-up.
- GUI smoke tests use plain Electron with a temporary profile (packaged apps ignore entry arguments).
- Playwright may lack Chromium: fall back to `channel: 'chrome'` (scripts too). A fake microphone:
  `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`. Run e2e alone (memory); browser test
  sign-in honours `Retry-After` instead of weakening limits. Click a `SegmentedControl` option by its
  `<label>` (it covers the small radio). Capture drawers and dialogs with viewport screenshots: full-page
  shots stretch fixed elements and hide the drawer's scrolling body.
- A test's last line is an `expect`, never a bare `await screen.findBy…`: assert what the screen or the request did
  (the call's body, a closed tab, the old message gone), so the test fails when the behaviour goes (SonarCloud S2699).
- A CLI command that opens `app.db` closes it in `finally`, also when it fails: an open SQLite file stays locked on
  Windows and blocks the next start or a cleanup.
- Vitest: no globals (call `cleanup()` in `afterEach`, assert on `textContent`); native subprocess tests get
  their own timeout and are re-run with one worker before changing assertions; lazy-locale tests use a
  10 s `waitFor` and 20 s test timeout; fixtures mirror Tailwind preflight (`border-style: solid`).
  Heavy end-to-end unit tests (hundreds of chats) set an explicit timeout: the Windows CI runner is
  several times slower than local runs. The server test project now defaults to 30 s per test and hook
  (`SERVER_TIMEOUTS` in `vitest.config.ts`), because a branch that only adds test files pushed old
  `makeTestApp()` tests past Vitest's 5 s on Windows CI three runs in a row; other projects still set
  `describe(name, { timeout: 30_000 }, …)` when a test builds an app or migrates a data dir, and
  `vi.waitFor` around real async work gets `{ timeout }` (its default gives up after 1 s).
- Radix RadioGroup arrow-key tests: `{ArrowRight>}`, `waitFor`, `{/ArrowRight}`.
- Case-insensitive filesystem: move legacy files before adding same-name shadcn files.
- Windows background scripts: launch via a short-lived `powershell -Command Start-Process …`, wait for its
  exit code, and test the real launcher end to end. Stopping a background shell task does not stop the
  `node`/`tsx` server it started on Windows: stop the server by the PID listening on its port (after
  checking its command line), and confirm a port is free before a re-run, or the re-run tests old code.

- Playwright `getByRole({ name })` matches substrings: when a new control's label contains an existing
  one's ("Open customer details for …" vs "Customer details"), make the old locators `exact: true`.
- Run Prettier on the files you changed only (`npx prettier --write <files>`): pointing it at a folder
  reformats untouched files (shadcn primitives, tests).
- Run the final verification in stages (typecheck, lint, tests per workspace, web build, e2e), not
  one chained command: on this dev machine the chain can be stopped for low memory, losing every result.
  A "stopped for low memory" notice for a background server stops only its shell: the server usually
  keeps running. Check the port (and the process command line) before you report it stopped or delete
  its data folder; stop finished servers of your own to free memory. A suite cut short this way leaves
  a partial coverage report: its threshold errors and 20 s timeouts are not findings (rerun the failed
  files alone); push and read the PR CI run for the full-suite result.
  Web tests time out under load: rerun failures alone and the web suite with `--maxWorkers=2`
  before treating them as real.
- After rebuilding `apps/web/dist`, restart the server (it lists the static files at start) and
  unregister the browser's service worker; otherwise the page goes blank with `text/html` MIME errors.
- nvm4w switches Node machine-wide: check `node -v` (22+) before tests or a server start when
  `better-sqlite3` suddenly fails to load; never switch it back from inside one agent's run.

- Count reports on request only with indexed per-chat look-ups (`messages (chat_jid, timestamp, id)`) for the
  chats in the period, never a window function over the whole history: SQLite runs on the server's only thread,
  so a slow count freezes every inbox. Benchmark with 100k–300k messages and cache the result briefly.
  Bound every per-chat look-up from below too (`timestamp >= <last reply>`), or it still reads the chat's whole
  history; when rewriting a count for speed, fuzz the new query against the old one on random data.
- Stopping a background shell does not stop the node server it started: before a restart, stop the process that
  listens on the port (`Get-NetTCPConnection -LocalPort <p>`), or the next check runs against the old server.
- A screenshot or check script that connects many times must pace itself under the app's rate limits (connect and
  test: 10 a minute per admin); a "Too many attempts" screen is the limit working, not a bug.
- A spec that creates shared state (Lite's single AI agent) changes which branch other specs take: run e2e with one
  worker before reporting, because the order differs from the parallel run, and give each "already exists" branch its
  own assertion that runs on desktop too.
- Lite → Enterprise merge (`lite-import/merge-tables.ts` `TABLE_PLAN`): every new core table must be listed as merged
  or skipped with a reason; the coverage test fails otherwise. A branch with a migration runs
  `lite-import-merge*.test.ts` and `upgrade-from-oldest.test.ts` after every rebase, not only its own files. A failed hand-over after a committed merge restores the
  pre-import backup (`onCommitted` undo) so Lite and Enterprise never both keep one number.
  Skipping a setting that owns something outside the app (a tunnel, a DNS record) strands it: move it when the
  target has none (`merge-address.ts`) and release it in Lite in the hand-over itself, not in Lite's restore code
  (an older Lite runs its own restore).
- A read-only better-sqlite3 open of a stopped WAL database still creates `-wal`/`-shm` files: remove them afterwards
  when a folder must stay byte-identical (Lite's data during an import).
- One-shot CLI commands that exit right away log through a synchronous pino destination; the rotating server logger
  opens its file asynchronously and loses the last lines.
- A migration that rebuilds a table other tables reference with ON DELETE CASCADE must copy and restore those rows (`INSERT OR IGNORE`): migrations run with foreign keys on. Tests that rewind `user_version` must also undo the later migrations' columns and indexes.

## Security

- A flow that must finish on 127.0.0.1 (Google sign-in callback, Google's file picker) cannot be started from a
  remote or LAN browser: the page opened a tab on the visitor's own 127.0.0.1 ("refused to connect"). Decide "on this
  computer" on the server with the same `isHostRequest` rule as the host-only routes, send it as `onThisComputer`
  on the status (zod default `true`), refuse the start routes with 409 `host_only` (`requireHost`), and let the page
  show a notice instead of opening a window. Test it with a LAN peer and a `cf-connecting-ip` request, and assert the
  answer holds no `127.0.0.1` link; a status with a new field breaks every exact-equality test of that status.
- Release review rates a PR by the files it touches: a one-line helper in a security-rule file (`http/errors.ts`) made
  a small route fix "critical" (score 10, real-part test required). Build such an error where it is used
  (`new HttpError(...)` in the route file) and check `release-review.mjs`'s "Tier … set by" line before the first push.
- A narrower access level (e.g. an agent limited to chosen chats) fails closed through the old checks: make `scopeFor`
  return an empty inbox scope for it **before** any shortcut (Lite single inbox), so every existing `canOpen` caller
  denies, then add one per-chat check (`canOpenChat`) for the places that open one chat, and one recipient function
  (`usersWhoCanOpenChat`) for every notification path. Grep every `scopeFor`/`canOpen`/`usersWhoCanOpen` caller and
  decide each one explicitly (status banners and templates needed `visibleInboxIds`).
- Data a device keeps for one user (saved queries, service worker photo/file caches) is cleared on every way a session
  ends, not only the sign-out button: the `session:revoked` socket event and a 401 from `/api/me` too
  (`startQueryPersistence` `clearCaches`). Test each path.
- A script that writes files to a folder named on the command line resolves it against the repository and refuses
  anything outside it (SonarCloud `jssecurity:S8707` fails the security rating otherwise). A new e2e screen script
  starts from the `inside()` guard of `e2e/connectors-screens.mjs`, before its first push.
- A third-party browser widget that needs outside scripts (Google's file picker) never goes into the app window: its
  CSP stays `script-src 'self'`. Serve it on its own host-only page with a CSP limited to that vendor, guarded by a
  one-time token, and hand it an access token once (`connectors/google-sheets/picker-page.ts`).
- Google `drive.file` grants only what the app created and each item picked in the picker: a picked folder lets the
  app create inside it, but its existing files stay 404 until each is picked. Design "read files" as files the admin
  picks; reading a whole folder needs a restricted scope (security assessment), so never assume it.
- Stop a Playwright run with its servers: killing only `playwright` leaves the e2e web servers on 7497/7498 holding the
  ports, and the next `npm run e2e` hangs at "WebServer" without a test result. Check `ps` for old `cli.ts --port` processes.
- A destructive elevated step (remove a service, move data) can still be checked on the owner's live PC: keep
  its read-only checks in their own function (`windowsUninstallPrechecks`) and run the real detection, UAC
  prompt and elevated runner with only that part (`e2e/devbuild-lite-unlock.mjs`). With the owner's agreement
  the reversible real half can run on the live install too (`--real`: remove the service, scan), stopping
  before what cannot be undone (the import hands the number over); tell the owner how to undo it. A chat
  warning does not stop a click: a Dev Build window handed to the owner on a PC with a live install ran the
  whole import. Make the irreversible step impossible there (test data, or a build that refuses it) instead.
- A Lite marked moved (`moved.json`) while its service is installed cannot start (exit 4, the service stays
  stopped), and the "Use EzyChat Lite again" screen appears only in standalone mode. Restore order: Remove
  service → open Lite → Use EzyChat Lite again → install the service again. A copy import took Lite's port,
  so the restored Lite saved the next free one (7421): find the real port from the service process's
  listening socket before calling Lite down, and tell the owner to set it back for LAN bookmarks.
- An elevated script that writes into a user-writable folder (data moved back to the profile, then
  `icacls /reset /T`) must refuse first when that folder or any folder above it is a link (junction, symlink),
  and check every "would stop halfway" condition (target already has app.db) before it touches the service.
- A row the API redacts but keeps (a message deleted for everyone keeps its text for admins) needs every
  reader of the raw columns guarded, not only `rowToMessage`: the mention presenter, chat previews, the media
  route and redownload all read `body` / `media_path` directly. Every later `present()` attach step too: a
  Safety finding names the file and text, so a deleted message drops it (check this when merging main).
- A script that writes to a folder named on the command line fails the SonarCloud gate (S8707, path
  traversal): resolve it and accept only the repo or `os.tmpdir()` (`path.relative`, no `..`), and check
  ports. Read a PR's Sonar issues with a script file: `api/issues/search?componentKeys=ossmalaysia_wa-team-inbox&pullRequest=<n>&types=VULNERABILITY` (public, no token).
  New code meets Sonar's usual findings before the first push (and say so in a subagent's brief): no nested
  ternaries (S3358), `toSorted`/`replaceAll`/`find`, no `async` without `await`, one import per module, no `await` inside a loop (S9382:
  a deliberately sequential, paced loop becomes a recursive step function), functions under cognitive complexity 15: a first push of a new feature otherwise drew 42 findings.
  Tests of such a guard build paths from `os.tmpdir()`, never `/tmp`: macOS's temp folder is `/var/folders/…`.
  Reformatting a file (Prettier rewrapping a line) makes Sonar count its old smells as new code for that PR
  (#402 rewrapped `http/errors.ts` and drew its old S3358/S3776): fix them in the same PR or expect them.
  A status-to-code choice is a lookup table with a default, never a ternary chain; pin every branch with a
  test that passes on the old code before changing it (L-31).
- Every `/api/ai` route is admin-only (`ai-routes-access.test.ts` lists them all): an AI route that every
  signed-in user may call lives outside that prefix (`GET /api/reply-suggestions`, `/api/chats/:jid/ai/*`).
- An edition limit (e.g. `maxInboxes`) never widens access by itself: a data dir can hold more rows than
  the current limit (an older run, a dev flag). Shortcuts like "one inbox → everyone sees all" check the
  stored rows too, and rows over the limit are never connected.
- A per-IP limit keys IPv6 by its /64 (`rateLimitKey`): one client owns the whole /64 and can
  rotate addresses in it. Every new IP-keyed limiter uses the key; logs keep the full address.
  Known limits: ISPs that hand out a /56 or /48 still allow rotating between /64s, and people
  sharing one /64 (an office via the tunnel) share one limit.
- Allowlists in request hooks must match the decoded path and the matched route, never only the raw URL
  prefix: `/%61pi/...` routes like `/api/...`.
- Edition cards in privileged windows are plain data; the main process opens link/email buttons from its
  own copy of the card, never from an address the page sends back.

- Treat an AI handover as its own committed notification event: the last inbound message may have
  belonged to the AI. Route to the new human assignee or active human team, and cover connected,
  offline, disabled and AI recipients separately.
- Never skip web push because a user is "online": online counts sockets per user, not per device, so
  a hidden desktop window or a phone app still connected in the background swallowed every phone
  push (the AI even assigns hand-offs to online agents). Push to every subscribed device; only the
  desktop app shows `notification:new`, and it has no push subscription. Log counts per send.

- Code that walks an uploaded file (Ogg pages, packets) keeps fixed memory: aggregate into a bounded
  result as you go, never collect one entry per item, and cap the upload size for that file kind.
- Recheck credentials, sessions, disabled state and roles after any async hash/verify, immediately before
  a synchronous commit.
- Privileged desktop IPC is bound to the registered window, exact main frame and bundled URL.
- Services execute only protected runtimes (Program Files ACLs/links on Windows; root-owned copy without
  ACLs on macOS).
- Updates require trusted SHA-256 and size, private staging, restricted redirects and a rehash before
  handoff; an unelevated broker records results and relaunches.
- Password generation requires Web Crypto. Redact credential fields from live logs (deep scrub of objects,
  arrays and Errors) and sanitise historical exports.
- One-time secrets (new access tokens) never become a react-query query or mutation result: the
  mutation hands them to the showing component's state via a callback and returns metadata only;
  clear that state when the dialog closes. Tests assert the secret is absent from both caches.
- Per-key limiters or caches reachable without a session must expire entries and cap their size.
- MCP tools register `input.shape`, so the SDK validates fields but drops unknown keys (no `strictObject` at the
  tool): never rely on an extra key being refused; test refusals with a bad value of a real field. A new token
  permission (`inbox:manage`) is optional in `UpdateApiTokenBody` (omitted = unchanged) and defaults in
  `ApiTokenSchema`, so an older client or Enterprise build never turns it off by accident.
- `PATCH /api/integrations/tokens/:id` shares Create token's 10-a-minute limiter per admin: a test suite with many
  permission changes uses a second admin's token for the extra cases instead of raising the limit.
- An MCP tool that takes a link (e.g. `send_image` `imageUrl`) downloads it only through `guardedFetch` (https,
  public address checked at connect, size and time cap) and checks the file type on the bytes; a large-body tool
  raises `bodyLimit` on its own route only, after the token check in `onRequest`, never the app-wide 1 MB.
- A file larger than a few MB never travels as base64 or a buffered body: stream it to a private file (a child scope
  with a pass-through content-type parser, or multipart `req.file()`), count bytes in the pipe, and send it by path
  (`MessageService.sendMedia({ path })`). Fastify sets no request timeout, so a streamed upload needs its own idle and
  total timeout, plus per-token concurrency and a free-disk check, or one slow sender holds a slot forever.
- File size limits come from WhatsApp only (owner): check the target number's `WaCapabilities.mediaLimits` (an upload
  for several numbers: the largest) and the free disk; never add an app cap. Through the Cloudflare tunnel the edge caps
  bodies at 100 MB, so the web refuses larger files there before uploading and says where they work.
- Invisible characters (bidi overrides U+202A–202E, U+2066–2069) in source must stay `\u` escapes: a file-writing tool
  may turn `\u202e` into the raw character, which Sonar fails as a vulnerability (S6389). Check new files with
  `grep -nP '[\x{202A}-\x{202E}\x{2066}-\x{2069}]'` (PCRE) or a short script before pushing.
- Before a Dev Build re-run, stop every server you started (`pkill -f packages/server/src/cli.ts`) and give the new one a
  fresh `--data` and port: a server left running keeps answering on its port after its data folder is deleted, and the
  check silently measures the old one.
- To screenshot the app "through the tunnel" locally: set the `named_tunnel_hostname` setting, launch Chromium with
  `--host-resolver-rules=MAP <host> 127.0.0.1` and `--unsafely-treat-insecure-origin-as-secure=http://<host>:<port>`
  (the session cookie is Secure off loopback), as `docs/features/mcp-file-upload/screens/shots.mjs` does.
- Widening who may call a path (e.g. MCP tokens for team members) means re-auditing every service entry the old
  callers reached: a method written for admins only (`newChat.openChecked`) may skip the who/which-inbox check its
  sibling does (`inboxFor`). Per-chat checks go through `canOpenChat`, never `canOpen(scopeFor(...))`, which
  misses chosen-chat agents (empty scope) and hidden chats; test each role (admin, member, chosen-chat) live.
- A switch that depends on another (members ← AI assistant access) must follow it on the server: turning the parent
  off also turns the child off and revokes what it granted, and the child cannot be armed while the parent is off;
  a greyed web switch is not enough. A "not yours" answer is 404 on every verb (PATCH like DELETE), never 403.
- OAuth for MCP: build the issuer and resource from `new URL(...).origin` (no default `:80`/`:443`),
  because MCP clients compare origins exactly; anyone can register an app, so the approval page shows
  the redirect host (not the app's self-chosen name) and never redirects a request it has not checked.
- Pending grants (one-time OAuth codes, in-memory proposals) are tokens that are not stored yet: every rule
  that revokes stored tokens (role change, a switch going off) must also drop or recheck them. Keep the
  approver's role in the code and refuse a different role at exchange; never derive scopes from the role
  at exchange time alone.
- Real-app OAuth checks run through a Quick Tunnel (claude.ai and ChatGPT reach only public https). An
  agent never types a password on a tunnel host, even a demo one: the owner signs in there, the agent
  clicks Approve and runs the rest. Keep guide screenshots cropped to the dialog (no sidebars) and blur
  token prefixes.
- Audit writes reachable without a session (failed token sign-ins) go through a per-IP-and-reason
  limiter, or anyone can flood `audit_log`.
- Access checks for an endpoint that must stay hidden or limited (off → 404, peer, token, rate limit)
  run in Fastify `onRequest`, before body parsing; in the handler, a bad body answers 400/413 first.
- Every raw `node:http` handler parses the request target inside try/catch and answers 4xx; an uncaught
  throw ends the server process.
- Document parsers run in a worker with time, memory and expansion limits.
- Never trust a media file's self-declared length or size (Ogg granule, headers): count the real
  packets before decoding or uploading, and cap decoded output, because customers send crafted files.
  Test such limits with genuinely oversized input, not by editing the header (that is the attack).
- Guards in front of AI tools fail closed: an argument path that does not resolve refuses the call, and arguments
  are checked against the tool's schema first (extra keys are dropped). A per-chat or per-day limit reserves its
  slot synchronously with the check, before any `await`: the AI SDK runs the tool calls of one step in parallel.
- A signed list that the app downloads is trusted only after the signature over the exact bytes, a sequence that
  never goes down, and the hash of every referenced file pass; one bad file rejects the whole list.
- Two signed lists that share keys sign a domain prefix before the bytes (`ezychat-templates-v1\n` + file): zod
  strips unknown keys, so a validly signed list of one kind can parse as the other and replace it with an empty list.
  Give each list file its own marker field too (`catalog: "templates"`).
- A case-insensitive (`i`) regex lists one letter case in its classes (`[a-z0-9]`, not `[A-Za-z0-9]`; SonarCloud S5869).
  When tidying a secret-redaction pattern, add assertions for upper, lower and mixed case first so a dropped flag fails a test.

## WhatsApp / Baileys

- A reconnect socket can hang with no `open`, no `close` and no error (seen after a 503 stream error: one number back in
  4 s, the other stuck at "connecting" 1 h 45 min until a relink). Never rely on Baileys alone to end a connect
  attempt: the adapter needs its own time limit that closes the attempt and schedules the next one.
- A chat is keyed by inbox and customer (`chatKey(inboxId, waJid)`, unique `(inbox_id, wa_jid)`), never by our own
  linked number: a different number linked into the same inbox writes into the old number's chat rows. Any feature
  that treats "this number's chats" as a set (hide, archive, reports per number) needs its own number stamp or new
  keys. Admin Log out and an unlink from the phone both end in the bridge's `logged_out` status; only the admin path
  goes through `routes/wa.ts` and its audit row.

- Imported (history) image messages carry `width` and `height` but no `jpegThumbnail` (0 of 203 on real WhatsApp), and a
  live one's is tiny (48 × 64 px, 622 bytes, on one photo the number sent): do not plan a chat preview from that field; the
  app makes its own from the stored JPEG (`messages/image-preview.ts`). Decode images in pure JS (`jpeg-js`) inside a
  worker: `sharp` is only Baileys' optional peer, external to the server bundle and not shipped. A preview URL served
  `immutable` must change when its bytes improve (`?v=2`), and a placeholder that gets replaced is sent `no-cache`, or
  browsers keep the blurry one for 30 days. The adapter's `raw` cache is memory only, so a later download goes
  through the stored `media_refs` row: restart the server when you test on-demand media.
- Opening a chat sends read receipts for its newest 20 customer messages while the number is connected, also in a Dev Build
  (`chats/service.ts#markRead`). To drive a screen on real data, copy `app.db`, `secret.key` and `media/` without `wa-auth/`
  to a temp folder and start it with `--fake-wa`: nothing can reach WhatsApp.
- A bounded-media API is an explicit optional hook, counts decrypted bytes before retention, and tests cancellation through a real local HTTP stream: Baileys getHttpStream drops AbortSignal, and destroying its decrypting Transform alone does not cancel the upstream request.

- `WaAdapterEvents` has no "profile photo changed" event: a cache of WhatsApp photos (`avatars/store.ts`) refreshes
  by age (24 h) and keeps the last good photo when a refresh fails. Serve the bytes yourself with a version in the
  URL (`?v=<hash>`, immutable) instead of a 302 to WhatsApp's CDN: over a slow tunnel each redirect was a ~0.7 s
  round trip on every open, and the CDN URL expires anyway.
- Baileys group changes report refusals two ways: `groupParticipantsUpdate` / `groupRequestParticipantsUpdate` return
  per-person `{status: <code>}` (403 + `add_request` = privacy, send the invite), while subject, description, settings
  and invite-code calls throw a Boom whose `data` is the code (401/403 = not a group admin). Map both; fail closed.
- A core route that calls an optional `WaAdapter` method passes through an adapter error whose `err.code` is in the
  feature's shared error list (e.g. `GROUP_ADMIN_ERRORS`), with its natural status: Enterprise adapters (`wa-cloud`)
  signal whole-request refusals that way, and a catch-all 502 hides them.
- Nothing on the connect path may await the network without a bound: `fetchLatestBaileysVersion()` has no timeout,
  and awaiting it in `open()` kept the QR on "connecting" forever. Connect with `waVersion.current()` and refresh in the
  background (`wa-version.ts`); a connect refused for an old version reconnects with the refreshed one.
- Take the WhatsApp Web version from WhatsApp itself (`fetchLatestWaWebVersion`, `isLatest` true), never only from
  Baileys' GitHub file (`fetchLatestBaileysVersion`): that file can lag WhatsApp Web, and then every new link fails with
  405 "Connection Failure" before any QR. A 405 at "attempting registration" means an old version, not the network.
- When the adapter starts calling another Baileys network helper, add it to every `vi.mock('baileys')` in
  `packages/wa/src/baileys/*.test.ts` (`rg "vi.mock\('baileys'" packages/wa`): an unmocked helper reaches the real
  network in CI and the tests fail or pass by luck. Run the whole `packages/wa/src/baileys` folder, not only the new test.
- Diagnose a real link failure in a Dev Build without `--fake-wa` (`tsx packages/server/src/cli.ts --mode dev --data
<temp> --port <free> --web-dist apps/web/dist`): both `D:\dev\test-env\*\start.ps1` run fake WhatsApp only, and an
  installed service's log (`C:\ProgramData\<app>`) is closed to the user account.
- A Baileys socket can hang after a reconnect with no open, no close and no error (1 h 45 min on a live service):
  every connect attempt needs an adapter-level limit (`CONNECT_ATTEMPT_TIMEOUT_MS`) that closes it and reconnects,
  cleared on open, QR, close and every stop. Never let it run while a QR or pairing code waits for a person.
- A `logged_out` adapter is stopped (no socket): a screen that shows "Waiting for QR code" for it must start a
  link (`takeover`/`connect`) itself, or the QR never comes (Admin → Inboxes did not, 2026-12-01).
- Baileys reports every stream error it does not know (e.g. `<ack class="status" type="media"/>`) as 500
  `badSession`: never wipe a login on 500 (Cloud's rule). Only 401 ends a login, and it backs up first (last 3 kept).
- A 405 "Connection Failure" before any QR is a refused WhatsApp Web version: look the version up again with
  `refresh({ force: true })` before the next attempt, and never let Baileys' GitHub fallback replace a known version
  (2026-12-01: 4 h down on 3 numbers until a restart; the admin's Link again then wiped a valid login).
- A forced version lookup names the version WhatsApp refused (`refresh({ force, refused })`): the version source is
  shared by every inbox, so a second inbox's 405 for a version already replaced must look nothing up (a forced lookup
  would let the lagging GitHub file put the old version back). Count a forced lookup as done only when it succeeded,
  chain it after a lookup already running, and cache a page answer equal to the refused version only for the short time.
- Save the WhatsApp Web version WhatsApp last accepted (setting `wa_web_version`, `initialWaVersion` /
  `onWaVersionAccepted`) and seed the version source with it: a restart must never start from Baileys' bundled build.
  The canary (`runWaCanary`, server `wa-canary.ts`) uses the same version source and browser identity as real inboxes,
  keeps its login in memory only, and runs only while a number is linked: on a customer's computer every unlinked
  registration is a request to WhatsApp from the linked number's address, so keep it rare (6 h, 30 min after a failure).
- `connect()` must retry an `open()` that throws before any socket (auth folder locked): otherwise the inbox stays
  "connecting" with no timer.
- Never regenerate QR codes forever: after `QR_EXPIRED_STOP_AFTER` unscanned expiries the adapter stops
  (`lastError: 'qr_expired'`) and a person asks for a new one; never auto-restart that state (ban risk).
- Baileys' `useMultiFileAuthState` writes in place and turns a corrupt `creds.json` into a new identity: Lite uses
  `file-auth-state.ts` (temp + fsync + rename, `creds.json.prev`, `AUTH_CREDS_CORRUPT` instead of new creds).
- Show adapter `lastError` codes (`WA_ERROR`) through `wa/wa-error.ts`, never raw, and add new codes there in en/ms/zh-CN.
- Never read the linked number's own LID or name only from the live session: save them on every open status
  (`inboxes/own-identity.ts`, like Cloud `inbox_own_lids`/`inbox_own_names`), or tags of the number show digits while it is offline.
- Every async step between loading a login and using or wiping it (version wait, backup copy) needs a
  generation check (`lifecycle` in the adapter): a logout or relink in between must cancel it, never be undone by it.
- Never delete temp files of a store another socket may still write (reconnect right after pairing): only old ones.
  Windows renames need seconds of retries (antivirus); fsync only the login file, never every key.
- libsignal prints session keys with `console.info`; `signal-log-guard.ts` drops those lines (service stdout is kept).
- A WhatsApp ERROR ack is not proof a message was not sent: in a group it is one ack for the whole message even when
  only some members' devices failed. A later delivered/read receipt overrides it, and a Retry of a message that has a
  WhatsApp id re-sends under that same id (`WaSendOptions.messageId`), never a new one: a new id is a second copy.
- Edits and deletes arrive as a `protocolMessage` (`MESSAGE_EDIT` / `REVOKE`; `normalizeMessageContent`
  unwraps the `editedMessage` wrapper) whose outer key is the author and whose `key.id` is the changed
  message; Baileys also re-emits them as `messages.update`, so read one path only (`baileys/protocol.ts`).
  Our own edit or delete echoes back `fromMe` like the phone's, during `sendMessage`: mark the target before
  sending and skip that echo, and keep the core's apply step idempotent anyway (same text, already deleted).
- Baileys emits the echo of our own send (`messages.upsert`, `fromMe`) before `sendMessage` resolves:
  data only the sender knows (e.g. which teammate sent a reaction) must be added after the send by an
  idempotent step that works whether the echo came first or later (`ReactionRepo.applyOwn`), and the
  fake adapter echoes first so tests hit that order.
- A column a migration backfills (e.g. `chats.wa_jid`) is NULL in rows an older release writes after a
  downgrade, and the migration never runs again: read it with a fallback (`waJidOf`, `COALESCE`) and
  find rows by a key both versions write (`upgrade-from-oldest.test.ts` covers it).
- A chat key is opaque (`<waJid>#<inboxId>` outside inbox 1): read the JID shape (`@lid`, `@g.us`, phone)
  from `chats.wa_jid` / `waJidOf`, and send `waJid`/`waMessageId` to WhatsApp, never the key.
- Data about a person (not a conversation) must not stay keyed by the chat key alone: the same person has
  one chat per inbox. Customer contact fields sync across `linkedChats` (same JID or PN/LID pair, never a
  re-pointed number); per-inbox data such as tags stays per chat so access scoping holds
  (`inbox-access.test.ts` pins it). Run the access tests when widening any write across inboxes.
- The linked account is never a contact, chat or alias (`aliases.learn` ignores own pairs), and in
  groups WhatsApp shows it only by its LID. Anything that names people (mentions, member lists) must
  also check `status.me.jid` and `status.me.lid` (from `sock.user.lid`) and name it from `status.me.name`;
  a tag of the owner otherwise shows as a bare number.

- Keep mention JIDs separate from the original body and resolve names at every presentation path, including inbox/notification previews before truncation; sender names alone do not name tags. Legacy numeric tags must be unambiguous across phone/LID identities, and recycled phone contacts must never supply another person's name.
- A WhatsApp tag is two parts: `@<user part of the JID>` in the text **and** the address in `mentions`
  (`contextInfo.mentionedJid`); text alone shows no tag and notifies nobody. Store the sent tags on the outgoing
  row (`mentioned_jids`) so the queue rebuilds them after a wait or restart and the presenter names them. Gate
  sending on `WaCapabilities.mentions`, never on a type name: Meta's Cloud API documents no mentions field.
- A new capability flag in a shared contract must be optional (`z.boolean().optional()`, read as `=== true`):
  a required field, even with a zod default, breaks every typed literal of the type in Enterprise tests and in
  Lite's own (`InboxCapabilities` in `Groups.test.tsx`, `wa-cloud.test.tsx`). Grep tests that pin the whole
  capabilities object (`toEqual({ qrLink: … })`) and update them in the same change.

- A voice note is Ogg/Opus sent with `ptt: true`; pass `seconds` and `waveform` (64 bytes, 0–100)
  yourself or Baileys needs optional music-metadata/audio-decode (`waveform` is missing from its types
  but is sent). Browsers record WebM or MP4, never Ogg: encode Ogg/Opus with a WebAssembly encoder.
- Identity is pinned to `Browsers.ubuntu('Chrome')`; "Desktop" identities get 428 before any QR. Never
  change it without a live QR check.
- Message timestamps are whole seconds, so a quick reply can tie with the message it answers: logic
  that needs cause-before-effect orders ties by `rowid` (stored order), never by the WhatsApp id.
- Anything that needs the original `WAMessage` (a quote, media re-download) must not rely only on the
  adapter's in-memory cache (2,000 entries, cleared on reconnect): pass a saved copy from the database
  (`WaQuotedRef` → `quotedFromRef`; `key.remoteJid` = the chat the reply goes to), or the feature
  silently degrades after a restart. Re-point cached ones too (`quotedForChat`): a message cached under
  the phone-number address while the reply goes to the LID becomes a "foreign chat" quote.
- Any change under `packages/wa/src/baileys/**` needs a live smoke on a test number; otherwise say
  "untested against real WhatsApp". Fake-adapter tests prove nothing about linking.
- Pairing codes work after the first QR offer; the following 515 "restart required" is normal.
- Don't download history media eagerly; treat transient network errors as non-fatal; reset reconnect
  backoff when the server responds.
- Decide media state by id (`local-` = app upload), never by sender; test inbound and phone-sent messages.
- One person can arrive as a phone-number JID and a LID: chats are keyed by the LID once known
  (`jid_aliases`); duplicates merge only in the startup identity migration, reading
  `wa-auth/lid-mapping-*.json` offline. Never merge on a name or number match.
  Learn live phone/LID pairs (e.g. from group metadata) before looking up a person's chat, so a
  recycled number never resolves to its old owner; key any new chat by the LID, and trust anything found via a number (shown number, chat, About, photo) only while it still routes to the
  same LID, through one shared check rather than one fix per path. A re-pointed number's
  names, About and photo belong to the old owner: never copy them (guard centrally in `syncNames` via `movedAway`: never a source, never a destination), and key per-person caches by the LID (server caches and web query keys alike).
- Anything that re-keys or deletes a chat moves every `chat_jid`-keyed table (check `ON DELETE CASCADE`)
  and in-memory per-chat state in the same transaction. Never run `VACUUM`/backups inside
  `db.transaction`.
- `FakeWaAdapter` ids carry a per-process prefix; when a dev test "does nothing", check de-duplication first.
- Test copies of real data: `db.backup()` snapshot, minimal `wa-auth`, no `secret.key`, `--fake-wa` on
  loopback.

- Group members (`groupMetadata`) carry no names and may hide phone numbers (LID groups): names come
  from contacts and existing chats, never inferred. Read the list on demand with a server cache (an in-flight read that gets invalidated is discarded) that
  `groups.update` / `group-participants.update` invalidate; fetch About and photos one person at a
  time, only when asked for. A LID-only member may already have a chat whose fallback name is its
  number: never show a number as a name. Most About reads come back empty (privacy), which is normal; WhatsApp lookups (About, photo) throw on failure and failures are never cached; only a real "none" (photo 404/401) is. Baileys (rc14) resolves a timed-out query to `undefined` instead of throwing: treat a missing result as a failure.
- Baileys (rc14) delivers one live reaction twice: as a `reactionMessage` in `messages.upsert` and as
  `messages.reaction`. Read one path only (the upsert, which history batches share); history keeps older
  reactions on the reacted message itself (`WebMessageInfo.reactions`).
- Anything WhatsApp attaches to a message by its id (reactions, receipts) can arrive before the message
  or before an own send is renamed from `local-…`: key it by the stored message key, keep it, attach it
  at presentation, and let a newer timestamp win so a late history copy never undoes a live change.
- A chat keyed by a LID often has no name of its own while its `contacts` rows (phone and LID forms,
  `aliases.group`) carry the push and saved names: a screen that names a person must fall back to those
  facts, never only to `chat.whatsappName` (the customer panel showed "No name set" above its own
  "Name on WhatsApp" row).

- Sending one stored file to several chats: pass it to Baileys by path (`{ url: path }`, streamed) and set the
  socket's `mediaCache`; the cache key is media type + url (`Utils/messages.js`), so a Buffer never hits it and every
  copy uploads again. WhatsApp publishes size limits only for the Business API (video 16 MB, document 100 MB); a linked
  phone's video limit is unpublished: measure it in a Dev Build before coding a value.
- A file's identity on disk needs `statSync(path, { bigint: true })`: an NTFS file id is 64-bit, and as a plain number
  two files made together round to the same `ino` (same size and millisecond too: the media cache re-used one upload
  for another file, and its test failed on Windows only now and then). Use `ctimeNs`, not `ctimeMs`.

## AI sales agent

- A model never carries file bytes: give it opaque per-turn handles (`ai/agent/turn-files.ts`), keep the bytes in a store made per `agentTurnTools` call, and check chat, size and sniffed type when a handle comes back. Never fetch a URL a tool returns, and fill a file's type only from schema markers (`contentEncoding`, `contentMediaType`, sibling `content_type`/`mime_type`), never from property-name guesses.
- A name the model must pass back (a file handle) has to be shown to it in the tool's own description (`Images in this chat: file_1 (image/png, 84 KB), …`, as Drive does with its labels), for extension tools too (`describedWithFiles`): the conversation only says `[image]`, and a real model otherwise says it "cannot access the attachment" and hands over. Test it with the real model and no hint in the agent's role text; a mock that passes the handle proves nothing here.
- A new per-tool field on connector agent settings must be kept by the writer that rebuilds `tools_json` (`putAgentSettings`), or the next save of another field silently drops it; and an input-typed zod default (`groupTools`) makes older callers' types fail, so type the writer's body with the optional field.

- A prompt fact like "Today is <date>" is not the clock: any AI that plans times (scheduled tasks, bookings) needs the current time and the next allowed step, or it guesses (Ask Ezy offered 6:00 PM for "1 min later").
- A read tool the assistant needs to explain the app's own actions (which scheduled task sent a message) belongs in the normal Ask Ezy turn, not only the setup turn, and the message reader must name the sender kind (`scheduledTask`); otherwise Ezy answers "why was this sent" with a guess.

- Routing an AI call to a chosen model: keep the provider's own meaning of a flag the tests and other callers read
  (`fast` on drafts, `main` on Ask Ezy as "setup turn"). AI models per task first sent every resolved model with
  `fast: false` / `main: true`, which kept behaviour but broke 25 Ask Ezy tests that detect a setup turn by `main`;
  set the flag only when the row really leaves the old default, and pass the new knob (`reasoningEffort`) separately.
- A per-task model setting is stored per connection mode and resolved at every call (the ChatGPT list is live): a saved
  model the connection no longer lists runs on the row's fallback with a warning, never on a model it does not offer.
  ChatGPT's `knownModels()` is the built-in list until something reads the live one (`resolveModel` never does for a
  known id): never call a saved id "unlisted" from a cold list; keep it and read the list (`models()`) on the screen.
- A cache flag answers one question: "ever read" (is this list authoritative?) is not "still fresh" (should I refetch?).
  Validate against the last read copy even when it is stale, refetch when it is old, and when nothing was ever read
  refuse to store an unchecked name (503) instead of accepting everything.
- A reasoning model's thinking tokens count against `maxOutputTokens`: give every call path of a reasoning model
  headroom (draft, agent turn, assistant, rewrite: `withReasoningHeadroom`), and decide "reasons" separately from "takes our
  level" (o1-mini and -pro reason but take none), or the call ends `incomplete` and fails.
- A model choice that cannot be checked yet runs on the documented fallback for that call and triggers the check;
  never let it reach a provider whose own fallback differs (ChatGPT `resolveModel` → Auto, not the row's Fast).
- Two Playwright projects on one shared e2e server must never write the same setting: let one project write, the
  other only read layout (`test.skip`/early return on `info.project.name`).

- A field added to a shared response schema that every fixture builds by hand (`Message`) is `.optional()`, not a zod
  `.default()`: a default makes the output type require it, and every web and server fixture stops typechecking (Live
  translate's `typed`/`sentOriginal` broke 20 web test files that another session owned). Clients read `x ?? default`.
- A per-person quota checked before an awaited model call is counted (reserved) before the `await` and given back
  on failure; counting after the answer lets parallel requests pass it (Live translate's daily limit). A server-held
  draft a later request refers to is bound to its owner, chat and exact input, and used once.
- A row keyed by a message id with no foreign key must follow `MessageRepo.rename` (the optimistic `local-…` id becomes
  WhatsApp's id after the send) and be in `DELETE_PLAN`; test the rename, not only the insert.
- A step that silently drops a model's result (dream mode's checks, draft and phrase filters) logs which check dropped
  it, by name and fixed detail only, never the text: with counts alone the owner's first real-model test ("Dropped by
  the checks: 1") could not be diagnosed. A dev "run now" must not share the nightly window: dream mode's started
  after the last night, so a second test run found no chats. A check on "what a change adds" must compare tokens, not
  lines: business items are often one long line, so an edit made every old price "new" and the grounding check dropped a
  correct change; numbers, contacts and names already in the old text are not new.
- Removing customer names from text the AI learns from: a whole-word match (`(?<![\p{L}\p{N}])name(?!…)`) never finds
  a Chinese name, because CJK text has no spaces ("陈明您好"), and a 3-character minimum drops most of them. Use
  `phrases/check.ts#nameMatcher` / `isPersonName` (CJK: anywhere, from 2 characters) for every new name filter.
- Ask Ezy unit tests mock the model and often `scheduledTurn` too, so only a Dev Build runs the real tool path: a new
  Ask Ezy ability gets a scripted `assist` in `e2e/agents-devbuild.ts` that calls the real tools with the field names
  their results really carry (`list_scheduled_tasks` gives `taskId`, not `id`). An unexpected tool error is logged as
  `Ask Ezy tool failed` {tool, errName}: read it before guessing why a tool "failed". To change how Ezy behaves (e.g.
  no one-choice question), fix the prompt rules or return a tool error and measure it with the eval; do not tighten an
  `AskEzyBlock` schema for it: a block that fails its schema is dropped without a trace.
- A real-model eval (`e2e/ask-ezy-eval.mjs`) reads the environment before it expects anything (agent count against
  `maxAgents` from `GET /api/ai`), and each scenario states whether a question is needed: without that it scored correct
  refusals and correct direct proposals as failures. Read the saved turns (`--out`) before calling a check a model fault.
  Give each turn its own client limit and save after every conversation: one hung request otherwise ends the whole run
  (Node's fetch gives up only after 300 s) and loses the results already gathered. Judge an answer by its structure
  (a question whose choices are chats "Name · …1234"), never by its wording ("which" vs "who should receive"): a
  wording test scored a correct run as a skipped question.

- Every AI path that ends with nothing sent (`no_reply`, a guard that silences `resolve`) must leave a team-only
  trace in the chat; a silent turn while the AI holds the chat leaves the customer waiting where nobody looks. For
  "why no reply", read the `AI decision` log line (`action` + `proposed`) before blaming the code or the rules: an
  agent's own "do not reply to yes" rule also swallows a "ya" that answers the AI's question.
- A new kind of AI turn needs its own branch in the mock model (`e2e/agents-devbuild.ts` `mockDecision`, keyed on its
  `currentSituation` field) before a Dev Build check can show it. A timer feature's Dev Build check waits for one real
  due time (the next slot a couple of minutes away, in the business zone): fake-clock unit tests never prove the timer
  starts and ticks in the running server.
- "Can the AI run a turn?" is `AiService.answerReady()`; `connectionReady()` also needs the provider's customer
  extraction (enrichment's check) and is false with mock providers. An AI send that is not a live reply (a scheduled
  task) needs its own gate in the send queue (`row.scheduled_task_id` → `scheduled.canSend`), or `ai.canSend` cancels it
  as "chat ownership changed".
- A table with a `chat_jid` or message-id column also goes into `chats/delete.ts` `DELETE_PLAN` (Delete chat;
  `chat-delete-coverage.test.ts` fails otherwise). A "remove every row of X" test can seed one row in every table
  generically from `PRAGMA table_info` with `foreign_keys = OFF` and `ignore_check_constraints = ON` (`chat-delete.test.ts`).
  A service that stores `deps.now ?? Date.now` keeps the original function, so `vi.spyOn(Date, 'now')` misses it: store
  `() => Date.now()`.
- A per-chat "does not exist" state (hidden on Log out) needs the SQL filter in every list and count, not only the
  `canOpenChat` gate: admins and the AI get scope `'all'` and Lite's one-inbox shortcut skips membership. Readers use
  `chats/hidden-sql.ts`; a socket emit for one chat goes through `toVisibleChat` and returns nothing instead of calling
  `io.to([])` (an empty room list broadcasts to every socket). Code that copies or re-keys a `chats` row builds its
  column list from `PRAGMA table_info`, and `chats/merge.ts` carries the hidden columns, so a later column is never lost.
- Removing a chat's rows does not stop a send already in flight: WhatsApp echoes it back as a live `fromMe` message,
  which starts the chat again unless ingest drops that id. A file named after a key (avatar `sha256(key).jpg`) moves
  or goes with its row on a re-key. Safety checks fail closed: an unknown value (a hidden chat's number) never
  matches, and a hold buffer that is full drops what cannot wait instead of handling everything at once.
- A migration that adds a table also needs: an entry in `lite-import/merge-tables.ts` `TABLE_PLAN` (merged or a skip
  reason), its undo in `lite-import-merge.test.ts` "migrates an older Lite copy", and `chats/merge.ts` when it holds a
  chat key. A new `/api/ai…` route goes into the `ROUTES` table of `test/ai-routes-access.test.ts` (admin-only and
  Origin checks), and a second path parameter is named `:id` (the table's normaliser). Test service code by parsing bodies through the zod schema (`Schema.parse`), never passing raw objects: the
  defaults (`enabled: true`) only exist after the parse.
- A connector tool that writes into a customer-visible business system (a sheet row, a calendar event) must store the
  customer's text as data, never as something the other system runs: Google Sheets `append` with
  `valueInputOption=RAW` (USER_ENTERED would run `=HYPERLINK(…)`), and pin it with a test that writes `=…`. When an
  admin switch allows USER_ENTERED, escape every value that is not the AI's own allowed formula with a leading `'`,
  auto-filled ones too (a WhatsApp push name can be `=IMPORTXML(…)`), and check formulas fail closed (URL anywhere,
  blocked function names and name parts), with a test per escape path.
- A schema bounder that copies only `properties` turns a free-form map (`type: object` + `additionalProperties`
  true/schema, no fixed fields; zod `z.record`, e.g. Notion page properties) into an empty object, and the argument
  cleaner then drops every key silently. Keep maps as maps with their own bounds (keys, key/string length, list
  items, depth; past a bound refuse, never cut), validate values against the value schema, keep fixed-field levels
  closed, write map keys with `defineProperty` (`__proto__` is data), and test the bounder and cleaner together on a
  real partner's schema shape (`connectors/mcp/mcp.ts#boundedNode`, `guards.ts#cleanArgs`).
- A connector tool that acts on a chat's file lets the model choose a **label** of files the server listed (this chat's
  inbound files, its senders), never a message id, link or path from the model; the server maps the label back and
  re-checks Safety, size and duplicates (`connectors/google-drive/tools.ts`).
- A new `AiToolUsedPayload` field must also be copied in `chats/service.ts#addAiToolUsed`, which builds the stored
  payload field by field; otherwise the chat line silently loses it.
- Test media with a spoofed name (right-to-left override, `…\u202egpj.exe`) is rated High by WhatsApp Safety at ingest:
  use plain file names in fixtures unless the test is about Safety (then assert `levelOf`, no mock).
- Parallel feature sessions pick the same next migration number: before naming `0NN_*.sql`, check the open PRs'
  `db/migrations/` too; the PR that merges second renumbers its file (and its tests that drop tables by number).
- A Lite → Enterprise import test that fakes "an older Lite" by dropping the newest tables must be extended with every
  new migration's tables, or it fails with "table already exists" (`lite-import-merge.test.ts`).
- A sentence about server behaviour in `CORE_RULES` steers the model for every agent and switch: "a thanks
  gets a 👍" made switch-on agents close silently instead of with a closing line. Put switch-specific
  behaviour only in the per-switch block (`RESOLUTION_RULES_ON`/`_OFF`); unit tests pass either way, only
  a real-model eval (`e2e/devbuild-resolution-eval.mjs --baseline`) shows it. Rule checks miss bad words (a
  server-side fixed English re-ask passed "stays open"): read the saved conversations, and before trusting a
  new judge question run it on a saved run that has the fault (`eval-judge-jev.mjs`: 0.01 there, 0.93 fixed).
- A fixed rule in `CORE_RULES` that says the admin's rules "never override" it silently beats the admin: the model
  handed over a consultation request as needs_action against saved "never hand over" rules because the core listed
  "book" as an action. Keep built-in hand-off reasons narrow, state which ones the business rules may rule out
  (only safety/sensitive cannot), and pin repro prompts with a rule-following stand-in model plus a bite proof.
  A change to the prompt layout or the `/api/ai` routes also breaks the pinned tables elsewhere
  (`test/ai-prompt-agents.test.ts` cache-prefix bytes, `test/ai-routes-access.test.ts` route list): run
  `npx vitest run packages/server/test/ai-*` before pushing, not only the files you edited.
- SonarCloud's gate also scans `e2e/` scripts: a CLI argument used as a `spawn` cwd or path is a path-traversal
  vulnerability (security rating C fails the gate) and copied API/check helpers push duplication past 3 %.
  Validate such paths (realpath + the expected package inside) and import the Dev Build helpers from
  `e2e/devbuild-client.mjs` instead of copying them.
- Never append fixed text to a model reply (a check-in line, "closing this chat") without a per-agent switch, and
  never treat a "yes" as a confirmation when it carries new facts: a "yes we are in Malaysia" to another question
  closed a live lead. Resolution guards must check what else the message says, not only how it starts.

- Every path that stops the AI in a chat must also leave a human owner or an unassigned chat: a phone reply
  (`fromMe`, no `sentByUserId`) only paused the AI, the chat stayed assigned to it, and later customer
  messages reached nobody. When you add a stop condition, test the next inbound message too.
- A send-time guard for automatic AI replies (`canSend` in `sendJob`) runs on every queue attempt, including a
  person's Retry: the AI marks the question answered when WhatsApp first takes the reply, so a later ERROR ack
  (e.g. Baileys `smax-invalid (479)` on a fresh encryption session) left an AI reply that no Retry could send.
  Exempt explicit human actions from automatic-reply guards, and test Retry of a failed AI message. The same
  guard lets an AI reply out only while its customer message is unanswered (`eligible`): send first, then set
  `last_replied_message_id`. "Did the team act since?" queries must skip the AI's own messages
  (`sent_by_user_id = AI user`); a phone message (`sent_by_user_id` NULL) counts as the team.
- Core AI rules stay connector-neutral: a connector's "skill" is its tool descriptions and result notes, plus
  server guards in its own module; never a tool or connector name in `CORE_RULES` (one general rule covers tools
  that make a change). Details the AI passes to such a tool must be checked against the customer's own messages
  or the saved contact, so the model cannot invent them. A write tool's "when to call" must name the exact
  trigger: "every customer with a real buying interest" made `add_lead_row` fire on a price question.
- AI text that may reach a customer and is built from chat data (phrase lists, drafts) gets its name filter
  from every customer of the inbox, not only from the chats it read: a model can still write a name it saw
  elsewhere. Read the first real build's output before calling it done (it showed copied note lines).
- A prompt rule about a message property the text does not show (forwarded, quoted, edited, deleted) cannot work
  unless the input marks it: enrichment's "skip forwarded details" had no effect because the forwarded mark was not
  sent. Enforce such a rule on the server (skip the message) and mark the property in what the model reads.
- Ask Ezy's history is text only: whatever a block asked or proposed (question choices, a pending proposal id) must
  be written back into the assistant's history line, or a tapped choice reaches the model without its question. Ids
  in history are hints only: the server reads proposals from its own store, and chat ids a proposal names come from
  the look-ups of the same answer, never from history. An eval or script that drives `/api/ask-ezy` must build
  history the same way (`answerForHistory`), or it tests a harder case than the app and reports false failures.
- An AI SDK turn with `stopWhen: stepCountIs(n)` and a structured `output` must forbid tools on step n
  (`prepareStep` → `toolChoice: 'none'`): a tool call on the last step leaves no answer
  (`AI_NoOutputGeneratedError`), which the person sees as "the provider did not respond". Size n from a real
  turn's log, not a guess: an "improve the agent" turn needs agents, setup, context items, one or two tests and the
  proposal (7 tool steps), so 6 cut it off.
- Every AI connection (ChatGPT sign-in, OpenAI key, Claude key) bounds a whole turn to 60 s for customer replies; a
  feature's own longer budget means nothing unless it passes it down (`AiAssistCall.timeoutMs`). Look for the
  smallest bound on the path before raising one (the owner's question died at 61 s under a 150 s budget). A
  streamed answer that may stay silent over 100 s needs a keep-alive line, or the Cloudflare tunnel closes it.
- Before speeding up an AI turn, trace each model call (ms, input, cached and output tokens, tools asked for): the
  Ask Ezy trace (`ask_ezy_call` lines) showed the prompt cache already covering 65-95 % of a small input, and the
  time going to output tokens (~45 a second; a long text written twice, to test and to propose) and to one model
  round trip per data read. Hand back ids instead of making the model repeat content, and push small common facts:
  find → replace edits with a `draftId` for the test and the proposal cut the written tokens from ~700 to ~180 and
  the turn from 36 s to 26 s. Run a test's before and after at the same time in one tool call.
- A design kept only in `docs/features/<x>/design.md` disappears with the five-folder retention (AGENTS.md still
  pointed to the pruned Ask Ezy design): keep a core feature's decisions in a lasting `docs/<feature>.md` with a
  decision log, and point AGENTS.md there.
- "Propose after testing" is not enough for a model: it tested the change and then offered "Want me to propose
  this?" as a follow-up chip, so the admin saw no Apply button. Say "propose it in the same answer; never end with a
  question instead of the proposal", and judge an improvement turn by its blocks (`change`), not its text.
- A strict JSON schema does not stop the ChatGPT backend from writing a valid answer and then more text (1 in 5
  "improve <agent>" turns: `AI_NoObjectGeneratedError`, finish `stop`). Log the answer's shape, never its text
  (`answerShape`: empty / json / text_then_json / json_then_text / not_json), and take the complete object out of
  the refused text (`answerFromText`) before failing the turn; a retry would cost a model call.
- A hand-over tool's description (e.g. `start_setup`) must match the prompt's trigger word for word: "create or change
  an AI agent" in the tool sent "improve <agent>" to the setup turn, while the prompt meant only new agents and tasks.
- Anything a person waits for (completions, Ask Ezy turns of 2–3 tool rounds: 13–23 s on the workhorse, 8–13 s
  on `gpt-6-luna`) needs the connection's fast model, never the saved workhorse: ChatGPT `gpt-6.1-sol` took 3–9 s per structured answer (0 of 10 completions shown in 0.1.58),
  `gpt-6-luna` 1.3–2.2 s. The account's model list (`~/.codex/models_cache.json`) shows each model's purpose
  and reasoning levels; measure options with direct timed calls before choosing.
- Test typing features with person-like timing (120–260 ms a letter, pauses after words, stops inside a word),
  not `fill()` plus a long wait: people type on during a 1.5 s model call, so a design that cancels on every
  key never shows anything. Keep the request while the text extends it and show the part still ahead.
- When a grey-text check "never" sees the overlay, check the check: `className.includes('hidden')` also
  matches `overflow-hidden`. Look at the screenshot before believing a timing table.

- Ready-made Business context (templates) uses blank fill-in lines (`Opening hours:`), never sample
  values or `[your price]` placeholders: the AI repeats a placeholder as a fact, but a blank line is no
  fact, so it hands over. Build template instructions as the type's tested text plus a short business
  part, and test the length limits in every language. A Custom template has no starting text: its business
  part is the whole role (no leading blank lines, no sales/FAQ text). A template that changes how an agent
  works (Claims: groups only) flips switches only on a new agent; an existing agent gets a note, because
  turning direct chats off hands its open chats back. A text naming a sheet tab keeps the tab's real name
  in every language, and its test accepts the language's quotes (zh-CN writes “Claims”).
- An MCP tool that writes text a person reads in a box must say the format: AI assistants hard-wrap long
  text at about 60–80 characters, and the box shows every line break, so rules looked cut short. The
  `update_ai_setup` description and `text` field say "one line per paragraph or list item".

- A choice offered only on create (an agent's Sales / FAQ / Custom type) is out of reach when the edition
  allows one item that cannot be deleted (Lite: one agent, `last_agent`), and for every upgraded install whose
  item was created by a migration. For each create-only field, ask "can this user ever create again?"; if not,
  it must also be editable.

- A key check maps each provider status on its own: a **400** from Anthropic is the account (e.g. "credit
  balance is too low"), not the network, so it must never read "could not reach". Read only the short
  error object of a 400 (type for the log, the message only matched), and before blaming the code send the
  same request with a fake key: a 401 proves the request shape is right.

- Claude 5.5 models think adaptively, and thinking tokens count toward `maxOutputTokens`: with the default
  effort a 2,000-token reply could stop early, parse as malformed and hand the chat over. `ai/claude.ts`
  sends `providerOptions.anthropic.effort = 'low'` (`CLAUDE_EFFORT`); raise it only together with the cap,
  and check a new provider's hidden token use before setting a reply limit.

- A migration that splits one owner into several (one AI member → one agent per inbox) must also move what
  the old owner holds (assigned chats, pending state) to the new owner of each scope, in the same
  transaction; otherwise those chats stay with an agent that never answers them.
- A Dev Build check of prompt wiring needs no real model: a mock provider that answers with what it
  received (`e2e/agents-devbuild.ts`: name, guardrails first, `MARK-…` words per knowledge part) proves
  isolation and order end to end; a data-moving migration is also checked from the installed release
  (`ELECTRON_RUN_AS_NODE=1 "<install>\EzyChat Lite.exe" …\server.cjs --data <temp>`), then the branch on
  the same temp folder (`e2e/devbuild-agents-upgrade-check.mjs`). A mock that decides from `prompt.input` alone never
  sees the hand-off rules or the instructions: they are in `prompt.instructions`, so match on both. A check that seeds
  a "source" message inside a chat the feature reads makes that message a real input: seed it in a chat outside the
  feature's scope (dream mode learned a forward's source text sent as a team reply in a take-over chat).
- When one thing becomes many (one AI member → one agent per inbox), every extension slot keyed by
  kind (`agentSections` with `agent: 'sales'`) must also get the instance id, and the screen review must
  include an Enterprise Dev Build: its Connectors card named the inbox-1 agent on every agent page, which
  no Lite test or Lite screenshot could show.
- A soft-deleted user (a deleted AI agent) leaves Members and assignee lists, but name lookups for old
  messages (directory, MCP) must still include it, flagged (`aiDeleted`), or its history turns nameless.

- Every behaviour the admin instructions may ask for needs a decision the schema accepts: "do not reply to
  ok/thanks" with no silent action made the model send an empty reply, which failed validation and handed
  the chat over as `ai_unavailable` (~2 % of turns). Never wrap a failure without keeping its kind, original
  class and status for the log, or every cause looks like the same plain `Error`.
- Diagnosing a live hand-off: the installed service's log (`C:\ProgramData\wa-team-inbox\logs`, Enterprise
  `C:\ProgramData\ezychat-enterprise`) is admin-only; the owner's downloads land in `D:\Downloads` (read the
  Windows Downloads folder setting, not `%USERPROFILE%\Downloads`). Read it with a read-only filter script started by
  `Start-Process powershell -Verb RunAs -Wait` (the owner clicks Yes) that writes the matching lines there; filter by
  `"inboxId":<n>` and close/reconnect messages with no per-file line cap (request lines flood any cap), and remember
  each line appears twice (pino file + WinSW `out.log`). An `AI decision` with `toolCalls: []` where a
  connector tool was expected means the agent was not offered it: check that agent's own connector settings. Start from the chat history (MCP `get_chat`: hand-off reason + timestamps; a few seconds
- A silent `no_reply` must never leave a chat that nobody closes: a plain thanks (`looksLikeConfirmation`)
  after the AI's own answer or resolve gets a 👍 and a resolve, whatever the resolution switch. When you add a
  condition to such a path, check every switch combination: #232 ran only after an AI resolve, which #230's
  default (switch off) never makes. Keep confirmation filler words broad ("thanks a lot" counted as new facts).
- A service that saves `Date.now` as a reference (`deps?.now ?? Date.now`) ignores `vi.useFakeTimers` set up
  later, so its rows and the faked rows of other services are on different clocks. Fix it in the test (swap
  in the service with `{ now: () => Date.now() }`), not in the service: a test-only edit to a critical file
  (`chats/service.ts`) makes the release review demand a real-part test.
- Diagnosing a live hand-off: the installed service's log (`C:\ProgramData\wa-team-inbox\logs`) is
  admin-only. Start from the chat history (MCP `get_chat`: hand-off reason + timestamps; a few seconds
  between claim and `ai_unavailable` = a fast provider error, not a timeout), then ask the owner for
  Admin → Audit → **Download logs** (redacted zip, no admin shell) and read the `AI answer unavailable`
  line (errName, status, finishReason; no message text). Never hand the owner admin-shell commands for it:
  long one-liners wrap and break when pasted, and `*.log` under `C:\ProgramData\wa-team-inbox` matches the
  WinSW wrapper log first (filter `server*.log`).
- Models write Markdown (`**bold**`); WhatsApp bold is `*one asterisk*`, so `**x**` shows stray asterisks to
  customers. Tell the prompt the WhatsApp format and clean the reply before sending; never trust either alone.

- A prompt change made for an edition (e.g. look-up wording) also changes every Lite reply: rerun the full
  Lite suite and a real-model `e2e/devbuild-ai-check.mjs` run on Lite before merge.

- Measure AI speed from the `ai_turn` log line (source live/try, `ms`, `stepMs` per model step, `steps`)
  and `ai_tool_call` ms, never by feel: a look-up turn is two model steps, and the tool itself is usually ms.

- The empty-Business-context rule lives in three places (live reply, `tryAnswer`, `saveMember`) and the
  prompt says "only the supplied business facts": all four must count extension look-ups as a fact source,
  or connector-only agents hand over without calling a tool.

- A turn rule the core applies to its own tools (look-ups only in groups, scheduled tasks, Try it) must also
  reach extensions as data (`AgentToolsInput.lookupsOnly`), computed fail closed in one place
  (`agentTurnTools`): only an explicit `false` with a chat and a non-look-up core turn grants writes.

- Rank new AI features from the real inbox, not guesses: MCP `get_stats` hand-off reasons (missing facts =
  look-up connectors, needs action = action connectors), then a read-only subagent classifies recent chats and
  reports only counts and paraphrased situations, never names, numbers, emails or verbatim personal data.
- For AI connectors to outside systems, use the AI SDK MCP client (`createMCPClient` from `@ai-sdk/mcp`:
  HTTP transport, OAuth `authProvider` or headers, redirects refused by default) and pass `client.tools()`
  to the agent turn; do not hand-build HTTP tools. Allow only admin-enabled look-up tools.
- ChatGPT sign-in needs loopback port 1455 (fixed by the OAuth client). Any program can hold it, including a
  Docker container that publishes 1455: find it with `Get-NetTCPConnection -LocalPort 1455` and
  `docker ps --filter publish=1455`. Error copy must name the port, not guess Codex/OpenClaw. The port is
  not configurable (OpenAI accepts only `http://localhost:1455/auth/callback`); when it is busy, continue in
  paste mode (the admin pastes the final address; PKCE makes the code useless to the port holder).
  Docker holds a published port for as long as the container runs, even if the app inside listens only
  during sign-in: never publish 1455 permanently; use paste mode in containers.
- Profile extraction retains a bounded new-message batch during bursts, but drops cancelled batches
  after off/connection changes. Bind each field to a source and recheck staff edits and identity routing
  at the atomic save/audit; latest-only work loses split details and revived work ignores human decisions.

- Anything an outside assistant can change that reaches customers (AI instructions, rules, context)
  is versioned on every save, app saves included, with a baseline of the replaced text, plus an
  audit row naming the token and its reason and a per-token rate limit: the assistant also reads
  customer text, so a crafted message could steer a change. When a feature makes a "read-only"
  promise untrue, fix every place that states it (app copy in all locales, public guides) with it.
  A write tool validates with the app's own limits (service methods trust callers), and any tool
  whose output an assistant must send back whole (replace-all text, restore) returns it in full via
  pages (`offset` / `nextOffset` / `lastPage`, by code point), never silently truncated.
- To compare hand-off rules (`try_ai_reply` with a draft), test with facts the business context
  contains: an unknown item hands off as `missing_facts` before any rule is weighed, so both rule
  sets look the same and the test proves nothing.
- Features that connect outside AI tools are vendor-neutral in name and copy ("AI assistants", MCP),
  never one provider's name; state which clients a given auth method actually supports.
- An MCP tool that returns MCP content (an image) sets `content` in its `ToolRun`; keep it out of `INBOX_TOOLS` (Ask
  Ezy reuses those as AI SDK tools and only passes JSON). Safety checks run before the type check, so a
  `cantInspect` ZIP or a High file answers "locked", never "not supported".
- `extractKnowledge` refuses > 10 MB, > 100 pages and > 100,000 characters and throws `NO_READABLE_TEXT` for a
  scan: a reader that wants "no text" as a result matches that constant, never the message wording.
- A new MCP tool must be added to every exact tool-name list in the tests (`mcp.test.ts` and
  `mcp-ai-setup.test.ts`): grep `server/test` for an existing tool name before pushing.
- The server applies a token's scope change on the next call, but MCP clients cache `tools/list` until
  they refresh or reconnect: tell the owner to refresh the connection (same token) after a change.
- MCP analytics are aggregated on the server (`get_stats`, `get_activity`), never left to the model
  paging through `get_messages`; define every derived metric in the tool description (e.g. "new
  conversation = customer message after 12 h of silence") so the client cannot guess its meaning.
- Any paid model call started from the UI is cancellable end to end: the page aborts its request when
  the user closes or replaces it, and the route aborts the provider call when the client disconnects.
- AI SDK on the Responses API (`ai/agent/models.ts`): with `store:false` also `include`
  `reasoning.encrypted_content` (else `item_reference` to unkept reasoning ids → HTTP 404); lift the
  SDK's `system` message into `instructions` (cache layout; the ChatGPT route rejects `system`); set
  `maxRetries: 0` (it retries twice by default); pass only our fixed error messages (HTTP ≥ 400).
- Agent turns: bound the whole turn (all steps), not each model call; and give Try it the same tools
  as live replies (minus chat-bound ones), or it stops testing what customers get.
- A time a model passes to a tool is checked for ISO shape before `Date.parse`: V8 parses loose text
  ("tomorrow at 10") to a number, so a guessed time slips past a NaN check. Book only a time the server
  itself offered in that chat (stored offer + a customer reply after it), never the model's own pick.
- Tests that ingest many messages under frozen fake timers must tick the clock between them: equal
  timestamps reorder by id and can push the message being answered out of the last 20.
- Vitest fake timers do not control `AbortSignal.timeout`: bound a call that a test must time out with a
  `setTimeout` that aborts an `AbortController` (cleared in `finally`).
- Prompt/AI-behaviour changes are proven by mock-provider tests only: report them as "untested against
  a real model" and offer the owner a Dev Build check (fake WhatsApp, demo data, the owner's own key).
  Use `e2e/devbuild-ai-check.mjs` (demo chats belong to people and a hand-off ends the AI's turn, so
  each scenario gets a fresh number) and log every run in `docs/dev-build-checks.md`.
- Ownership follows who handles the chat: a teammate's inbox reply claims an unassigned chat and takes
  over an AI-owned one (the AI then stops); it never takes a chat from another teammate, and phone-app
  replies assign nobody. Pausing the AI without moving the owner left a stale AI chip.
- The model proposes, code decides: guard every action (resolve only after a customer confirmation;
  objections keep the chat open).
- When the AI promises a human follow-up, the code hands the chat to the team. Questions about X stay with
  the AI; requests to do X (order, book, pay, cancel) are handed off and never resolved.
- Prompt caching: instructions stay static; per-call facts (date, time, state) go in the last input block;
  cache keys come from a stable install id + model, never customer data. Only `GUARDRAILS` is a shared
  prefix for a new kind of AI call: `CORE_RULES` holds the agent's decision format and hand-off rules, so a
  call with another output (drafts, rewrites) needs its own fixed rules block instead.
- A human takeover can land mid-generation: abort, invalidate queued replies, and recheck ownership and
  the latest customer message right before sending. Notify automation on live receipt, before media
  downloads.
- Provider and member settings have separate write schemas; reset the model when switching providers and
  validate before saving; keep drafts local while polling.
- ChatGPT OAuth: refresh tokens rotate (reuse stored tokens newer than the failed ones; single-flight is
  not enough); offer a paste-the-callback fallback for tunnel/LAN admins; classify blocked responses
  (403/404/HTML) as a connection state, then stop claiming and release chats silently.
- The ChatGPT sign-in takes text and images but no audio: Codex `input_audio` returns 400 "Audio input
  is not available", `input_file` rejects audio MIME types, and the web dictation endpoints
  (`/backend-api/transcribe`) answer 403 `cf-mitigated: challenge` even with the Codex CLI fingerprint
  (the Codex desktop app's dictation passes only with native device attestation; Hermes abandoned this
  route, OpenClaw's broke) — never fake attestation or work around bot challenges — and the Codex CLI's
  speech engine (`thread/realtime/*`, incl. its transcription mode) refuses ChatGPT login: "requires API
  key auth". Speech-to-text needs an OpenAI API key. Spike a provider capability with one live call first.
- The AI is notified before live media downloads (300 ms debounce once it owns a chat): wait for a
  `pending` customer image (`message:new`, bounded) before calling it unreadable; trust the file's
  bytes, not the declared MIME. Async `fs/promises` reads stall under `vi.advanceTimersByTimeAsync`.
- Fastify routes capture `ctx.services.*` when the app is built. Replace a service in a route test
  inside `makeTestApp`'s `beforeBuild`, never afterwards, or the route keeps the real service (that
  once sent a real OpenAI request with a placeholder key).
- A route that calls an outside service takes its client from an optional `ctx.services.<name>` slot
  (e.g. `aiKeyTest`), set in `makeTestApp`'s `beforeBuild`, so tests never reach the network.
- An API key test treats only a 401 as a bad key: a 403 (restricted key, region block), 429 or
  network failure must still let the admin save. e2e and screenshot scripts answer every model-backed
  route in the browser with `page.route` and demo output (`POST /api/ai/connection/test`,
  `/api/chats/:jid/ai/suggestions` and `/ai/complete`), so a real screen runs without any model call.
- Voice notes are transcribed before the AI decides (bounded wait on `pending`); an untranscribed
  one gets one "please type it" reply, and the code, not the model, hands off a repeat. The
  model's structured output has no `unsupported_message` reason, so the server maps it.
- A server guard that compares a tool's earlier result with "the customer wrote since" must accept any
  earlier offer, not only the newest: real models call the read tool again in the turn that acts
  (check free times, then book), which records a newer offer after the customer's answer. Mock-model
  scripts must include that re-check, and test against real Google/model in the owner test env.
- Prompt layers: safety rules live in the fixed system prompt and state that administrator instructions
  never override them; editable instructions hold role, scope and style only, company facts go in the
  Business context, and hand-offs are structured actions, never text markers (they would reach the
  customer).
- Data shipped inside the app (a built-in fallback list) uses `minAppVersion: '0.0.0'`: unit tests run as
  `0.0.0-test`, so any higher minimum marks the built-in entries "needs update" in tests and Dev Builds.
  In the published list (`ezychat-connectors`), `minAppVersion` is compared with each edition's own version
  (Enterprise 0.1.22 while Lite is 0.1.71): never put a Lite version on an entry for both editions; a
  `builtin` entry keeps `0.1.0`, because an app without that connector skips it anyway.
- Server unit tests may import an `e2e/` helper only as `.mjs` with a `.d.mts` type file: a `.ts` file outside
  `packages/server` breaks its typecheck (TS6059 rootDir).
- Never trust a model to continue "exactly where the text stops": ask for the whole current sentence and cut the
  typed part on the server (`continuationOf`: longest typed end from a word start, case and spaces ignored), so the
  grey text never repeats what was typed and the space after a finished word comes from the model's own sentence.
- Code that assumed "the AI only talks in direct chats" breaks when groups get AI answers: an AI send must not
  claim a group (`claimOnReply`), pause/cancel logic keyed on the chat (`onChat`) must skip groups, and tools that read
  the customer profile need an empty contact in a group. Grep for `type === 'dm'` assumptions before widening a path.

- A per-item helper built on a list helper that filters (`conversation([message])[0]!`) crashes on the filtered
  item: use `flatMap` so the helper keeps the filter. A deleted group message broke every live group AI turn.
- A draft prompt that tells the model to use a value (a group member's name) must put that value in the fact-check
  `sources`, or the number check drops correct drafts ("Kopi88 Ali"). Group prompts send no customer details.
- Connectors are use-case agnostic (owner rule, `docs/connector-design.md`): a connector page holds only access (resource, one switch per capability), the agent's instructions say when, why and what for. No use-case settings on a connector page (file types, folder schemes, example instructions, "leads"/"claims"); tool names and descriptions are generic and built per turn from the agent's allowed resources; guards cover safety only.
- A provider mode whose request format is undocumented for a content type (ChatGPT backend and PDFs) gets a text fallback, never a guessed part type.

## Desktop and web UI

- A length rule on a form that another service also checks (Send feedback → licence portal `/v1/feedback`) is relaxed in the receiver first, deployed, then in the apps; otherwise the app accepts what the receiver still answers 400 to.

- A link or label built from a URL id (`&agent=3`, `from=agent:3`) is checked against the same list the page uses
  for its fallback (one shared helper, e.g. `wayBackAgent`), so a stale id never links one place while the page shows
  another.
- Before building a requested screen, grep the page for it: the agent page's Connectors card (`AgentConnectorsCard`) already existed when it was asked for again; the gap was wording and a way back, not a new card. Sibling tests (`GitHubPage`, `GoogleDrivePage`, `GoogleSheetsPage`, `SqlAccountPage`) assert the card's hrefs and copy, so run all of `admin/connectors` after a change to it.
- Before adding a contract field for a web-only link or label, check what the client already loads (the team
  directory carries `kind`, `aiAgentId`, `aiDeleted`); add to `packages/shared` only what no loaded response has.
- A tappable element inside a swipe/long-press surface (a link or button in a message bubble) checks the surface's
  `wasGesture()` in its `onClick` and drops the click, and a real `<a>` there also blocks the touch link menu
  (`onContextMenu` for touch, `-webkit-touch-callout:none`); never let `overflow:hidden` on a parent clip its focus
  ring. A 44 px hit area for a small label next to other tappable content comes from the label's own row height, never
  from an `after:` box on a `relative` element: that box paints over the unpositioned siblings and steals their taps
  (a link at the start of the message text opened the agent page).
- A glyph a platform lacks (flag emoji on Windows) is fixed with a self-hosted `@font-face` in `index.css` limited by
  `unicode-range` and put first in `--font-sans`, its `src` a package path (Vite resolves it; `build-web-lib.mjs` moves
  it out as a file for Enterprise), never a polyfill's CDN default (CSP `font-src 'self'`). Prove it in e2e through
  `document.fonts` status and a canvas colour check, not a screenshot; and never assert a page-wide "nothing loaded
  yet" state there: the three projects share one server, so a parallel project's chat may already be on screen.
- e2e specs run in parallel on one server: never change shared team state a spec does not own (the AI connection, a
  team switch) even with a restore at the end; another spec reads it meanwhile (AI models' spec switching to ChatGPT
  broke `ai-member.spec`'s saved-key check). Work on whatever is saved, or use a separate e2e project/port.
- Never start the app with `Start-Process -WindowStyle Hidden` or `windowsHide`: Windows applies that show state to the
  app's first window, so the first `show()` leaves it invisible (measured: hidden start → invisible, a second `show()` →
  visible). Windows the user must see go through `window-show.ts#showWindow` (shows again when still invisible). The
  relaunch script is written by the OLD app, so a broker fix helps only from the next update; the app-side fix helps at once.
- Never key a non-list query under `['chats', …]`: `upsertChatInCache` rewrites every query there as a chat list
  (`setQueriesData`). Give a count its own key (`qk.unreadChatCount`) and invalidate it in `refreshChats`, so it stays
  live with the list's 50 ms batch and no new socket event.
- A component added to an always-mounted shell (rail, tabs) runs in every test that renders `App`: hooks it uses
  (`useUnreadChatCount`, `useAuth().isAdmin`, `user.displayName`, `DesktopUpdatePanel` via `AboutDialog`) must be in
  those tests' mocks, or the ErrorBoundary hides the page and dozens of unrelated tests fail at once.
- In a Playwright check, `waitForURL` resolves before React draws the new page: read `aria-current`, a dot or a
  heading with a retrying `expect`/poll, never one `getAttribute`/`isVisible` right after the URL changes. The same
  race hits `if (await locator.count())` right after `goto`: wait for the shell (`hasRail` in `e2e/helpers.ts`) first,
  and use `openAccountItem` / `signOutFromInbox` instead of clicking the account menu (phones have none).
- Login returns to `state.from`, the page where the session ended: a page where people sign out (`/account`) must
  never be a return target (`safeFrom`), or the next person signs in to someone else's last page.
- Judge e2e failures on a full run, not a subset: some specs depend on another spec's data (`reports.spec` counts a
  new customer only after the number's first stored message, so alone in fresh data it reads 0; in a full run it can
  also fail when another spec adds a customer between its API read and its page read). Rerun failed specs
  to iterate, then one full run decides.
- In screen scripts, scope action buttons to the page content (`getByRole('main').getByRole('button', { name,
exact: true })`): on admin pages a bare "Log out" also matches the account menu's sign-out, and `.first()` signs
  the script out. A confirm dialog may be an `alertdialog`, so wait for either role.

- The web app also runs over plain `http://` on the LAN, which is not a secure context: `crypto.randomUUID`,
  `crypto.subtle`, clipboard writes and service workers are missing there. Make ids with `lib/random-id.ts#randomUuid`
  (or `newClientId`), never `crypto.randomUUID()` directly or `Math.random`; feature-check any other secure-only API. One call in an always-mounted host (e.g. `FeedbackHost`) blanked every
  LAN sign-in for six releases: a web change that adds a browser API gets one Dev Build check over `http://<LAN IP>`.
- A web push `badge` must be a white shape on a transparent background (`public/badge-96.png`): Android draws it from
  the alpha only, so a full-colour app icon becomes a white square. `notification-badge.test.ts` checks it.
- A list or panel component whose tests render it without an auth provider reads the signed-in user from the props it
  already gets (`directory.me`), not from `useAuth()`: a new hook there breaks every existing test with "No
  QueryClient set".
- The persisted query cache (`api/query-persist.ts`) saves with a delay, so a reload can restore state from before the last mutation: never persist state a route guard acts on in a transitional form (e.g. `mustChangePassword`), and when an e2e step reloads right after a mutation and lands on an old page, suspect the restored copy first.

- A live event that patches a react-query cache must handle "no data yet" (a first fetch in flight): `setQueryData` on an empty entry is a no-op and a plain `invalidateQueries` does not restart a fetch that has no data, so `cancelQueries({ revert: true })` first (`upsertMessageInCache`).

- Every round trip counts over a slow tunnel (~0.7 s each): the live connection reloads every query when it joins,
  so a list already on screen waits for that reload (with a short fallback) instead of loading itself; an infinite
  list reloads every loaded page, so persist and restore page 1 only. One open loaded `/api/chats` up to 6 times.
  The PWA caches (`sw-routes.ts`) never store a `no-store` answer, are cleared at sign-out and on a user switch,
  and a media file is cacheable only once WhatsApp Safety's AI check has answered (`safety.cacheable`).
- A WhatsApp block belongs to one inbox (one WhatsApp number), but `safety_numbers` is keyed by the customer's
  `wa_jid`: record `blocked_inbox_id` and ask `isBlocked(waJid, inboxId)`, or a block on Sales silences the AI and shows
  "blocked" in the same customer's Support chat. Blocking from the chat moves the chat's flagged items like Admin →
  Safety (open → blocked → reported/open); a new field in a shared response gets a zod default.
- A list row with a label and action buttons (join requests, approvals): keep a phone number `whitespace-nowrap` and the
  buttons in one `ml-auto shrink-0` group, so a narrow panel moves the whole group below instead of truncating the
  number or putting one button per line (a `min-w-*` on the label did the latter at 360 px).
- Screen-review states the fake WhatsApp cannot produce (offline with a cached panel, another connection type's
  capabilities, a 422 from WhatsApp) come from `page.route` on that one GET/POST in the capture script, with the real
  app rendering them (`e2e/group-management-screens.mjs`); never add a dev-only server switch just for screenshots.
- Jumping to a message that may be on an unloaded page: ask the server where it is (`…/messages/:id/locate`: found +
  newer count) before paging, so a missing original costs one request instead of loading all history, and bound the
  paging (`QUOTE_JUMP_MAX_PAGES`). Key a scroll request by `seq:id`, not object identity, and retry it on each `items`
  change until the row is rendered. In e2e, find bubbles by `data-message-id`: a reply's bubble also contains the
  quoted text, so `hasText` matches both.
- A dialog whose body holds buttons (show details, add files, remove) uses a plain container, not a `<form>`: shadcn
  `Button` defaults to `type="submit"`, so every toggle sent the report. Send stays an explicit button in the footer.
- A route that takes several files reads `req.parts({ limits: { files: N, fileSize } })`: the app-wide multipart limit
  is 1 file and a second file resets the connection, which the browser reports as "cannot reach the server".
- Show customer PDFs with pdf.js on canvases from bytes we `fetch` (`lib/pdf.ts`), never by serving `application/pdf`
  inline or in an iframe: the media route keeps PDFs as `attachment` + sandbox CSP, Chromium's own viewer is blocked in
  sandboxed frames and missing on phones. Load pdf.js and its worker (`?url`, `worker-src 'self'`) lazily, check
  `%PDF-` before parsing, keep `enableXfa: false`, draw only pages near the screen, and close via the loading task
  (pdf.js 6 has no `PDFDocumentProxy.destroy`). A new computed `fetch` in `apps/web` needs a line in the contract
  test's `REVIEWED` list.
- A page that counts across inboxes (Reports, its Safety section) takes one optional `inbox` query param and the page's
  picker passes the same choice to every section; a section left on "all" next to a one-inbox total misleads.
- A UAC prompt started by the hidden runner (`runElevatedWindows`: `Start-Process -Verb RunAs` from a
  windowless PowerShell) can open behind the app window: the owner saw only "Waiting for Windows". Every
  screen that waits for it says where to look (taskbar shield, Alt+Tab).
- Mock screenshot scripts that need the AI to hold a chat must switch the AI member on first (`GET /api/ai`, then
  `PUT /api/ai` with `{...settings, enabled: true}`; an earlier run can leave it off and the assign answers 400), and
  scope a select to its container (`page.locator('header').getByRole('combobox')`): the chat list's inbox filter is
  the page's first combobox.
- An e2e assignee check on the shared e2e agent proves nothing: it has no AI connection, stays off, and an off AI is
  never offered anyway. Cover assignee filters with `buildDirectory` unit tests and a Dev Build check instead.
- A Radix sheet opened by a tap can get that tap's late `pointerdown` on Android Chromium (e2e project `mobile`)
  and close at once as "outside": mark the opening buttons (`data-ask-ezy-trigger`) and `preventDefault` in
  `onInteractOutside` for them. jsdom does not reproduce it; only the Pixel e2e does.
- The e2e server's data is shared by every spec in the run (another spec saves an AI key): a spec that needs
  "no AI connection" or other global state mocks that route, and `chatItem()` takes a chat id, not a name.
- `userEvent.setup()` installs its own `navigator.clipboard`: in a test, replace the clipboard after setup, or
  the component writes to user-event's stub and a `writeText` mock sees no call.
- A shadcn `Button` with an icon pads through `has-[>svg]:px-*`, which beats a plain `max-sm:px-2`: write the
  override as `max-sm:has-[>svg]:px-2`, then check the screenshot (the class can be present and do nothing).
- Electron shows no right-click menu of its own: any copy/paste/spelling/image action the desktop window needs
  comes from a `context-menu` handler (`apps/desktop/src/context-menu.ts`, a pure template builder with tests).
  Offer image and link items only for inbox URLs / http(s) links, never `blob:` previews or `javascript:`.
- Files dragged or pasted into the page: check `dataTransfer.types` for `Files` (text and link drags must stay
  native), let a clipboard with `text/html` paste as text (Office and browsers add a picture of copied text), and
  keep the page-wide drop guard so a missed drop never opens the file in place of the app.
- e2e files that the page renders as images must be real images (a 1×1 PNG): fake bytes behind an image type
  produce a CSP `connect-src blob:` console error in the built app and fail `pageHealth`.
- A button inside shadcn `CardHeader` stretches to the card width (the header is a grid, so `self-start` does
  nothing): put it in `CardContent` (a flex column) or the `CardAction` slot; check the screenshot, not the code.
- Review a chart with one data point too (a new install's first day): a flex bar fills the whole chart and an
  SVG area becomes a triangle. Cap bar widths and draw a single point as a bar or dot.
- Hover readouts on charts (or any pointer-driven detail) clear only on a `pointerType === 'mouse'` leave: on
  touch a tap fires `pointerleave` right after `pointerdown`, so the tapped value vanishes. Check the 360 px touch
  shot, not only desktop hover.
- Screenshot scripts wait ~400–500 ms after opening a `Dialog`/`Select` and after enabling a filled button: the
  open animation shows the page through the dialog, and `transition-colors` keeps a just-enabled button in the
  grey "disabled" colour. Check `button.disabled` before calling a grey button a bug.
- Word matching on mixed text puts `\p{Script=Han}` before `[\p{L}\p{N}]+` in the alternation: Han is also
  `\p{L}`, so the other order makes `谢谢您` one "word" and any "at least 2 words" rule never fires for Chinese.
- Never render a component that has its own `<form>` (pairing code, extension slots, dialogs with a form)
  inside another form: invalid HTML, React logs a hydration error and the browser drops the inner form.
  Put it after the outer `</form>` and point the footer button at the form with `form={id}`.
  `apps/web/vitest.setup.ts` fails every web test that logs an invalid-nesting error.
- Two ways to do one thing on a screen (sign-in vs access token): name the simple one **Recommended**
  with numbered steps and the apps it is for, and put the expert one behind a closed "For developer
  tools" section; a primary button for the expert way reads as "required" to non-technical owners.
- A `flex` `<li>` loses its list number: keep the `<li>` plain and put the flex box inside it. Check
  numbered steps in a real screenshot, not only in tests.
- A radio card whose label repeats another control's word (a template card showing its type "FAQ")
  makes `getByRole('radio', { name: /FAQ/ })` ambiguous: give such radios an `aria-label` of their own
  name only.
- Measure desktop memory per process with `app.getAppMetrics()` in an Electron harness that forks the real
  `dist/server-host.cjs` + `server.cjs` as a utility process and opens the real `createMainWindow` (temp data
  and profile, `--fake-wa`). Read GPU and renderer separately: the GPU process keeps its memory after the
  window is destroyed, and `--fake-wa` never loads Baileys, so real-WhatsApp numbers are higher.

- Windows has no flag emoji in its font: Chrome on Windows shows 🇲🇾 as the letters "MY" while phones and
  Macs show the flag. Not a parsing bug; fixing it needs a bundled flag font (e.g. a country-flag
  polyfill), not a change to `formatWhatsApp`. Check an emoji report on the reporter's device first.

- Renaming a visible label ("API key" → "OpenAI API key") breaks e2e steps and tests that match the old
  words, including audit-label tests: grep `e2e/` and `*.test.ts*` for the old text in the same change.

- In e2e, scope a sent or received message text to the conversation
  (`getByRole('log', { name: 'Messages' })`): the chat list preview shows the same text, and a plain
  `getByText` fails in strict mode only when the preview updates first (flaky, not every run).

- A shell component that starts calling a new hook from a widely mocked module (`api/queries`) breaks
  every `vi.mock('../api/queries', () => …)` factory that lacks it: grep those mocks and add the hook.
- A permission between two things (member ↔ inbox) is edited from both screens: the member's row and the
  resource's own Add/Edit dialog. Both write the one store, so they never disagree; admins with implied
  access show as badges, never as tick boxes.
- `ResponsiveTable` renders the desktop table and the phone rows at once (one is hidden), and on phones an
  open conversation hides the chat list but keeps it in the page: a Playwright
  `getByTestId(...).first()` can pick the hidden copy and time out. Wait on
  `locator('[data-testid="…"]:visible')` (`getByRole` already skips hidden elements).
- Message text is shown the way WhatsApp shows it (`lib/whatsapp-format.tsx`: marks hidden, React nodes
  only, no classes; the bubble styles the tags). A new place that shows message text uses
  `formatWhatsApp` (bubble) or `plainWhatsApp` (one-line previews), never the raw body.
- The updater jumps to the newest release (GitHub list, or Enterprise `latest.json`), never through the
  versions between: an upgrade step lives in a numbered migration or in permanent start-up code, never
  only in one release.
- The installed (old) app runs the update install, so a fix in that path cannot reach users through it:
  the CHANGELOG line, release notes and the owner's message say "install this version once from the
  download page", with the permanent `latest` links.
- A stored result ("Update installed") names what it is about and shows only while it still is: tie
  it to the version that runs and hide it beside a newer offer, or it reads as a claim about that offer.
- The desktop main log (`desktopLog`, updater events) lives only in memory: to debug an in-app update,
  read `<userData>/updates/downloads/` (a growing `<uuid>.part`, then `<sha256>-<installer>` of the
  manifest size) and the installed exe's version before blaming the network or the feed.
- Feature mocks rot with the code: the confirmed reference stopped compiling after the `@ezychat/*`
  rename. Clone it, fix only mechanically (renames, type drift), record the fixes in
  `reference.json` → `baselineDriftFixes` and refreeze the hashes so `snapshot.mjs --check` stays
  meaningful. A runner that replaces Vite's `resolve` with only an alias drops the `ezychat-source`
  condition and serves stale `dist/` packages (a new field never reached the page): spread the web
  config's `resolve`.
  A mock stand-in route that later ships in the core (`POST /api/feedback`) stops the runner with
  `FST_ERR_DUPLICATED_ROUTE`: start a clone once before editing it, and register stand-ins only when
  `app.hasRoute(…)` is false.
- An outgoing message's id is `local-<clientId>` until WhatsApp accepts it, then the WhatsApp id: an
  API or tool that returns it must say so, and tests must find the row by `client_id`.
- A socket event that arrives while its list is still loading is lost: the load's older answer replaces the
  patched cache, and React Query reuses a running first load instead of restarting it on
  `invalidateQueries`. Wait for the running load to end, then reload (`reloadAfterRunningLoad`). This holds
  for every event that patches a cached list (new message, update, reaction), not only for new rows: a
  badge that shows and then vanishes in an e2e run is this race. An e2e test that fails only in the full
  run is usually such a race: read its failure screenshot, never just rerun it.

- Electron fires `will-frame-navigate` before `will-navigate`; `preventDefault()` in the first cancels the
  second, so a link handler only in `will-navigate` never runs (every `mailto:` button did nothing). Handle
  external links where you block. Browser e2e never runs the desktop window's rules: prove such a change
  with a harness that loads the REAL `createMainWindow` (`npm run e2e:electron-links`) and fails without it.
- A test whose fake answers every request proves nothing about the contract: two obvious bugs (a GET to a
  POST route, a link swallowed by the window) passed every unit test. Test a client against the real
  route table or the real server (`web-client-contract.test.ts`, `makeTestApp`), and check that the new
  test fails when the bug is put back before you trust it. Such a test builds a TypeScript program from the
  source: do it once in `beforeAll` with a 60 s limit. A scan inside each `it` passed alone and timed out
  (over 5 s) in a busy full run (Enterprise's copy, fixed for 0.1.19).

- Owner-facing setup screens: plain words ("key", "sign in with the system", "things the AI can look up"),
  protocol terms (MCP, OAuth, Bearer, 401, tool ids) only behind "Advanced / for your developer"; on phones put
  errors at the field or top of the drawer and keep the drawer actions sticky, never below the fold.
- Format only the files you changed inside a feature mock: `prettier --write` over `mock/src/**`
  rewrites frozen baseline files and breaks `snapshot.mjs --check`.
- Cloning a mock for the next proposal: move the old proposal to `baselineProposal`, add its added files to
  `inheritedUnchanged` and drop only the files this proposal changes. Compare the counts that `--check` prints
  before and after: a drop in inherited files means the check got weaker and still passes.
- The cumulative mock seeds chats in different inbox types (Jason Lim and Priya Nair are in the WhatsApp Business
  API inbox "Online orders"): demo a feature that depends on `WaCapabilities` in a Kopi Apong (linked-phone) chat
  and gate the mock UI by `inboxOfChat(...).type` too, or the screenshots show it where it can never work.
- A mock shot script that saves something (e.g. Save in a dialog) changes the mock's data: run it once
  on a freshly started mock, and restart the mock again before the owner opens it. Restart after a failed
  run too, and send server-side effects (messages) from one viewport only: every browser context starts
  from the mock's localStorage seed while the server keeps what earlier contexts sent.
- A mock shot script ends by writing `mock/screenshots/results.json` (`ranAt`, `passed` shot names, `failed`
  problems; a `--setup` run merges into it): reviewers and the e2e-shots pane read a run's outcome from it
  without running the script again.
- A mock that replaces a screen (Admin → WhatsApp → Inboxes) must carry the old flow into the new one: the
  first multi-inbox mock showed only the new Business API type and dropped the QR-linked phone, and the
  owner caught it. List the replaced screen's flows in `design.md` and show each in the new screen. When
  the mock's own localStorage seed changes, bump its storage key so open browsers get the new seed.

- Audit detail controls sit with the action or in their own layout slot, never inline with the
  summary sentence; compact links preserve list density while retaining 44px touch targets.

- The microphone needs a secure page (https, localhost, the desktop app): a LAN `http://` link has
  none, so say why instead of failing. Create the `AudioContext` before any `await` in the tap
  handler (Safari records silence otherwise); WebAssembly needs CSP `'wasm-unsafe-eval'`.
- Async start and stop (microphone, encoder) must be cancellable: number each attempt and drop what
  resolves after Delete or unmount; give stop a failure path and a timeout that always closes the
  microphone. Keep a recording until its upload succeeds, and give it one clientId for every attempt
  (the server dedups by clientId, so a retry never sends twice).
- Confirmations use the `AlertDialog` primitive (focus trap, Escape, portal), never an inline
  `role="alertdialog"` div; e2e locates it on `page`, not inside the panel.
- A settings row's control slot (`shrink-0`) holds only the control; any text a reused component brings
  along (hints, warnings) goes under the row (`PreferenceRow` `below`, `PushToggle` render prop), or it
  squeezes the description. A bare switch handed to a row keeps a 44 px target (padded `<Label
htmlFor>`, `min-h-11 min-w-11`). Desktop-only text (`window.watiNotifications`) needs a check with
  that bridge injected: the browser Dev Build never shows it.
- In a direct chat, every place that names the customer (quotes, reply bar) uses the header name
  (`chatTitle`: profile → saved → WhatsApp name), never the message's `senderName`; groups name senders.
  Demo data (assigned chats, profile names) catches this; bare e2e fixtures do not.
- A touch gesture (swipe, long-press) never replaces a control: keep a real button for screen readers,
  switch access and keyboards (`pointer-coarse:not-focus-visible:sr-only`, shown when focused).
- Addresses the UI tells people to use (setup commands, URLs) come from the server's running config
  (`ctx.config.port`, tunnel status), never from saved settings, which may apply only after a restart.
- Admin links and fallback redirects use absolute `/admin/...` paths; test every section transition and
  malformed URLs.
- Every screen works at 360px: check dialog bounds and inner clipping (not just page overflow), cap dialog
  height with dynamic viewport units, wrap long titles, and use real 44px hit targets (padded labels).
  After text changes also run `SMOKE_LOCALE=ms node e2e/screens.smoke.mjs` (Malay is longest).
- Shrink dense desktop controls only with `md:pointer-fine:` (mouse), never by breakpoint alone:
  tablets are touch at `md`, and 44px targets must survive there.
- Playwright `getByLabel('Password')` is a case-insensitive substring match that also hits
  aria-labels like "Show password": use `{ exact: true }` for form fields in e2e helpers.
- A child that writes into a parent-owned ref (guards, Esc handlers) registers it in an effect with a
  cleanup; render-time writes outlive the unmount and leave the parent calling a dead closure.
- Prefilled forms keep two baselines: "unsaved changes" compares with what the form opened with,
  the save merges against the stored record (so a prefill is saved but never prompts a discard).
  A WhatsApp chat name can be the phone number: never prefill or show it as a person's name.
- In jsdom `useMediaQuery` is false, so panels render as modal Sheets that hide the page from
  `getByRole`; query background controls with `{ hidden: true }`.
- Bars and rows that share width with columns or side panels (chat header, inbox list rows) size by
  their own width (`@container`), not viewport breakpoints: the desktop inbox list is narrower than a
  phone. Truncation assertions target the element carrying `truncate`, and must
  fail without the fix (a check on its parent passed while the name showed one letter).
- Modal backdrops use the `bg-overlay` token (`rgb(0 0 0 / 0.5)`), never `bg-black/50`: its
  `oklab(0 0 0 / 0.5)` paints fully transparent in current Chrome, so dialogs stop dimming the page
  (bottom drawers hid it because vaul adds its own backdrop). Guarded by `ui/overlay.test.ts`.
- A before/after review of long text shows the changes with one line of context and folds the rest
  ("⋯ 19 unchanged lines"); a full-text diff buries the change below the fold.
- A multi-step task on a page (describe → review → apply) opens in a dialog (a full-height bottom sheet
  at 360 px), not an inline panel that stretches the card; the page keeps its own Save.
- In a crowded row decide which item gives up width: short, meaningless-when-cut chips (tags, counts) are
  `shrink-0` with a `max-w` cap; names and previews (`min-w-0 shrink` + `truncate`) give way first. Re-check
  rows with every badge present (assignee + tags + unread), not just the demo row that looked fine.
- shadcn primitives defeat naive truncation and hit areas: `TabsTrigger` centres its content (truncate
  an inner `min-w-0 truncate` span), `SelectValue` is `display:flex` (add
  `*:data-[slot=select-value]:block … truncate` on the trigger), and `Badge` is `overflow-hidden`
  (a `before:-inset-*` hit area inside it needs `overflow-visible`).
- Every new audit action gets a label in `admin/audit-actions.ts` (en/ms/zh-CN) and a readable
  meta summary in the same change; otherwise the Audit page shows raw keys and JSON.
- Review screenshots taken after animations settle (wait ~500 ms after opening a popover/sheet):
  mid-fade captures make opaque popovers look transparent and send reviews after false bugs.
- Cached lookup lists (tag suggestions) must be invalidated by the live event that can add entries
  (`chat:updated` with tags), or another tab or teammate sees stale options until the cache expires.
- E2E data that other tests or projects could share (tags, names) gets a per-project suffix
  (`projectTag(info)`); `npm run e2e` rebuilds `apps/web/dist`, so stop any Dev Build serving it first.
- E2E that closes one Radix popover and then opens another waits for the first to be gone
  (`toHaveCount(0)`) and its trigger to be focused (`toBeFocused()`) before the next step: Radix hands focus
  back one timer tick after the exit animation, and under load that late focus lands after the next step,
  dismissing the new popover ("focus outside"). Reproduce such races by delaying zero-delay timers in the
  page, not by raising timeouts. `--repeat-each` on reaction tests hits the 30-a-minute reaction limit.
- Review a UI change on the whole page at 1280 and 360 px, top to bottom, not only the changed
  section: background bands, orphaned blocks and spacing between sections only show in context.
- Marketing screenshots come from `e2e/marketing-screenshots.mjs` on a fresh `--mode standalone` server
  (`dev` mode stamps a "Dev Build" badge); save a placeholder AI key so the AI page isn't red "Needs connection".
  It rewrites every module (times change), so commit only the modules whose screens changed and
  `git checkout` the rest. Demo group members never reuse a customer's number: the member's name renames that chat.
  Headless Chromium reports notifications as blocked, so every admin shot shows the "Notifications are
  blocked" box in the sidebar: crop the sidebar for guides, and never take test-env (Dev Build) data for
  them (test names, repeated chats, the badge).
- Playwright `page.clock.pauseAt(new Date())` is flaky under load (page clock runs ahead: "Cannot
  fast-forward to the past"); pause at the page's own `Date.now()` plus a few ms.
- Never pipe a step into `tail`/`head` inside an `&&` chain: the pipe hides its exit code and the chain
  carries on (`build-summary.mjs record` stage keys are `design|dev|unit|e2e|devbuild|screen`).
- `node e2e/screens.smoke.mjs <url> <outDir>` is the fastest "does every screen render?" check. It
  creates the first admin itself, so run it on a fresh server, not one seeded by `marketing-screenshots.mjs`.
- The shadcn `Textarea` uses `field-sizing-content`, which also grows its width with long lines and
  widens grid dialogs: long-form editors use `field-sizing-fixed` with a fixed height, wide dialogs use
  `ResponsiveDialog size="wide"`; test with a document of long lines, not short fixtures.
- Forms derive untouched defaults from queries and keep explicit drafts; background refresh must not
  overwrite edits.
- Resynchronise active queries on every socket connection; route related live events through one refresh
  scheduler; memoise list rows and coalesce pagination.
- On PWA resume, reconnect only a visible, online, active session with no live or opening transport; Socket.IO's `connect()` alone does not bypass pending backoff. Use public lifecycle methods, remove listeners on session cleanup, and retain the stale-inbox warning until connected.
- Browser resume tests install fake timers before Socket.IO captures them and count attempts before restoring the network; native `online` events can reconnect before synthetic foreground events.
- Gate avatar/photo requests on WhatsApp readiness and reset failures per connection generation.
- One theme source (`data-theme`) drives both tokens and dark variants.
- Durable notices (updates) render declaratively; transient toasts can hide the only action.
- Desktop: one main-process gate for service/data operations; probe and self-recover when a background
  service starts late; a desktop window is not the update owner unless it owns the server or service;
  after an exe/path rename, users must re-pin the tray icon (`NotifyIconSettings`).
- A blank white taskbar icon means Windows bound the window's AppUserModelID to a shortcut whose target
  is gone: scan Start Menu `.lnk` files for `System.AppUserModel.ID`. Unpackaged runs use
  `appUserModelId(false)` (`….dev`) so dev runs never claim the installed app's identity.
- Renames keep data folders, profile, service ID and app ID; plan install-path renames as a one-time
  scripted step; regenerate service XML from code, never hand-patch it.
- Update discovery lists releases and compares strict semver (the latest-release endpoint skips previews).
- Before moving upgrade-contract strings (service/updater scripts, paths) behind config, capture the
  generated output with fixed inputs and require it byte-identical after; check a test product's
  output contains no leftover Lite literals.
- Brand assets: check exported icons on light and dark backgrounds at small sizes.

- Avatar initials use letters only (`initials()`): a name without letters (number, WhatsApp ID, emoji)
  shows a person icon, never `+`, `(` or `~`.
- A chat's details open by tapping its header identity (avatar + name + subtitle are one `Button`; the
  name stays the `<h2>`, screen-reader only): Group info for groups, Customer for direct chats.
- Badges inside a `SegmentedControl` option label get `pointer-events-none`, so a click anywhere on
  the option selects it.
- A `setState(updater)` that reads a ref must read it before the call (`const before = ref.current`): the updater
  runs later, after the code that updates the ref. Shifting marks with `ref.current` inside the updater kept stale
  grammar marks in "Fix N". A popover anchored to a word near the screen edge is `fixed` and measured after render,
  then moved left to fit (an `absolute` card inside a narrow composer ran off a 360 px screen).
- A diff turned into fix marks must never give two marks on one range: merge changes that meet or overlap, and
  never widen an insertion across another change (only over unchanged tokens). Two marks on "email" ("your email",
  "email.") applied one after the other added text twice. Test it as a property: applying every mark gives the
  corrected text, and the fixed text gets no new mark. On the client, tie an AI answer to the exact text it was
  asked for and remember applied fixes per draft: the model answers each check afresh and may re-add the same
  insertion ("email." → "email..").
- OAuth sign-in from a page (ChatGPT, Google Calendar) opens `about:blank` synchronously in the click,
  then sets its URL, and keeps a visible "Open the sign-in page" link for a blocked window.
- Marks drawn in a `pointer-events-none` layer over the composer (grey completion, Fix English underlines) are
  invisible to `document.elementsFromPoint`: hit-test them with each span's `getClientRects()` from the
  textarea's own mouse/click events, and draw them with `text-transparent` (not `invisible`, which also hides
  the underline). Give one-letter marks a tint as well; a wavy underline under "i" or "a" is unreadable.
- When the server lifts a uniqueness rule (one agent per inbox), grep the web for client flows that still enforce it (taking the slot from the other holder, "one per …" hints): unit tests written to the old rule keep passing, only a Dev Build screen review shows it.

- Testing a refused file pick: `userEvent.upload` drops files that do not match the input's `accept` before the
  component sees them; use `userEvent.setup({ applyAccept: false })` when the test is about the app's own check.
- A feature that sends anything out of the app builds what it sends on the server (app details, log) and shows the
  user exactly that text before Send (`GET …/defaults`); never trust the browser for diagnostics, and strip ids and
  numbers from a screen path before it leaves.

- A click-to-close backdrop (lightbox) puts one `onClick` on the dialog component and closes when `e.target` is the
  backdrop (a ref), not handlers on plain `<div>`/`<img>` with `stopPropagation`: SonarCloud counts each click handler
  on a non-interactive element as a bug (S1082), and `role="presentation"` only swaps it for S6819. Esc and the Close
  button already serve keyboard users.
- A hook that reads the query cache from a list (`useCachedLastTranslations`) must not `notify` on cache events that fire
  while another component renders (`added`, `fetch`): React warns "Cannot update a component while rendering a
  different component". Notify only on `updated` + `success`. A chat-list row also takes such data as a prop and never
  calls `useQuery` itself: `ChatList.test` renders without a `QueryClientProvider` and counts row renders.
- `/api/me` is parsed with `MeResponse` (the user schema plus per-user preferences), and `useAuth().user` is typed
  `User`: a new per-user field (Live translate's `translateLanguage`) is stripped until `MeResponse` carries it, and
  the web reads it through a `MeResponse` cast. A component test that mocks `fetch` with the field catches a missing
  schema entry; one that mocks `useAuth` does not.
- A header that has one button in two places (narrow beside the name, wide in the action row) takes two slot props, not a
  render function with class-name strings: `i18next/no-literal-string` flags the string argument.
- Never run `prettier --write` on a whole directory of an old checkout; run it on the files you changed. It reformatted
  every `components/ui/*` file here and had to be reverted.
- A web feature built beside a server PR is tested in the browser with the new routes answered by `page.route` (no model, as
  `reply-suggestions.spec.ts` does), so the spec is green before the server exists; the full e2e then runs once on a local
  throwaway branch that merges the server branch, never on the PR branch. A failure that appears only after that merge is
  the server branch's: confirm it by running the spec on `main` and on the web-only branch before reporting it.
- Placeholder and label text that fits a 1280 px composer wraps to three lines at 360 px: give phones a short variant
  (`wideComposer` picks it) and check the 360 px screenshot, not only the 360 px overflow test.

- A new chat-header button squeezes the assignee select at 360 px (the action row has no room left): show it beside the
  name on narrow headers (`@2xl:hidden` copy) and in the action row from `@2xl`, icon-only below `@4xl`.

- A picker over a long list (chats, customers) searches on the server with the typed text, never a client filter over the
  first loaded page: older items vanish and numbers never match. Dedupe by the item's key, leave out chosen ones by key
  and by its WhatsApp id, and tell same-named items apart with a detail line instead of hiding one
  (`admin/MemberChatsField.tsx`, `phoneSearchDigits` in `chats/repo.ts`).

- Screenshots of a dialog that scrolls inside (a phone sheet) must scroll its body to the end before the capture, or a
  list shows one clipped row and looks broken; probe `scrollHeight > clientHeight` before calling it an app bug. Names
  that can repeat across inboxes (the same group on two numbers) are told apart by the inbox name, derived from the chat
  key's `#<id>` suffix, never by an id tail alone.
- A page that keeps "where I came from" in the URL (`from=agent`) must survive its own pickers: a picker that changes
  the subject (`agent`) pins the origin first (`from=agent:<id>`), or the way back points at the new subject. Decide
  UI cues (Set up) from a flag the line builder returns, never by comparing the rendered text with translations.
- Every in-app `<Link>` that leaves an open chat (also one inside a message bubble) takes `onClick` from
  `useGuardedLinkClick`, or the Customer panel's unsaved edits are lost; put the hook in a small child component rendered
  only with the link, because it needs a Router and bubbles render in tests without one.

## Internationalization

- Porting strings from a feature mock into the app catalogs: replace a literal "EzyChat" with `{{product}}` (mocks
  write the name out; editions rename it), and drop mock-only keys (`mock*`, demo panels) instead of copying them.
- Searchable catalog content (template gallery `keywords`) keeps the English words beside the
  translated ones, so a search works in either language; Malaysian users mix them ("aircond", "gigi").
  Translate large catalog batches with a field-by-field checker (same keys, lines, list items, colons).
- Every string goes through `t()` with keys in `en`, `ms` and `zh-CN`, including prefilled editable
  content such as default AI instructions (catalog `ai.defaults.*`, English pinned to the server's
  canonical constant by a test); cross-namespace keys need `useTranslation(['ns', 'common'])`.
- Switch language only after `activateLocale` resolves; apply static desktop strings once per locale.
- `errorMessage()` shows the translated generic text for generic codes (`forbidden`, `not_found`, …) and
  the server's English text only for `validation`/`conflict`/feature codes: test the text the user sees.
- Shared shell code serves every edition: no product name or edition-wide constant (name, port, folder) in
  catalogs or code; use `{{product}}` and a `Product` field. Check an edition's first installer on a PC that
  also runs Lite (the Enterprise build said "Starting EzyChat Lite…" and could not start on port 7420).
  The first start writes `desktop.json` with the port, so a changed default reaches only new installs.
  The port is never a fixed contract: `server-host` moves to the next free port and the desktop saves it. A
  free-port test listens only where the server will (`serverBindHost`: loopback unless LAN access is on); a
  test listen on `0.0.0.0` made Windows Firewall ask every user for network access (0.1.65). A bind test
  catches `EACCES` (Windows reserved ranges) as well as `EADDRINUSE`. "The server did not start … may be in
  use" shows for every start failure: read the log first.
- Any change that opens, binds or moves a network listener (port, host, socket, tunnel, a test listen)
  gets a security review before the PR: which interfaces it touches, OS firewall prompts, what a LAN or
  other local program could reach, and the security invariants in AGENTS.md. Run `/security-review` on the
  branch and record the answer in the PR description.
- One concept, one English word on every screen (the AI's "hand-off", not "hand-over" on one page): when renaming a
  label, also change the sentences that refer to it, then grep tests and e2e for every old sentence, not only the label.
- `<Trans>` component tags must be non-void elements (`<a>`, `<b>`).
- Never write the product name into a catalog string: use `{{product}}` (i18next default variable set by
  `createInboxApp({ productName })`). Only the share-the-app texts keep "EzyChat Lite"; a test enforces it.
- Extension keys (`ext.<name>.*`) are not in the typed core catalogs: read them with
  `useExtensionTranslation()`; never cast `t`. Core catalogs keep the `ext` key reserved.
- Date helpers that take `now` must compare against it, not the real clock.
- Desktop main imports only types from `shared` and mirrors tiny runtime helpers with parity tests.
- Links to ezychat.ai use the page for the app language (`/ms/…`, `/zh/…`) and merge only after
  that page is live on the website; installed apps cannot be re-pointed.

## Cloudflare and sharing

- A container auth backend must persist every credential and Signal-key batch before resolving, keep each inbox isolated, and fail closed on storage errors; filesystem snapshots cannot preserve writes made after the snapshot.

- Slow remote access through the tunnel: measure before changing code. In the browser on the tunnel host, read
  `performance.getEntriesByType('resource')` (count, `transferSize`, duration per kind) and `/cdn-cgi/trace`
  (`colo` = where the visitor enters); on the PC read cloudflared's `/metrics` on `127.0.0.1:20241…`
  (`edge_location`, `quic_client_smoothed_rtt`) by port, never its command line (the token). The dashboard's
  "Edge Locations" are the tunnel side only. From Malaysia, TM/Unifi entered at `SJC` and mobile data at `FRA`
  (Cloudflare status: KUL re-routed) while the tunnel was Singapore at 25–50 ms: ~660 ms per request for a 43 KB
  page, so cut round trips, not bytes. No Cloudflare plan chooses the entry point (Enterprise Regional Services
  only moves decryption); ngrok's region pinning (`ap` = Singapore) does, as do Tailscale (needs its `*.ts.net`
  name in the Host allowlist) or an own Malaysian relay.
- Anchor Sprint Workers deploy with Workers Builds, not Actions: `main` runs `wrangler d1 migrations apply
DB --remote && wrangler deploy`, other branches `wrangler versions upload`. A trigger needs an existing
  Worker tag and a build token: upload a placeholder Worker first and reuse the account's build token.
  Put secrets with `wrangler secret put` from a file, never in a tool call.
- After a preview `wrangler versions upload`, `wrangler secret put` fails (latest version not deployed): use
  `wrangler versions secret put`, then check the latest version's bindings through the API.

- App-managed cloudflared ignores user config (`--config=`) and logs in with a private child home;
  credentials stay encrypted.
- A Quick Tunnel is Running only after URL assignment and edge registration.
- Persist app-owned tunnel/DNS IDs first, retry only those, never overwrite foreign DNS or tunnels; fall
  back to the approved zone when zone listing is denied.
- "Address already in use" on named-tunnel setup: read the CNAME's `<id>.cfargotunnel.com` and that
  tunnel's `deleted_at` through the Cloudflare API first. Deleting a tunnel in the dashboard (or a new
  data folder that lost the owned list) leaves the CNAME behind, and the app correctly refuses it.
- Unknown named-tunnel hosts are allowed only on the validated loopback proxy path, identically for HTTP
  and Socket.IO.
- Restoration and setup share one tracked operation gate; shutdown waits for it.
- Share only the public project URL; treat a cross-realm `AbortError` from native share as a quiet cancel.
- "Phone access is set up" = tunnel running OR a named tunnel saved (`hasTunnelToken` /
  `namedTunnelHostname`); the tunnel status mode returns to `off` when stopped, so it cannot say
  whether a tunnel is configured.
