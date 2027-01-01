// Contatore generale delle visite al sito maninelmondo.it —
// estensione del micro-servizio (richiesta di Ivan del
// 2027-01-01: «si può fare un contatore anche per chi entra
// dentro il sito tramite Google e social?»).
//
// Conta TUTTI gli ingressi alle pagine del sito, non solo le
// scansioni del QR, con la ripartizione per provenienza:
// google, facebook, tiktok, linkedin, youtube, instagram,
// direct (diretto o navigazione interna), qr, other.
//
// Come funziona: uno script invisibile nelle pagine del sito
// (index.html e pagina app) legge document.referrer, lo mappa
// su una provenienza e richiama GET|POST /visit?src=<fonte> a
// ogni caricamento di pagina. Il server convalida la fonte
// contro la lista chiusa e incrementa in modo ATOMICO il
// documento Firestore `stats/visits`: campo `total` + un campo
// per fonte, con UNA sola scrittura transform (stesso schema
// del contatore QR in src/qr.js). GET /visit-count legge i
// totali senza incrementare.
//
// Le scansioni QR contano anche qui: le rotte /qr e /qr-hit
// incrementano questo contatore con fonte `qr`, oltre al loro
// contatore dedicato stats/qr.
//
// Credenziale: la STESSA delle push e del contatore QR,
// variabile d'ambiente FIREBASE_SERVICE_ACCOUNT_JSON — mai nel
// codice, mai nell'app, mai nel sito.
//
// GATE: senza la variabile, il contatore dichiara
// available:false e NON conta nulla; /visit risponde comunque
// 204, così le pagine del sito non restano mai bloccate o
// rallentate per colpa del contatore. Gli errori di rete verso
// Google sono best-effort: si conta quando si può.

const { createSign } = require('node:crypto');
const { readPushConfig } = require('./push');

const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Documento contatore: collezione `stats`, documento `visits`,
// campo numerico `total` + un campo numerico per fonte.
const VISITS_DOC_PATH = 'stats/visits';

// Fonti riconosciute. L'ordine è quello della risposta di
// /visit-count. Una fonte fuori lista diventa `other`; una
// fonte assente diventa `direct`.
const VISIT_SOURCES = [
  'google',
  'facebook',
  'tiktok',
  'linkedin',
  'youtube',
  'instagram',
  'direct',
  'qr',
  'other'
];

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Stessa variabile e stessa validazione delle push: una sola
// credenziale Firebase Admin per tutto il server.
function readVisitsConfig(env = process.env) {
  return readPushConfig(env);
}

// Normalizza il parametro `src` mandato dalla pagina: minuscole,
// solo lettere; fuori lista → `other`; vuoto → `direct`.
function normalizeSource(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) return 'direct';
  return VISIT_SOURCES.includes(value) ? value : 'other';
}

// Mappa un referrer (document.referrer lato pagina, o header
// Referer lato server come riserva) sulla fonte. Il referrer
// interno al sito conta come `direct`: è un caricamento di
// pagina in più, non un ingresso da fuori.
function sourceFromReferrer(referrer) {
  const value = String(referrer || '').trim().toLowerCase();
  if (!value) return 'direct';
  if (/maninelmondo\.it/.test(value)) return 'direct';
  if (/google\./.test(value)) return 'google';
  if (/(facebook\.|fb\.|l\.facebook|lm\.facebook)/.test(value)) return 'facebook';
  if (/tiktok\./.test(value)) return 'tiktok';
  if (/linkedin\./.test(value)) return 'linkedin';
  if (/(youtube\.|youtu\.be)/.test(value)) return 'youtube';
  if (/instagram\./.test(value)) return 'instagram';
  return 'other';
}

function createVisitCounter({ serviceAccount, projectId, fetchFn } = {}) {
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
    return `projects/${projectId}/databases/(default)/documents/${VISITS_DOC_PATH}`;
  }

  function firestoreUrl(path) {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents${path}`;
  }

  // Incremento ATOMICO lato server (FieldValue.increment via
  // transform write): UNA scrittura sola somma 1 sia a `total`
  // sia al campo della fonte, crea il documento se manca e non
  // ha gare tra visite simultanee. Best-effort: non lancia mai,
  // così /visit può rispondere comunque.
  async function increment(rawSource) {
    const source = normalizeSource(rawSource);
    if (!available()) return { available: false, counted: false, source };
    try {
      const token = await accessToken();
      const res = await doFetch(firestoreUrl(':commit'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          writes: [{
            transform: {
              document: docName(),
              fieldTransforms: [
                { fieldPath: 'total', increment: { integerValue: '1' } },
                { fieldPath: source, increment: { integerValue: '1' } }
              ]
            }
          }]
        })
      });
      if (!res || !res.ok) return { available: true, counted: false, source, error: 'commit-fallito' };
      return { available: true, counted: true, source };
    } catch {
      return { available: true, counted: false, source, error: 'rete-fallita' };
    }
  }

  // Legge i totali senza incrementare. Documento assente =
  // tutti zeri. Senza credenziale ritorna null (conteggio non
  // attivo). bySource contiene sempre tutte le fonti note.
  async function counts() {
    if (!available()) return null;
    const token = await accessToken();
    const res = await doFetch(firestoreUrl(`/${VISITS_DOC_PATH}`), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res && res.status === 404) {
      const bySource = {};
      for (const source of VISIT_SOURCES) bySource[source] = 0;
      return { total: 0, bySource };
    }
    if (!res || !res.ok) throw new Error('Lettura del contatore visite non riuscita.');
    const doc = await res.json().catch(() => null);
    const fields = (doc && doc.fields) || {};
    const readField = name => {
      const raw = fields[name] && fields[name].integerValue;
      const value = Number(raw);
      return Number.isFinite(value) ? value : 0;
    };
    const bySource = {};
    for (const source of VISIT_SOURCES) bySource[source] = readField(source);
    return { total: readField('total'), bySource };
  }

  return { available, increment, counts };
}

module.exports = {
  createVisitCounter,
  readVisitsConfig,
  normalizeSource,
  sourceFromReferrer,
  VISITS_DOC_PATH,
  VISIT_SOURCES
};
