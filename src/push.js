// Notifiche push FCM — estensione del micro-servizio (release
// 1.3.2, richiesta di Ivan del 2026-12-29).
//
// La credenziale Firebase Admin sta SOLO qui, nella variabile
// d'ambiente FIREBASE_SERVICE_ACCOUNT_JSON (JSON della chiave del
// service account Firebase, progetto mani-nel-mondo): mai nel
// codice, mai nell'app.
//
// GATE: senza la variabile, GET /push/status dichiara
// available:false e POST /push/send non invia nulla rispondendo
// { available:false, sent:0 } — le notifiche in app non dipendono
// dalle push e continuano a funzionare.
//
// Invio: API HTTP v1 di FCM con token OAuth2 ottenuto dalla chiave
// del service account (firma RS256 con node:crypto, nessuna
// dipendenza aggiunta). Invio best-effort per token: un token
// scaduto non blocca gli altri.

const { createSign } = require('node:crypto');

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Canale notifiche delle chiamate: DEVE coincidere con
// CALL_NOTIFICATION_CHANNEL.id nell'app (src/push.js). Dalla
// 1.4.8 è 'chiamate-v2': i canali Android sono immutabili e il
// vecchio 'chiamate' era nato senza vibrazione e senza la
// suoneria dell'app. Un test lato app confronta i due valori.
const CALL_CHANNEL_ID = 'chiamate-v2';

// Costruisce il messaggio FCM (API HTTP v1) per un dispositivo.
// Le CHIAMATE (data.type «chiamata-in-arrivo») viaggiano da
// chiamate vere (correzione prova reale 1.4.6, 2026-12-29: al
// chiamato arrivava la notifica ma NON lo squillo):
// - android.priority HIGH: consegna immediata, il dispositivo si
//   sveglia anche in riposo (con la priorità normale la notifica
//   può restare in coda e arrivare in silenzio);
// - canale dedicato «chiamate-v2» (creato dall'app a importanza
//   massima, con la suoneria dell'app e la vibrazione): niente
//   più canale predefinito muto. Da Android 8 in su il SUONO lo
//   decide il CANALE, non la singola notifica: qui NON si mette
//   default_sound (direbbe «suono di sistema», in conflitto col
//   canale) — la suoneria arriva dal canale 'chiamate-v2';
// - notification_priority PRIORITY_MAX e visibility PUBLIC:
//   comparsa improvvisa a schermo e visibile da schermata di
//   blocco;
// - ttl 30 secondi: uno squillo vecchio non deve arrivare dopo.
// Le altre push restano notifiche normali, senza blocco android.
function buildFcmMessage({ token, title, body, data } = {}) {
  const message = {
    token: String(token),
    notification: { title: String(title), body: String(body || '') },
    data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)]))
  };
  if (message.data.type === 'chiamata-in-arrivo') {
    message.android = {
      priority: 'HIGH',
      ttl: '30s',
      notification: {
        channel_id: CALL_CHANNEL_ID,
        notification_priority: 'PRIORITY_MAX',
        visibility: 'PUBLIC',
        default_vibrate_timings: true
      }
    };
  }
  return message;
}

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function readPushConfig(env = process.env) {
  let account = null;
  const raw = env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  if (raw.trim()) {
    try { account = JSON.parse(raw); } catch { account = null; }
  }
  const valid = Boolean(account && account.client_email && account.private_key && account.project_id);
  return {
    serviceAccount: valid ? account : null,
    projectId: valid ? String(account.project_id) : ''
  };
}

function createPushSender({ serviceAccount, projectId, fetchFn } = {}) {
  const doFetch = fetchFn || ((...args) => globalThis.fetch(...args));
  const available = () => Boolean(serviceAccount && projectId);
  let cachedToken = null;
  let cachedUntil = 0;

  async function accessToken() {
    const now = Math.floor(Date.now() / 1000);
    if (cachedToken && cachedUntil > now + 60) return cachedToken;
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(JSON.stringify({
      iss: serviceAccount.client_email,
      scope: FCM_SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: now,
      exp: now + 3600
    }));
    const unsigned = `${header}.${claims}`;
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    const signature = signer.sign(String(serviceAccount.private_key), 'base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const res = await doFetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(`${unsigned}.${signature}`)}`
    });
    const data = res && res.ok ? await res.json().catch(() => null) : null;
    if (!data || !data.access_token) throw new Error('Token OAuth per FCM non ottenuto.');
    cachedToken = String(data.access_token);
    cachedUntil = now + (Number(data.expires_in) || 3600);
    return cachedToken;
  }

  // Invia a un elenco di token dispositivo. Ritorna quanti messaggi
  // FCM ha accettato; non lancia per singoli token falliti.
  async function send({ tokens, title, body, data } = {}) {
    if (!available()) return { available: false, sent: 0 };
    const list = [...new Set((tokens || []).map(t => String(t || '').trim()).filter(Boolean))].slice(0, 100);
    if (!list.length || !String(title || '').trim()) return { available: true, sent: 0 };
    let token;
    try { token = await accessToken(); } catch { return { available: true, sent: 0, error: 'oauth-fallito' }; }
    let sent = 0;
    for (const deviceToken of list) {
      try {
        const message = buildFcmMessage({ token: deviceToken, title, body, data });
        const res = await doFetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ message })
        });
        if (res && res.ok) sent += 1;
      } catch { /* best-effort: si passa al token successivo */ }
    }
    return { available: true, sent };
  }

  return { available, send };
}

module.exports = { createPushSender, readPushConfig, buildFcmMessage, CALL_CHANNEL_ID };
