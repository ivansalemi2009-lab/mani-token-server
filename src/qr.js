// Contatore delle scansioni del codice QR — estensione del
// micro-servizio (richiesta di Ivan del 2026-12-30: «Fai un nuovo
// QR col contatore»).
//
// Il QR nuovo punta a GET /qr su questo server: ogni scansione
// incrementa di 1 il documento Firestore `stats/qr` (campo
// `count`) e il visitatore viene rediretto SUBITO alla home del
// sito. La pagina `qr.html` del sito usa invece GET /qr-hit
// (beacon: incrementa e risponde 204, senza redirect).
// GET /qr-count legge il totale senza incrementare.
//
// Credenziale: la STESSA del push, variabile d'ambiente
// FIREBASE_SERVICE_ACCOUNT_JSON (service account Firebase del
// progetto mani-nel-mondo) — mai nel codice, mai nell'app.
// Accesso a Firestore via API REST con token OAuth2 ottenuto
// dalla chiave del service account (firma RS256 con node:crypto,
// nessuna dipendenza aggiunta: stesso schema di src/push.js).
//
// GATE: senza la variabile, il contatore dichiara available:false
// e NON conta nulla, ma /qr continua a redirigere al sito: il
// visitatore non deve mai restare bloccato per colpa del
// contatore. Gli errori di rete verso Google sono best-effort:
// si conta quando si può, il redirect parte comunque.

const { createSign } = require('node:crypto');
const { readPushConfig } = require('./push');

const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Pagina di arrivo di ogni scansione: la home del sito.
const QR_TARGET_URL = 'https://maninelmondo.it';
// Documento contatore: collezione `stats`, documento `qr`,
// campo numerico `count`.
const QR_DOC_PATH = 'stats/qr';

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Stessa variabile e stessa validazione delle push: una sola
// credenziale Firebase Admin per tutto il server.
function readQrConfig(env = process.env) {
  return readPushConfig(env);
}

function createQrCounter({ serviceAccount, projectId, fetchFn } = {}) {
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
      scope: DATASTORE_SCOPE,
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
    if (!data || !data.access_token) throw new Error('Token OAuth per Firestore non ottenuto.');
    cachedToken = String(data.access_token);
    cachedUntil = now + (Number(data.expires_in) || 3600);
    return cachedToken;
  }

  function docName() {
    return `projects/${projectId}/databases/(default)/documents/${QR_DOC_PATH}`;
  }

  function firestoreUrl(path) {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents${path}`;
  }

  // Incremento ATOMICO lato server (FieldValue.increment via
  // updateTransforms): la scrittura `update` crea il documento
  // se manca, la trasformazione somma 1 al campo `count` senza
  // gare tra scansioni simultanee. Best-effort: non lancia mai,
  // così /qr può redirigere comunque.
  async function increment() {
    if (!available()) return { available: false, counted: false };
    try {
      const token = await accessToken();
      const res = await doFetch(firestoreUrl(':commit'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          writes: [{
            transform: {
            document: docName(),
              fieldTransforms: [{ fieldPath: 'count', increment: { integerValue: '1' } }]
            }
          }]
        })
      });
      if (!res || !res.ok) return { available: true, counted: false, error: 'commit-fallito' };
      return { available: true, counted: true };
    } catch {
      return { available: true, counted: false, error: 'rete-fallita' };
    }
  }

  // Legge il totale senza incrementare. Documento assente = 0.
  // Senza credenziale ritorna null (conteggio non attivo).
  async function count() {
    if (!available()) return null;
    const token = await accessToken();
    const res = await doFetch(firestoreUrl(`/${QR_DOC_PATH}`), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res && res.status === 404) return 0;
    if (!res || !res.ok) throw new Error('Lettura del contatore QR non riuscita.');
    const doc = await res.json().catch(() => null);
    const raw = doc && doc.fields && doc.fields.count && doc.fields.count.integerValue;
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
  }

  return { available, increment, count };
}

module.exports = { createQrCounter, readQrConfig, QR_TARGET_URL, QR_DOC_PATH };
