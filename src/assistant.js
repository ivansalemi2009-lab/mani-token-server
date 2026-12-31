// Assistente in app (release 1.7.1, punto 17 — decisione di
// Ivan): chat di aiuto DENTRO l'app «Mani nel Mondo» — come si
// usa l'app, una mano a scrivere post e descrizioni, traduzioni
// di testi brevi. Il modello è quello economico scelto da Ivan
// (famiglia Flash-Lite del fornitore configurato); la chiave
// sta SOLO qui, in variabile d'ambiente:
//
//   GEMINI_API_KEY        chiave del servizio di intelligenza
//                         artificiale (SEGRETO: mai nel codice,
//                         mai nell'app, mai in git);
//   GEMINI_MODEL          modello da usare (predefinito:
//                         gemini-2.5-flash-lite, il più
//                         economico della famiglia);
//   ASSISTANT_DAILY_LIMIT messaggi massimi per utente al
//                         giorno (predefinito 60);
//   ASSISTANT_MAX_CHARS   lunghezza massima di un messaggio
//                         (predefinito 1000 caratteri).
//
// GATE: senza GEMINI_API_KEY, GET /assistant/status dichiara
// available:false e POST /assistant risponde available:false
// SENZA chiamare nessuno: l'app mostra «Assistente in arrivo»
// e tutto il resto dell'app funziona come prima. Se il
// servizio esterno non risponde o risponde male, l'esito è lo
// stesso degrado pulito (available:false), mai un errore che
// blocca l'utente. I limiti anti-abuso stanno QUI, lato
// server: lunghezza del messaggio e tetto giornaliero per
// utente (conteggio in memoria: si azzera al riavvio del
// servizio, accettato per un aiuto in app a basso volume).

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_DAILY_LIMIT = Number.MAX_SAFE_INTEGER; // Illimitato per decisione di Ivan (31/12): nessun tetto giornaliero lato nostro.
const DEFAULT_MAX_CHARS = 1000;
const HISTORY_MAX_ITEMS = 8;

const SYSTEM_PROMPT = [
  'Sei l’assistente di Mani nel Mondo, il social dei mestieri e delle persone che lavorano.',
  'Aiuti chi usa l’app: spieghi come si fanno le cose nell’app (pubblicare post, foto e video, fare dirette e videochiamate, scrivere messaggi, usare storie, monete e negozio), aiuti a scrivere o migliorare post e descrizioni di lavoro, e traduci testi brevi quando te lo chiedono.',
  'Rispondi in italiano, in modo breve, chiaro e cordiale: frasi semplici, al massimo poche righe, elenchi puntati solo se servono davvero.',
  'Non parlare mai di tecnologia, modelli, fornitori o di come sei fatto: sei semplicemente l’assistente di Mani nel Mondo.',
  'Se una domanda non riguarda l’app, il lavoro o i mestieri, rispondi gentilmente che puoi aiutare soprattutto con Mani nel Mondo e con i testi di lavoro.'
].join(' ');

function readAssistantConfig(env = process.env) {
  const daily = Number(env.ASSISTANT_DAILY_LIMIT || DEFAULT_DAILY_LIMIT);
  const maxChars = Number(env.ASSISTANT_MAX_CHARS || DEFAULT_MAX_CHARS);
  return {
    apiKey: String(env.GEMINI_API_KEY || '').trim(),
    model: String(env.GEMINI_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
    dailyLimit: Number.isInteger(daily) && daily > 0 ? daily : DEFAULT_DAILY_LIMIT,
    maxChars: Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS
  };
}

function assistantConfigReady(config) {
  return Boolean(config && String(config.apiKey || '').trim());
}

// Chiave del contatore giornaliero: utente + giorno (UTC).
function dailyKey(userId, nowMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return `${String(userId || 'anonimo')}__${day}`;
}

function createAssistantService(config = {}, fetchFn, nowFn) {
  const cfg = { ...readAssistantConfig({}), ...config };
  const doFetch = typeof fetchFn === 'function' ? fetchFn : ((...args) => globalThis.fetch(...args));
  const now = typeof nowFn === 'function' ? nowFn : () => Date.now();
  const counts = new Map();

  function available() {
    return assistantConfigReady(cfg);
  }

  function usedToday(userId) {
    return counts.get(dailyKey(userId, now())) || 0;
  }

  // Una domanda all'assistente. Esiti:
  //  { status: 200, body: { available: true, reply } }
  //  { status: 200, body: { available: false } } — non
  //    configurato o servizio esterno giù: degrado pulito.
  //  { status: 400, body: { error } } — messaggio vuoto o
  //    troppo lungo (l'app mostra il motivo, non un blocco).
  //  { status: 429, body: { error } } — tetto giornaliero.
  async function ask(input = {}) {
    if (!available()) return { status: 200, body: { available: false } };
    const message = String(input.message ?? '').trim();
    if (!message) return { status: 400, body: { error: 'Scrivi prima un messaggio.' } };
    if (message.length > cfg.maxChars) {
      return { status: 400, body: { error: `Messaggio troppo lungo: massimo ${cfg.maxChars} caratteri.` } };
    }
    const userId = String(input.userId || 'anonimo');
    if (usedToday(userId) >= cfg.dailyLimit) {
      return { status: 429, body: { error: 'Hai raggiunto il numero massimo di messaggi all’assistente per oggi: riprova domani.' } };
    }
    const history = (Array.isArray(input.history) ? input.history : [])
      .filter(item => item && typeof item.text === 'string' && item.text.trim())
      .slice(-HISTORY_MAX_ITEMS)
      .map(item => ({
        role: item.role === 'model' ? 'model' : 'user',
        parts: [{ text: String(item.text).slice(0, cfg.maxChars) }]
      }));
    const payload = {
      system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [...history, { role: 'user', parts: [{ text: message }] }],
      generationConfig: { maxOutputTokens: 700, temperature: 0.6 }
    };
    let reply = '';
    try {
      const res = await doFetch(`${GEMINI_API_BASE}/${encodeURIComponent(cfg.model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
        body: JSON.stringify(payload)
      });
      if (!res || res.ok === false) {
        // Diagnostica (31/12): l'errore di Google va registrato e
        // riportato nel campo detail, altrimenti il guasto resta
        // invisibile sia nei log sia nell'app. Nessun segreto:
        // solo codice e messaggio dell'errore a monte.
        let detail = `HTTP ${res && res.status ? res.status : 'nessuna risposta'}`;
        try {
          const errText = typeof res.text === 'function' ? await res.text() : '';
          if (errText) detail += ` — ${String(errText).slice(0, 300)}`;
        } catch { /* il dettaglio resta il solo codice */ }
        console.error(`[assistant] Gemini non OK: ${detail}`);
        return { status: 200, body: { available: false, detail } };
      }
      const body = typeof res.json === 'function' ? await res.json().catch(() => null) : null;
      const parts = body?.candidates?.[0]?.content?.parts;
      reply = (Array.isArray(parts) ? parts : [])
        .map(part => (part && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    } catch (err) {
      const detail = `Eccezione di rete: ${err && err.message ? err.message : 'errore sconosciuto'}`;
      console.error(`[assistant] ${detail}`);
      return { status: 200, body: { available: false, detail } };
    }
    if (!reply) {
      console.error('[assistant] Gemini ha risposto senza testo utilizzabile.');
      return { status: 200, body: { available: false, detail: 'Risposta di Gemini senza testo' } };
    }
    // Il conteggio sale solo per le risposte riuscite: un
    // fallimento del servizio non deve mangiare il tetto
    // giornaliero dell'utente.
    counts.set(dailyKey(userId, now()), usedToday(userId) + 1);
    return { status: 200, body: { available: true, reply } };
  }

  return { available, ask, usedToday };
}

module.exports = { createAssistantService, readAssistantConfig, assistantConfigReady, SYSTEM_PROMPT };
