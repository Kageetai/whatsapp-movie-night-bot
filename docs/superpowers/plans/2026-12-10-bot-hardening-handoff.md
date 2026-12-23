# WhatsApp Movie Night Bot Hardening Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement this plan task by task after implementation is authorized. Use subagents only when explicitly authorized by the user or applicable instructions. Track progress with the checkboxes below.

**Goal:** Address the remaining security, data-loss, scheduling, and operational risks without rebuilding this small personal bot.

**Architecture:** Keep one bot process, the existing command/service structure, and a JSON suggestion store. Make persistence reliable, attach weekly state to a calendar cycle, and preserve the current recovery and monitoring behavior. Upgrade dependencies before maintaining more compatibility code.

**Tech stack:** TypeScript, Node.js, Express, Baileys, node-cron, Axios, local sendmail, Uberspace/Supervisor, and Node's built-in test runner.

**Spec:** The requirements, evidence, and proposed decisions in this file consolidate the December 9 review and the December 10 request for an agent handoff. No separate design document is required to understand this handoff.

## Authorization and boundaries

- This request authorizes creating a plan, not implementing it, committing application changes, deploying, restarting production, changing accounts, or sending test messages.
- The next agent must obtain implementation/deployment authorization in its own session. Earlier operational approvals in this chat are historical context, not a blanket grant to a future agent.
- Scope means all fixes identified in the review, plus the concrete smaller issues listed below. It does not mean every hypothetical feature or a complete rewrite.
- Owner decisions are called out explicitly. Proposed constants and behavior are recommendations, not previously approved product decisions.
- Read `~/AGENTS.md` and any applicable repository instructions first. Use existing Git identity. Prefer the account named Gummy when a plugin has multiple accounts.
- Keep implementations small. No new database, queue service, framework, or dependency unless a selected Baileys release requires it or the user explicitly approves it.

## Baseline and handoff context

Repository: `/Users/kageetai/whatsapp-movie-night-bot`.

Baseline commit: `3ff40c8` (`Remove suggestion details from public health response`). Confirm the current branch and working tree before changing anything. Do not overwrite another agent's work.

The preceding deployed commits are:

- `2fd3d41`: protocol-version fetching, indefinite capped reconnects, connection health and offline alerts, and preservation of unsent suggestions.
- `e29a918`: continued offline batches and top-level status acknowledgements, with readiness gated on offline catch-up completion.
- `3ff40c8`: removal of `suggestions` and `locked` from the public health response.

The last verified suite contained 46 passing tests, and TypeScript build and ESLint passed. These checks do not cover the newly identified storage and missed-reset bugs. Re-run the baseline instead of assuming it still passes.

Production observations from December 9, to recheck before deployment:

- SSH destination: `kagee7ai@kageetai.net`; project: `/home/kagee7ai/whatsapp-movie-night-bot`.
- Supervisor program: `whatsapp-movie-night-bot`, running `npm run start` from that directory.
- Node.js: `22.23.5`; remote Python: `3.6.8`. Do not assume modern Python-only APIs or a UTF-8 default locale. Decode subprocess output explicitly as UTF-8.
- The deployed project was not a Git checkout. Upload a tested release rather than assuming `git pull` is a deployment procedure.
- `.env`, `auth_info/`, and `data/` are persistent production state. They must not be included in a source release archive or overwritten by deployment.
- Private state and old-code backups exist under `~/backups/whatsapp-movie-night-bot/`. The latest backup for the baseline deployment was `20261209T103431Z-before-3ff40c8/`. Verify availability; do not assume a historical backup is a current rollback point.
- The existing public health URL is `https://kageetai.net/health`. Only that path was proxied to the bot with `uberspace web backend set kageetai.net/health --http --port 3000`; other paths remain on the existing Apache backend.
- `PORT` is read in `src/index.ts`, with default `3000`, then passed to `createServer()` and `app.listen(port)` in `src/server.ts`.
- UptimeRobot monitor `804963800` checks this URL every five minutes: <https://dashboard.uptimerobot.com/monitors/804963800>. It was activated and verified Up. Its DOWN and UP test emails and all three bot alert types were confirmed delivered to the configured bot alert address. Do not create a duplicate monitor.

## Global constraints

- Expected load: one small WhatsApp group and one process. Do not introduce multi-process storage or locking infrastructure.
- Preserve the configured group, own-device/system traffic allowances, slash commands sent from the linked account, and filtering of unrelated chats.
- `/health` must remain read-only and return only `status`, `whatsapp`, and `timestamp`. Never reintroduce suggestion counts, lock state, group IDs, movie details, credentials, or account identifiers.
- Return HTTP 503 until messaging is ready, including startup, catch-up, disconnection, and logout. A raw socket-open event alone is insufficient.
- Preserve retry backoff, failed-email retries, and the explicit re-pairing path. Do not auto-delete authentication files or reconnect indefinitely after confirmed logout.
- Do not log keys, raw authentication state, API credentials, full Axios request objects, or QR codes into shared artifacts.
- Preserve uncertain outcomes through restarts and rollover. Discard definitely unsent rounds only at the owner-approved two-hour cutoff. Never infer successful delivery from process uptime or socket readiness.
- Use temporary directories, fake transports, and controlled clocks for tests. Do not use production state, send real group messages, or induce outages in automated tests.
- Test failure before implementation, then focused tests, the complete `npm test` suite, `npm run lint`, and `git diff --check`.

## Review focus

1. A write fails before or after file replacement: disk state and in-memory state must not silently disagree. Task 2.
2. The bot misses Saturday midnight, crosses a DST boundary, or has old undated state: preserve unsent data and identify the correct cycle. Task 3.
3. WhatsApp accepted a message before the process crashed or timed out: do not blindly retry it. Task 4.
4. A child process or HTTP request never completes: clear guards, close resources, and allow a later retry. Task 5.
5. A new Baileys lifecycle or module format invalidates our mocks or starts a second reconnect loop: test real boundaries and retain only one lifecycle owner. Task 1.

## Priority and dependencies

| Task | Priority | Depends on | Outcome |
| --- | --- | --- | --- |
| 1. Supported Baileys migration | P0 | Baseline checks | Address published security vulnerabilities |
| 2. Reliable JSON persistence | P1 | Baseline checks | Prevent false success and destructive recovery |
| 3. Weekly cycle reconciliation | P1 | Task 2 | Recover correctly after missing the reset |
| 4. Missed-poll recovery | P1 | Tasks 2, 3; owner policy decision | Recover overdue polls without unsafe duplicates |
| 5. Bounded external operations | P1 | Baseline checks | Prevent hanging commands and alert tasks |
| 6. Logout alert retry | P1 | Task 5 | Retry failed re-pairing notifications |
| 7. CI for direct pushes | P2 | Baseline checks | Verify main-branch changes automatically |
| 8. Documentation and dead code | P3 | Relevant preceding tasks | Remove misleading instructions and unused flow |

Do Tasks 1, 2, and 3 first. Task 4 must not hold up the security work while its product policy is undecided. Prefer separate reviewable commits and releases over one large deployment.

## Task 0: Establish a reproducible baseline

- [x] Inspect `git status`, current commit, `package.json`, lockfile, existing tests, and applicable instructions. If isolation is needed, follow the user's worktree/branch instructions; do not create an unneeded worktree for inspection.
- [x] Run `npm test` and `npm run lint`. Record versions, test count, and any pre-existing failures.
- [x] Read the source paths named in the next task and all their callers before editing. Treat production configuration and the historical deployment notes above as facts to verify, not assumptions.
- [x] Keep a checklist of accepted owner decisions. Do not turn proposed optional behavior into an implicit requirement.
## Task 1: Upgrade Baileys and its cryptographic dependencies

**Files:** `package.json`, `package-lock.json`, `src/bot.ts`, `src/services/offline-catch-up.ts`, related connection tests, and README. Change `tsconfig.json`, entry-point/module settings, auth adapters, or CI only if the selected supported release requires it.

**Evidence:** The baseline pins Baileys `6.7.24`. The December 4 advisories include affected versions through `7.0.1`; `7.0.2` introduced fixes. That is a historical security floor, not a recommendation to install that exact version today. Older 6.x releases are not supported.

Sources to recheck at execution time:

- <https://github.com/WhiskeySockets/Baileys/security>
- <https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-xq6x-f65q-gm4j>
- <https://github.com/WhiskeySockets/Baileys/releases/tag/v7.0.2>
- <https://github.com/WhiskeySockets/Baileys/releases>
- <https://baileys.wiki/migration/v7>
- <https://baileys.wiki/migration/v7-1-0>
- <https://baileys.wiki/migration/v7-2-0>

**Interfaces:** Preserve application-level `initBot(config, onConnected?)`, message sending, and `getConnectionStatus()` behavior. Reconcile socket, JID, event, and auth APIs against the selected release instead of assuming 6.x compatibility.

- [x] Select a current supported stable release with the advisory fixes. Inspect its actual dependency tree and security advisories, including cryptographic packages. Run `npm audit --omit=dev`, but review Git-sourced/aliased packages separately: an alias's version number is not necessarily the canonical package's advisory version. Do not assume updating a protocol number patches library vulnerabilities.
- [x] Test installation and module loading on the actual Linux/Uberspace Node version, including native/WASM requirements. Never upload macOS `node_modules` to Linux.
- [x] Extend lifecycle tests: handshake without catch-up remains unhealthy; readiness enables commands; startup/reconnect failures recover; stale callbacks cannot change readiness; logout stops reconnection. Keep unrelated-chat and own-device JID tests.
- [x] Test the selected library's offline delivery behavior before removing `startOfflineCatchUp()`. Prove backlog larger than 100 drains and top-level status stanzas are acknowledged. Use upstream tests/source and controlled protocol fixtures; unit mocks alone cannot prove this works live.
- [x] Choose one reconnect owner: the app's existing loop or the new library's supported lifecycle. Never run both. Adapt tests to ESM or changed APIs if necessary; do not keep CJS-only mocks that no longer intercept real imports.
- [x] Preserve the existing auth directory if supported. If migration is mandatory, document and test a reversible migration using private backups. Do not make SQLite auth migration a prerequisite merely because it is available.
- [x] Remove compatibility code and its tests only when equivalent upstream behavior is verified. Keep our application contract tests and healthy/offline HTTP tests.
- [x] Verify `npm test`, `npm run lint`, the lockfile diff, and the resolved dependency tree. Obtain implementation review before any release. A live verification uses one authorized session only: never connect a copied production session in parallel with the production bot.
- [x] Commit this task separately. Record the selected version, migration procedure, tests, and remaining live checks.
## Task 2: Make suggestion persistence atomic and truthful

**Files:** `src/store.ts`, its command/scheduler callers, `src/index.ts` if startup behavior must change, and new `test/store-persistence.test.js`. Extend the existing store and poll recovery tests.

**Evidence reproduced in a temporary directory:** An unwritable destination logs a save error while `addSuggestion()` returns success. A malformed JSON file is caught by `load()`; a later suggestion overwrites it with a new store. Direct writes can also leave a truncated file if interrupted.

**Interfaces:** Keep the existing store operations where possible. Failed mutations must throw and must not commit new in-memory state. Missing initial data may create an empty store; existing unreadable or invalid data must not silently do so.

- [x] Write failing tests with these assertions:

```js
assert.throws(() => store.addSuggestion(movie, userJid, userName));
assert.deepEqual(store.getAllSuggestions(), beforeSuggestions);
assert.equal(fs.readFileSync(dataFile, 'utf8'), beforeBytes);
assert.throws(() => new SuggestionStore(corruptFile).load());
```

- [x] Cover failed serialization/write/rename, malformed JSON, structurally invalid data, missing files, restart round-trip, and leftover temporary files. An orphaned temporary file must not replace the last valid committed file automatically.
- [x] Implement a candidate-state write: validate and serialize first, write a uniquely created private temporary file in the same directory, close it, and replace the destination with a rename. Commit in-memory changes only after the defined disk commit point. Clean up only the temporary file created by this attempt.
- [x] Define durability explicitly. If using file/directory `fsync`, distinguish a failure before rename from a failure after replacement: do not claim that disk was rolled back after rename. Treat uncertain persistence as unhealthy/read-only and require recovery rather than accepting more writes on an assumed state.
- [x] Apply the same rule to every mutator: suggestions, pending-state cleanup if retained, lock/unlock, reminder marker, poll outcome, and reset. Do not fix only `addSuggestion()`.
- [x] Validate persisted types and dates at load time. Preserve legacy optional fields with documented defaults; reject inconsistent or unsupported states. Fail startup safely or enter an explicit unavailable mode without overwriting the original file.
- [x] Ensure commands do not say a suggestion was saved after a failed write. Keep persistence errors distinct from TMDB errors. Ensure a reminder/poll send followed by failed outcome persistence is treated as uncertain rather than safely retryable.
- [x] Run targeted store/command/poll tests, the whole suite, and lint. Commit separately.
## Task 3: Associate weekly state with a cycle and reconcile missed resets

**Files:** `src/store.ts`, `src/services/scheduler.ts`, `src/index.ts`, `src/commands/status.ts`, persistence fixtures, `test/poll-recovery.test.js`, and new `test/scheduler-cycle.test.js`.

**Evidence reproduced:** Load a store with `locked: true` and `pollSent: true`, restart after a missed Saturday reset, and invoke the next poll. It remains locked and sends nothing because the saved flag has no week attached.

**Proposed representation:** Add a persisted cycle identifier, such as `cycleStart`, the `YYYY-MM-DD` of the most recent Saturday in the configured timezone. Preserve the existing Saturday-midnight weekly reset convention. Resolve the configured weekday/hour inside that calendar cycle; do not identify cycles solely with `getNextDeadline()`, which moves to next week after Friday's deadline.

**Interfaces:** Add `Scheduler.reconcileCycle(now?: Date): Promise<void>` and `SuggestionStore.rolloverCycle(cycleStart: string): void`, which commits rollover atomically. The scheduler owns timezone/calendar calculations; the store owns persistence. Share the existing date-conversion logic rather than adding a second competing calculation.

- [x] Write tests with literal calendar fixtures: Friday December 11, 2026 at 16:00 Berlin is `2026-12-11T15:00:00Z`; its next reset is `2026-12-11T23:00:00Z`; a Monday December 14 restart belongs to the new cycle.
- [x] Test that a successfully completed old cycle resets/unlocks on restart; with Task 4 enabled, definitely unsent old rounds expire at the approved cutoff. Repeating reconciliation must be a no-op.
- [x] Test both Berlin DST changes, a server timezone different from the configured timezone, the exact reset boundary, multi-week downtime, and reconciliation while a poll is in flight. Preserve deferred reset behavior.
- [x] Add legacy migration tests. An undated `pollSent: true` cannot safely identify which week was delivered: preserve its data and flag it for operator reconciliation. Do not guess its week from file modification time or silently discard it. Document any one-time stopped-service reconciliation needed before rollout.
- [x] Run reconciliation after loading valid state and before accepting mutating commands or starting scheduled work. Move suggestion loading into bootstrap if necessary, and remove the old `store.load()` in `initBot()` so it cannot overwrite freshly reconciled state. Load once, not again during reconnect. Update the startup and bot test fixtures for this ownership change. Also reconcile at scheduled boundaries and before a manual poll trigger. Arrange initialization so startup errors cannot leave an already-running scheduler mutating invalid state.
- [x] Keep unsent/uncertain outcomes conservative. Task 4 may extend the outcome schema; no rollover may erase its pending intent or uncertain-send evidence.
- [x] Update status wording and regression tests, then run the full suite and lint. Commit separately.
## Task 4: Recover overdue polls without blindly duplicating messages

**Files:** `src/services/scheduler.ts`, `src/bot.ts`, `src/store.ts`, `src/types.ts`, `src/index.ts`, `src/services/alerts.ts`, README, and poll/reconnect/persistence tests.

**Previous limit, superseded below:** Before Task 4, failed polls retained suggestions until the next scheduled cycle; reconnect only checked reminders. A short Friday outage can therefore cancel that evening's vote even after health recovers.

**Owner policy approved December 16:** Enable automatic recovery for two hours
following the configured deadline. At the cutoff, discard the definitely unsent
round and reopen submissions for the next weekly deadline. Do not retain the
expired round or send a missed-round email. Uncertain/in-flight sends retain the
previously agreed protection: preserve evidence and require operator reconciliation.


**Interfaces and invariants:** Replace a bare boolean-only outcome with the smallest persisted poll-attempt record that can identify its deadline, payload/suggestion snapshot, known message IDs, and state. States must distinguish pending, sending, sent, and uncertain. Any change to `sendPoll()`'s return value must reach the scheduler callback, index wiring, manual trigger route, and their test doubles.

- [x] Write tests for a missed cron event, known pre-send disconnection, reconnect inside/outside the approved window, restart inside that window, and simultaneous cron/reconnect/manual attempts. One eligible deadline must not start multiple sends.
- [x] Persist intent and the suggestion snapshot before the first network send. Distinguish introduction and poll steps so a partial send does not silently become complete. Record returned IDs as soon as possible.
- [x] Define what the selected Baileys release proves: a fulfilled send promise, server acknowledgement, and recipient delivery are different facts. Inspect its real event contract; do not equate any arbitrary resolved promise with delivery.
- [x] Test a crash after a message was accepted but before its ID/outcome was saved. Recover in-flight attempts as uncertain; retain data and alert the operator. Do not promise exactly-once sending or blindly resend an uncertain attempt.
- [x] Retry only failures known to be safe under the approved policy. Timeouts without cancellation guarantees, partial sends, and uncertain persistence require reconciliation, not an automatic retry loop.
- [x] Test storage failures after network success and an operator's later retry. Save enough evidence to avoid losing the original attempt when new suggestions are submitted.
- [x] Preserve the manual endpoint's existing private routing. Do not expose it publicly or add a new public recovery endpoint. Return an honest result for already-sent, in-progress, or uncertain attempts.
- [x] Verify full tests/lint and document the final policy and remaining uncertainty. Commit separately after owner approval of behavior.

## Task 5: Bound HTTP requests, mail delivery, and storage measurements

**Files:** `src/services/tmdb.ts`, `src/services/alerts.ts`, `src/services/auth-storage.ts`, and new `test/tmdb.test.js` and `test/alerts-transport.test.js`; extend `test/auth-storage.test.js`.

**Proposed implementation constants:** TMDB search/details: 10 seconds per request; sendmail: 15 seconds plus at most one second to terminate a stuck child; `du`: 30 seconds. Keep them internal constants unless real usage needs configuration. The existing protocol fetch already has a 10-second timeout.

**Interfaces:** Preserve `TMDBService.searchMovie(): Promise<Movie | null>` and the exported alert functions returning `Promise<void>`. Timeout is a rejection, not success. Do not add a generic retry framework.

- [x] Write tests for delayed/stalled TMDB search and detail requests, valid success, no match, invalid response, and network error. Use Axios's supported timeout/cancellation behavior and preserve useful user-facing error messages.
- [x] Write child-process fixtures for sendmail success, nonzero exit, spawn error, early stdin closure/EPIPE, timeout, and a child ignoring SIGTERM. Assert one settlement, bounded termination, and no leftover timers/children. Cap captured stderr to avoid unbounded memory growth.
- [x] Ensure timeout rejection allows connection/storage alert guards to clear so the next attempt can run. Test this through consumers, not only the transport helper.
- [x] Add `execFile` timeout and bounded output to `du` without changing the allocated-space measurement or 10 MiB warning threshold. Test a stalled measurement followed by a successful subsequent check.
- [x] Redact errors at trust boundaries. Axios error objects can include the TMDB API key in request configuration; log bounded status/code/message instead of the full object.
- [x] Do not add a timeout wrapper around WhatsApp sends that labels an uncancelled send as definitely failed. Coordinate any send deadline with Task 4's uncertain-outcome handling.
- [x] Run focused tests, full suite, and lint. Commit separately.
## Task 6: Retry a failed logout/re-pairing email

**Files:** `src/bot.ts`, `test/device-removed-alert.test.js`, `test/bot-recovery.test.js`, and README. Reuse the bounded transport from Task 5.

**Additional concrete issue:** On status 401 the current code sets `deviceRemovedAlertSent` before sending, clears the general offline monitor, and never retries a failed email. An unavailable sendmail at that moment can lose the only re-pairing notification.

- [x] Add a test where the first logout email fails and a later attempt succeeds. Assert no WhatsApp reconnect or group message is attempted after logout.
- [x] Mark the notification sent only after successful transport completion. Retain a bounded retry timer while logged out, with one send in flight and no repeated successful mail per logout episode.
- [x] Test duplicate close events, recovery/new session, timer cleanup, absent recipient configuration, and a transport timeout. Keep normal five-minute offline alerts separate from the immediate re-pairing message.
- [x] Document that success means local transport acceptance; delivery still requires mailbox verification during an authorized operational check.
- [x] Run the complete suite and lint. Commit separately.
## Task 7: Check direct pushes in CI

**Files:** `.github/workflows/ci.yml` and README's development/deployment instructions as needed.

- [x] Add `push` triggers for `main` and `master`, preserving existing pull-request triggers.
- [x] Replace `npm install --ci` with `npm ci`; retain the lockfile, Node compatibility target, lint, and full test command.
- [ ] If Task 1 changes supported Node versions, align CI and `package.json` engines with versions actually tested on Uberspace. Do not raise a version floor speculatively.
- [x] Validate YAML/event filters and run the actual install/build/lint/test commands. A prose/source-string test is not useful for this workflow.
- [ ] Once pushing is authorized, verify a real GitHub Actions run on the pushed commit succeeds. Do not claim CI is verified from local tests alone.
- [x] Commit separately.
## Task 8: Correct documentation, timezone labels, and unused confirmation code

**Files:** README, `src/services/scheduler.ts`, `src/store.ts`, `src/types.ts`, `src/services/poll.ts`, and related tests.

- [x] Format `getDeadlineString()` from the actual deadline using `Intl.DateTimeFormat` and the configured timezone. It currently prints `CET` even during summer or for another configured timezone. Test Berlin winter/summer and one non-Berlin timezone without hardcoding environment-dependent display text unnecessarily.
- [x] Remove README instructions to reply `yes` unless the owner explicitly requests bringing confirmation back. `suggestCommand()` currently saves immediately; do not silently restore a different product flow.
- [x] Search the entire repository for callers and dynamic references before removing unused pending-suggestion methods/state/type and `formatMovieCard()`. Keep active suggestion storage and formatting. No abstraction or replacement feature is needed for dead-code deletion.
- [x] Make examples distinguish the repository's noon default from production's configured Friday 16:00 Berlin deadline. Reflect the final retry, cycle, persistence, alert, and monitoring behavior after earlier tasks.
- [x] Document the existing external health URL, route scope, and UptimeRobot ownership without copying credentials, activation links, account tokens, or private state into Git.
- [x] Run the complete suite, lint, and diff checks. Commit separately; do not add tests that merely grep human prose.
## Acceptance and release checklist

- [ ] Each implemented task has a regression test that failed before its fix. The complete suite and lint pass; old failures are identified rather than omitted.
- [ ] Persistence survives restart and failed writes; invalid old state is preserved for recovery; weekly reconciliation handles downtime and DST.
- [ ] At most one poll is in flight. Uncertain attempts cannot be erased by reset; definitely unsent rounds expire only at the approved cutoff. Automatic late posting follows the approved two-hour policy.
- [ ] Auth files and backups remain private. `/health` exposes neither `suggestions` nor `locked`; socket-open without catch-up still returns 503.
- [ ] Review the final implementation against the selected Baileys version and the user-approved scope. Update this plan with actual decisions and deviations.
- [x] Before an authorized deployment: stage the exact release, install/test on the server's runtime where appropriate, and identify a rollback release. Do not share production `auth_info` with a concurrent staging connection.
- [x] Confirm the service is stopped and verify no orphaned bot child remains. Back up `.env`, `auth_info/`, `data/`, and previous code into a new private directory. Verify checksums before replacing code. If backup fails, stop deployment and restore service safely.
- [ ] Deploy code without replacing persistent state. Start one instance and verify files match the tested commit, messaging readiness, public HTTP 200, and continued monitoring. Do not copy platform-specific dependencies from the development machine.
- [x] Any authorized live command test should use `/status`, not `/trigger-poll`. The latter sends a real poll. Verify the actual reply, not only an HTTP status or `RUNNING` process.
- [x] Test production mail only with clearly marked TEST messages, and verify mailbox receipt. Do not force logout, wipe auth, or fill disk to exercise alerts.
- [ ] For rollback, account for schema changes. Old code must not overwrite newer state or reintroduce unconditional deletion of unsent suggestions. Restore code and state together only with a documented reconciliation decision; never assume an old auth backup should replace newer working credentials.

## Completion report expected from the implementing agent

Report completed task numbers, actual dependency versions, tests and CI results, schema/migration decisions, commits, deployment status, backup location, and any unresolved product choices. Clearly separate local verification from live verification. Do not mark an unimplemented optional task or an unverified production behavior complete.


## Implementation record (December 10)

The current user request authorizes implementation. The historical planning-only
boundary above remains relevant to deployment: no push, production change,
restart, live group message, or operational mail test was performed.

| Task | Local implementation | Commit |
| --- | --- | --- |
| 0 | Baseline: 46 tests, build and lint passed at 3ff40c8 | — |
| 1 | Baileys 7.2.0; libsignal 7.0.1; baileys-core 0.6.1; compatible security updates; app reconnect owner; upstream offline fixture tests | d1e3376 |
| 2 | Validated atomic candidate writes, private temporary files, fsync durability, truthful errors and uncertain-send intent | 88681f8 |
| 3 | Schema 2 Saturday cycles, startup reconciliation, deferred rollover, conservative legacy migration | cac062c |
| 4 | Deferred under the handoff's explicit owner-policy rule; no automatic late posts or full step/ID recovery record | — |
| 5 | Bounded TMDB/sendmail/du operations, redacted errors, mail process termination | 40559e4 |
| 6 | Failed logout-email retries; no WhatsApp reconnect after logout | 4543f6b |
| 7 | Main/master push triggers, npm ci, parsed workflow filters | 20ecf56 |
| 8 | Actual timezone labels, immediate-save documentation, removed unused pending/card flow | 4255eb9 |

Decisions and deviations:

- Work used `codex/bot-hardening` in the existing writable checkout after updating
  main; no extra worktree was created. The branch and working directory are shared.
- Minimal poll/reminder intent was included in Task 2 because an outcome-save
  failure cannot safely wait for Task 4. It does not implement automatic late
  posting, step/message-ID reconciliation, or a grace-window policy. An ambiguous
  poll remains locked pending operator reconciliation.
- Removed unused pending-confirmation state during the store rewrite after a
  repository-wide caller search. The active `/suggest` flow still saves immediately.
- An uncertain poll retains its original cycle as evidence across rollover.
  Submissions remain locked until the operator reconciles delivery.
- Readable legacy state with omitted movie overview/link fields defaults to an
  empty overview/null links. Undated delivered state stops startup; migration and
  rollback procedures are documented in README. Do not deploy before reviewing it.

Local validation: npm ci completed; production audit found zero vulnerabilities.
Node 26.13.1 passes build/lint and the test suite. An isolated Node 22.23.5 runtime
also passed module/WASM checks, compilation, and all 100 then-current tests on
macOS. Later review fixes and their final counts are recorded below.

Release gates remain open: Linux/Uberspace installation and module/WASM loading,
existing-session reuse, live offline catch-up, hosted GitHub Actions, production
mailbox receipt, backup verification, and deployment. No production backup was
created because production was untouched. Existing external monitor details above
are historical context, not a fresh monitoring verification.


### Final independent review and verification

A fresh reviewer found six substantive issues. Each received a failing regression
before its fix: queued catch-up commands now execute once ready; locked legacy
state without an outcome remains ambiguous; deadline reminder markers survive
migration; DST gaps skip the missing occurrence and repeated hours select the
first instant; delivered state must stay locked; verified PN/LID aliases replace
one suggestion atomically. The fix pass also protects pre-existing temporary files
on exclusive-create collisions and reports post-rename durability honestly.

Final local result: **114/114 tests passed**, build/lint/diff checks passed, and
Node 22.23.5 compilation plus all 114 tests passed on macOS. A final clean install
on Node 22.23.5 completed with zero npm audit findings. Install scripts blocked by
the local npm allowScripts policy were Baileys' engine check and protobufjs'
postinstall; actual module loading, cryptography and tests passed nevertheless.

An attempted read-only Uberspace runtime check failed because the SSH key agent
could not sign. No remote command, install, source upload or production change
ran. Linux validation remains open; no production backup was created.

Deferred minor: `CLAUDE.md` still contains two stale descriptions of protocol
version selection and suggestion persistence. README documents current behavior.

At the end of the December 10 work, the full Task 4 record/policy and live release checks remained open. The December 16 follow-up below supersedes that Task 4 status.
The implementation branch is retained for review; no merge or push was performed.


## Task 4 follow-up: approved policy implemented December 16

The owner approved automatic recovery for two hours and replaced the proposed
retain-and-email behavior with discard-and-reopen. At the cutoff, definitely
unsent suggestions are cleared atomically and the next configured weekly deadline
is persisted. Saturday reconciliation preserves submissions for that next round.

Schema 3 records the poll deadline, snapshot, state and per-step message IDs.
Known pre-send failures retry; sending/uncertain attempts cannot expire or resend
automatically. Restart converts sending intent to uncertain. Each fulfilled send
persists its ID before the next network step. Fulfillment establishes relay
completion, not server acknowledgement or recipient delivery. Uncertain attempts
notify the configured operator once; transport failures retry on minute checks.
Startup/readiness, reconnect, cron and minute checks share the same in-flight guard.
The private manual endpoint reports distinct outcomes without a new recovery route.

Validation covers missed cron, grace-window recovery and cutoff, restart before
and after expiry, Saturday rollover, partial-send IDs, crash before IDs persist,
failed outcome/expiry writes, concurrent triggers, in-flight cutoff protection,
notification retries/rearming, response wiring and inconsistent persisted state.
No deployment, real group messages, real operational emails or remote state changes
were performed for this follow-up. Earlier Linux/SSH/live release gates remain open.


Task 4 final local verification: 130 tests pass on Node 26.15.0; TypeScript build,
ESLint and git diff --check pass. No dependencies changed. The previous temporary
Node 22 test binary is no longer present, so this follow-up does not claim a fresh
Node 22 or Linux run. The previously documented operational release gates remain.


## Production deployment: December 16, 2026

The owner explicitly authorized retrying SSH, running Linux checks, and deploying
if they passed. SSH succeeded. Deployed source release:
`02fa570144d05816b9b605389d3c81d06c981802`.

- Actual server: Linux x86_64, Node 22.23.5, npm 10.9.9.
- Private stage: `/home/kagee7ai/releases/whatsapp-movie-night-bot/02fa570.aTPres`.
  The Git source archive SHA-256 was
  `4c225c18d584dcddef62b04f2194af3367453577fdd7a79aa21ff45a5bd71756`.
- Linux `npm ci`, TypeScript build, all **130 tests**, ESLint, bundled WASM crypto
  initialization and private-copy state migration passed. Production dependency
  audit: zero findings. No staging socket used production authentication.
- Supervisor was already STOPPED since December 15 at 22:32. No orphaned bot
  processes remained before backup or installation.
- Verified private backup:
  `/home/kagee7ai/backups/whatsapp-movie-night-bot/20261216T142856Z-before-02fa570.harCjz`.
  `state.tar.gz` contains `.env`, `auth_info/` and `data/`; `code.tar.gz` contains
  old code/dependencies. Both archives passed tar comparison and SHA-256 checks.
  `replaced/` also retains prior deployed source/dependency roots.
- All **5,996** installed source/build/dependency files and symlinks matched the
  tested stage. Persistent state matched its backup before startup. A failed
  installation would restore replaced code and leave the previously stopped
  service stopped; no failure occurred.
- Supervisor started successfully. Existing WhatsApp authentication worked;
  messaging readiness reached true with zero reconnect attempts. Exactly one
  application Node process was observed (PID 30106; Supervisor wrapper PID 30085).
- Public `https://kageetai.net/health` returned HTTP 200 with `status: ok` and
  `whatsapp.connected: true`. Uberspace confirmed only the existing `/health`
  backend route to port 3000. No new public endpoint or monitor was created.
- Live state migrated to schema 3 with the existing **one suggestion preserved**,
  cycle `2026-12-12`, and pending deadline `2026-12-18T15:00:00.000Z` (Friday 16:00
  Berlin). `.env` and authentication files were preserved, not replaced.

The UptimeRobot dashboard opened at login, so its authenticated monitor state was
not verified. No live `/status` group message or production TEST email was sent.
Those specific end-to-end checks remain unperformed; Linux/module/state/readiness
and public HTTP verification are complete. No GitHub push or hosted Actions run
was performed.

Rollback must stop the new service and reconcile the current schema-3 attempt and
any new suggestions before old code can write state. Do not blindly restore the
old data archive or working auth credentials after production has resumed. Keep
both private archives and the installed inventory for recovery.


## Live command and mailbox verification: December 16

A live `/status` was sent once through the existing WhatsApp Web account in the
movie-night group. The actual group reply was observed:

```text
Deadline: Friday, 16:00 CET
Time remaining: 2d 3m
Suggestions so far: 1
```

One clearly marked TEST email was sent through the deployed alert module's bounded
sendmail transport, using its configured recipient and sender. The unique subject
marker was `BOT-TEST-20261216144119-d0f3b17f`; sendmail accepted it at
`2026-12-16T14:41:19.538Z`. Delivery was verified in the receiving mailbox's Trash
folder using the matching subject, recipient, Delivered-To header and message
date. Its body was also verified as explicitly TEST ONLY, with the deployed release
ID and verification token matching. This read-only verification used SSH after
the 1Password-backed mailbox read timed out; mailbox contents and flags were
preserved. Inbox, Archive and Spam searches had missed it because it was in Trash.
No mailbox move or deletion was performed by this check, and no duplicate TEST
message was sent. No poll was triggered and suggestions were not changed.

These observations supersede the earlier unperformed live-command/mailbox gates.
The UptimeRobot authenticated dashboard check remains login-blocked.
