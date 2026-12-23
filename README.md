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
| `GET /health` | WhatsApp readiness and uptime monitoring |
| `GET /status` | Bot status and next deadline |
| `GET /trigger-poll` | Manually trigger the poll |

## Session Persistence

### Connection recovery and health

The bot fetches the current WhatsApp protocol version before each connection attempt, with a 10-second timeout. If fetching fails or returns an invalid version, it logs a protocol fallback warning and uses the installed Baileys release's default. No authentication files are changed. This can recover version-expiry failures such as status 405, but does not guarantee compatibility with future WhatsApp protocol changes; Baileys upgrades still need testing.

Temporary disconnects retry after 2, 4, 8, 16, and 30 seconds, then 1, 2, 4, and at most 5 minutes between attempts. Successful connection resets the backoff. Status 401 means re-pairing is required and stops retries. Initial connection and reconnection setup errors are logged and retried as well.

`GET /health` returns HTTP 200 only after WhatsApp connects and finishes offline catch-up, and HTTP 503 during startup, catch-up, disconnection, or logout. Its `whatsapp` object includes `connected`, `disconnectedSince`, `lastDisconnectCode`, and `reconnectAttempts`. Supervisor's `RUNNING` state alone does not establish WhatsApp connectivity. The endpoint reports messaging readiness, not an end-to-end message delivery test.

Baileys handles offline batches and top-level status acknowledgements. Application
readiness waits for offline completion, rather than only the handshake.

After five minutes continuously offline, the bot logs an error and emails `ALERT_EMAIL_TO` through local `sendmail`. Successful alerts are sent once per outage; failed deliveries retry every minute. A successful connection rearms the alert. Logout retains the immediate re-pairing alert described below. An external monitor is still needed for a stopped process or unreachable host, since the bot cannot email while it is not running.

### Production monitoring

[UptimeRobot](https://dashboard.uptimerobot.com/monitors/804963800) checks
the production [health endpoint](https://kageetai.net/health) every five
minutes. UptimeRobot can alert when the endpoint is unreachable or returns an
error, including when the bot is down and cannot send its own email alert.
Only `/health` is exposed publicly. `/status` and `/trigger-poll` remain private.

The monitor is managed in the owner's UptimeRobot account. After each release,
confirm that the public endpoint returns HTTP 200 and the existing monitor shows
**Up**.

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

The WhatsApp session is stored in `auth_db/auth.sqlite` using Baileys’ SQLite adapter with Node's built-in SQLite driver. The directory is private and includes SQLite journal files. On Render's free tier, this directory is ephemeral. You will need to scan a QR code again if the session is lost.

When `GROUP_JID` is configured, unrelated incoming chats are ignored before decryption. The configured group, linked account's own devices, and WhatsApp system traffic remain enabled. Without `GROUP_JID`, filtering stays disabled for group discovery. The filter reduces unrelated sessions but does not cap storage.

At startup and hourly, the bot checks allocated disk usage in `auth_db/` including SQLite sidecar files with `du -sk`. At 10 MiB or more it logs a warning and emails `ALERT_EMAIL_TO` when configured. It alerts once until usage drops below the threshold or the process restarts. Failed emails are retried on the next check. No files are deleted automatically.

If WhatsApp removes the linked-device session, the bot prints a re-pairing warning and emails `ALERT_EMAIL_TO`, retrying failed attempts each minute until local transport accepts one alert. Email uses the server's local `sendmail`. Set `ALERT_EMAIL_FROM` only to override the local sender address.

### Migrate a legacy auth directory

While the bot is stopped, install the locked dependencies and run:

```sh
npm ci
npm run migrate:auth
```

The migration copies credentials and all supported Signal records to a temporary SQLite database, verifies each value after reopening it, checks database integrity, and publishes it only after verification. An existing database is never overwritten. The source `auth_info/` remains intact as a private recovery backup. Startup refuses to generate a new session when legacy auth exists but the migrated database is missing.

Verify the bot replies to `/status` after resuming service. A valid migrated linked-device session should reconnect without a QR code. Keep the legacy backup until successful live verification. If the session has meanwhile been removed by WhatsApp, re-pairing may still be necessary.

### Responding to an auth storage warning

10 MiB is an investigation threshold. Check allocated disk space and available space:

```sh
du -sh auth_db auth_info
df -h .
```

SQLite substantially reduces per-key filesystem allocation overhead, but does not cap the number of pre-keys Baileys generates. Compare usage over time and inspect connection and decryption errors if it continues growing. Do not delete encryption keys based on age. The legacy backup consumes disk space separately from the active database.

Treat the database, SQLite sidecars and any legacy auth files as credentials. Keep them private and out of Git. Back up or move auth directories only while the bot is stopped. If a fresh linked-device session is needed, move both `auth_db/` and any `auth_info/` to private unused backup locations before starting and scanning the new QR code. Never use the same WhatsApp session concurrently in two bot processes.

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

Pinned Baileys 7.3.0 uses bundled WebAssembly crypto. The application keeps its reconnect loop and Baileys' default
legacy `autoConnect` mode; do not enable a second reconnect owner. Offline batches
and status acknowledgements now belong to Baileys. Readiness still requires both
socket open and offline completion. Protocol lookup uses the cancellable WhatsApp
web-version helper with a 10-second deadline and installed-version fallback.

The CommonJS entry point requires Node 22.23.5 or later for synchronous ESM
loading. Migrate the existing private `auth_info` directory to SQLite with the
service stopped and keep the original as a backup. Install with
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
its message ID before the next step. A fulfilled Baileys 7.3.0 send returns a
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
remains, and privately back up code plus `.env`, `auth_db/`, `auth_info/`, and `data/` before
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
