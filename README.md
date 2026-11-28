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
- Attendees can leave a queue from their status page.
- Admin can **close a queue** to new sign-ups (the existing line is still served), hide an exhibitor,
  change PINs, and **reset everything** for a new day (numbers restart at 0001).

## SMS

Messages are written to an outbox table in the same transaction as the queue change, then a background
worker sends them through Twilio. That means:

- an SMS is never lost if the server restarts, and never sent for a change that failed;
- "your turn" messages jump ahead of confirmation messages;
- 429/5xx/network errors retry with backoff (up to 6 tries); bad numbers fail at once and appear on the admin page,
  with a *Retry failed* button;
- sending is throttled to `SMS_MAX_PER_SECOND` (default 10). Set it to match your Twilio sender's throughput.

Without Twilio variables the app runs in **test mode**: messages are printed to the Railway logs instead of sent.

**Singapore note:** since 31 Jan 2023, SMS to Singapore numbers using an alphanumeric sender ID
(e.g. "JOBFAIR") must be registered with the SG Sender ID Registry (SSIR), or it shows as "Likely-SCAM"
and may later be blocked. Either register a sender ID through Twilio's SG Sender ID process (allow a few weeks),
or send from a Twilio phone number. A Messaging Service with several senders gives more throughput.

Phone numbers: 8-digit numbers are read as Singapore (+65). Others must start with + and a country code.
Landlines are rejected.

## Deploy on Railway

1. Push this folder to a GitHub repo.
2. In Railway: **New Project → Deploy from GitHub repo**, pick the repo.
3. Add a **PostgreSQL** database to the project.
4. On the app service, set variables (see `.env.example`):
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `ADMIN_PASSWORD`, `COUNTER_PASSWORD`, `SESSION_SECRET` (any long random string)
   - Twilio: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_MESSAGING_SERVICE_SID` or `TWILIO_FROM`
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
- `src/sms.js` – outbox and Twilio sender with retries
- `src/realtime.js` – WebSocket push, Postgres LISTEN/NOTIFY fan-out
- `src/server.js` – HTTP routes and auth
- `src/schema.sql` – tables and the constraints that guarantee one-person-one-booth
- `public/` – the screens (plain HTML/JS, no build step)
