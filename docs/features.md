# Features

## Answering calls

- The callback at `POST /voice/callback` verifies the signature of each question over the raw body and answers inside Sent's 2.5 second deadline. It writes one row and answers. The text-back, the alert and every other slow step run after the answer.
- During business hours the answer rings `FORWARD_TO` with `dialTimeoutSeconds` set to `RING_SECONDS` and `callerId` set to the number that was dialed. The ring time defaults to 20 seconds so that the call ends before most carrier voicemail boxes pick up.
- Outside business hours, or on a closed date, the answer speaks `AFTER_HOURS_MESSAGE` and hangs up. With no `FORWARD_TO` it speaks `UNAVAILABLE_MESSAGE` and hangs up. Both count as missed at once.
- Business hours use the form `mon-fri 09:00-17:00; sat 09:00-13:00` in the business timezone, and daylight saving days follow the local clock.
- A window may cross midnight: `fri 18:00-02:00` is open from Friday 18:00 until Saturday 02:00, and `sun 22:00-01:00` runs into Monday. `24:00` is accepted as the end of a day (`sat 18:00-24:00`). A window that opens and closes at the same time is rejected, and so are windows that overlap, also across midnight.
- A closed date closes the windows that open on that date, including the part of an overnight window after midnight. It leaves alone the early hours of a window that opened the evening before, so closing Saturday still keeps Friday night open until 02:00.
- A call that an app user places from the number is passed through to its target (a phone number, an app user or a room) and never gets a text.
- A retried question (same `callId`) returns the answer that was stored for the first one, even when the hours changed in between.
- A question of an unknown type is answered with a hangup. A question with a bad signature gets 401, a bad body gets 400 and a body over 32 KB gets 413.

## How a missed call is known

Sent allows one dial per answer and sends no further question when the dialed phone does not pick up. The app therefore learns about an unanswered ring only from what Sent reports afterwards:

- A `call.failed` webhook for the call, with any reason (`no_answer`, `rejected` for busy or declined, no reason when the caller hangs up while it rings, or a setup reason such as `callback_timeout`).
- A `call.completed` webhook with a duration under `ANSWERED_MIN_SECONDS` (default 1). A call that connected for a few seconds counts as answered unless you raise the setting, which also catches a carrier voicemail that picked up.
- The call record itself. A call that is still ringing after the ring time plus 45 seconds is looked up with `GET /v3/voice/calls/{id}` every 30 seconds, so a missing webhook does not lose a miss. The app gives up on a call with no final status after 6 hours.

Events can arrive twice or out of order. A `call.completed` with a real duration after a miss was recorded turns the call into an answered one, adds a note and calls off a text that is still scheduled. A call from the same caller that is answered before a scheduled text is released also calls that text off.

## The text-back

The text goes to the caller number from the call, as one template message through the Sent API. It names the business, says in one sentence that nobody answered and tells the caller to reply. A booking link is added when `BOOKING_LINK` is set. The rules are enforced in code:

- Only incoming calls that really were missed get a text.
- Callers who hide their number, numbers that are not valid E.164, toll free and premium numbers and mobile prefix mismatches for the countries listed in `src/phone.ts` are skipped.
- The business numbers (`VOICE_NUMBER`, `FORWARD_TO` and `OWN_NUMBERS`) never get a text.
- A number that texted STOP is stored as opted out and is never texted again, even if Sent would block it. The same holds for `contact.opt_out` events and for a Sent contact with `opt_out` set.
- A Sent contact whose channels contain no text channel is skipped.
- One text per caller in the window `TEXT_WINDOW_HOURS` (default 12). Five calls in a row give one text. The window is claimed with one atomic database statement, so parallel calls cannot send twice.
- At most `DAILY_TEXT_CAP` texts per business day. A text that fails permanently, is cancelled before going out, or is reported as failed, blocked or filtered returns its slot to the day it was counted on.
- Quiet hours (default 21:00 to 08:00 in the business timezone) hold the text. The app sends it to Sent at once with `scheduled_at` set to the end of the window, never earlier than two minutes ahead, so Sent releases it even if the app is down.
- The idempotency key is built from the call id, so a retry cannot send a second text.
- The template names are lists. The first approved name wins, and the last name is used when none is approved. The default lists hold only the two templates of this repo, because none of Sent's standard `sent_` templates mentions a missed call.
- The channel is never pinned. When the dialed number is an active SMS number of the account, the send is limited to that number so that the caller sees the number they called.
- A send that fails does not touch the call. A temporary error is retried up to three times a minute apart. A permanent error is stored with its reason, and the window is released so that the next call from the caller tries again.
- Delivery events move the text through scheduled, queued, sent and delivered and never backwards. A late `queued` event does not overwrite `delivered`.

## Replies

- A reply from a number that was texted opens an item under Needs reply with the call it belongs to.
- STOP, CANCEL, UNSUBSCRIBE, QUIT and END store an opt-out and call off a scheduled text. START and UNSTOP clear it. HELP and INFO are flagged. Sent answers these keywords itself, so the app only shows them under "Left to Sent".
- The front desk marks an item handled or reopens it from the admin page.
- Replies from numbers that were never texted are ignored.

## Alerts

When `ALERT_WEBHOOK_URL` is set, each new missed call and each new reply posts `{ "text": "..." }` to that Slack compatible address. The numbers are masked. Alerts go through a database outbox with retries of up to eight attempts, so a failing endpoint never loses an alert and never delays a call or a text.

## Admin page

- Behind a login (`ADMIN_PASSWORD`, signed `HttpOnly` cookie, 12 hours, lockout after 5 wrong passwords in 5 minutes). Without a password the page is open and the app warns at startup.
- Counts for today, the daily text usage, a readiness card that checks the real account (key, voice number, callback address, webhook, template, replies), the call list with the status of each text, the Needs reply list and the settings as read only values.
- Lists show masked numbers. A detail view behind the login shows the full number and the history of the caller.

## Command line

| Command | What it does |
| --- | --- |
| `npm run setup:templates` | Creates the two text templates on the account. |
| `npm run setup:webhook -- <https address>` | Registers a webhook for `call`, `message` and `contact` events and saves its secret to `.env`. |
| `npm run setup:number -- --url <https address>` | Turns calls on for the number, sets its callback address and saves the callback secret to `.env`. |
| `npm run doctor` | Checks the real account and the local settings and says what is missing. |
| `npm run simulate -- <scenario>` | Posts signed questions and events to a local app in sandbox mode. |
| `npm run seed:demo` | Fills a database with a fictional day at a dental office. |

## Operations

- SQLite by default, Postgres when `DATABASE_URL` is set, or `POSTGRES_URL` and `POSTGRES_URL_NON_POOLING` as the names that Vercel sets. The same test suite runs on both.
- Always on, on Render or Docker: one instance. The background checks, the retries and the alert outbox run inside the process.
- Serverless, on Vercel with Postgres: each background task goes to `waitUntil`, Vercel Cron calls `/api/cron/tick` with `CRON_SECRET` for the periodic checks, and each webhook starts them at most every 30 seconds per instance.
- Unfinished texts and misses without a text are picked up again after a restart.
- Security headers on every response, a body size limit and path checks on the admin API.
