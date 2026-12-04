'use strict';
/*
 * Push notifications through Firebase Cloud Messaging (HTTP v1) – they arrive even when the app is closed.
 * Needs the Firebase service account JSON in FIREBASE_SERVICE_ACCOUNT (the whole file content, or base64 of it).
 * Without it push is simply switched off and everything else keeps working.
 */
const crypto = require('crypto');

function loadAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const txt = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    let a;
    try { a = JSON.parse(txt); } catch (_) {
      // pasted through a web form the private key often gets real line breaks, which strict JSON rejects – pick the fields out
      const f = (k) => (txt.match(new RegExp('"' + k + '"\\s*:\\s*"([^"]+)"')) || [])[1];
      const key = (txt.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/) || [])[0];
      a = { project_id: f('project_id'), client_email: f('client_email'), private_key: key ? key.replace(/\\n/g, '\n') + '\n' : null };
    }
    if (!a.client_email || !a.private_key || !a.project_id) throw new Error('brak pól client_email / private_key / project_id');
    // copied on a phone, long lines may come with stray line breaks / spaces inside the values
    a.client_email = String(a.client_email).replace(/\s+/g, '');
    a.project_id = String(a.project_id).replace(/\s+/g, '');
    console.log(`Firebase: projekt ${a.project_id}, konto ${a.client_email.replace(/^(.{12}).*(@.*)$/, '$1…$2')} (${a.client_email.length} zn.)`);
    return a;
  } catch (e) {
    console.error('FIREBASE_SERVICE_ACCOUNT nieprawidłowy:', e.message);
    return null;
  }
}

const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function createPush(store, fetchImpl = fetch, account = loadAccount()) {
  let token = null; let tokenExp = 0;

  async function accessToken() {
    if (token && Date.now() < tokenExp - 60_000) return token;
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64url(JSON.stringify({
      iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
    }));
    const sig = b64url(crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claim}`), account.private_key));
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${claim}.${sig}`,
    });
    const j = await res.json();
    if (!res.ok) throw new Error('OAuth: ' + JSON.stringify(j));
    token = j.access_token; tokenExp = Date.now() + (j.expires_in || 3600) * 1000;
    return token;
  }

  /** Sends to every phone of the player. data values must be strings. Returns how many phones got it. */
  /** dataOnly: the app builds the notification itself (needed for the "Dołącz" button on invitations). */
  async function send(playerId, title, body, data = {}, dataOnly = false) {
    if (!account) return 0;
    const tokens = await store.pushTokens(playerId);
    if (!tokens.length) return 0;
    const at = await accessToken();
    let ok = 0;
    for (const t of tokens) {
      const res = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST', headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: dataOnly ? {
            token: t,
            data: Object.fromEntries(Object.entries({ ...data, title, body }).map(([k, v]) => [k, String(v)])),
            android: { priority: 'high', ttl: '3600s' },
          } : {
            token: t,
            notification: { title, body },
            data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
            android: { priority: 'high', notification: { channel_id: 'invites', sound: 'default', default_vibrate_timings: true } },
          },
        }),
      });
      if (res.ok) ok++;
      else {
        const txt = await res.text();
        // phone uninstalled the app / token expired → forget it
        if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(txt)) await store.deletePushToken(t);
        else console.warn('FCM', res.status, txt.slice(0, 200));
      }
    }
    return ok;
  }

  return { enabled: !!account, send: (...a) => send(...a).catch((e) => { console.warn('push:', e.message); return 0; }) };
}

module.exports = { createPush };
