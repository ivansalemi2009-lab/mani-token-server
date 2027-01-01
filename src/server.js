// Micro-servizio HTTP del generatore di token Agora di «Mani nel
// Mondo». Un solo compito: firmare token RTC (AccessToken2) per le
// dirette, così l'App Certificate resta sul server e non finisce mai
// dentro l'app o nel telefono degli utenti.
//
// Configurazione SOLO da variabili d'ambiente (vedi .env.example):
//   AGORA_APP_ID           App ID del progetto Agora;
//   AGORA_APP_CERTIFICATE  App Certificate (SEGRETO: mai nel codice,
//                          mai nell'app, mai in git);
//   PORT                   porta di ascolto (predefinita 8787; i
//                          servizi di hosting la impostano da soli);
//   TOKEN_EXPIRE_SECONDS   durata dei token (predefinita 3600).
//
// Endpoint:
//   GET  /health                       -> { ok: true }
//   GET  /token?channelName=X&uid=Y&role=host|audience[&withRtm=1]
//   POST /token  { channelName, uid, role, withRtm }
//        (accetta anche «channel» al posto di «channelName», il
//         formato che l'app invia già oggi da src/live.js)
//   Risposta: { token, appId, channelName, uid, role, expiresInSeconds, expireAt }
//   GET  /qr        -> conta la scansione (Firestore stats/qr)
//                      e redirige 302 a https://maninelmondo.it
//   GET|POST /qr-hit -> conta la scansione, risponde 204
//                      (beacon della pagina qr.html del sito)
//   GET  /qr-count  -> { count: N } senza incrementare
//   GET|POST /visit?src=FONTE -> conta una visita al sito
//                      (risponde 204; fonte: google, facebook,
//                      tiktok, linkedin, youtube, instagram,
//                      direct, qr, other — fuori lista = other,
//                      assente = dal Referer, poi direct)
//   GET  /visit-count -> { total: N, bySource: {...} } senza
//                      incrementare (contatore generale visite
//                      al sito, documento Firestore stats/visits)

const http = require('node:http');
const { generateAgoraToken } = require('./generate-token');
const { createAiJobs, readAiConfig } = require('./ai');
const { createPaymentsService, readPaymentsConfig } = require('./payments');
const { createPushSender, readPushConfig } = require('./push');
const { createRecordingService, readRecordingConfig } = require('./recording');
const { createQrCounter, readQrConfig, QR_TARGET_URL } = require('./qr');
const { createVisitCounter, readVisitsConfig, sourceFromReferrer } = require('./visits');

// Destinazione del redirect di /qr: la home del sito con il
// marcatore `#qr` nell'URL. Serve allo script del contatore
// visite nelle pagine del sito: quando vede `#qr` NON invia
// il suo beacon (la scansione è già stata contata qui, con
// fonte `qr`) e rimuove il marcatore dalla barra degli
// indirizzi. Così ogni arrivo dal QR conta UNA volta sola
// nel contatore generale, con la fonte giusta.
const QR_REDIRECT_URL = `${QR_TARGET_URL}/#qr`;
const { createAssistantService, readAssistantConfig } = require('./assistant');
const { createSpotifyService, readSpotifyConfig } = require('./spotify');

const MAX_BODY_BYTES = 64 * 1024;

function readConfig(env = process.env) {
  const expire = Number(env.TOKEN_EXPIRE_SECONDS || 3600);
  return {
    appId: env.AGORA_APP_ID || '',
    appCertificate: env.AGORA_APP_CERTIFICATE || '',
    port: Number(env.PORT || 8787),
    tokenExpireSeconds: Number.isInteger(expire) && expire > 0 ? expire : 3600,
    // Sezione AI (release 1.3.0): chiave fal.ai SOLO da ambiente.
    ai: readAiConfig(env),
    // Pagamenti Stripe Connect (blocco F): chiave SOLO da ambiente.
    payments: readPaymentsConfig(env),
    // Notifiche push FCM (release 1.3.2): credenziale Firebase
    // Admin SOLO da ambiente.
    push: readPushConfig(env),
    // Registrazione cloud delle dirette / replay (release 1.5.6):
    // credenziali REST Agora e bucket SOLO da ambiente.
    recording: readRecordingConfig(env),
    // Contatore scansioni QR (2026-12-30): stessa credenziale
    // Firebase Admin delle push, SOLO da ambiente.
    qr: readQrConfig(env),
    // Contatore generale delle visite al sito (2027-01-01):
    // stessa credenziale Firebase Admin, SOLO da ambiente.
    visits: readVisitsConfig(env),
    // Assistente in app (release 1.7.1): chiave del servizio
    // esterno SOLO da ambiente; senza, le rotte dichiarano
    // available:false e l'app mostra «Assistente in arrivo».
    assistant: readAssistantConfig(env),
    // Collegamento Spotify nel Profilo (release 1.7.1, punto
    // 20): credenziali SOLO da ambiente; senza, le rotte
    // dichiarano available:false e l'app mostra «Collegamento
    // Spotify in arrivo».
    spotify: readSpotifyConfig(env)
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    // L'app chiama questo indirizzo da WebView/browser: senza CORS
    // la richiesta verrebbe bloccata dal browser stesso.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Corpo della richiesta troppo grande.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createTokenServer(config) {
  const cfg = config && typeof config === 'object' ? config : readConfig();
  const aiJobs = cfg.aiJobs || createAiJobs({ ...(cfg.ai || {}), fetchFn: cfg.aiFetchFn });
  const payments = cfg.paymentsService || createPaymentsService(cfg.payments || {}, cfg.stripeClientFactory);
  const push = cfg.pushSender || createPushSender({ ...(cfg.push || {}), fetchFn: cfg.pushFetchFn });
  const recording = cfg.recordingService || createRecordingService({ ...(cfg.recording || {}), fetchFn: cfg.recordingFetchFn });
  const qr = cfg.qrCounter || createQrCounter({ ...(cfg.qr || {}), fetchFn: cfg.qrFetchFn });
  const visits = cfg.visitsCounter || createVisitCounter({ ...(cfg.visits || {}), fetchFn: cfg.visitsFetchFn });
  const assistant = cfg.assistantService || createAssistantService(cfg.assistant || {}, cfg.assistantFetchFn);
  const spotify = cfg.spotifyService || createSpotifyService(cfg.spotify || {}, cfg.spotifyFetchFn);
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end();
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }
      // --- Assistente in app (release 1.7.1) --------------------
      if (url.pathname === '/assistant/status') {
        sendJson(res, 200, { available: assistant.available() });
        return;
      }
      if (url.pathname === '/assistant' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        const result = await assistant.ask({
          userId: String(body.userId || ''),
          message: body.message,
          history: body.history
        });
        sendJson(res, result.status, result.body);
        return;
      }
      // --- Collegamento Spotify (release 1.7.1, punto 20) ------
      if (url.pathname === '/spotify/status') {
        sendJson(res, 200, { available: spotify.available() });
        return;
      }
      if (url.pathname === '/spotify/login') {
        const userId = String(url.searchParams.get('userId') || '');
        const target = spotify.loginUrl(userId);
        if (!target) { sendJson(res, 503, { available: false, error: 'Collegamento Spotify non configurato.' }); return; }
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }
      if (url.pathname === '/spotify/callback') {
        const result = await spotify.handleCallback({
          code: url.searchParams.get('code') || '',
          state: url.searchParams.get('state') || '',
          error: url.searchParams.get('error') || ''
        });
        res.writeHead(302, { Location: spotify.returnUrl(result.ok ? 'linked' : 'error') });
        res.end();
        return;
      }
      if (url.pathname === '/spotify/playlists') {
        const result = await spotify.playlists(String(url.searchParams.get('userId') || ''));
        sendJson(res, 200, result);
        return;
      }
      if (url.pathname === '/spotify/playlist-tracks') {
        const result = await spotify.playlistTracks(String(url.searchParams.get('userId') || ''), String(url.searchParams.get('playlistId') || ''));
        sendJson(res, 200, result);
        return;
      }
      if (url.pathname === '/spotify/search') {
        const result = await spotify.search(String(url.searchParams.get('userId') || ''), String(url.searchParams.get('q') || ''));
        sendJson(res, 200, result);
        return;
      }
      if (url.pathname === '/spotify/unlink' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        const result = await spotify.unlink(String(body.userId || ''));
        sendJson(res, 200, result);
        return;
      }
      // --- Sezione AI: stato, generazione, stato dei lavori ------
      if (url.pathname === '/ai/status') {
        sendJson(res, 200, { available: aiJobs.available() });
        return;
      }
      if (url.pathname === '/ai/generate' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        try {
          const result = await aiJobs.generate({
            jobId: String(body.jobId || ''),
            kind: String(body.kind || ''),
            tier: String(body.tier || ''),
            prompt: String(body.prompt || ''),
            imageUrl: String(body.imageUrl || ''),
            clips: body.clips
          });
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, error.status || 400, { error: error.message || 'Generazione non avviata.' });
        }
        return;
      }
      if (url.pathname.startsWith('/ai/jobs/') && req.method === 'GET') {
        const providerJobId = decodeURIComponent(url.pathname.slice('/ai/jobs/'.length));
        try {
          sendJson(res, 200, await aiJobs.jobStatus(providerJobId));
        } catch (error) {
          sendJson(res, 502, { error: error.message || 'Stato del lavoro non disponibile.' });
        }
        return;
      }
      // --- Notifiche push FCM (release 1.3.2) --------------------
      if (url.pathname === '/push/status') {
        sendJson(res, 200, { available: push.available() });
        return;
      }
      if (url.pathname === '/push/send' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        const result = await push.send({
          tokens: Array.isArray(body.tokens) ? body.tokens : [],
          title: String(body.title || ''),
          body: String(body.body || ''),
          data: body.data && typeof body.data === 'object' ? body.data : {}
        });
        sendJson(res, 200, result);
        return;
      }
      // --- Pagamenti Stripe Connect (blocco F) -------------------
      if (url.pathname === '/payments/status') {
        sendJson(res, 200, { available: payments.available(), mode: payments.mode(), publishableKey: payments.publishableKey() });
        return;
      }
      if (url.pathname === '/payments/connect-link' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        try {
          sendJson(res, 200, await payments.createConnectLink({ accountId: String(body.accountId || ''), email: String(body.email || '') }));
        } catch (error) { sendJson(res, error.status || 400, { error: error.message || 'Collegamento Stripe non riuscito.' }); }
        return;
      }
      if (url.pathname.startsWith('/payments/account/') && req.method === 'GET') {
        const accountId = decodeURIComponent(url.pathname.slice('/payments/account/'.length));
        try { sendJson(res, 200, await payments.accountStatus(accountId)); }
        catch (error) { sendJson(res, error.status || 400, { error: error.message || 'Stato account non disponibile.' }); }
        return;
      }
      if (url.pathname === '/payments/checkout' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        try {
          sendJson(res, 200, await payments.createCheckout({
            orderId: String(body.orderId || ''),
            productName: String(body.productName || ''),
            totalCents: Number(body.totalCents),
            sellerAccountId: String(body.sellerAccountId || '')
          }));
        } catch (error) { sendJson(res, error.status || 400, { error: error.message || 'Pagamento non avviato.' }); }
        return;
      }
      if (url.pathname.startsWith('/payments/intent/') && req.method === 'GET') {
        const intentId = decodeURIComponent(url.pathname.slice('/payments/intent/'.length));
        try { sendJson(res, 200, await payments.intentStatus(intentId)); }
        catch (error) { sendJson(res, error.status || 400, { error: error.message || 'Stato pagamento non disponibile.' }); }
        return;
      }
      if (url.pathname === '/payments/webhook' && req.method === 'POST') {
        const raw = await readBody(req);
        try { sendJson(res, 200, await payments.handleWebhook(raw, req.headers['stripe-signature'] || '')); }
        catch (error) { sendJson(res, error.status || 400, { error: error.message || 'Webhook non valido.' }); }
        return;
      }
      // --- Registrazione cloud delle dirette (release 1.5.6) --
      if (url.pathname === '/recording/status') {
        sendJson(res, 200, { available: recording.available() });
        return;
      }
      if (url.pathname === '/recording/start' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        try {
          sendJson(res, 200, await recording.start({
            channelName: body.channelName || body.channel,
            liveId: String(body.liveId || '')
          }));
        } catch (error) { sendJson(res, error.status || 502, { error: error.message || 'Registrazione non avviata.' }); }
        return;
      }
      if (url.pathname === '/recording/stop' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        try {
          sendJson(res, 200, await recording.stop({
            channelName: body.channelName || body.channel,
            resourceId: String(body.resourceId || ''),
            sid: String(body.sid || '')
          }));
        } catch (error) { sendJson(res, error.status || 502, { error: error.message || 'Registrazione non fermata.' }); }
        return;
      }
      if (url.pathname === '/recording/query' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        try {
          sendJson(res, 200, await recording.query({
            resourceId: String(body.resourceId || ''),
            sid: String(body.sid || '')
          }));
        } catch (error) { sendJson(res, error.status || 502, { error: error.message || 'Stato registrazione non disponibile.' }); }
        return;
      }
      if (url.pathname === '/recording/webhook' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw.trim() ? JSON.parse(raw) : {};
        // Il webhook risponde sempre 200 (Agora ritenta in caso
        // di errore): l'evento si conserva come riscontro, lo
        // stato vero lo dà /recording/query.
        sendJson(res, 200, recording.handleWebhook(body));
        return;
      }
      // --- Contatore scansioni QR (2026-12-30) ------------------
      // /qr: conta la scansione e redirige SUBITO alla home del
      // sito. Il conteggio è best-effort: anche se Firestore non
      // risponde, il visitatore arriva comunque al sito.
      if (url.pathname === '/qr' && req.method === 'GET') {
        await qr.increment().catch(() => {});
        // La scansione conta anche nel contatore generale
        // delle visite, con fonte `qr`.
        await visits.increment('qr').catch(() => {});
        res.writeHead(302, {
          Location: QR_REDIRECT_URL,
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      // /qr-hit: beacon della pagina qr.html del sito — conta e
      // risponde 204, nessun redirect (lo fa la pagina stessa).
      if (url.pathname === '/qr-hit' && (req.method === 'GET' || req.method === 'POST')) {
        await qr.increment().catch(() => {});
        await visits.increment('qr').catch(() => {});
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      // /qr-count: legge il totale senza incrementare.
      if (url.pathname === '/qr-count' && req.method === 'GET') {
        if (!qr.available()) {
          sendJson(res, 200, { available: false, count: null });
          return;
        }
        try {
          sendJson(res, 200, { count: await qr.count() });
        } catch (error) {
          sendJson(res, 502, { error: error.message || 'Contatore QR non leggibile.' });
        }
        return;
      }
      // --- Contatore generale visite al sito (2027-01-01) -------
      // /visit: beacon invisibile delle pagine del sito — conta
      // una visita a ogni caricamento e risponde 204. La fonte
      // arriva dal parametro `src` (o `source`) della query o,
      // per POST, dal corpo JSON; se manca, si ricava dall'header
      // Referer; in ultima istanza è `direct`. Il conteggio è
      // best-effort: la risposta parte comunque.
      if (url.pathname === '/visit' && (req.method === 'GET' || req.method === 'POST')) {
        let source = url.searchParams.get('src') || url.searchParams.get('source') || '';
        if (!source && req.method === 'POST') {
          const raw = await readBody(req).catch(() => '');
          if (raw && raw.trim()) {
            try {
              const body = JSON.parse(raw);
              source = String(body.src || body.source || '');
            } catch { source = ''; }
          }
        }
        if (!source) source = sourceFromReferrer(req.headers.referer || '');
        await visits.increment(source).catch(() => {});
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      // /visit-count: legge totale e ripartizione per fonte
      // senza incrementare.
      if (url.pathname === '/visit-count' && req.method === 'GET') {
        if (!visits.available()) {
          sendJson(res, 200, { available: false, total: null, bySource: null });
          return;
        }
        try {
          sendJson(res, 200, await visits.counts());
        } catch (error) {
          sendJson(res, 502, { error: error.message || 'Contatore visite non leggibile.' });
        }
        return;
      }
      if (url.pathname !== '/token') {
        sendJson(res, 404, { error: 'Percorso non trovato: usare /token oppure /ai/status.' });
        return;
      }
      if (!cfg.appId || !cfg.appCertificate) {
        // Messaggio volutamente senza valori: i segreti non si stampano.
        sendJson(res, 500, { error: 'Servizio non configurato: mancano AGORA_APP_ID o AGORA_APP_CERTIFICATE.' });
        return;
      }
      let params = {};
      if (req.method === 'GET') {
        params = Object.fromEntries(url.searchParams.entries());
      } else if (req.method === 'POST') {
        const raw = await readBody(req);
        params = raw.trim() ? JSON.parse(raw) : {};
      } else {
        sendJson(res, 405, { error: 'Metodo non ammesso: usare GET o POST.' });
        return;
      }
      const channelName = params.channelName || params.channel;
      const result = generateAgoraToken({
        appId: cfg.appId,
        appCertificate: cfg.appCertificate,
        channelName,
        uid: params.uid,
        role: params.role,
        tokenExpireSeconds: params.tokenExpireSeconds ?? cfg.tokenExpireSeconds,
        privilegeExpireSeconds: params.privilegeExpireSeconds,
        withRtm: params.withRtm === true || params.withRtm === '1' || params.withRtm === 'true'
      });
      sendJson(res, 200, {
        token: result.token,
        appId: cfg.appId,
        channelName,
        uid: String(params.uid),
        role: params.role || 'publisher',
        expiresInSeconds: result.expiresInSeconds,
        expireAt: result.expireAt
      });
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : 400;
      sendJson(res, status, { error: error.message || 'Richiesta non valida.' });
    }
  });
}

if (require.main === module) {
  const config = readConfig();
  createTokenServer(config).listen(config.port, () => {
    console.log(`Generatore di token Agora in ascolto sulla porta ${config.port}.`);
    if (!config.appId || !config.appCertificate) {
      console.log('ATTENZIONE: AGORA_APP_ID o AGORA_APP_CERTIFICATE mancanti: /token risponderà 500 finché non vengono impostate.');
    }
  });
}

module.exports = { createTokenServer, readConfig };
