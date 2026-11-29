# Job Fair Queue

Queue management for a job fair: attendees register at a counter, pick one or more exhibitors,
get one queue number by SMS, and get another SMS when it is their turn at each booth.
Each exhibitor has a console (call next, start, end, missed) and a TV screen.

Built for about 2,000 attendees and 50 exhibitors on one Railway service plus Railway Postgres.

## Screens

| URL | Who | Sign-in |
|---|---|---|
| `/kiosk` | Registration counter (staff or attendee on a tablet) | `COUNTER_PASSWORD` (admin password also works) |
| `/console/<booth>` | Exhibitor laptop/tablet | Booth PIN set by admin |
| `/display/<booth>` | TV at the booth | None (shows numbers only, no names) |
| `/display` | Hall board, every booth at once | None |
| `/screens` | List of every booth's TV screen and console link, for set-up | None |
| `/t/<token>` | Attendee's live status page (link in the SMS) | Secret link |
| `/admin` | Organiser | `ADMIN_PASSWORD` |

## How the queue behaves

- **One number per person.** The same number is used at every exhibitor they picked. Registering again with
  the same phone keeps the number and adds the new exhibitors (and updates the name).
- **People ahead** is shown live on every exhibitor card at the counter, with an estimated wait once a booth has
  finished a few sessions.
- **Call next** calls the earliest person in line who is not currently being called or seen at another booth.
  Anyone busy elsewhere is **skipped but keeps their place**, so they are called as soon as they are free.
  This is enforced by a database constraint, so two booths can never call the same person at the same moment.
- **Console flow:** Call next → *They're here: start* → *End session*. While calling, the exhibitor can
  *Call again* (sends a reminder SMS and shows the call count) or *Mark missed*.
- **Missed numbers** are shown on the TV. If the person turns up later, the exhibitor presses *Put back*
  in the Missed list and they go to the **front** of the line.
- **Called by mistake?** *Put back in line* returns the person to the front without counting it.
- **Almost your turn:** when someone has exactly 1 person ahead of them at a booth, they get a message asking them
  to make their way there. Sent once per time in line; not sent if they joined with 0 or 1 ahead (the confirmation
  already says so); held while they are at another booth and sent when they are free. It is only sent once
  `TWILIO_WA_TEMPLATE_ALMOST` is set (or SMS is set up).
- Attendees can leave a queue from their status page.
- Admin can **close a queue** to new sign-ups (the existing line is still served), hide an exhibitor,
  change PINs, and **reset everything** for a new day (numbers restart at 0001).

## Messages: WhatsApp first, SMS fallback

Every message (confirmation, "1 person ahead of you", "your turn", reminder) is sent on **WhatsApp first** and falls back to **SMS** when:

- WhatsApp is not set up yet (no `TWILIO_WHATSAPP_FROM` or no template SID for that message),
- the number is not on WhatsApp (Twilio error 63024). The app remembers this and texts that number directly next time,
- Twilio rejects the WhatsApp message or reports it failed/undelivered,
- WhatsApp has not confirmed delivery within `WHATSAPP_FALLBACK_SECONDS` (default 90). Then the SMS goes too,
  so nobody misses their turn because their phone is offline.

Messages are written to an outbox table in the same transaction as the queue change, then a background worker
sends them. They survive restarts, "your turn" messages jump ahead of confirmations, temporary Twilio errors retry
with backoff, and permanent failures show on the admin page with a *Retry failed* button.

### What you need to set up in Twilio for WhatsApp

Messages a business starts on WhatsApp must use **templates approved by Meta**, sent from a **WhatsApp sender**.

1. **Register a WhatsApp sender** (Twilio Console → Messaging → Senders → WhatsApp senders). You need a phone
   number for it and a Meta Business account; Twilio walks you through it. Set `TWILIO_WHATSAPP_FROM` to that number.
2. **Create the four templates** by running, from this folder:
   `TWILIO_ACCOUNT_SID=AC... TWILIO_AUTH_TOKEN=... node scripts/create-whatsapp-templates.js`
   It creates them in Twilio's Content Template Builder, submits them to WhatsApp as *Utility* templates, and prints
   `TWILIO_WA_TEMPLATE_CONFIRM`, `TWILIO_WA_TEMPLATE_CALLED`, `TWILIO_WA_TEMPLATE_RECALL` and `TWILIO_WA_TEMPLATE_ALMOST` values to paste into Railway.
   Approval usually takes minutes to a day. Until a template is approved, that message goes by SMS.
3. **Set `PUBLIC_URL`** (already set on Railway) and `TWILIO_AUTH_TOKEN`, so Twilio's delivery receipts reach
   `/twilio/status` and are verified. That is what triggers the instant SMS fallback.

### SMS

Set `TWILIO_FROM` (a Twilio number or registered sender ID) or `TWILIO_MESSAGING_SERVICE_SID`.
Throttled to `SMS_MAX_PER_SECOND` (default 10).

**Singapore note:** SMS to Singapore numbers from an alphanumeric sender ID (e.g. "JOBFAIR") must be registered with
the SG Sender ID Registry (SSIR), or it shows as "Likely-SCAM". Register through Twilio (allow a few weeks) or send
from a Twilio phone number.

Without Twilio variables the app runs in **test mode**: messages are printed to the logs instead of sent.

Phone numbers: 8-digit numbers are read as Singapore (+65). Others must start with + and a country code.
Landlines are rejected.

## Demo exhibitors and branding

- `SEED_DEMO=true` adds 20 fictional employers on first start if there are none (PIN `1234`). Admin also has an
  *Add 20 demo exhibitors* button. Hide them before the real event.
- `EVENT_NAME` is shown on every screen and in messages. `LOGO_URL` (optional) replaces the colour mark in the header.
- The look (orange `#F37043`, blue `#005496`, Plus Jakarta Sans, pill buttons, rounded cards on a blue band) is set in
  `public/common.css`.

## Deploy on Railway

1. Push this folder to a GitHub repo.
2. In Railway: **New Project → Deploy from GitHub repo**, pick the repo.
3. Add a **PostgreSQL** database to the project.
4. On the app service, set variables (see `.env.example`):
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `ADMIN_PASSWORD`, `COUNTER_PASSWORD`, `SESSION_SECRET` (any long random string)
   - Twilio: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` (or `TWILIO_MESSAGING_SERVICE_SID`),
     and for WhatsApp `TWILIO_WHATSAPP_FROM` plus the four `TWILIO_WA_TEMPLATE_*` SIDs
   - `EVENT_NAME` (shown on screens and in SMS)
5. **Settings → Networking → Generate Domain.** The status link in SMS uses Railway's domain automatically
   (or set `PUBLIC_URL` if you use a custom domain).
6. Open `/admin`, add exhibitors (or paste them in bulk as `Name, Booth, PIN`), and hand out the console links and PINs.

Tables are created automatically on first start.

### Sizing

One instance is plenty: in local tests, 2,000 open live screens received an update in under 100 ms, and
50 booths hammering *Call next* concurrently processed 6,000 calls in about 10 s with no double-calls.
A Railway service with 1 vCPU / 1 GB and the default Postgres is enough. You can add replicas;
updates are shared through Postgres LISTEN/NOTIFY and logins are stateless (set `SESSION_SECRET`).

## Local development

```
createdb jobfair
ADMIN_PASSWORD=admin COUNTER_PASSWORD=counter npm start   # http://localhost:3000
DATABASE_URL=postgres://localhost/jobfair_test npm test   # wipes that database
```

## Code map

- `src/queue.js` – all queue rules (register, call next with skip rule, start/end/missed/requeue)
- `src/sms.js` – outbox, WhatsApp-first sender with SMS fallback, Twilio status callbacks
- `src/realtime.js` – WebSocket push, Postgres LISTEN/NOTIFY fan-out
- `src/server.js` – HTTP routes and auth
- `src/schema.sql` – tables and the constraints that guarantee one-person-one-booth
- `public/` – the screens (plain HTML/JS, no build step)
