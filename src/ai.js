// Generazione video AI via fal.ai — estensione del micro-servizio
// Mani nel Mondo (release 1.3.0, sezione «Intelligenza Artificiale»
// dell'app). La chiave fal.ai sta SOLO qui, nella variabile
// d'ambiente FAL_API_KEY: mai nel codice, mai nell'app.
//
// GATE OBBLIGATORIO: senza FAL_API_KEY il servizio dichiara
// available:false su GET /ai/status e rifiuta le generazioni
// (503): l'app mostra «In arrivo: attivazione in corso» e non
// addebita monete a nessuno.
//
// Durate (decisione di Ivan, 2026-12-28 ore 17:40): i video si
// vendono da 10 o 20 secondi (premium: 2 clip ≈ 16 secondi). I
// modelli generano clip singole corte (Veo: 8 s fissi), quindi il
// video lungo nasce da `clips` generazioni consecutive dello
// stesso lavoro: la seconda continua la scena della prima. A
// lavoro finito il servizio restituisce gli indirizzi delle clip
// in ordine: se è configurato un comando di unione (variabile
// AI_STITCH_COMMAND, es. ffmpeg sul server), le clip vengono unite
// in un unico file dal livello di distribuzione; senza comando,
// l'app le presenta come un unico video a riproduzione continua
// (clip 1 → clip 2). Gli ID modello sono configurabili da ambiente
// (FAL_MODEL_<LIVELLO>_<TIPO>) e vanno riverificati sul catalogo
// fal.ai al momento dell'attivazione: i nomi dei modelli cambiano
// spesso (nota della proposta, punto 5).

const FAL_QUEUE_BASE = 'https://queue.fal.run';

const DEFAULT_MODELS = {
  'base:testo': 'fal-ai/minimax-video',
  'base:foto': 'fal-ai/minimax-video/image-to-video',
  'lite:testo': 'fal-ai/veo3.1/lite/text-to-video',
  'lite:foto': 'fal-ai/veo3.1/lite/image-to-video',
  'premium:testo': 'fal-ai/veo3.1/text-to-video',
  'premium:foto': 'fal-ai/veo3.1/image-to-video'
};

function readAiConfig(env = process.env) {
  const models = { ...DEFAULT_MODELS };
  for (const key of Object.keys(models)) {
    const envName = `FAL_MODEL_${key.replace(':', '_').toUpperCase()}`;
    if (env[envName]) models[key] = env[envName];
  }
  const dailyLimit = Number(env.AI_DAILY_LIMIT || 20);
  return {
    falApiKey: env.FAL_API_KEY || '',
    models,
    dailyLimit: Number.isInteger(dailyLimit) && dailyLimit > 0 ? dailyLimit : 20
  };
}

// Registro dei lavori in memoria (il servizio è piccolo e a
// istanza singola; a un riavvio i lavori in corso si perdono e
// l'app rimborsa gli utenti dai propri registri — comportamento
// dichiarato). fetchFn è iniettabile per i test.
function createAiJobs({ falApiKey, models, dailyLimit, fetchFn } = {}) {
  const doFetch = fetchFn || globalThis.fetch;
  const jobs = new Map();
  let dayStamp = '';
  let dayCount = 0;

  const available = () => Boolean(falApiKey);

  function countToday() {
    const today = new Date().toISOString().slice(0, 10);
    if (dayStamp !== today) { dayStamp = today; dayCount = 0; }
    return dayCount;
  }

  async function falSubmit(model, input) {
    const res = await doFetch(`${FAL_QUEUE_BASE}/${model}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Key ${falApiKey}` },
      body: JSON.stringify(input)
    });
    if (!res || !res.ok) throw new Error(`fal.ai ha rifiutato il lavoro (stato ${res ? res.status : 'rete'}).`);
    const data = await res.json();
    if (!data || !data.request_id) throw new Error('fal.ai non ha restituito il codice del lavoro.');
    return data;
  }

  // Avvia un lavoro: `clips` generazioni consecutive (1 o 2). La
  // seconda clip riceve l'indicazione di continuare la scena.
  async function generate({ jobId, kind, tier, prompt, imageUrl, clips }) {
    if (!available()) {
      const error = new Error('Servizio AI non attivo: manca la chiave del fornitore.');
      error.status = 503;
      throw error;
    }
    if (countToday() >= dailyLimit) {
      const error = new Error('Tetto giornaliero di generazioni raggiunto: riprova domani.');
      error.status = 429;
      throw error;
    }
    const model = models[`${tier}:${kind}`];
    if (!model) throw new Error('Combinazione livello/tipo non configurata sul server.');
    const clipCount = Math.max(1, Math.min(2, Number(clips) || 1));
    const parts = [];
    for (let i = 0; i < clipCount; i++) {
      const input = { prompt: i === 0 ? prompt : `${prompt} (continuazione della scena precedente, stesso stile e stessi soggetti)` };
      if (kind === 'foto' && imageUrl) input.image_url = imageUrl;
      const submitted = await falSubmit(model, input);
      parts.push({
        requestId: submitted.request_id,
        statusUrl: submitted.status_url || `${FAL_QUEUE_BASE}/${model}/requests/${submitted.request_id}/status`,
        responseUrl: submitted.response_url || `${FAL_QUEUE_BASE}/${model}/requests/${submitted.request_id}`
      });
    }
    dayCount += 1;
    const providerJobId = `mani-${jobId}`;
    jobs.set(providerJobId, { parts, createdAt: new Date().toISOString() });
    return { providerJobId };
  }

  async function falGet(url) {
    const res = await doFetch(url, { headers: { Authorization: `Key ${falApiKey}` } });
    if (!res || !res.ok) throw new Error(`fal.ai non raggiungibile (stato ${res ? res.status : 'rete'}).`);
    return res.json();
  }

  // Stato di un lavoro: in-coda / in-generazione finché tutte le
  // clip non sono complete; pronto con gli indirizzi in ordine;
  // fallito se una clip fallisce.
  async function jobStatus(providerJobId) {
    const job = jobs.get(String(providerJobId || ''));
    if (!job) return { status: 'fallito', error: 'Lavoro non trovato sul server (possibile riavvio): le monete vengono rimborsate.' };
    const clipUrls = [];
    for (const part of job.parts) {
      const status = await falGet(part.statusUrl);
      const state = String(status?.status || '');
      if (state === 'FAILED' || state === 'ERROR') return { status: 'fallito' };
      if (state !== 'COMPLETED') return { status: state === 'IN_QUEUE' ? 'in-coda' : 'in-generazione' };
      const result = await falGet(part.responseUrl);
      const url = result?.video?.url || result?.video_url || '';
      if (!url) return { status: 'fallito' };
      clipUrls.push(url);
    }
    return { status: 'pronto', videoUrl: clipUrls[0], clipUrls };
  }

  return { available, generate, jobStatus, jobsCount: () => jobs.size };
}

module.exports = { createAiJobs, readAiConfig, DEFAULT_MODELS, FAL_QUEUE_BASE };
