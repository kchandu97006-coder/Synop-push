# SYNOP Auto-Transmitter — Server-Scheduled Sending

## What changed and why

You asked for the browser to auto-send at a fixed time even while the
phone is minimized, locked, or the app isn't open. A webpage alone can't
guarantee that — mobile OSes suspend background tabs and freeze the
browser process on lock. There's no way around that with client-side
code only.

So this version moves the actual "click submit" to a **small server**
that runs on its own schedule (00, 03, 06, 09, 12, 15, 18, 21 UTC),
independent of your phone. The server:

1. Holds the SYNOP data you last saved in the app.
2. POSTs it directly to the IMD Hyderabad and AMSS Chennai endpoints at
   each synoptic hour.
3. Sends a **push notification** to your phone confirming success or
   failure — this is what can wake your phone even when it's locked.

**Important:** the destination URLs (`SOURCE_URL` / `DEST_URL`) are
plain `http://`, but push notifications require your app to be served
over `https://`. A phone's browser refuses to fetch `http://` from an
`https://` page (mixed content) — so the *server* has to be the one
making the actual submission, not the phone. That's why the design
looks like this rather than "service worker fetches on push."

## Folder layout

```
synop-push/
  client/           # your existing pwa.html, sw.js, manifest.json (updated)
  server/
    server.js       # Express app: schedule + push + submission
    package.json
```

## 1. Deploy the server

You need any Node host with **HTTPS** and internet access — free tiers
work fine (Render, Railway, Fly.io, Cyclic, a $0 Oracle/AWS instance
behind Caddy, etc.). Steps are the same everywhere:

```bash
cd server
npm install
npm start
```

The server also serves your `client/` folder at the same URL
(`express.static`), so once deployed, open
`https://your-app.onrender.com/pwa.html` on your phone — client and
server are same-origin, which avoids CORS entirely.

### Environment variables (optional but recommended)

Working VAPID keys are already hardcoded in `server.js` so it runs
out of the box. For production, generate your own and set them as
env vars instead (keeps your private key out of the file):

```bash
npx web-push generate-vapid-keys
```

Then set on your host:
- `VAPID_PUBLIC_KEY`
- `VAPID_PRIVATE_KEY`
- `VAPID_CONTACT` (e.g. `mailto:you@example.com`)
- `PORT` (most hosts set this for you)

## 2. Use it on your phone

1. Open the deployed URL, e.g. `https://your-app.onrender.com/pwa.html`.
2. Add to Home Screen (button already in the app).
3. Paste your SYNOP code, fill in fields as normal.
4. Tap **🔔 Notify** → allow notifications. This subscribes your phone
   to the server and sends it your current data.
5. Tap **💾 Save** any time you update the code — this re-syncs the
   server's copy so the *next* scheduled send uses the latest data.
6. Lock the phone, close the app, whatever — the server sends at each
   synoptic hour regardless, and you'll get a notification confirming
   `HTTP 200` (or an error) for both endpoints.

The on-device alarm/overlay (red 🚨 button) still exists as a manual
fallback if you ever want to send early or the server is down.

## 3. Testing without waiting for a synoptic hour

```bash
curl -X POST https://your-app.onrender.com/trigger-now
```

This fires the same logic the cron job runs, immediately, for every
subscribed phone — useful to confirm the whole chain works before you
rely on it.

## 4. Limits to know about

- **Sequence number** now increments server-side after each successful
  send (wrapping 1→8), since the server — not your phone — is the one
  actually sending.
- If your phone is offline at the exact moment the server tries to
  push the confirmation, the notification is queued by the push
  service and delivered once you're back online — but the actual form
  submission already happened either way, since that part doesn't
  depend on your phone at all.
- If you uninstall the PWA or deny notifications, the server detects
  the dead subscription (HTTP 404/410 from the push service) and
  removes it automatically — no cleanup needed on your end.
