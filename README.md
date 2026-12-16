# WhatsApp Movie Night Bot

A WhatsApp bot for weekly Friday movie nights. Collects movie suggestions throughout the week, looks them up via TMDB, and creates a poll at the configured deadline (Friday noon by default).

## Features

- **/suggest \<movie\>** - Suggest a movie (auto-searches TMDB)
- **/list** - View current suggestions
- **/status** - Check time until the poll
- **/help** - Show available commands
- One automatic reminder when no movies have been suggested within 24 hours of the deadline
- Automatic poll creation every Friday at 12:00 Europe/Berlin by default; production config uses 16:00
- Movie details include title, year, rating, description, poster, and IMDB link

## Prerequisites

- Node.js 22.23.5+
- A TMDB API key (free at [themoviedb.org](https://www.themoviedb.org/settings/api))
- A WhatsApp account (the bot runs as a linked device)

## Setup

1. **Clone and install dependencies:**

   ```bash
   git clone <your-repo-url>
   cd whatsapp-movie-night-bot
   npm ci
   ```

2. **Configure environment variables:**

   ```bash
   cp .env.example .env
   ```

   Edit `.env` with your values:

   ```bash
   TMDB_API_KEY=your_tmdb_api_key
   GROUP_JID=                           # Leave empty initially
   ALERT_EMAIL_TO=you@example.com       # WhatsApp re-pairing and storage alerts
   DEADLINE_TIMEZONE=Europe/Berlin
   DEADLINE_DAY=5                       # 0=Sunday, 5=Friday
   DEADLINE_HOUR=12
   PORT=3000
   ```

3. **Run the bot:**

   ```bash
   npm run dev
   ```

4. **Scan the QR code** with WhatsApp (Link a device > Link with QR code)

5. **Get your Group JID:**
   - Send any message in your movie night group
   - The bot will log the group JID
   - Copy it to your `.env` file and restart

## Commands

| Command | Description |
|---------|-------------|
| `/suggest <title>` | Search for a movie and suggest it |
| `/list` | Show all current suggestions |
| `/status` | Show deadline and time remaining |
| `/help` | Show help message |

Suggestions save immediately; a new suggestion replaces your previous selection.

## How It Works

1. Users suggest movies throughout the week using `/suggest`
2. The bot searches TMDB and saves the best match
3. Users can replace their suggestion with another `/suggest`
4. If there are still no suggestions within 24 hours of the deadline, the bot sends one reminder
5. At the configured deadline, the bot posts a poll with all suggestions
6. Delivered suggestions reset Saturday at midnight; unsent or uncertain suggestions survive

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Health check (for keep-alive) |
| `GET /status` | Bot status and next deadline |
| `GET /trigger-poll` | Manually trigger the poll |

## Session Persistence

### Connection recovery and health

The bot fetches the current WhatsApp protocol version before each connection attempt, with a 10-second timeout. If fetching fails or returns an invalid version, it logs a protocol fallback warning and uses the installed Baileys release's default. No authentication files are changed. This can recover version-expiry failures such as status 405, but does not guarantee compatibility with future WhatsApp protocol changes; Baileys upgrades still need testing.

Temporary disconnects retry after 2, 4, 8, 16, and 30 seconds, then 1, 2, 4, and at most 5 minutes between attempts. Successful connection resets the backoff. Status 401 means re-pairing is required and stops retries. Initial connection and reconnection setup errors are logged and retried as well.

`GET /health` returns HTTP 200 only after WhatsApp connects and finishes offline catch-up, and HTTP 503 during startup, catch-up, disconnection, or logout. Its `whatsapp` object includes `connected`, `disconnectedSince`, `lastDisconnectCode`, and `reconnectAttempts`. Configure an external uptime monitor to alert on sustained 503 responses or an unreachable server; Supervisor's `RUNNING` state alone does not establish WhatsApp connectivity. The endpoint reports messaging readiness, not an end-to-end message delivery test.

Baileys handles offline batches and top-level status acknowledgements. Application
readiness waits for offline completion, rather than only the handshake.

After five minutes continuously offline, the bot logs an error and emails `ALERT_EMAIL_TO` through local `sendmail`. Successful alerts are sent once per outage; failed deliveries retry every minute. A successful connection rearms the alert. Logout retains the immediate re-pairing alert described below. An external monitor is still needed for a stopped process or unreachable host, since the bot cannot email while it is not running.

### Unsent polls and weekly resets

Poll delivery is recorded only after all send operations complete. Persisted intent
prevents blind retries after a crash, partial send, or failed outcome write.
Known pre-send disconnection retains suggestions and unlocks submissions. An
uncertain outcome retains a locked snapshot for operator reconciliation. Known unsent polls retry automatically within two hours of their deadline. At
the cutoff, the missed round is discarded and submissions reopen for the next
configured weekly deadline.

Dated successful delivery prevents another send in that cycle and permits reset.
Concurrent polls are rejected. Weekly rollover during a poll is deferred. See the
schema migration and uncertainty procedure below before upgrading existing state.

The WhatsApp session is stored in `auth_info/`. On Render's free tier, this directory is ephemeral. You'll need to re-scan the QR code after each deploy.

When `GROUP_JID` is configured, unrelated incoming chats are ignored before decryption. The configured group, the linked account's own devices, and WhatsApp system traffic remain enabled. Without `GROUP_JID`, filtering stays disabled for group discovery. This reduces new encryption-session files from unrelated chats; it does not remove existing files or cap authentication storage. Check usage with `du -sh auth_info`; do not delete session files by age.

At startup and hourly, the bot checks allocated disk usage in `auth_info/` using the server's `du -sk` command. At 10 MiB or more it logs a warning and emails `ALERT_EMAIL_TO` when configured. It alerts once until usage drops below the threshold, or the process restarts; failed emails are retried on the next check. This uses the same allocation measurement as `du -sh auth_info`, with different display rounding. The server must provide `du` on the bot's PATH. No files are deleted automatically.

File content size counts the bytes inside files; disk usage counts the filesystem blocks allocated to them, plus directory storage. For example, on a filesystem with 4 KiB blocks, a 950-byte file typically occupies 4 KiB. Thousands of small encryption-key files can therefore contain about 1 MiB of data while using about 8 MiB of disk space. Sparse files demonstrate the reverse: their logical size can exceed the blocks actually allocated. The warning measures allocated space, rather than logical size or remaining account quota.

If WhatsApp removes the linked-device session, the bot prints a prominent
re-pairing warning and emails `ALERT_EMAIL_TO`, retrying failed attempts each minute
until local transport accepts one alert per logout episode.
Email is delivered through the server's local `sendmail` installation and no
message is sent to the WhatsApp group. Set `ALERT_EMAIL_FROM` only if you need
to override the default local sender address.

For persistent sessions, consider:
- Render's paid tier with persistent disk
- Storing auth state in a database
- Using environment variables (encoded)

### Responding to an auth storage warning

10 MiB is an investigation threshold, not evidence that the session is broken or the server is running out of space. There is no safe age-based cleanup: an old session file may still be needed to decrypt messages.

1. From the project directory on the server, check disk usage, free space, and file count:

   ```sh
   du -sh auth_info
   df -h .
   find auth_info -maxdepth 1 -type f | wc -l
   ```

   On Linux, inspect the largest files without reading their contents:

   ```sh
   find auth_info -maxdepth 1 -type f -printf '%s %f\n' | sort -nr | head -20
   ```

2. Confirm `GROUP_JID` is set to the movie-night group and the deployed bot includes the chat filter. Restart after changing configuration. The filter reduces future session creation from unrelated chats; it does not remove sessions already stored.

3. Record the size and count, then compare them the following day. If storage is stable and free space is sufficient, leave the files alone. If it keeps growing quickly, inspect bot logs for repeated connection/decryption errors and investigate the deployed Baileys version and account traffic before changing the threshold. Do not merely raise the threshold to hide unexplained growth.

   The warning does not send periodic reminders while usage remains above 10 MiB. Follow up after the first alert; another alert occurs only after usage falls below the threshold and crosses it again, or after a process restart.

4. For selective cleanup, group-specific `sender-key-` filenames can identify keys belonging to other groups or status broadcasts. Only quarantine files positively identified as outside the configured group, with the bot stopped. Keep the configured group's sender keys and sender-key memory, shared `session-` files, pre-keys, account credentials, and app-state files. Do not assume a shared session is unused because its identifier is unfamiliar or its timestamp is old. Move candidates into a private directory outside `auth_info`, record the filenames for rollback, then restart the bot and verify `/status` in the configured group. Moving files on the same filesystem reduces `auth_info` usage but does not free account disk space until the quarantine is deleted. Keep the backup until verification is complete; restore it with the bot stopped if needed. Never put quarantine directories inside `auth_info`, because they would still count toward the warning.

5. If a fresh linked-device session is needed, plan a short outage with access to the account's phone. Stop the bot through its existing process manager, rename `auth_info` to an unused backup name, restart the bot, and scan the new QR code. For example, **only while the bot is stopped**, and after confirming the destination does not exist:

   ```sh
   mv auth_info auth_info.before-reset
   ```

   Verify the bot reconnects and responds to `/status` in the configured group. The backup still consumes disk space; remove it only after the new session works and you no longer need the old state. Re-pairing can recreate some files, and the bot may miss commands during the outage. Never run two bot processes against the same auth directory.

Treat `auth_info` and its backups as credentials: keep them private, out of Git, and out of public logs. A reset is a recovery option, not routine maintenance or a guaranteed fix for continuing growth.

## Development

```bash
npm ci          # Install the locked dependency tree
npm test        # Build and run all tests
npm run dev     # Run with ts-node
npm run build   # Compile TypeScript
npm start       # Run compiled JS
npm run lint    # Run ESLint
```

CI runs `npm ci`, lint, and the complete test suite for pull requests and direct
pushes to main/master on Node 22. A local pass does not verify a hosted Actions run.

## Tech Stack

- **Runtime:** Node.js 22.23.5+ with TypeScript
- **WhatsApp:** [Baileys](https://github.com/WhiskeySockets/Baileys)
- **Movie API:** [TMDB](https://www.themoviedb.org/)
- **Scheduling:** node-cron
- **Server:** Express (health checks)

### Baileys 7 migration

Pinned Baileys 7.2.0 uses libsignal 7.0.1 and baileys-core 0.6.1 (bundled
WebAssembly). The application keeps its reconnect loop and Baileys' default
legacy `autoConnect` mode; do not enable a second reconnect owner. Offline batches
and status acknowledgements now belong to Baileys. Readiness still requires both
socket open and offline completion. Protocol lookup uses the cancellable WhatsApp
web-version helper with a 10-second deadline and installed-version fallback.

The CommonJS entry point requires Node 22.23.5 or later for synchronous ESM
loading. Keep the existing private `auth_info` directory; SQLite migration is not
required. Back it up with the service stopped before upgrading. Install with
`npm ci` on Linux, never copy macOS dependencies. Linux Node 22.23.5 installation,
WASM loading, session reuse, and live catch-up remain release gates. Never connect
a copied production session alongside the running bot.

### Suggestion storage and uncertain sends

Suggestion mutations validate and serialize a candidate, write a private exclusive
temporary file beside `data/suggestions.json`, fsync it, then rename it atomically.
Memory changes at rename. Directory fsync completes durability; failure after
rename makes the store read-only until recovery. Earlier failures leave memory
and the committed file unchanged. Orphan temporary files are ignored.

Malformed or unreadable existing state stops startup; preserve it for recovery.
Legacy movie metadata omitted by older files defaults to empty overview and null
links. Other invalid types and dates are rejected. No automatic corrupt-file reset.

Poll and reminder intent is saved before sending. Each fulfilled poll send saves
its message ID before the next step. A fulfilled Baileys 7.2.0 send returns a
locally generated message after relay; this does not prove a server ACK or
recipient delivery. The pending/sending boundary survives crashes before IDs
can be saved. A send failure without proof
that no message was attempted, a crash mid-send, or failure saving the outcome
requires operator reconciliation. Poll suggestions stay locked and survive reset;
an uncertain reminder is suppressed for its deadline. Known pre-send disconnection
can retry. Success means the Baileys promise completed, not recipient delivery.
Automatic recovery runs at startup/readiness, reconnect and once per minute.
Only known pre-send failures retry. Partial sends, missing message IDs, crashes
during a send and uncertain persistence require operator reconciliation.

### Weekly cycle migration

Schema 3 keeps `cycleStart` plus a poll attempt with its deadline, suggestion
snapshot, introduction/poll message IDs and pending/sending/sent/uncertain state.
Schema 2 and valid legacy files remain readable; the next mutation upgrades them.
`cycleStart` remains the most recent Saturday's date in the configured
timezone. Startup loads once and reconciles before starting cron or WhatsApp.
Minute checks, Saturday midnight, manual polls and suggestion writes reconcile
again. Dated completed cycles reset. Known unsent rounds expire after two hours; fresh
submissions belong to the next deadline and survive Saturday rollover.
In-flight sends defer rollover, and uncertain sends retain their locked snapshot.
DST and the server's own timezone do not change the calendar cycle. A deadline
in a nonexistent local hour is skipped that week; a repeated hour uses its first
occurrence. Deadline-specific reminder markers survive cycle migration/rollover.

An old undated `pollSent: true` stops startup for operator reconciliation. Legacy
locked state without a delivery/intent outcome stays locked as an ambiguous send. With
the service stopped, privately back up the state, verify which poll was sent,
and set `cycleStart` to that cycle's Saturday date (`YYYY-MM-DD`). If its delivery
cannot be established, retain the suggestions, set `pollSent: false`,
`pollPending: true`, and `locked: true` before assigning its known cycle. Restart
only after inspecting the file. Do not infer the week from modification time.
For uncertain sends, inspect the group and persisted state while stopped, then
record the verified outcome or explicitly cancel intent before retrying. Keep
that backup; old code cannot safely interpret newer intent fields.

External operations are bounded: TMDB search and details each have a 10-second
request/cancellation deadline; sendmail gets 15 seconds, then SIGTERM and at most
one second before SIGKILL; auth disk measurements use `du -sk` with 30 seconds and
64 KiB output. Mail stderr is capped at 4 KiB. Failed alert attempts release their
guards for later checks. TMDB errors log status/code without request credentials.

Logout (401) stops WhatsApp reconnection and retries a failed re-pairing email
once per minute, with one mail attempt in flight. Success stops that episode's
retry; a new session cancels pending retries. Without `ALERT_EMAIL_TO`, the bot
logs the re-pairing warning. Sendmail success means local transport acceptance;
mailbox delivery still needs verification during an authorized operational check.


### Production health and release checks

The existing public health URL is <https://kageetai.net/health>. Only `/health` is
proxied to the bot; `/status` and `/trigger-poll` keep their private routing.
`/health` returns only `status`, `whatsapp`, and `timestamp`; it exposes no movie,
store, group, or account details. The existing UptimeRobot monitor is managed in
the owner's UptimeRobot account; reuse it and verify it after releases.

Deployment requires separate authorization. Stage a tested release, run `npm ci`
and checks on Linux Node 22.23.5, stop the one Supervisor instance, verify no child
remains, and privately back up code plus `.env`, `auth_info/`, and `data/` before
replacement. Verify backup checksums. Deploy source without persistent state or
macOS node_modules. Start one instance and verify readiness, public HTTP 200,
monitoring, and a real `/status` reply. A rollback must account for the newer
schema and uncertain-send markers; do not let old code overwrite newer state.

Incoming commands flushed during offline catch-up wait on their current socket
until messaging readiness. Closure discards that socket's queue. Verified PN/LID
alternate identities supplied by Baileys replace the same person's suggestion
atomically, preserving one suggestion across addressing modes.

## License

MIT


### Approved late-poll policy

For the production Friday 16:00 Berlin deadline, automatic recovery is eligible
from 16:00 until 18:00 (cutoff excluded). At 18:00, a definitely unsent round is
cleared atomically and collection opens for the next Friday. No missed-round
email is sent. The next deadline is persisted, so restarts and Saturday midnight
do not clear those fresh suggestions or retry the expired round.

An in-flight or uncertain send is protected from expiry. Its snapshot and known
message IDs remain locked, and `ALERT_EMAIL_TO` receives a recovery notification.
Failed notification delivery retries on later minute checks. Once accepted by
sendmail, the alert marker persists; a new round rearms it. Manual poll responses
distinguish sent/already-sent, expired, in-progress and uncertain. An uncertain
attempt cannot be forced through the private endpoint; reconcile its stored
state against the group first. Keep newer state away from older application code.
