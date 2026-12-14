<p align="center">
  <img src="docs/banner.svg" alt="Missed call text-back: when nobody picks up, the caller gets a text and the reply reaches a person" width="100%">
</p>

# Missed call text-back

This repository is a missed call text-back service for a small business. When a customer calls a Sent number and nobody picks up, the app texts the caller within seconds, says that the business will answer, and puts the caller's reply on a page where the front desk can handle it. Sent takes the call, rings the business phone and reports what happened. The app decides what the caller hears and whether to send a text, and it enforces every texting rule in code.

It runs in two ways that share the same code. Always on, on Render or in Docker, one process does the background work. Serverless, on Vercel, each background task is handed to `waitUntil` and Vercel Cron runs the periodic checks. See [Choose where to run it](#choose-where-to-run-it).

<p>
  <a href="https://github.com/sentdm-examples/missed-call-text-back/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/sentdm-examples/missed-call-text-back/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-339933?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white">
  <img alt="@sentdm/sentdm 0.55" src="https://img.shields.io/badge/%40sentdm%2Fsentdm-0.55-266df0.svg">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green.svg">
</p>

**Key Sent integration files**

- [`src/messenger.ts`](src/messenger.ts) is the only module that imports the Sent SDK: texts, call records, contacts, voice numbers, webhooks and templates.
- [`src/api.ts`](src/api.ts) and [`src/signature.ts`](src/signature.ts) hold the `POST /voice/callback` route and the `POST /webhooks/sent` route with their signature checks.
- [`src/voice.ts`](src/voice.ts) reads Sent's question and builds the answer: ring a phone, or say a message and hang up.
- [`src/calls.ts`](src/calls.ts) turns `call.*` events and call records into "missed" or "answered", and [`src/texts.ts`](src/texts.ts) sends the text-back under the rules.
- [`scripts/commands.ts`](scripts/commands.ts) creates the templates, the webhook and the voice number, and runs `doctor` and `simulate`.

## The problem

A small office misses calls while the staff are with a patient or a customer. Most callers who reach voicemail hang up and phone the next business on the list. A text that arrives while the caller still holds the phone brings many of them back, but only when it goes out once, to a real mobile number, at a sensible hour, and when the reply lands in front of a person instead of in a dead inbox.

## What this repo solves

| Problem | How the repo handles it |
| --- | --- |
| The caller never gets a reply | A missed call triggers one text within seconds, built from an approved template with the business name and an optional booking link. |
| Guessing whether a call was missed | The app uses what Sent reports: `call.failed`, `call.completed` with no connected time, or the call record itself. A call that nobody has reported is looked up again. |
| Five calls give five texts | An atomic claim in the database allows one text per caller per window (12 hours by default), and parallel calls cannot race past it. |
| Texts to numbers that must not get one | Hidden, invalid, toll free, business and opted out numbers are skipped, and a Sent contact that cannot receive texts is skipped. |
| Texts at night | Quiet hours (21:00 to 08:00 by default, business timezone) schedule the text with `scheduled_at`, so Sent releases it in the morning. |
| Costs getting out of hand | A daily cap limits the texts per business day. |
| Replies get lost | A reply opens an item under Needs reply, STOP is stored and honored, and the front desk marks items handled. |
| A failing Sent API breaks the call | The callback only writes one row and answers. The text, the alert and every retry run after the answer. |
| Not knowing whether setup works | `npm run doctor` and the readiness card check the real account: key, number, callback address, webhook, template and reply channel. |

**Contents:** [Demo](#demo) · [How it works](#how-it-works) · [Choose where to run it](#choose-where-to-run-it) · [Features](#features) · [Stack](#stack) · [Quick start](#quick-start) · [Screenshots](#screenshots) · [Behaviour](#behaviour) · [Key integration points](#key-integration-points) · [Failure behavior](#failure-behavior) · [Security design](#security-design) · [Configuration](#configuration) · [API](#api) · [Project layout](#project-layout) · [Deploying](#deploying) · [Deploy on Vercel](#deploy-on-vercel) · [Requirements](#requirements) · [What was tested](#what-was-tested) · [FAQ](#faq)

## Demo

<p align="center">
  <img src="docs/demo.gif" alt="A scroll through the admin page with its counts, setup checks, call list and Needs reply list, then an open call with its history" width="800">
</p>

The calls in the recording and in the screenshots below come from [`scripts/seed-demo.ts`](scripts/seed-demo.ts), which fills a database with a fictional day at Maple Street Dental. The script sends signed questions and events to the real `/voice/callback` and `/webhooks/sent` routes, the way Sent does, with a stand-in for the Sent API. No call was placed and no text was sent for these images. The phone numbers are fictional and the page masks them.

## How it works

```mermaid
flowchart LR
    A[Caller] --> B[Sent voice number]
    B -- "call.request question" --> C["POST /voice/callback"]
    C -- "connectToNumber" --> B
    B --> D[Business phone]
    B -. "call.failed" .-> E["POST /webhooks/sent"]
    E --> F[(Calls and texts)]
    F --> G[Text-back rules]
    G --> H[Sent messages API]
    H --> I[Text to the caller]
    I -. "reply" .-> E
    E --> J[Needs reply on the admin page]
```

| Part | File |
| --- | --- |
| Callback route, webhook route, admin API | `src/api.ts` |
| Signature check over the raw body | `src/signature.ts` |
| Question parser and answer builder | `src/voice.ts` |
| Call states and missed call detection | `src/calls.ts` |
| Text-back rules, quiet hours, retries | `src/texts.ts` |
| Replies, STOP and HELP | `src/replies.ts` |
| Alerts outbox | `src/alerts.ts` |
| Business hours and quiet hours | `src/hours.ts` |
| Sent SDK wrapper | `src/messenger.ts` |
| SQLite and Postgres store | `src/sql-store.ts`, `src/sqlite-store.ts`, `src/postgres-store.ts` |
| Readiness checks | `src/readiness.ts` |
| Admin page | `app/admin/`, `components/`, `lib/client/` |

![Sequence of one missed call](docs/flow.svg)

1. **Call:** A caller dials your Sent number. Sent sends a signed `call.request` question to `/voice/callback`.
2. **Answer:** The app checks the signature and saves the call. It replies within 2.5 seconds. In business hours it rings `FORWARD_TO`. After hours it plays a short message and hangs up.
3. **Ring:** Sent rings your phone. If nobody picks up, Sent sends a `call.failed` webhook.
4. **Check:** The app marks the call as missed. It sends a text only if four rules hold. The number is real. The caller has not opted out. No text went out in the last 12 hours, which is the default window. The daily cap is not reached.
5. **Text:** The app sends a template message with an idempotency key built from the call id. In quiet hours it waits until morning.
6. **Reply:** The caller writes back, and Sent sends `message.received`. The reply shows under Needs reply. A STOP is saved and Sent answers it.

Sent allows one dial per answer and sends no further question when the dialed phone does not pick up. This is why the app learns about a missed call from the webhook or the call record and not from the callback, and why it rings one phone (`FORWARD_TO`) and not a list. To reach several people, use a hunt group at your phone provider and put its number in `FORWARD_TO`.

## Choose where to run it

The callback, the rules, the admin page and the stores are the same in both modes. The `VERCEL` environment variable, which Vercel sets in every deployment, selects the serverless mode.

| | Always on | Serverless |
| --- | --- | --- |
| Where | Render, Docker or any machine that keeps a process running | Vercel |
| Selected by | The default | `VERCEL` is set |
| Database | SQLite by default, or Postgres | Postgres, because a function keeps no files |
| Text-back, alerts | Run in the process after the answer | Each task goes to `waitUntil`, so the function stays alive until it finishes |
| Retries, status checks, reconcile | A timer runs them every 15 seconds | Vercel Cron calls `/api/cron/tick`, and a webhook starts them at most every 30 seconds per instance |
| Extra setting | None | `CRON_SECRET` |
| Instances | One | As many as the traffic needs |
| First call after an idle period | Answered at once | A cold start comes first, see [Cold starts](#cold-starts) |

Always on is the simplest setup and answers every call at the same speed. Serverless costs nothing while no call arrives and needs no server to look after, at the price of a cold start and a schedule for the periodic checks. [Deploying](#deploying) has the steps for each.

## Features

The app rings one phone, speaks an after hours message, texts the caller once per window, schedules texts around quiet hours, tracks delivery, collects replies, honors STOP and posts alerts to a Slack compatible address. The admin page has a readiness card and masks numbers outside the detail views. See [docs/features.md](docs/features.md) for the full list.

## Stack

| Layer | Choice |
| --- | --- |
| Runtime | Node 22, Next.js 16 route handlers, TypeScript strict, one Node process or Vercel Functions |
| Messages and calls | `@sentdm/sentdm` 0.55 in one module |
| Storage | SQLite (`node:sqlite`) by default, Postgres when `DATABASE_URL` or `POSTGRES_URL` is set, and always Postgres on Vercel |
| UI | React 19, the Sent visual style, no third party scripts or fonts from a CDN |
| Checks | Biome, a prose check, the Node test runner on both databases, `npm audit`, CodeQL |

## Prerequisites

- Node 22.13 or newer.
- A Sent account with phone calls enabled by Sent support (support@sent.dm), a number with calls on and an SMS sender. See [docs/going-live.md](docs/going-live.md).
- A public HTTPS address for the callback and the webhook. A tunnel works while you develop, because Sent only calls public addresses. A Vercel deployment already has one.

## Quick start

```bash
git clone https://github.com/sentdm-examples/missed-call-text-back.git
cd missed-call-text-back
npm install
cp .env.example .env          # set SENT_DM_API_KEY, VOICE_NUMBER, FORWARD_TO, BUSINESS_NAME, ADMIN_PASSWORD, PUBLIC_URL
npm run setup:templates
npm run dev                   # in a second terminal, with the tunnel open
npm run setup:number -- --url https://your-address.example.org
npm run setup:webhook -- https://your-address.example.org
npm run doctor -- --test
```

`setup:number` saves `SENT_VOICE_CALLBACK_SECRET` and `setup:webhook` saves `SENT_DM_WEBHOOK_SECRET` to `.env` with owner-only permissions. Restart the app after both commands. The templates need approval from Sent before a text-back can go out.

To try the whole flow without Sent or a phone, start the app with `SENT_SANDBOX=true` and run `npm run simulate -- missed`. The command posts a signed question and a signed `call.failed` event to the local app, and the app sends the text in sandbox mode, which Sent validates and does not deliver.

What you will see in the terminal:

```text
$ npm run doctor
[ok  ] Sent API key: Connected to the Sent account "Maple Street Dental".
[ok  ] Voice number: +1 *** *** 0100 takes calls.
[ok  ] Callback address: Sent asks https://calls.maple-street-dental.example/voice/callback about each call.
[ok  ] Callback secret: SENT_VOICE_CALLBACK_SECRET is set, so questions are verified.
[ok  ] Webhook: https://calls.maple-street-dental.example/webhooks/sent receives call and message events.
[ok  ] Text template: "missed_call_text_back" is approved.
[ok  ] Replies: The account has a sender that can receive replies.
[ok  ] Phone to ring: Calls ring +1 *** *** 0111 for 20 seconds.
[ok  ] Admin password: The admin page is behind a password.
[info] Alerts: ALERT_WEBHOOK_URL is not set, so no alerts are posted.
Everything that the command can check is in place.
```

## Screenshots

The screenshots come from the running app with the sample data of [`scripts/seed-demo.ts`](scripts/seed-demo.ts) for a fictional dental office. The phone numbers are fictional and the page masks them.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/overview.png" alt="Admin page with the counts for today and the setup checks"></td>
    <td width="50%"><img src="docs/screenshots/calls.png" alt="Call list with the outcome and the text status of each call, and the Needs reply list"></td>
  </tr>
  <tr>
    <td align="center">The counts and the setup checks show whether the app can take calls.</td>
    <td align="center">Each call shows its outcome and the status of its text, and replies wait on the right.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/call-detail.png" alt="Call details with the full number, the text status and the history of the caller"></td>
    <td width="50%"><img src="docs/screenshots/failed-text.png" alt="A missed call whose text failed, with the reason from Sent and the fix"></td>
  </tr>
  <tr>
    <td align="center">A call opens with the full number, the text and the caller's history.</td>
    <td align="center">A failed text shows the reason from Sent and what to change.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/settings.png" alt="Settings of the app as read only values"></td>
    <td width="50%"><img src="docs/screenshots/sign-in.png" alt="Admin sign-in page with a password field"></td>
  </tr>
  <tr>
    <td align="center">The settings that matter are shown read only, and they come from the environment.</td>
    <td align="center">The admin page sits behind a sign-in page.</td>
  </tr>
</table>

To open the same page on your own machine, build the sample database and start the app on it with a stand-in for the Sent API. Sign in with the password `preview-only`.

```bash
npm run build
npm run seed:demo -- --db /tmp/demo.db --serve
```

The command listens on port 3001 and takes `--port` to change it. It refuses to overwrite an existing database file unless you add `--force`.

## Behaviour

| Situation | What happens |
| --- | --- |
| Call during business hours, phone picks up | The call connects. The call counts as answered and nobody gets a text. |
| Call during business hours, nobody picks up | The call ends after `RING_SECONDS`. Sent reports `call.failed`, and the caller gets one text. |
| The phone is busy or declines | Sent reports `call.failed` with reason `rejected`, and the caller gets one text. |
| The caller hangs up while it rings | Sent reports `call.failed` without a reason, and the caller gets one text. |
| Call after hours or on a closed date | The caller hears `AFTER_HOURS_MESSAGE` and the call ends. The text goes out at once, or at the end of quiet hours. |
| No `FORWARD_TO` is set | The caller hears `UNAVAILABLE_MESSAGE`, and the text goes out. |
| The phone connects for fewer than `ANSWERED_MIN_SECONDS` | The call counts as missed. The default is 1, so a call that connected counts as answered. Raise it to catch a carrier voicemail that picks up. |
| The same caller phones again within the window | The call is recorded and no second text goes out. |
| The caller hides the number | The call is recorded and no text goes out. |
| The caller texted STOP before | The call is recorded and no text goes out, even if Sent would also block it. |
| An app user places a call from the number | The call is passed through to its target and is never texted. |

Business hours use the form `mon-fri 09:00-17:00; sat 09:00-13:00` and `QUIET_HOURS` uses `21:00-08:00`. Both follow the local clock of `BUSINESS_TIMEZONE`, so daylight saving days need no special handling. The quiet hours use the business timezone because Sent does not tell the app where the caller is. Sent also holds texts that fall inside quiet hours of the destination country.

## Key integration points

Signature check over the raw bytes, with the key from the callback secret (`src/signature.ts`):

```ts
const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
const digest = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.`).update(rawBody).digest('base64');
```

The answer that rings the phone (`src/voice.ts`). The caller id is the number that was dialed, which the account always owns:

```ts
answer: { action: { action: 'connectToNumber', number: config.forwardTo, callerId: question.number, dialTimeoutSeconds: config.ringSeconds, record: false } }
```

One text per caller and window, and the daily cap, in one transaction (`src/sql-store.ts`):

```sql
INSERT INTO text_claims (caller, call_id, claimed_at) VALUES (?, ?, ?)
ON CONFLICT (caller) DO UPDATE SET call_id = excluded.call_id, claimed_at = excluded.claimed_at
WHERE text_claims.claimed_at <= ?
```

The text with an idempotency key from the call id, held until quiet hours end, and no pinned channel (`src/texts.ts`, `src/messenger.ts`):

```ts
messageId = await sent.send({ to: call.caller, template: { name, parameters }, scheduledAt: sendAt, idempotencyKey: `missed-call-${callId}`, from: call.number });
```

## Failure behavior

| What goes wrong | What the app does |
| --- | --- |
| The Sent API is down when a call is missed | The callback is unaffected. The text is retried up to three times a minute apart, and then marked failed with the reason. |
| The send is accepted but cannot be saved | The next check sends again with the same idempotency key, and Sent returns the same message. |
| A webhook is delivered twice or out of order | The event id is stored, a repeat does nothing, and a text status never moves backwards. |
| A webhook fails to process | The id is released and the app answers 500, so Sent delivers it again. |
| Sent never delivers the webhook | A call that is still ringing after the ring time plus 45 seconds is looked up in the call record every 30 seconds. |
| Sent retries the callback after a slow answer | The call id is the key. The stored answer is returned and nothing is duplicated. |
| The callback arrives after the call ended | The stored state wins, and an ended call is never turned into a missed one. |
| The question is malformed, oversized or signed with the wrong secret | The app answers 400, 413 or 401 and stores nothing. A rotated secret gives 401 until the app has the new one. |
| The question has an unknown type | The app hangs up. |
| The database fails while saving the call | The app still answers, and the call is learned from the webhook. |
| The process restarts between a miss and its text | Unfinished texts and misses without a text are picked up again. |
| A Vercel function reaches its time limit before the text goes out | Vercel cancels the work. The next periodic check sends the text again with the same idempotency key, so the caller gets one text. |
| A call is reported as answered after the text was scheduled | The scheduled text is called off, and the call is marked answered with a note. |
| The alert endpoint fails | The alert stays in the outbox and is retried up to eight times. Nothing else waits for it. |
| The caller texted STOP while a text was scheduled | The scheduled text is called off and the opt-out is stored. |
| Two calls from one caller arrive together | The atomic claim lets one of them send. |

## Security design

The callback and webhook signatures are checked in constant time over the raw body with separate secrets, and a timestamp more than five minutes from the clock is refused. Numbers are masked in every list and alert. The admin page uses a signed `HttpOnly` cookie and a login lockout. See [docs/security.md](docs/security.md).

## Configuration

| Variable | Meaning |
| --- | --- |
| `SENT_DM_API_KEY` | The Sent API key. |
| `VOICE_NUMBER` | The Sent number that takes the calls, in international format. |
| `FORWARD_TO` | The phone that rings. Leave it empty to play the unavailable message to every caller. |
| `SENT_VOICE_CALLBACK_SECRET`, `SENT_DM_WEBHOOK_SECRET` | The signing secrets. `npm run setup:number` and `npm run setup:webhook` save them. |
| `BUSINESS_NAME`, `BUSINESS_TIMEZONE`, `BUSINESS_HOURS`, `CLOSED_DATES` | The business that the texts and the spoken messages speak for. |
| `RING_SECONDS` | How long the phone rings, 5 to 60 seconds. The default is 20. |
| `QUIET_HOURS`, `TEXT_WINDOW_HOURS`, `DAILY_TEXT_CAP`, `ANSWERED_MIN_SECONDS` | The text-back rules. |
| `BOOKING_LINK` | Optional. Selects the template with a booking link. |
| `SENT_TEMPLATE_NAME`, `SENT_TEMPLATE_NO_LINK_NAME` | The template for each case. Each accepts a comma separated list, and the first approved name wins. |
| `ALERT_WEBHOOK_URL` | Optional Slack compatible address for missed call and reply alerts. |
| `PUBLIC_URL` | The HTTPS address of the app. The setup commands and the readiness card use it. On Vercel, set it only for a custom domain, because the card reads the address of the request otherwise. |
| `ADMIN_PASSWORD` | Locks the admin page. Without it the page is open and the app warns. Use at least 8 characters. |
| `DATABASE_URL` | Postgres URL. SQLite in `data/` when empty. The app reads `POSTGRES_URL` and then `POSTGRES_URL_NON_POOLING` when it is empty, which are the names that a Vercel Postgres database sets. Vercel needs one of the three. |
| `CRON_SECRET` | Required on Vercel, optional elsewhere. At least 16 letters, numbers or symbols without spaces. Vercel sends it as `Authorization: Bearer <value>` to `/api/cron/tick`, and the route refuses every other request. |
| `TRUST_PROXY` | Set it to `1` behind Render or Vercel, so that the login lockout and the secure cookie use the address that the proxy forwards. |
| `SENT_SANDBOX` | Sandbox mode, which Sent validates and does not deliver. |

See [.env.example](.env.example) for the rest.

## API

| Endpoint | Purpose |
| --- | --- |
| `POST /voice/callback` | Signed questions from Sent. Answers with an action. |
| `POST /webhooks/sent` | Signed `call`, `message` and `contact` events. |
| `GET /healthz` | Liveness. |
| `GET /api/cron/tick` | Runs the periodic checks once. Needs `Authorization: Bearer <CRON_SECRET>`, and answers `401` otherwise. Vercel Cron calls it. |
| `GET /api/config` | Business name, timezone and sandbox flag. |
| `POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/session` | Admin session. |
| `GET /api/admin/summary`, `GET /api/admin/settings`, `GET /api/admin/readiness` | Counts, settings and checks. |
| `GET /api/admin/calls`, `GET /api/admin/calls/{id}` | Calls and one call with the full number and history. |
| `GET /api/admin/replies`, `GET /api/admin/replies/{id}` | Replies and one reply with the full number. Add `?status=open`, `?status=handled` or `?status=flagged` to list one status only; any other value answers 400. |
| `GET /api/admin/calls.csv`, `GET /api/admin/replies.csv` | The same newest 500 calls or replies as a CSV download, with numbers masked as on the dashboard. Every field is quoted, and a value that starts with `=`, `+`, `-`, `@` or a tab gets a leading `'` so a spreadsheet shows it as text. Masked numbers start with `+`, so every value in the `phone` column has that `'` in front; drop it if a script reads the file. Calls: `id, phone, direction, decision, outcome, miss_reason, failure_reason, duration_seconds, received_at, ended_at, text_status, text_skip_reason, text_channel, text_send_at, note`. Replies: `id, phone, call_id, received_at, kind, keyword, status, handled_at, channel, text`. |
| `POST /api/admin/replies/{id}/handled`, `POST /api/admin/replies/{id}/reopen` | Mark a reply handled or open it again. |

```bash
curl -X POST http://localhost:3000/api/admin/login -H 'content-type: application/json' -d '{"password":"..."}' -c jar
curl -b jar http://localhost:3000/api/admin/calls
```

## Project layout

```text
missed-call-text-back/
├── .github/                                                        CI (SQLite and Postgres 17), CodeQL and its config, dependency review, Dependabot
├── .vercelignore                                                   Files that a Vercel upload leaves out
├── app/                                                            Next.js routes
│   ├── voice/
│   │   └── callback/                                               POST /voice/callback, the question from Sent
│   ├── webhooks/
│   │   └── sent/                                                   POST /webhooks/sent, call, message and contact events
│   ├── api/
│   │   ├── [...path]/                                              Admin and public JSON API
│   │   └── cron/tick/                                              GET /api/cron/tick, the periodic checks that Vercel Cron starts
│   ├── admin/                                                      Admin page and sign-in page (login/)
│   ├── healthz/                                                    Liveness check
│   ├── globals.css                                                 The Sent style
│   └── layout.tsx, page.tsx                                        Root layout and home page
├── components/                                                     Admin page components and the setup problem page
├── docs/                                                           Features, security, going live, sending to real phones, assets
│   ├── templates/                                                  The two text templates that setup:templates creates
│   └── screenshots/                                                1280 by 800 screenshots of the admin page
├── lib/
│   └── client/                                                     Browser helpers: API client, formatting, plain-language reasons
├── public/
│   └── fonts/                                                      Inter, bundled
├── scripts/                                                        CLI (cli.ts, commands.ts), demo data (seed-demo.ts, demo-sent.ts), prose check
├── src/
│   ├── api.ts                                                      Callback, webhook, cron and admin routes as a function from Request to Response
│   ├── app.ts                                                      Wires the services together
│   ├── voice.ts                                                    Question parser and answer builder
│   ├── calls.ts                                                    Call states, missed call detection, reconcile
│   ├── texts.ts                                                    Text-back rules, quiet hours, retries, status updates
│   ├── replies.ts                                                  Replies, STOP and HELP
│   ├── alerts.ts                                                   Alert outbox
│   ├── hours.ts, phone.ts                                          Business hours, quiet hours, phone rules
│   ├── messenger.ts                                                The only module that imports the Sent SDK
│   ├── readiness.ts                                                Checks behind the readiness card and doctor
│   ├── store.ts, sql-store.ts, sqlite-store.ts, postgres-store.ts  Storage
│   ├── config.ts, bootstrap.ts, runtime.ts, background.ts          Settings, start and background work
│   ├── serverless.ts                                               Serverless mode: the waitUntil background and the checks after a webhook
│   └── signature.ts, auth.ts, http.ts, dial-codes.ts, next-*.ts    Helpers
├── tests/                                                          The test suite, a fake Sent client and stand-in servers
├── vercel.json                                                     Vercel settings: the cron job for /api/cron/tick
└── Dockerfile, render.yaml                                         Container and Render blueprint
```

## Deploying

The callback must answer within 2.5 seconds, and the text-back, the retries and the status checks run after the answer. The repo supports two ways to host that. Pick one with [Choose where to run it](#choose-where-to-run-it).

### Always on: Render or Docker

A process that keeps running does the background work itself, so it needs no schedule. Render and Docker fit. A host that sleeps when idle does not, because the first call after a sleep would time out.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/sentdm-examples/missed-call-text-back)

The blueprint uses the Render `starter` plan with a 1 GB disk for SQLite, because the free plan sleeps when idle and the first call after a sleep would time out. Set `DATABASE_URL` instead to use Postgres.

```bash
docker build -t missed-call-text-back .
docker run --env-file .env -p 3000:3000 -v missed-calls-data:/app/data missed-call-text-back
```

Go-live checklist: set `ADMIN_PASSWORD`, serve over HTTPS, use Postgres or a persistent disk, run one instance, run `setup:number` and `setup:webhook` for the real address, run `doctor -- --test`, finish 10DLC for US numbers and rotate any key that leaked. The steps are in [docs/going-live.md](docs/going-live.md).

### Serverless: Vercel

Vercel runs the app as functions that exist only while a request is served. Three things make that work:

- A Vercel function answers the callback within 2.5 seconds. Sent posts the question, the function stores the call and returns the answer.
- Work after the answer, such as the text-back and the alerts, goes to `waitUntil` from `@vercel/functions`. Vercel keeps the function alive until that work finishes, within the function's maximum duration.
- Nothing keeps a timer between requests, so the periodic checks run from Vercel Cron, which calls an authenticated route, and from webhooks.

Postgres is required, because a function keeps no files. Follow [Deploy on Vercel](#deploy-on-vercel).

## Deploy on Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fsentdm-examples%2Fmissed-call-text-back&env=SENT_DM_API_KEY%2CVOICE_NUMBER%2CFORWARD_TO%2CBUSINESS_NAME%2CADMIN_PASSWORD%2CCRON_SECRET&envDescription=The%20Sent%20API%20key%2C%20the%20Sent%20number%2C%20the%20phone%20to%20ring%2C%20the%20business%20name%2C%20an%20admin%20password%20and%20a%20random%20cron%20secret%20of%20at%20least%2016%20characters&envLink=https%3A%2F%2Fgithub.com%2Fsentdm-examples%2Fmissed-call-text-back%23configuration&project-name=missed-call-text-back&repository-name=missed-call-text-back)

You need a Vercel account and a Sent account with calls enabled. See [docs/going-live.md](docs/going-live.md) for the account side.

### 1. Deploy

Click the button and fill in the six values it asks for:

- `SENT_DM_API_KEY`
- `VOICE_NUMBER`, the Sent number that takes the calls, in international format
- `FORWARD_TO`, the phone that rings
- `BUSINESS_NAME`
- `ADMIN_PASSWORD`, at least 8 characters
- `CRON_SECRET`, a random value of at least 16 letters and numbers. On your computer, `openssl rand -hex 24` makes one.

The first deploy builds, and the app then shows a Setup needed page that says no Postgres database is set. That is expected, and the next step fixes it.

### 2. Add a database

Vercel keeps no files between requests, so the app stores its data in Postgres.

1. Open the **Storage** tab of the project.
2. Create a **Neon** Postgres database and connect it to the project.
3. Redeploy from the **Deployments** tab.

Vercel sets `DATABASE_URL` for a Neon database, and `POSTGRES_URL` for an older Vercel Postgres database. The app reads `DATABASE_URL` first, then `POSTGRES_URL`, then `POSTGRES_URL_NON_POOLING`. It creates its tables on the first request. Pick the same region for the database and the function, so each query stays fast.

### 3. Copy the production domain

Open **Settings**, then **Domains**, and copy the address that ends in `.vercel.app`. Use that address and not the link of a single deployment. Vercel protects those links with a sign-in page, and Sent cannot get past it.

With a custom domain, add it under **Domains** and set `PUBLIC_URL` to `https://your-domain.example` in the project variables.

### 4. Set up Sent

Run this on your own computer, with the production domain from step 3.

```bash
git clone https://github.com/sentdm-examples/missed-call-text-back.git
cd missed-call-text-back
npm install
cp .env.example .env          # set SENT_DM_API_KEY, VOICE_NUMBER, BUSINESS_NAME and PUBLIC_URL=https://YOUR-PROJECT.vercel.app
npm run setup:templates
npm run setup:number -- --url https://YOUR-PROJECT.vercel.app
npm run setup:webhook -- https://YOUR-PROJECT.vercel.app
```

`setup:number` saves `SENT_VOICE_CALLBACK_SECRET` and `setup:webhook` saves `SENT_DM_WEBHOOK_SECRET` to `.env`. Neither prints it, and Sent shows each only once. The templates need approval from Sent before a text-back can go out.

### 5. Give Vercel the secrets

In the project, open **Settings**, then **Environment Variables**. Add the variables below and redeploy.

| Variable | Value |
| --- | --- |
| `SENT_VOICE_CALLBACK_SECRET` | From `.env`. |
| `SENT_DM_WEBHOOK_SECRET` | From `.env`. |
| `TRUST_PROXY` | `1`. The login lockout and the secure cookie then use the address that Vercel forwards. |
| `BUSINESS_TIMEZONE`, `BUSINESS_HOURS`, `QUIET_HOURS` and the other settings you changed | As in `.env.example`. |
| `PUBLIC_URL` | Only for a custom domain. |

### 6. Check the setup

Open the production address and sign in with the admin password. The readiness card shows two checks that exist only on Vercel: **Database** and **Periodic checks**. Then, from your computer:

```bash
npm run doctor
npm run doctor -- --test
```

The first command checks the Sent account against the address in `PUBLIC_URL`. The second makes Sent send a test question to the callback. To check the Vercel settings in a local copy of the production variables, add `--vercel`: `npm run doctor -- --vercel` lists a missing `CRON_SECRET` or Postgres URL.

### The periodic checks

`vercel.json` has one cron job:

```json
{ "path": "/api/cron/tick", "schedule": "0 5 * * *" }
```

Vercel calls `GET /api/cron/tick` with `Authorization: Bearer <CRON_SECRET>`. The route compares the value in constant time and answers `401` when `CRON_SECRET` is not set or does not match, and it runs nothing in that case. A valid call runs the same checks that the timer runs in always on mode, once, and answers `{"ok":true,"tickedAt":"...","durationMs":...}`:

- Calls that no webhook reported are looked up at Sent and settled as missed or answered.
- Texts that were not sent, such as a send that failed for a moment, are sent again with the same idempotency key.
- Missed calls that have no text yet are considered again.
- The status of open texts is read from Sent.
- Alerts that failed are posted again.

The default runs once a day at 05:00 UTC, because a schedule that runs more often fails the deployment on the Hobby plan. These are the limits of Vercel:

| Plan | Cron jobs per project | Shortest interval | Timing |
| --- | --- | --- | --- |
| Hobby | 100 | Once per day | Any time in the scheduled hour |
| Pro | 100 | Once per minute | In the scheduled minute |
| Enterprise | 100 | Once per minute | In the scheduled minute |

On Hobby, the normal text-back does not wait for the schedule. The webhook that reports the miss sends the text at once, and every webhook also starts the checks above, at most once every 30 seconds per instance. What waits for the next webhook or the daily run is the safety net: retrying a text that Sent refused for a moment, finding a call whose webhook never arrived, and reading delivery status when status webhooks do not come.

On Pro, change the schedule to every minute in `vercel.json` and redeploy:

```json
{ "path": "/api/cron/tick", "schedule": "* * * * *" }
```

Vercel runs cron jobs only on the production deployment, does not retry a failed run, delivers on a best effort basis and can deliver one run twice. Every check is safe to repeat. A changed `CRON_SECRET` takes effect after a redeploy.

### Function time

Every route sets its own limit. The callback and the webhook may run for 30 seconds, and the cron route for 60 seconds. That covers the text-back with its two Sent calls and a tick that settles up to 20 calls. A function stops at its limit, and Vercel cancels the work handed to `waitUntil` with it. Hobby allows up to 300 seconds, so no limit here is near the cap of any plan.

### Cold starts

A function that has been idle starts a new instance before it answers. The first request loads the app, opens one Postgres connection and creates the tables in a single request when they are missing. Several first requests at once wait for each other and none fails. The start makes no call to Sent, so a cold start adds only the load of the app and the database connection to the callback.

A Neon database on the free plan scales to zero after 5 minutes without queries and wakes within a few hundred milliseconds on the next one. After a quiet spell, the first call is the slowest, because the instance and the database both wake up. Fluid compute on Vercel pre-warms production functions, and a per minute cron on Pro also keeps the database awake. If a callback takes longer than 2.5 seconds, the call fails with `callback_timeout`. After setup, place one test call after the app has been idle, and read the answer time in the function logs.

### Other settings

- Postgres is always used. On Vercel the SQLite file is never read, and `DATABASE_PATH` is ignored.
- `output: 'standalone'` is for Docker. The Vercel build leaves it out, because Vercel builds its own output.
- The callback keeps the raw body for the signature check. The route handlers read the bytes before anything parses them.

## Requirements

- Sent support must enable phone calls for the account (support@sent.dm). On an account without it, the voice number list is empty and the readiness card says so.
- A number with calls turned on and a callback address that Sent can reach over HTTPS.
- A webhook for `call`, `message` and `contact` events.
- Approved templates `missed_call_text_back` and `missed_call_text_back_no_link`. Sent blocks a text until its template is approved.
- An SMS sender that can receive replies, and US 10DLC registration for delivery to US phones. See [docs/sending-to-real-phones.md](docs/sending-to-real-phones.md).

## Why a text may not send

A text can fail because the account has no sender for the caller's country, because 10DLC is missing for a US number, or because the template is not approved. [docs/sending-to-real-phones.md](docs/sending-to-real-phones.md) lists each cause, the error code it shows and the registration that fixes it.

## What was tested

| Area | Result |
| --- | --- |
| Test suite | `npm test` runs 1680 tests with the Node test runner. They cover the callback answers, missed call detection, the text-back rules, quiet hours and time zones, the signature checks, webhooks, replies and STOP, the admin API and sign-in, the CLI, and both stores (SQLite, and Postgres in CI) against scripted stand-ins for Sent. They also cover the serverless mode: the hand-off of every background task to `waitUntil`, the cron route with a missing, wrong and right secret, the `POSTGRES_URL` fallbacks, the Vercel settings and their error messages, and twenty tables created at the same moment on Postgres. |
| Demo data | `scripts/seed-demo.ts` posts signed questions and events to the running app with a stand-in for the Sent API. The recording and the screenshots come from it. |
| Real Sent account | The readiness checks were run against a real Sent account. Nothing beyond those account level checks was run against Sent. |
| Inbound call | No real inbound call has been placed against this app. |
| Text delivery | Delivery of a text to a real phone has not been checked. |
| Render | `render.yaml` and the `Dockerfile` are in the repo. The Render deployment itself has not been made. |
| Vercel | The app was deployed to a Vercel production domain with a Neon Postgres database, using Neon's pooled connection string, in sandbox mode. Signed requests from `npm run simulate` were answered: the callback returned the dial answer, a missed call produced one text through `waitUntil` after the answer, repeat calls from the same caller were skipped, and a reply and a STOP were recorded. `/api/cron/tick` answered `401` without the secret and with a wrong one and `200` with the right one, and the readiness card reported the database and the periodic checks as OK. Not checked: a call placed by Sent, a Vercel Cron run, and the cold start time against Sent's 2.5 second deadline. |

## FAQ

**Why does the app ring one phone and not a list?**

Sent accepts one dial per answer and sends no further question when the dialed phone does not pick up, so the app cannot try a second number after the first one fails. Put a hunt group or a call forwarding service in front of the phones and use its number in `FORWARD_TO`.

**Why can the caller not hear a message after the ring?**

Spoken instructions run before the action. Once the dial ends unanswered, the call is over, so the text is the follow up.

**Can the text come from the number the caller dialed?**

Yes, when that number is an active SMS number of the account. The app then limits the send to it. Otherwise Sent chooses the sender.

**Why is there no Sent standard template as a fallback?**

None of the standard `sent_` templates on a Sent account mentions a missed call, and a text that names an order or an appointment would confuse the caller. Until `missed_call_text_back` is approved, Sent blocks the text and the admin page shows `blocked` with the reason. You can add the name of an approved template of your own to the list in `SENT_TEMPLATE_NAME`.

**Does it record calls?**

No. The answer always sets `record` to false.

**Can I run it on Vercel?**

Yes. Three parts of the always on design needed an answer. A function can reply within the 2.5 second deadline. The work after the reply goes to `waitUntil`, so Vercel keeps the function alive until the text-back has gone out. The periodic checks no longer need a timer, because Vercel Cron calls `/api/cron/tick` and each webhook starts the checks too. Postgres is required, because a function keeps no files. [Deploy on Vercel](#deploy-on-vercel) has the steps.

**Which Vercel plan do I need?**

Hobby works, and so does Pro. The only difference is the schedule of the cron job. Hobby accepts one run per day, so the default in `vercel.json` is daily, and retries and reconcile then rely on webhooks between the runs. Pro accepts one run per minute. Change the schedule in `vercel.json` to `* * * * *` on Pro.

**What does a cold start cost?**

The first request to a new function instance loads the app, opens a Postgres connection and creates the tables if they are missing, with no call to Sent. A Neon database that scaled to zero adds a few hundred milliseconds. The callback has 2.5 seconds, and the first call after a quiet spell is the one at risk. [Cold starts](#cold-starts) lists what lowers the risk.

**Can two instances run together?**

On Render or Docker, run one. The background checks and the alert outbox run inside the process, and SQLite is a single file. On Vercel, several instances run side by side by design, on Postgres. The text per caller, the daily cap, the sending claim and the alert lock are each one database statement, a call changes state only through a guarded update, and a text carries an idempotency key from its call id, so two instances do not send twice.

**What happens to the numbers in the database?**

They stay until you delete them, so remove old rows on the schedule that your privacy policy states.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT, see [LICENSE](LICENSE).
