// SYNOP push-scheduler server
// - Stores each phone's push subscription + the SYNOP data it last saved.
// - At every synoptic hour (00,03,06,09,12,15,18,21 UTC) it POSTs the saved
//   data directly to the IMD / AMSS endpoints itself (server -> server, so
//   the http:// mixed-content problem that blocks a browser fetch doesn't apply).
// - It then sends a push notification to the phone confirming success/failure,
//   which is what wakes the service worker even if the phone is locked.
//
// This file has no external network calls at require-time, so it is safe to
// read through before you deploy it. You DO need `npm install` on a host
// with internet access, and a real HTTPS URL (Render/Railway/Fly.io free
// tier, or any VPS behind a reverse proxy with TLS) for push to work.

const express = require('express');
const bodyParser = require('body-parser');
const webpush = require('web-push');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(bodyParser.json({ limit: '256kb' }));
// Files are uploaded flat (no client/server subfolders), so serve
// everything from this same directory.
app.use(express.static(__dirname));

// Visiting the bare domain lands on the app instead of a 404.
app.get('/', (req, res) => res.redirect('/pwa.html'));

// ---------- Config ----------
const PORT = process.env.PORT || 3000;

// Generated for you — see README for how to regenerate your own.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY ||
  'BMeQXbXhk2bS7lSwUgCuww2qday-uNeVuu_DQNGTiFqFi5tci0uPYJLsYhv9o-kBQD4rt6VS8vcZDCFes7gQORs';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY ||
  'HyzX4tIyAXv36X2c6ATHQJtKrPN3-hpJ6d5uJsrg014';
const VAPID_CONTACT = process.env.VAPID_CONTACT || 'mailto:you@example.com';

webpush.setVapidDetails(VAPID_CONTACT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const SOURCE_URL = 'http://117.203.102.123:8088/tlng/synops/synops.php';
const DEST_URL   = 'http://218.248.26.227/transmitAMSS1.php';

const DATA_FILE = path.join(__dirname, 'subscribers.json');

// ---------- Storage (flat JSON file; fine for a handful of phones) ----------
function loadSubscribers() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { return {}; }
}
function saveSubscribers(subs) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(subs, null, 2));
}
let subscribers = loadSubscribers(); // keyed by subscription.endpoint

// ---------- Routes ----------
app.get('/vapidPublicKey', (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// Client calls this on "Save" — stores/updates both the push subscription
// and the SYNOP data that should be sent at the next synoptic hour.
app.post('/subscribe', (req, res) => {
  const { subscription, formData } = req.body || {};
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ ok: false, error: 'Missing subscription' });
  }
  subscribers[subscription.endpoint] = {
    subscription,
    formData: formData || (subscribers[subscription.endpoint] || {}).formData || null,
    updatedAt: Date.now()
  };
  saveSubscribers(subscribers);
  res.json({ ok: true });
});

app.post('/unsubscribe', (req, res) => {
  const { endpoint } = req.body || {};
  if (endpoint && subscribers[endpoint]) {
    delete subscribers[endpoint];
    saveSubscribers(subscribers);
  }
  res.json({ ok: true });
});

app.get('/health', (req, res) => res.json({ ok: true, subscribers: Object.keys(subscribers).length }));

// ---------- Submission ----------
function buildSourceFields(d) {
  return {
    txtddate: d.date,
    txtsynoptime: d.synopTime,
    txtindex: d.indexNo,
    txtsynop: d.formattedMessage,
    insert: 'SUBMIT'
  };
}
function buildDestFields(d) {
  return {
    sqn: String(d.sequenceNo).padStart(3, '0'),
    test: d.msgType,
    TTAAii: d.ttaaii,
    CCCC: (d.cccc || '').toUpperCase(),
    DDHHMM: d.ddhhmm,
    CCA: (d.cca || '').toUpperCase(),
    message: d.formattedMessage
  };
}

async function postForm(url, fields) {
  const body = new URLSearchParams(fields).toString();
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  return resp.status;
}

function validate(d) {
  const errors = [];
  if (!d) return ['No saved SYNOP data for this device.'];
  if (!d.date) errors.push('Date missing.');
  if (!d.indexNo) errors.push('Station index missing.');
  if (!d.formattedMessage || !d.formattedMessage.trim()) errors.push('SYNOP message empty.');
  if (!/^[1-8]$/.test(String(d.sequenceNo))) errors.push('Sequence number invalid.');
  if (!d.ttaaii || d.ttaaii.length !== 6) errors.push('TTAAii invalid.');
  if (!d.cccc || d.cccc.length !== 4) errors.push('CCCC invalid.');
  if (!/^[0-3][0-9][0-2][0-9][0-5][0-9]$/.test(d.ddhhmm || '')) errors.push('DDHHMM invalid.');
  return errors;
}

async function sendPush(sub, payload) {
  try {
    await webpush.sendNotification(sub, JSON.stringify(payload));
  } catch (err) {
    console.error('[push] failed for', sub.endpoint, err.statusCode || err.message);
    // 404/410 = subscription is gone (uninstalled, permission revoked, etc.)
    if (err.statusCode === 404 || err.statusCode === 410) {
      delete subscribers[sub.endpoint];
      saveSubscribers(subscribers);
    }
  }
}

async function runSynopticSend(reason) {
  const entries = Object.values(subscribers);
  console.log(`[cron] ${reason} — ${entries.length} subscriber(s)`);

  for (const entry of entries) {
    const d = entry.formData;
    const errors = validate(d);
    if (errors.length) {
      await sendPush(entry.subscription, {
        title: '⚠️ SYNOP not sent',
        body: 'Saved data is incomplete: ' + errors.join(' '),
        tag: 'synop-error'
      });
      continue;
    }
    try {
      const s1 = await postForm(SOURCE_URL, buildSourceFields(d));
      const s2 = await postForm(DEST_URL, buildDestFields(d));

      // bump sequence number 1-8 for next time
      const next = parseInt(d.sequenceNo, 10) + 1;
      d.sequenceNo = String(next > 8 ? 1 : next);
      saveSubscribers(subscribers);

      await sendPush(entry.subscription, {
        title: '✅ SYNOP sent',
        body: `Hyderabad: HTTP ${s1}, AMSS Chennai: HTTP ${s2}`,
        tag: 'synop-success'
      });
    } catch (err) {
      console.error('[cron] send failed', err.message);
      await sendPush(entry.subscription, {
        title: '❌ SYNOP send failed',
        body: String(err.message).slice(0, 120),
        tag: 'synop-error'
      });
    }
  }
}

// Every synoptic hour, on the hour, UTC.
cron.schedule('0 0,3,6,9,12,15,18,21 * * *', () => {
  runSynopticSend('Scheduled synoptic hour');
}, { timezone: 'UTC' });

// Manual trigger for testing: POST /trigger-now
app.post('/trigger-now', async (req, res) => {
  await runSynopticSend('Manual trigger');
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`SYNOP push server listening on :${PORT}`);
  console.log(`VAPID public key: ${VAPID_PUBLIC_KEY}`);
});
