// Pagamenti veloci in app (blocco F, release 1.3.0): Stripe
// Connect lato server. La chiave segreta vive SOLO nella variabile
// d'ambiente STRIPE_SECRET_KEY: senza chiave il servizio è in
// modalità gate («Pagamenti in attivazione») e non addebita nulla,
// esattamente come il gate fal.ai della sezione AI. I dati delle
// carte non toccano mai questo server: passano solo tra il
// dispositivo dell'utente e Stripe (PaymentIntent + conferma lato
// client con la chiave pubblicabile; la conferma dello stato si
// rilegge da Stripe lato server e dal webhook firmato).
//
// Modello di addebito: PaymentIntent con transfer_data verso
// l'account Connect del venditore e application_fee_amount =
// commissione Mani nel Mondo (6% calcolata dall'app e riverificata
// qui: il server non si fida dell'importo commissione del client).

const FEE_PERCENT = 6;

function feeCentsFor(totalCents) {
  const total = Number(totalCents);
  if (!Number.isInteger(total) || total <= 0) return 0;
  return Math.round(total * FEE_PERCENT / 100);
}

function readPaymentsConfig(env = process.env) {
  return {
    secretKey: env.STRIPE_SECRET_KEY || '',
    publishableKey: env.STRIPE_PUBLISHABLE_KEY || '',
    webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    // URL di ritorno dell'onboarding Connect (pagina dell'app).
    connectReturnUrl: env.STRIPE_CONNECT_RETURN_URL || 'https://maninelmondo.it/app/',
    connectRefreshUrl: env.STRIPE_CONNECT_REFRESH_URL || 'https://maninelmondo.it/app/'
  };
}

function paymentsMode(secretKey) {
  if (!secretKey) return 'gate';
  return secretKey.startsWith('sk_test_') ? 'test' : 'live';
}

function gateError() {
  const error = new Error('Pagamenti in attivazione: l’account Stripe di Mani nel Mondo non è ancora attivo.');
  error.status = 503;
  return error;
}

// clientFactory: in produzione carica il pacchetto «stripe» con la
// chiave segreta; nei test si inietta un doppione.
function createPaymentsService(config, clientFactory) {
  const cfg = config && typeof config === 'object' ? config : readPaymentsConfig();
  let client = null;
  const getClient = () => {
    if (!cfg.secretKey) throw gateError();
    if (!client) {
      const factory = clientFactory || (key => new (require('stripe'))(key));
      client = factory(cfg.secretKey);
    }
    return client;
  };

  return {
    available() { return !!cfg.secretKey; },
    mode() { return paymentsMode(cfg.secretKey); },
    publishableKey() { return cfg.publishableKey || ''; },
    feeCentsFor,

    async createConnectLink({ accountId, email } = {}) {
      const stripe = getClient();
      let account = accountId || null;
      if (!account) {
        const created = await stripe.accounts.create({
          type: 'express',
          email: email || undefined,
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } }
        });
        account = created.id;
      }
      const link = await stripe.accountLinks.create({
        account,
        refresh_url: cfg.connectRefreshUrl,
        return_url: cfg.connectReturnUrl,
        type: 'account_onboarding'
      });
      return { accountId: account, url: link.url };
    },

    async accountStatus(accountId) {
      const stripe = getClient();
      if (!accountId) throw Object.assign(new Error('Account Stripe mancante.'), { status: 400 });
      const account = await stripe.accounts.retrieve(accountId);
      return {
        accountId: account.id,
        chargesEnabled: account.charges_enabled === true,
        payoutsEnabled: account.payouts_enabled === true,
        onboarded: account.charges_enabled === true && account.details_submitted === true
      };
    },

    async createCheckout({ orderId, productName, totalCents, sellerAccountId } = {}) {
      const stripe = getClient();
      const total = Number(totalCents);
      if (!orderId || !Number.isInteger(total) || total <= 0) throw Object.assign(new Error('Importo dell’ordine non valido.'), { status: 400 });
      if (!sellerAccountId) throw Object.assign(new Error('Venditore senza account Stripe collegato: pagamento non possibile.'), { status: 400 });
      const fee = feeCentsFor(total);
      const intent = await stripe.paymentIntents.create({
        amount: total,
        currency: 'eur',
        description: `Mani nel Mondo Shop — ${String(productName || 'prodotto').slice(0, 120)}`,
        application_fee_amount: fee,
        transfer_data: { destination: sellerAccountId },
        metadata: { orderId: String(orderId) }
      });
      return { paymentIntentId: intent.id, clientSecret: intent.client_secret, feeCents: fee, netCents: total - fee };
    },

    async intentStatus(paymentIntentId) {
      const stripe = getClient();
      if (!paymentIntentId) throw Object.assign(new Error('PaymentIntent mancante.'), { status: 400 });
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      return { paymentIntentId: intent.id, status: intent.status, amount: intent.amount, orderId: intent.metadata?.orderId || '' };
    },

    // Webhook firmato: il server si fida SOLO di questo canale (e
    // della rilettura dello stato), mai del solo esito lato client.
    async handleWebhook(rawBody, signature) {
      const stripe = getClient();
      if (!cfg.webhookSecret) throw Object.assign(new Error('Webhook Stripe non configurato (STRIPE_WEBHOOK_SECRET).'), { status: 503 });
      const event = stripe.webhooks.constructEvent(rawBody, signature, cfg.webhookSecret);
      if (event.type === 'payment_intent.succeeded') {
        const intent = event.data.object;
        return { received: true, paid: true, paymentIntentId: intent.id, orderId: intent.metadata?.orderId || '' };
      }
      return { received: true, paid: false, type: event.type };
    }
  };
}

module.exports = { FEE_PERCENT, feeCentsFor, readPaymentsConfig, paymentsMode, createPaymentsService };
