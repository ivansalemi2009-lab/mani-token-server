// Generatore di token Agora RTC (AccessToken2) per le dirette di
// «Mani nel Mondo».
//
// La firma crittografica vera la fa la libreria ufficiale di Agora
// (pacchetto npm «agora-token», RtcTokenBuilder2, algoritmo
// AccessToken2): questo modulo valida gli ingressi, traduce i ruoli
// dell'app («host» / «audience») nei ruoli Agora (PUBLISHER /
// SUBSCRIBER) e restituisce token e scadenza.
//
// SICUREZZA: App ID e soprattutto App Certificate arrivano SEMPRE da
// chi chiama — il server (src/server.js) li legge dalle variabili
// d'ambiente AGORA_APP_ID e AGORA_APP_CERTIFICATE. In questo file non
// c'è e non deve mai esserci nessun valore segreto.

const { RtcTokenBuilder, RtcRole } = require('agora-token');

const HEX_32 = /^[0-9a-fA-F]{32}$/;
const DEFAULT_TOKEN_EXPIRE_SECONDS = 3600;
const MIN_TOKEN_EXPIRE_SECONDS = 60;
const MAX_TOKEN_EXPIRE_SECONDS = 24 * 3600; // i privilegi Agora valgono al massimo 24 ore

function fail(message) {
  throw new Error(message);
}

// Ruoli accettati: quelli dell'app (host/audience, vedi src/live.js) e
// quelli Agora (publisher/subscriber). Restituisce il ruolo numerico
// della libreria ufficiale.
function normalizeRole(role) {
  const value = String(role ?? 'publisher').trim().toLowerCase();
  if (value === 'host' || value === 'publisher') return RtcRole.PUBLISHER;
  if (value === 'audience' || value === 'subscriber') return RtcRole.SUBSCRIBER;
  fail(`Ruolo non valido: «${role}». Valori ammessi: host, audience, publisher, subscriber.`);
  return null;
}

function normalizeExpire(value, name) {
  if (value === undefined || value === null || value === '') return DEFAULT_TOKEN_EXPIRE_SECONDS;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < MIN_TOKEN_EXPIRE_SECONDS || seconds > MAX_TOKEN_EXPIRE_SECONDS) {
    fail(`${name} non valida: servono secondi interi tra ${MIN_TOKEN_EXPIRE_SECONDS} e ${MAX_TOKEN_EXPIRE_SECONDS}.`);
  }
  return seconds;
}

// Genera un token RTC firmato. Parametri:
//   appId, appCertificate  credenziali del progetto Agora (da env);
//   channelName            nome del canale (es. «mani-live-<id>»);
//   uid                    identificativo dell'utente: numero (uid
//                          Agora) oppure stringa (account utente);
//   role                   'host' | 'audience' | 'publisher' |
//                          'subscriber' (predefinito: 'publisher');
//   tokenExpireSeconds     durata del token (predefinito 3600);
//   privilegeExpireSeconds durata dei privilegi, mai oltre il token
//                          (predefinito: come il token);
//   withRtm               se vero, il token include anche il
//                          servizio RTM (login messaggi) con lo
//                          stesso identificativo utente.
// Restituisce { token, expireAt, expiresInSeconds } dove expireAt è
// il timestamp Unix (secondi) di scadenza del token.
function generateAgoraToken(options) {
  const data = options && typeof options === 'object' ? options : {};
  const { appId, appCertificate, channelName } = data;
  if (typeof appId !== 'string' || !HEX_32.test(appId)) {
    fail('App ID Agora non valido: servono 32 caratteri esadecimali (variabile AGORA_APP_ID).');
  }
  if (typeof appCertificate !== 'string' || !HEX_32.test(appCertificate)) {
    fail('App Certificate Agora non valido: servono 32 caratteri esadecimali (variabile AGORA_APP_CERTIFICATE).');
  }
  const channel = typeof channelName === 'string' ? channelName.trim() : '';
  if (!channel) fail('Nome del canale mancante (channelName).');
  if (channel.length > 64) fail('Nome del canale troppo lungo: massimo 64 caratteri.');

  const uid = data.uid;
  if (uid === undefined || uid === null || String(uid).trim() === '') {
    fail('Identificativo utente mancante (uid).');
  }
  const uidText = String(uid).trim();
  if (uidText.length > 255) fail('Identificativo utente troppo lungo: massimo 255 caratteri.');

  const rtcRole = normalizeRole(data.role);
  const tokenExpireSeconds = normalizeExpire(data.tokenExpireSeconds, 'Durata del token');
  let privilegeExpireSeconds = normalizeExpire(data.privilegeExpireSeconds, 'Durata dei privilegi');
  if (privilegeExpireSeconds > tokenExpireSeconds) privilegeExpireSeconds = tokenExpireSeconds;

  // La libreria ufficiale vuole la scadenza dei privilegi come
  // timestamp assoluto (come negli esempi ufficiali Agora).
  const now = Math.floor(Date.now() / 1000);
  const privilegeExpireTs = now + privilegeExpireSeconds;

  let token;
  if (data.withRtm) {
    // Token unico RTC+RTM, come quello di prova della Console Agora.
    token = RtcTokenBuilder.buildTokenWithRtm(
      appId, appCertificate, channel, uidText, rtcRole, tokenExpireSeconds, privilegeExpireTs
    );
  } else if (/^\d+$/.test(uidText)) {
    token = RtcTokenBuilder.buildTokenWithUid(
      appId, appCertificate, channel, Number(uidText), rtcRole, tokenExpireSeconds, privilegeExpireTs
    );
  } else {
    token = RtcTokenBuilder.buildTokenWithUserAccount(
      appId, appCertificate, channel, uidText, rtcRole, tokenExpireSeconds, privilegeExpireTs
    );
  }
  if (!token) fail('Generazione del token non riuscita.');

  return { token, expireAt: now + tokenExpireSeconds, expiresInSeconds: tokenExpireSeconds };
}

module.exports = {
  generateAgoraToken,
  normalizeRole,
  DEFAULT_TOKEN_EXPIRE_SECONDS,
  MAX_TOKEN_EXPIRE_SECONDS
};
