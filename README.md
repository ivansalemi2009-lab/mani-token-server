# Generatore di token Agora — Mani nel Mondo

Micro-servizio Node che firma i **token Agora RTC (AccessToken2)**
per le dirette di Mani nel Mondo. Serve perché nel progetto Agora è
attivo l'App Certificate: per entrare in un canale serve un token
firmato, e la firma richiede l'App Certificate, che è un **segreto**
e non può stare dentro l'app (chiunque lo estrarrebbe dal telefono).
L'app chiede il token a questo servizio (`tokenProviderUrl` in
`src/agora-config.js`) e il servizio lo firma al momento.

## Come funziona

- `POST /token` (o `GET /token?...`) con `channelName` (o `channel`),
  `uid` e `role` (`host` per il conduttore, `audience` per gli
  spettatori) → risponde `{ token, ... }` in JSON.
- `withRtm=1` aggiunge al token anche il servizio RTM (messaggi).
- `GET /health` → `{ ok: true }`, per i controlli del provider.
- La firma la fa la libreria ufficiale Agora (`agora-token`,
  RtcTokenBuilder2): nessun algoritmo reinventato.
- Durata predefinita dei token: 3600 secondi
  (`TOKEN_EXPIRE_SECONDS`).

## Avvio in locale

```bash
cd token-server
npm install
AGORA_APP_ID=<app-id> AGORA_APP_CERTIFICATE=<certificato> npm start
```

Oppure, con un file `.env` locale (da non condividere mai):

```bash
cp .env.example .env   # poi compila i valori veri nel file .env
node --env-file=.env src/server.js
```

Prova:

```bash
curl "http://localhost:8787/token?channelName=mani-live-prova&uid=1001&role=host"
```

## Pubblicazione gratuita

Il servizio è un normale programma Node senza database: si pubblica
su un qualsiasi hosting con piano gratuito, per esempio:

- **Render** (piano Free): «New → Web Service», collega il
  repository, cartella di lavoro `token-server`, build
  `npm install`, avvio `npm start`; nelle «Environment Variables»
  imposta `AGORA_APP_ID` e `AGORA_APP_CERTIFICATE`. Il piano gratuito
  mette il servizio in pausa dopo un periodo di inattività: la prima
  richiesta dopo la pausa può richiedere qualche decina di secondi.
- **Railway / Fly.io / Koyeb**: stessa ricetta (stesse variabili
  d'ambiente; la porta arriva dalla variabile `PORT`, già gestita).

Dopo la pubblicazione:

1. copia l'indirizzo pubblico del servizio (es.
   `https://mani-token.onrender.com/token`);
2. mettilo nel campo `tokenProviderUrl` di `src/agora-config.js`
   nell'app;
3. ricompila e ripubblica l'app: da quel momento le dirette vere
   partono con i token firmati dal servizio.

## Sicurezza

- L'App Certificate sta **solo** nelle variabili d'ambiente del
  servizio: mai nel codice, mai in git, mai nell'app, mai in chat.
- Se il certificato trapelasse, va rigenerato dalla Console Agora e
  aggiornato qui.
- Questo servizio non salva nulla e non tiene registri dei token.
