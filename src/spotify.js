// Collegamento Spotify nel Profilo — estensione del
// micro-servizio (release 1.7.1, punto 20, chiesto da Gaia e
// autorizzato da Ivan).
//
// Ogni utente collega il PROPRIO account Spotify con il login
// ufficiale (OAuth 2.0 Authorization Code), tutto lato server:
//   GET  /spotify/login?userId=…     -> 302 al login Spotify
//   GET  /spotify/callback           -> scambio codice, salvataggio
//                                       collegamento, 302 all'app
//   GET  /spotify/status             -> { available }
//   GET  /spotify/playlists?userId=… -> playlist dell'utente
//   GET  /spotify/playlist-tracks?userId=…&playlistId=…
//   GET  /spotify/search?userId=…&q=…-> ricerca nel catalogo
//   POST /spotify/unlink { userId }  -> scollega (cancella i dati)
//
// Credenziali SOLO da variabili d'ambiente Render:
//   SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET (segreto),
//   SPOTIFY_REDIRECT_URI (predefinito: /spotify/callback di
//   questo server), SPOTIFY_APP_RETURN_URL (dove tornare
//   nell'app dopo il login; predefinito https://maninelmondo.it/app/).
// Il refresh token dell'utente NON sta nell'app: vive in
// Firestore nel documento `spotifySecrets/{userId}` (regole:
// nessun accesso dai client, solo questo server col service
// account Firebase — stessa credenziale di push/qr,
// FIREBASE_SERVICE_ACCOUNT_JSON). Il documento pubblico
// `spotifyLinks/{userId}` contiene solo nome e id Spotify:
// l'app lo legge per sapere che il collegamento esiste.
//
// GATE: senza SPOTIFY_CLIENT_ID/SECRET le rotte dichiarano
// available:false e l'app mostra «Collegamento Spotify in
// arrivo», senza errori. Riproduzione: qui passano solo
// METADATI e anteprime ufficiali (preview_url da 30 secondi);
// l'ascolto completo resta nell'app Spotify e richiede
// Premium, secondo le regole Spotify.

const { createHmac, randomBytes } = require('node:crypto');
const { createSign } = require('node:crypto');
const { readPushConfig } = require('./push');

const SPOTIFY_AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_SCOPES = 'playlist-read-private playlist-read-collaborative user-library-read';
const DEFAULT_REDIRECT_URI = 'https://mani-token-server.onrender.com/spotify/callback';
const DEFAULT_APP_RETURN_URL = 'https://maninelmondo.it/app/';
const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

function readSpotifyConfig(env = process.env) {
  const firebase = readPushConfig(env);
  return {
    clientId: String(env.SPOTIFY_CLIENT_ID || '').trim(),
    clientSecret: String(env.SPOTIFY_CLIENT_SECRET || '').trim(),
    redirectUri: String(env.SPOTIFY_REDIRECT_URI || DEFAULT_REDIRECT_URI).trim(),
    appReturnUrl: String(env.SPOTIFY_APP_RETURN_URL || DEFAULT_APP_RETURN_URL).trim(),
    serviceAccount: firebase.serviceAccount,
    projectId: firebase.projectId
  };
}

function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text) {
  const b64 = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b64, 'base64').toString('utf8');
}

// Codifica dei valori per l'API REST di Firestore.
function fsValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  return { stringValue: String(value) };
}

function fsFields(obj) {
  const fields = {};
  for (const [key, value] of Object.entries(obj || {})) fields[key] = fsValue(value);
  return fields;
}

function fsParseValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('booleanValue' in value) return Boolean(value.booleanValue);
  if ('timestampValue' in value) return value.timestampValue;
  return null;
}

function fsParseDoc(doc) {
  if (!doc || !doc.fields) return null;
  const out = {};
  for (const [key, value] of Object.entries(doc.fields)) out[key] = fsParseValue(value);
  return out;
}

function mapSpotifyTrack(item) {
  const track = item && item.track ? item.track : item;
  if (!track || !track.id) return null;
  const images = track.album && Array.isArray(track.album.images) ? track.album.images : [];
  return {
    id: String(track.id),
    title: String(track.name || ''),
    artist: (Array.isArray(track.artists) ? track.artists : []).map(a => a && a.name).filter(Boolean).join(', '),
    coverUrl: images.length ? String(images[images.length - 1].url || '') : '',
    spotifyUrl: String((track.external_urls && track.external_urls.spotify) || ''),
    previewUrl: String(track.preview_url || '')
  };
}

function mapSpotifyPlaylist(item) {
  if (!item || !item.id) return null;
  const images = Array.isArray(item.images) ? item.images : [];
  return {
    id: String(item.id),
    name: String(item.name || ''),
    tracksTotal: Number((item.tracks && item.tracks.total) || 0),
    coverUrl: images.length ? String(images[images.length - 1].url || '') : '',
    spotifyUrl: String((item.external_urls && item.external_urls.spotify) || '')
  };
}

function createSpotifyService(config = {}, fetchFn) {
  const doFetch = fetchFn || ((...args) => globalThis.fetch(...args));
  const clientId = String(config.clientId || '');
  const clientSecret = String(config.clientSecret || '');
  const redirectUri = String(config.redirectUri || DEFAULT_REDIRECT_URI);
  const appReturnUrl = String(config.appReturnUrl || DEFAULT_APP_RETURN_URL);
  const serviceAccount = config.serviceAccount || null;
  const projectId = String(config.projectId || '');

  const available = () => Boolean(clientId && clientSecret);
  const storageAvailable = () => Boolean(serviceAccount && projectId);

  // ---- Stato OAuth firmato (anti-manomissione) ----------------
  function signState(userId) {
    const nonce = base64url(randomBytes(12));
    const payload = base64url(JSON.stringify({ u: String(userId || ''), n: nonce }));
    const sig = createHmac('sha256', clientSecret).update(payload).digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${payload}.${sig}`;
  }

  function verifyState(state) {
    const [payload, sig] = String(state || '').split('.');
    if (!payload || !sig) return null;
    const expected = createHmac('sha256', clientSecret).update(payload).digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (expected !== sig) return null;
    try {
      const parsed = JSON.parse(fromBase64url(payload));
      return parsed && parsed.u ? String(parsed.u) : null;
    } catch { return null; }
  }

  function loginUrl(userId) {
    if (!available() || !userId) return '';
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: SPOTIFY_SCOPES,
      state: signState(userId)
    });
    return `${SPOTIFY_AUTHORIZE_URL}?${params.toString()}`;
  }

  // ---- Firestore via service account (schema di qr.js) --------
  let cachedToken = null;
  let cachedUntil = 0;

  async function firestoreToken() {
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

  function docUrl(path) {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/${path}`;
  }

  function docName(path) {
    return `projects/${projectId}/databases/(default)/documents/${path}`;
  }

  async function fsGet(path) {
    const token = await firestoreToken();
    const res = await doFetch(docUrl(path), { headers: { Authorization: `Bearer ${token}` } });
    if (res && res.status === 404) return null;
    if (!res || !res.ok) throw new Error('Lettura Firestore non riuscita.');
    return fsParseDoc(await res.json());
  }

  async function fsSet(path, obj) {
    const token = await firestoreToken();
    const keys = Object.keys(obj);
    const mask = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
    const res = await doFetch(`${docUrl(path)}?${mask}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: docName(path), fields: fsFields(obj) })
    });
    if (!res || !res.ok) throw new Error('Scrittura Firestore non riuscita.');
    return true;
  }

  async function fsDelete(path) {
    const token = await firestoreToken();
    const res = await doFetch(docUrl(path), { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    if (!res || (!res.ok && res.status !== 404)) throw new Error('Cancellazione Firestore non riuscita.');
    return true;
  }

  // ---- Token Spotify ------------------------------------------
  async function spotifyTokenRequest(params) {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await doFetch(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` },
      body: new URLSearchParams(params).toString()
    });
    const data = res ? await res.json().catch(() => null) : null;
    if (!res || !res.ok || !data || !data.access_token) throw new Error('Scambio del codice Spotify non riuscito.');
    return data;
  }

  const accessCache = new Map();

  async function accessTokenFor(userId) {
    const cached = accessCache.get(userId);
    if (cached && cached.until > Date.now() + 60000) return cached.token;
    const secret = await fsGet(`spotifySecrets/${encodeURIComponent(userId)}`);
    if (!secret || !secret.refreshToken) return null;
    const data = await spotifyTokenRequest({ grant_type: 'refresh_token', refresh_token: String(secret.refreshToken) });
    if (data.refresh_token && data.refresh_token !== secret.refreshToken) {
      await fsSet(`spotifySecrets/${encodeURIComponent(userId)}`, { refreshToken: String(data.refresh_token) }).catch(() => null);
    }
    accessCache.set(userId, { token: String(data.access_token), until: Date.now() + (Number(data.expires_in) || 3600) * 1000 });
    return String(data.access_token);
  }

  async function spotifyApi(userId, path) {
    const token = await accessTokenFor(userId);
    if (!token) return null;
    const res = await doFetch(`${SPOTIFY_API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res || !res.ok) return null;
    return res.json().catch(() => null);
  }

  function returnUrl(result) {
    const sep = appReturnUrl.includes('?') ? '&' : '?';
    return `${appReturnUrl}${sep}spotify=${result}`;
  }

  return {
    available,
    storageAvailable,
    loginUrl,
    returnUrl,

    // Callback OAuth: verifica lo stato, scambia il codice,
    // salva collegamento pubblico + segreto. Ritorna l'esito;
    // la rotta risponde con il redirect all'app.
    async handleCallback({ code, state, error } = {}) {
      if (!available()) return { ok: false, error: 'non-configurato' };
      if (error) return { ok: false, error: 'accesso-negato' };
      const userId = verifyState(state);
      if (!userId || !code) return { ok: false, error: 'stato-non-valido' };
      if (!storageAvailable()) return { ok: false, error: 'archivio-non-pronto' };
      try {
        const tokens = await spotifyTokenRequest({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri });
        const meRes = await doFetch(`${SPOTIFY_API_BASE}/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
        const me = meRes && meRes.ok ? await meRes.json().catch(() => null) : null;
        if (!me || !me.id) return { ok: false, error: 'profilo-non-letto' };
        const uid = encodeURIComponent(userId);
        await fsSet(`spotifySecrets/${uid}`, {
          refreshToken: String(tokens.refresh_token || ''),
          scope: String(tokens.scope || SPOTIFY_SCOPES),
          updatedAt: new Date().toISOString()
        });
        await fsSet(`spotifyLinks/${uid}`, {
          ownerId: userId,
          spotifyUserId: String(me.id),
          displayName: String(me.display_name || me.id),
          linkedAt: new Date().toISOString()
        });
        return { ok: true, userId };
      } catch {
        return { ok: false, error: 'scambio-fallito' };
      }
    },

    async playlists(userId) {
      if (!available() || !userId) return { ok: false, available: available(), items: [] };
      const data = await spotifyApi(userId, '/me/playlists?limit=50');
      if (!data) return { ok: false, available: true, items: [], errors: ['Collegamento Spotify non trovato o scaduto: ricollega l’account.'] };
      return { ok: true, items: (data.items || []).map(mapSpotifyPlaylist).filter(Boolean) };
    },

    async playlistTracks(userId, playlistId) {
      if (!available() || !userId || !playlistId) return { ok: false, available: available(), items: [] };
      const data = await spotifyApi(userId, `/playlists/${encodeURIComponent(playlistId)}/tracks?limit=50`);
      if (!data) return { ok: false, available: true, items: [], errors: ['Brani della playlist non leggibili: controlla il collegamento Spotify.'] };
      return { ok: true, items: (data.items || []).map(mapSpotifyTrack).filter(Boolean) };
    },

    async search(userId, query) {
      const q = String(query || '').trim();
      if (!available() || !userId || !q) return { ok: false, available: available(), items: [] };
      const data = await spotifyApi(userId, `/search?type=track&limit=20&q=${encodeURIComponent(q)}`);
      if (!data || !data.tracks) return { ok: false, available: true, items: [], errors: ['Ricerca Spotify non riuscita: controlla il collegamento.'] };
      return { ok: true, items: (data.tracks.items || []).map(mapSpotifyTrack).filter(Boolean) };
    },

    async unlink(userId) {
      if (!userId || !storageAvailable()) return { ok: false };
      const uid = encodeURIComponent(userId);
      await fsDelete(`spotifySecrets/${uid}`).catch(() => null);
      await fsDelete(`spotifyLinks/${uid}`).catch(() => null);
      accessCache.delete(userId);
      return { ok: true };
    }
  };
}

module.exports = {
  createSpotifyService,
  readSpotifyConfig,
  mapSpotifyTrack,
  mapSpotifyPlaylist,
  SPOTIFY_SCOPES,
  DEFAULT_REDIRECT_URI,
  DEFAULT_APP_RETURN_URL
};
