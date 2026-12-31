// Registrazione cloud delle dirette — REPLAY (release 1.5.6,
// richiesta di Ivan del 2026-12-30: «nelle dirette si possono
// registrare gli utenti? Possono registrare la loro diretta?»).
//
// La registrazione vera la fa Agora Cloud Recording: un
// registratore lato server entra nel canale della diretta e
// salva il flusso misto (audio+video) in un archivio esterno.
// L'app chiede a QUESTO server di avviare e fermare la
// registrazione: le credenziali Agora da «cliente» (Customer ID
// e Customer Secret, quelle della REST API) e le chiavi
// dell'archivio stanno SOLO qui, in variabili d'ambiente:
//   AGORA_CUSTOMER_ID / AGORA_CUSTOMER_SECRET
//     credenziali REST di Agora (Console Agora → RESTful API);
//   AGORA_APP_ID / AGORA_APP_CERTIFICATE
//     le stesse del generatore di token: servono anche qui,
//     perché il registratore entra nel canale con un suo token;
//   RECORDING_STORAGE_VENDOR   s3 | azure | gcs | oss
//     (Agora Cloud Recording scrive SOLO su archivi S3/Azure/
//     GCS/OSS: Cloudinary NON è una destinazione accettata da
//     Agora, quindi serve un bucket S3-compatibile);
//   RECORDING_STORAGE_BUCKET / RECORDING_STORAGE_ACCESS_KEY /
//   RECORDING_STORAGE_SECRET_KEY / RECORDING_STORAGE_REGION
//     coordinate del bucket (per S3, Agora vuole il SUO codice
//     numerico di regione: tabella nella Console Agora);
//   RECORDING_STORAGE_PREFIX   cartella dentro il bucket
//     (predefinita «mani-replay»);
//   RECORDING_STORAGE_BASE_URL indirizzo pubblico da cui i file
//     si leggono (es. CDN o URL del bucket): senza, il server
//     restituisce il nome del file ma nessun URL riproducibile
//     (per S3 con regione testuale lo compone da solo).
//
// GATE: senza TUTTE le variabili, GET /recording/status dichiara
// available:false e avvio/stop non chiamano Agora: l'app mostra
// «Replay non attivo» e la diretta parte comunque, senza
// registrare. Nessun valore inventato, mai.

const { generateAgoraToken } = require('./generate-token');

const AGORA_API_BASE = 'https://api.agora.io/v1/apps';
// Uid del registratore nel canale: un numero fisso che non è un
// utente vero (gli utenti dell'app entrano con l'account Firebase,
// spazio dei nomi diverso). L'unicità dell'uid vale per canale:
// due dirette diverse possono usare lo stesso uid registratore.
const RECORDING_UID = '987654321';
// Codici «vendor» che Agora Cloud Recording vuole in
// storageConfig: 1 Amazon S3, 2 Azure Blob, 3 Google Cloud
// Storage, 5 Alibaba OSS.
const STORAGE_VENDORS = { s3: 1, azure: 2, gcs: 3, oss: 5 };

function readRecordingConfig(env = process.env) {
  const vendorName = String(env.RECORDING_STORAGE_VENDOR || '').trim().toLowerCase();
  const regionRaw = String(env.RECORDING_STORAGE_REGION || '').trim();
  const storage = {
    vendorName,
    vendor: STORAGE_VENDORS[vendorName] || 0,
    bucket: String(env.RECORDING_STORAGE_BUCKET || '').trim(),
    accessKey: String(env.RECORDING_STORAGE_ACCESS_KEY || '').trim(),
    secretKey: String(env.RECORDING_STORAGE_SECRET_KEY || '').trim(),
    // Per S3 Agora vuole il suo codice numerico di regione: se
    // la variabile è numerica la passiamo come numero, altrimenti
    // resta la stringa (es. nome regione per altri vendor).
    region: /^\d+$/.test(regionRaw) ? Number(regionRaw) : regionRaw,
    prefix: String(env.RECORDING_STORAGE_PREFIX || 'mani-replay').split('/').map(s => s.trim()).filter(Boolean),
    baseUrl: String(env.RECORDING_STORAGE_BASE_URL || '').trim().replace(/\/+$/, '')
  };
  return {
    customerId: String(env.AGORA_CUSTOMER_ID || '').trim(),
    customerSecret: String(env.AGORA_CUSTOMER_SECRET || '').trim(),
    appId: String(env.AGORA_APP_ID || '').trim(),
    appCertificate: String(env.AGORA_APP_CERTIFICATE || '').trim(),
    storage
  };
}

function recordingConfigReady(config) {
  const data = config && typeof config === 'object' ? config : {};
  const storage = data.storage && typeof data.storage === 'object' ? data.storage : {};
  return Boolean(
    data.customerId && data.customerSecret && data.appId && data.appCertificate
    && storage.vendor > 0 && storage.bucket && storage.accessKey && storage.secretKey
    && storage.region !== '' && storage.region !== undefined && storage.region !== null
  );
}

// Nome del file riproducibile dall'elenco file di Agora: si
// preferisce l'MP4 (lo leggono tutti i telefoni), poi l'HLS.
function pickRecordingFile(fileList) {
  const names = (Array.isArray(fileList) ? fileList : [])
    .map(f => (typeof f === 'string' ? f : String(f?.fileName || '')))
    .filter(Boolean);
  return names.find(n => n.toLowerCase().endsWith('.mp4'))
    || names.find(n => n.toLowerCase().endsWith('.m3u8'))
    || names[0] || null;
}

// URL pubblico del file registrato: dalla base dichiarata in
// configurazione; in ripiego, per S3 con regione testuale, lo si
// compone nella forma standard di AWS. Altrimenti null: il nome
// del file è noto ma non è riproducibile dall'app (dichiarato).
function recordingFileUrl(config, fileName) {
  if (!fileName) return null;
  const storage = (config && config.storage) || {};
  if (storage.baseUrl) return `${storage.baseUrl}/${fileName.replace(/^\/+/, '')}`;
  if (storage.vendorName === 's3' && storage.bucket && typeof storage.region === 'string' && storage.region) {
    return `https://${storage.bucket}.s3.${storage.region}.amazonaws.com/${fileName.replace(/^\/+/, '')}`;
  }
  return null;
}

function createRecordingService(config = {}, fetchFn) {
  const cfg = config && typeof config === 'object' ? config : {};
  const doFetch = fetchFn || cfg.fetchFn || ((...args) => globalThis.fetch(...args));
  const available = () => recordingConfigReady(cfg);
  // Stato degli ultimi webhook Agora ricevuti (memoria di
  // processo): chiave «resourceId» e «sid». Serve da riscontro,
  // la verità sullo stato resta la query ad Agora.
  const webhookEvents = new Map();

  async function agoraPost(path, body) {
    const auth = Buffer.from(`${cfg.customerId}:${cfg.customerSecret}`).toString('base64');
    const res = await doFetch(`${AGORA_API_BASE}/${encodeURIComponent(cfg.appId)}/cloud_recording${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
      body: JSON.stringify(body || {})
    });
    const data = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
    if (!res || !res.ok) {
      const reason = data && (data.reason || data.message) ? String(data.reason || data.message) : `HTTP ${res ? res.status : '?'}`;
      const error = new Error(`Agora Cloud Recording: ${reason}`);
      error.status = 502;
      throw error;
    }
    return data || {};
  }

  // Avvio: acquire (prenota la risorsa) + start (il registratore
  // entra nel canale col suo token e comincia a registrare).
  async function start({ channelName, liveId } = {}) {
    if (!available()) return { available: false, started: false };
    const channel = String(channelName || '').trim();
    if (!channel) { const e = new Error('Nome del canale mancante (channelName).'); e.status = 400; throw e; }
    const acquired = await agoraPost('/acquire', { cname: channel, uid: RECORDING_UID, clientRequest: {} });
    const resourceId = String(acquired.resourceId || '');
    if (!resourceId) { const e = new Error('Agora non ha restituito la risorsa di registrazione.'); e.status = 502; throw e; }
    const token = generateAgoraToken({
      appId: cfg.appId,
      appCertificate: cfg.appCertificate,
      channelName: channel,
      uid: RECORDING_UID,
      role: 'host'
    }).token;
    const storage = cfg.storage;
    const started = await agoraPost(`/resourceid/${encodeURIComponent(resourceId)}/mode/mix/start`, {
      cname: channel,
      uid: RECORDING_UID,
      clientRequest: {
        token,
        recordingConfig: {
          maxIdleTime: 1800,
          streamTypes: 2,
          audioProfile: 1,
          channelType: 1,
          streamMode: 'standard',
          subscribeAudioUids: ['#allstream#'],
          subscribeVideoUids: ['#allstream#'],
          subscribeUidGroup: 0
        },
        recordingFileConfig: { avFileType: ['hls', 'mp4'] },
        storageConfig: {
          vendor: storage.vendor,
          region: storage.region,
          bucket: storage.bucket,
          accessKey: storage.accessKey,
          secretKey: storage.secretKey,
          fileNamePrefix: storage.prefix.length ? storage.prefix : ['mani-replay']
        }
      }
    });
    return {
      available: true,
      started: true,
      resourceId,
      sid: String(started.sid || ''),
      uid: RECORDING_UID,
      liveId: String(liveId || '')
    };
  }

  function filesResult(data) {
    const response = (data && data.serverResponse) || {};
    const fileName = pickRecordingFile(response.fileList);
    return {
      files: Array.isArray(response.fileList) ? response.fileList : [],
      fileName,
      url: recordingFileUrl(cfg, fileName),
      uploadingStatus: String(response.uploadingStatus || ''),
      status: response.status
    };
  }

  // Stop: il registratore esce e Agora carica il file
  // nell'archivio. La risposta porta già l'elenco dei file.
  async function stop({ channelName, resourceId, sid } = {}) {
    if (!available()) return { available: false, stopped: false };
    const channel = String(channelName || '').trim();
    const resource = String(resourceId || '').trim();
    const session = String(sid || '').trim();
    if (!channel || !resource || !session) { const e = new Error('Dati di registrazione incompleti: servono channelName, resourceId e sid.'); e.status = 400; throw e; }
    const data = await agoraPost(`/resourceid/${encodeURIComponent(resource)}/sid/${encodeURIComponent(session)}/mode/mix/stop`, {
      cname: channel, uid: RECORDING_UID, clientRequest: {}
    });
    return { available: true, stopped: true, resourceId: resource, sid: session, ...filesResult(data) };
  }

  // Stato: chiede ad Agora a che punto è la registrazione; il
  // file è «pronto» quando nell'elenco compare un file
  // riproducibile (MP4 preferito) con un URL componibile.
  async function query({ resourceId, sid } = {}) {
    if (!available()) return { available: false, ready: false };
    const resource = String(resourceId || '').trim();
    const session = String(sid || '').trim();
    if (!resource || !session) { const e = new Error('Dati di registrazione incompleti: servono resourceId e sid.'); e.status = 400; throw e; }
    const data = await agoraPost(`/resourceid/${encodeURIComponent(resource)}/sid/${encodeURIComponent(session)}/mode/mix/query`, {});
    const result = filesResult(data);
    return { available: true, ready: Boolean(result.url), resourceId: resource, sid: session, ...result };
  }

  // Webhook di completamento di Agora (l'URL si imposta nella
  // Console Agora): si conserva l'ultimo evento per risorsa, la
  // risposta è sempre 200 perché Agora ritenta in caso di errore.
  function handleWebhook(body) {
    const data = body && typeof body === 'object' ? body : {};
    const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};
    const event = {
      eventType: data.eventType ?? null,
      resourceId: String(data.resourceId || payload.resourceId || ''),
      sid: String(data.sid || payload.sid || ''),
      fileList: Array.isArray(payload.fileList) ? payload.fileList : [],
      receivedAt: new Date().toISOString()
    };
    if (event.resourceId) webhookEvents.set(event.resourceId, event);
    if (event.sid) webhookEvents.set(event.sid, event);
    return { ok: true };
  }

  function webhookEvent(resourceId, sid) {
    return webhookEvents.get(String(resourceId || '')) || webhookEvents.get(String(sid || '')) || null;
  }

  return { available, start, stop, query, handleWebhook, webhookEvent };
}

module.exports = {
  createRecordingService,
  readRecordingConfig,
  recordingConfigReady,
  pickRecordingFile,
  recordingFileUrl,
  RECORDING_UID,
  STORAGE_VENDORS
};
