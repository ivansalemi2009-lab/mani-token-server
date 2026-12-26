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

const http = require('node:http');
const { generateAgoraToken } = require('./generate-token');

const MAX_BODY_BYTES = 16 * 1024;

function readConfig(env = process.env) {
  const expire = Number(env.TOKEN_EXPIRE_SECONDS || 3600);
  return {
    appId: env.AGORA_APP_ID || '',
    appCertificate: env.AGORA_APP_CERTIFICATE || '',
    port: Number(env.PORT || 8787),
    tokenExpireSeconds: Number.isInteger(expire) && expire > 0 ? expire : 3600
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
      if (url.pathname !== '/token') {
        sendJson(res, 404, { error: 'Percorso non trovato: usare /token.' });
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
