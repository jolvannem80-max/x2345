require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { nanoid } = require('nanoid');

const {
  events,
  loadDb,
  listSites,
  addSite,
  getGlobalRules,
  setGlobalRules,
  getGlobalTraining,
  setGlobalTraining,
  upsertCustomer,
  getCustomer,
  upsertProfile,
  getProfile,
  listProfiles,
  ensureConversation,
  makeConversationId,
  getConversationById,
  listThreads,
  addMessage,
  getMessages,
  schedulePendingReply,
  popDuePendingReplies,
  setConversationMemory,
  adjustCredits,
  noteList,
  addNote,
  setCustomerPromo,
  setCustomerSuspended,
  incMinorStrike,
  listInternalMessages,
  addInternalMessage,
  registerAuthUser,
  loginAuthUser
} = require('./lib/store');

const {
  moderateInputs,
  generateProfileReply,
  extractMemoryFacts,
  summarizeIfNeeded
} = require('./lib/ai');

const { loadPackages, getStripe, findPackageByPriceId } = require('./lib/stripe');

const app = express();

const BUILD_ID = '20260131-backend-v5-authcompat';

const PORT = process.env.PORT || 3000;
const MESSAGE_COST = Number(process.env.MESSAGE_COST || 10);
const AI_REPLY_DELAY_MS = Number(process.env.AI_REPLY_DELAY_MS || 60_000);

function now(){ return Date.now(); }

function totalCredits(c){
  const paid = Number(c && c.credits || 0);
  const promo = Number(c && c.promoCredits || 0);
  return paid + promo;
}

function spendMessageCredits(siteKey, customerId, cost){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('not_found');

  const promoCredits = Number(c.promoCredits||0);
  const promoMsgsLeft = Number(c.promoMsgsLeft||0);

  // Először a promo kreditet használjuk (max 3 üzenet)
  if(promoMsgsLeft > 0 && promoCredits >= cost){
    const nextMsgs = promoMsgsLeft - 1;
    const nextPromo = Math.max(0, promoCredits - cost);
    setCustomerPromo(siteKey, customerId, {
      promoCredits: (nextMsgs <= 0) ? 0 : nextPromo,
      promoMsgsLeft: Math.max(0, nextMsgs)
    });
    return totalCredits(getCustomer(siteKey, customerId));
  }

  // Utána a vásárolt (normál) kreditet vonjuk
  adjustCredits(siteKey, customerId, -cost);
  return totalCredits(getCustomer(siteKey, customerId));
}

// --- CORS ---
const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean);
app.use(cors({
  origin: function(origin, cb){
    // Allow same-origin/non-browser clients
    if(!origin) return cb(null, true);

    // If no allowlist configured, allow all origins (simple + easiest for multi-site setup)
    if(!corsOrigins.length) return cb(null, true);

    // Support wildcard
    if(corsOrigins.includes('*')) return cb(null, true);

    // Exact match allowlist
    if(corsOrigins.includes(origin)) return cb(null, true);

    // Helpful defaults for this project (Netlify frontends)
    try{
      const u = new URL(origin);
      if(u.hostname.endsWith('.netlify.app')) return cb(null, true);
      // Allow Hungarian custom domains (multi-site dating frontends)
      if(u.hostname.endsWith('.hu')) return cb(null, true);
    }catch(_e){}

    return cb(null, false);
  },
  credentials: true
}));

// --- Stripe webhook (raw body) ---
app.post('/v1/stripe/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if(!stripe || !secret){
    return res.status(400).send('Stripe not configured');
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try{
    event = stripe.webhooks.constructEvent(req.body, sig, secret);
  }catch(err){
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try{
    if(event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded'){
      const session = event.data.object;
      const siteKey = (session.metadata && session.metadata.siteKey) ? String(session.metadata.siteKey) : 'default';
      const customerId = (session.metadata && session.metadata.customerId) ? String(session.metadata.customerId) : '';
      const credits = (session.metadata && session.metadata.credits) ? Number(session.metadata.credits) : 0;
      if(siteKey && customerId && credits > 0){
        adjustCredits(siteKey, customerId, credits);
      }
    }
  }catch(e){
    console.error('Webhook handler error', e);
    // still return 200 so Stripe doesn't retry forever for minor errors
  }
  res.json({ received: true });
});

// JSON for the rest
app.use(express.json({ limit: '2mb' }));

// --- Static uploads ---
const uploadsDir = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const profilesDir = process.env.PROFILES_DIR || path.join(__dirname, 'profiles');
fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir, { maxAge: '7d' }));

// Serve profile images if the profiles directory is present (put your profiles folder here or set PROFILES_DIR)
if(fs.existsSync(profilesDir)){
  app.use('/profiles', express.static(profilesDir, { maxAge: '7d' }));
}


// --- Upload endpoint (ForroRandi frontend uses /api/upload) ---
const upload = multer({ dest: uploadsDir, limits: { fileSize: 7 * 1024 * 1024 } });
app.post('/api/upload', upload.single('file'), (req, res) => {
  try{
    if(!req.file) return res.status(400).json({ ok:false, error:'no_file' });
    const ext = path.extname(req.file.originalname || '').slice(0, 10);
    const newName = nanoid(12) + (ext || '');
    const newPath = path.join(uploadsDir, newName);
    fs.renameSync(req.file.path, newPath);

    const base = process.env.PUBLIC_BASE_URL
      ? String(process.env.PUBLIC_BASE_URL).replace(/\/+$/,'')
      : `${req.protocol}://${req.get('host')}`;

    return res.json({ ok:true, url: `${base}/uploads/${encodeURIComponent(newName)}` });
  }catch(e){
    return res.status(500).json({ ok:false, error:'upload_failed' });
  }
});

// --- Health ---
app.get('/', (req, res) => {
  // Render healthcheck hits / with a Go client. Always reply fast.
  res.status(200).send('OK');
});
app.get('/health', (req, res) => res.json({ ok:true, ts: now(), build: BUILD_ID }));
app.get('/version', (req, res) => res.json({ ok:true, build: BUILD_ID }));

// --- Auth endpoints expected by SzerelmesSzívek frontend ---
app.post('/v1/auth/register', (req, res) => {
  try{
    const siteKey = siteKeyFromReq(req);
    const { email, password, nickname } = req.body || {};
    const c = registerAuthUser(siteKey, email, password, nickname);
    const token = signCustomerToken({ siteKey, customerId: c.id, email: String(c.email||'').toLowerCase(), exp: now() + 1000*60*60*24*30 }); // 30 days
    return res.json({
      ok: true,
      token,
      credits: totalCredits(c),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0),
      user: { id: c.id, nickname: c.nick || 'Felhasználó' }
    });
  }catch(e){
    const msg = e && e.message ? e.message : 'bad_request';
    const status = (msg === 'email_exists') ? 409 : 400;
    return res.status(status).json({ ok:false, error: msg });
  }
});

app.post('/v1/auth/login', (req, res) => {
  try{
    const siteKey = siteKeyFromReq(req);
    const { email, password } = req.body || {};
    const c = loginAuthUser(siteKey, email, password);
    const token = signCustomerToken({ siteKey, customerId: c.id, email: String(c.email||'').toLowerCase(), exp: now() + 1000*60*60*24*30 });
    return res.json({
      ok: true,
      token,
      credits: totalCredits(c),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0),
      user: { id: c.id, nickname: c.nick || 'Felhasználó' }
    });
  }catch(e){
    const msg = e && e.message ? e.message : 'bad_request';
    const status = (msg === 'invalid_credentials' || msg === 'not_found') ? 401 : 400;
    return res.status(status).json({ ok:false, error: msg });
  }
});

app.get('/v1/me', requireCustomer, (req, res) => {
  try{
    const siteKey = req.customer.siteKey;
    const c = getCustomer(siteKey, req.customer.customerId);
    if(!c) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({
      ok: true,
      id: c.id,
      email: c.email || '',
      nickname: c.nick || '',
      credits: totalCredits(c),
      promoCredits: Number(c.promoCredits||0),
      promoMsgsLeft: Number(c.promoMsgsLeft||0)
    });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});



// --- Customer ---
app.post('/v1/customer/upsert', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const c = upsertCustomer(siteKey, req.body.customer || {});
    return res.json({ ok:true, customer: { id: c.id, credits: c.credits, suspended: !!c.suspended, isMinor: !!c.isMinor } });
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.get('/v1/customer/me', async (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const customerId = String(req.query.customerId || '');
    const c = getCustomer(siteKey, customerId);
    if(!c) return res.status(404).json({ ok:false, error:'not_found' });
    return res.json({ ok:true, customer: { ...c } });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});

app.post('/v1/customer/start', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customer = upsertCustomer(siteKey, req.body.customer || {});
    const profile = upsertProfile(siteKey, req.body.profile || {});
    const conv = ensureConversation(siteKey, customer.id, profile.id);
    return res.json({ ok:true, conversationId: conv.id });
  }catch(e){
    return res.status(400).json({ ok:false, error: e.message || 'bad_request' });
  }
});

app.get('/v1/customer/messages', async (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });
    const siteKey = conversationId.split('__')[0] || 'default';
    const msgs = getMessages(siteKey, conversationId);
    return res.json({ ok:true, messages: msgs });
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});

// --- Send message + auto reply ---

// --- Send message + auto reply ---
// Customer -> Profile (credits + AI reply). Aliases kept for backwards compatibility.
async function customerSendHandler(req, res){
  try{
    const siteKey = String(req.body.siteKey || 'forrorandi.hu').trim() || 'forrorandi.hu';
    const customerId = String(req.body.customerId || '').trim();
    const profileId  = String(req.body.profileId  || '').trim();
    const clientMsgId = String(req.body.clientMsgId || '').trim();
    const img = (req.body.img == null) ? '' : String(req.body.img);
    const sticker = (req.body.sticker == null) ? '' : String(req.body.sticker);
    const type = (sticker ? 'sticker' : ((req.body.type === 'image' || !!img) ? 'image' : 'text'));
    const text = (req.body.text == null) ? '' : String(req.body.text);

    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing_customer_or_profile' });

    const customer = getCustomer(siteKey, customerId) || upsertCustomer(siteKey, { id: customerId, nick: customerId });
    const profile  = getProfile(siteKey, profileId)  || upsertProfile(siteKey, { id: profileId, nick: profileId });

    if(customer.suspended){
      return res.status(403).json({ ok:false, error:'suspended', reason: customer.suspendReason || '' });
    }

    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency: if the same clientMsgId already exists, return it (no double charge)
    if(clientMsgId){
      const msgs = getMessages(siteKey, conv.id);
      const existing = msgs.find(m => m && m.id === clientMsgId);
      if(existing){
        return res.json({ ok:true, messageId: existing.id, ts: existing.ts, idempotent:true, credits: Number(customer.credits||0) });
      }
    }

    // Minor flow: no charge, always warning reply, and suspend after 2 strikes
    if(!!customer.isMinor){
      const strikes = incMinorStrike(siteKey, customerId);
      if(strikes >= 2){
        setCustomerSuspended(siteKey, customerId, true, 'minor');
        return res.status(403).json({ ok:false, error:'suspended_minor' });
      }

      addMessage(siteKey, conv.id, {
        id: clientMsgId || nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type,
        text,
        img,
        sticker,
        meta: { minor:true }
      });

      const warnText = await generateProfileReply({ siteKey, profile,
        customer,
        memoryFacts: (getConversationById(siteKey, conv.id)?.memoryFacts || []),
        summary: (getConversationById(siteKey, conv.id)?.summary || ''),
        recentMessages: getMessages(siteKey, conv.id),
        userText: t(siteKey,'minorDetected') || 'The user appears to be under 18.',
        userImageUrl: img || null,
        customRulesText: (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '',
        isMinorFlow: true
      });

      addMessage(siteKey, conv.id, {
        id: nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'profile',
        type: 'text',
        text: warnText,
        img: '',
        meta: { kind:'minor_warning' }
      });

      return res.json({ ok:true, minor:true, messageId: clientMsgId || null, ts: now(), credits: totalCredits(getCustomer(siteKey, customerId)) });
    }

    // Credits check + deduct (promo + vásárolt)
    const creditsNow = totalCredits(customer);
    if(creditsNow < MESSAGE_COST){
      return res.status(402).json({ ok:false, error:'not_enough_credits', credits: creditsNow, cost: MESSAGE_COST });
    }
    spendMessageCredits(siteKey, customerId, MESSAGE_COST);

    // Moderate user input (text + image)
    const mod = await moderateInputs({ text, imageUrl: (img || sticker) });
    if(mod && mod.flagged){
      addMessage(siteKey, conv.id, {
        id: clientMsgId || nanoid(14),
        conversationId: conv.id,
        ts: now(),
        from_kind: 'user',
        type,
        text,
        img,
        sticker,
        meta: { flagged:true, categories: mod.categories || null }
      });
      const replyText = t(siteKey, 'moderationRefusal') || 'Sorry.';
      addMessage(siteKey, conv.id, { id: nanoid(14), conversationId: conv.id, ts: now(), from_kind:'profile', type:'text', text: replyText, img:'', meta:{kind:'refusal'} });
      return res.json({ ok:true, flagged:true, messageId: clientMsgId || null, ts: now(), credits: totalCredits(getCustomer(siteKey, customerId)), promoCredits: Number(getCustomer(siteKey, customerId)?.promoCredits||0), promoMsgsLeft: Number(getCustomer(siteKey, customerId)?.promoMsgsLeft||0) });
    }

    // Store user message
    const userMsgId = clientMsgId || nanoid(14);
    addMessage(siteKey, conv.id, {
      id: userMsgId,
      conversationId: conv.id,
      ts: now(),
      from_kind: 'user',
      type,
      text,
      img,
        sticker,
      meta: {}
    });

    // Schedule delayed AI reply (debounced per conversation)
    const baseDelay = aiDelayMsForSite(siteKey);
    const delay = (Number.isFinite(baseDelay) && baseDelay >= 0) ? baseDelay : 60_000;
    const runAt = now() + delay;
    schedulePendingReply(siteKey, conv.id, runAt, { customerId, profileId, lastUserMsgId: userMsgId });

    const cNow = getCustomer(siteKey, customerId);
    return res.json({ ok:true, queued:true, runAt, delayMs: delay, messageId: userMsgId, ts: now(), credits: totalCredits(cNow), promoCredits: Number(cNow?.promoCredits||0), promoMsgsLeft: Number(cNow?.promoMsgsLeft||0), cost: MESSAGE_COST });
  }catch(e){
    console.error('send error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
}
app.post(['/v1/customer/send','/v1/customer/sendMessage','/v1/customer/message'], customerSendHandler);

// SzerelmesSzívek compatibility: /v1/chat/send (uses customer Bearer token)
app.post('/v1/chat/send', requireCustomer, async (req, res) => {
  try{
    const siteKey = req.customer.siteKey;
    const profileId = String((req.body && (req.body.profileId || (req.body.profile && req.body.profile.id))) || '').trim();
    const bodyText = (req.body && (req.body.body ?? req.body.text)) ?? '';
    req.body = Object.assign({}, req.body || {}, {
      siteKey,
      customerId: req.customer.customerId,
      profileId,
      text: String(bodyText || '')
    });
    return customerSendHandler(req, res);
  }catch(e){
    return res.status(400).json({ ok:false, error:'bad_request' });
  }
});



// --- Delayed AI reply worker ---
const _aiInProgress = new Set();

async function generateAndStoreReply(siteKey, conversationId){
  const conv = getConversationById(siteKey, conversationId);
  if(!conv) return;

  const customer = getCustomer(siteKey, conv.customerId) || { id: conv.customerId, nick: conv.customerId };
  const profile  = getProfile(siteKey, conv.profileId)  || { id: conv.profileId, nick: conv.profileId };

  const allMsgs = getMessages(siteKey, conv.id);
  const lastUser = [...allMsgs].reverse().find(m => m && m.from_kind === 'user');
  const userText = lastUser ? String(lastUser.text || '') : '';
  const userImageUrl = lastUser ? String(lastUser.img || '') : '';
  const userStickerUrl = lastUser ? String(lastUser.sticker || '') : '';

  const rulesText = (getGlobalRules() && getGlobalRules().text) ? String(getGlobalRules().text) : '';
  const trainText = (getGlobalTraining() && getGlobalTraining().text) ? String(getGlobalTraining().text) : '';
  const customRulesText = (rulesText || trainText)
    ? `${rulesText || ''}\n\n---\nKÖZPONTI TANÍTÁS:\n${trainText || ''}`.trim()
    : '';

  const memFacts = (conv && conv.memory && Array.isArray(conv.memory.facts)) ? conv.memory.facts : [];
  const memSummary = (conv && conv.memory && conv.memory.summary) ? String(conv.memory.summary) : '';

  const replyText = await generateProfileReply({ siteKey, profile,
    customer,
    memoryFacts: memFacts,
    summary: memSummary,
    recentMessages: allMsgs,
    userText: userText || (userStickerUrl ? 'A felhasználó matricát küldött.' : (userImageUrl ? 'A felhasználó képet küldött.' : '')),
    userImageUrl: userImageUrl || null,
    userStickerUrl: userStickerUrl || null,
    customRulesText,
    isMinorFlow: false
  });

  addMessage(siteKey, conv.id, {
    id: nanoid(14),
    conversationId: conv.id,
    ts: now(),
    from_kind: 'profile',
    type: 'text',
    text: String(replyText || '').trim(),
    img: '',
    meta: { delayed: true }
  });

  // OpenAI jegyzet (facts + summary) frissítése a válasz ismeretében
  try{
    const existingFacts = (conv && conv.memory && Array.isArray(conv.memory.facts)) ? conv.memory.facts : [];
    const existingSummary = (conv && conv.memory && conv.memory.summary) ? String(conv.memory.summary) : '';

    const facts = await extractMemoryFacts({
      profile,
      customer,
      existingFacts,
      userText,
      userImageUrl: userImageUrl || null,
      assistantText: String(replyText || '')
    });
    if(Array.isArray(facts) && facts.length){
      setConversationMemory(siteKey, conv.id, { facts: facts.slice(-80) });
    }

    const summary = await summarizeIfNeeded({ profile, customer, messages: getMessages(siteKey, conv.id), existingSummary });
    if(summary && summary !== existingSummary){
      setConversationMemory(siteKey, conv.id, { summary });
    }
  }catch(_e){}
}

async function processDueReplies(){
  const due = popDuePendingReplies(now(), 15);
  for(const it of due){
    const key = `${it.siteKey}::${it.conversationId}`;
    if(_aiInProgress.has(key)) continue;
    _aiInProgress.add(key);
    try{
      await generateAndStoreReply(it.siteKey, it.conversationId);
    }catch(e){
      console.error('delayed reply error', e);
    }finally{
      _aiInProgress.delete(key);
    }
  }
}



// --- Poke (logged only) ---

// Send message from customer to profile, deduct credits, generate AI reply, idempotent via clientMsgId


app.post('/v1/customer/poke', async (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'forrorandi.hu');
    const customerId = String(req.body.customerId || '').trim();
    const profileId = String(req.body.profileId || '').trim();
    const reason = String(req.body.reason || '').trim();
    const clientMsgId = String(req.body.clientMsgId || '').trim();

    if(!customerId || !profileId) return res.status(400).json({ ok:false, error:'missing' });

    const customer = getCustomer(siteKey, customerId);
    const profile = getProfile(siteKey, profileId) || (req.body.profileSnapshot || null);

    const conv = ensureConversation(siteKey, customerId, profileId);

    // Idempotency: if already stored, return it
    if(clientMsgId){
      const msgs = getMessages(siteKey, conv.id);
      const existing = msgs.find(m => m && String(m.id||'') === String(clientMsgId));
      if(existing){
        return res.json({ ok:true, messageId: existing.id, ts: existing.ts, text: existing.text || '👋', idempotent:true });
      }
    }

    const rulesText = (getGlobalRules() && getGlobalRules().text) ? getGlobalRules().text : '';

    // Generate a short poke text (AI) - fallback to 👋
    let pokeText = '👋';
    try{
      pokeText = await generateProfileReply({ siteKey, profile,
        customer: customer || { id: customerId, nick: '' },
        memoryFacts: conv.memoryFacts || [],
        summary: conv.summary || '',
        recentMessages: getMessages(siteKey, conv.id),
        userText: reason ? ('POKE: ' + reason) : 'POKE',
        userImageUrl: '',
        customRulesText: rulesText,
        isMinorFlow: false,
        isPoke: true
      });
      pokeText = String(pokeText || '').trim() || '👋';
    }catch(_e){}

    const msgId = clientMsgId || nanoid(14);
    const ts = now();
    addMessage(siteKey, conv.id, {
      id: msgId,
      conversationId: conv.id,
      ts,
      from_kind: 'profile',
      type: 'text',
      text: pokeText,
      img: '',
      meta: { kind: 'poke', reason: reason || '' }
    });

    return res.json({ ok:true, messageId: msgId, ts, text: pokeText });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Stripe packages + checkout ---

app.get('/v1/stripe/packages', async (req, res) => {
  try{
    const siteKey = siteKeyFromReq(req);
    const wantCurrency = String(req.query.currency || preferredCurrencyForSite(siteKey) || 'huf').toLowerCase();
    const pkgs = loadPackages().filter(p => String(p.currency||'').toLowerCase() === wantCurrency);
    // IMPORTANT: a frontendnek mindig a FIX árakat adjuk vissza a configból.
    // A Stripe priceId marad a fizetéshez, de az amount megjelenítéshez nem a Stripe-ból jön.
    return res.json({
      ok: true,
      packages: pkgs.map(p => ({
        credits: p.credits,
        amount: (typeof p.amount === 'number') ? p.amount : null,
        currency: p.currency || 'huf',
        priceId: p.priceId
      }))
    });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/v1/stripe/create-checkout-session', async (req, res) => {
  const stripe = getStripe();
  if(!stripe) return res.status(400).json({ ok:false, error:'stripe_not_configured' });

  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    const priceId = String(req.body.priceId || '').trim();
    const successUrl = String(req.body.successUrl || '').trim();
    const cancelUrl = String(req.body.cancelUrl || '').trim();

    const pkg = findPackageByPriceId(priceId);
    if(!customerId || !priceId || !pkg) return res.status(400).json({ ok:false, error:'bad_package' });

    // Ensure customer exists before checkout so webhook credit grant can't fail.
    try{ upsertCustomer(siteKey, { id: customerId, nick: customerId }); }catch(_e){}

    // Optional safety: enforce preferred currency per site (keeps legacy sites on HUF).
    const wantCurrency = String(preferredCurrencyForSite(siteKey) || '').toLowerCase();
    const pkgCurrency = String(pkg.currency || '').toLowerCase();
    if(wantCurrency && pkgCurrency && wantCurrency !== pkgCurrency){
      return res.status(400).json({ ok:false, error:'bad_currency' });
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: successUrl || (process.env.STRIPE_SUCCESS_URL || 'https://example.com/success'),
      cancel_url: cancelUrl || (process.env.STRIPE_CANCEL_URL || 'https://example.com/cancel'),
      metadata: {
        siteKey,
        customerId,
        credits: String(pkg.credits)
      },
      client_reference_id: customerId
    });

    return res.json({ ok:true, url: session.url });
  }catch(e){
    console.error('checkout session error', e);
    return res.status(500).json({ ok:false, error:'stripe_error' });
  }
});

// --- Optional asset proxy for profile images ---
// If your frontend hosts /profiles/..., set ASSET_ORIGIN=https://forrorandi.hu
// Then any accidental requests to backend /profiles/... will redirect to ASSET_ORIGIN/profiles/...
app.get('/profiles/*', (req, res) => {
  const origin = String(process.env.ASSET_ORIGIN || '').replace(/\/+$/,'');
  if(!origin) return res.status(404).send('Profile assets are not served by backend. Set ASSET_ORIGIN or serve /profiles on frontend.');
  return res.redirect(origin + req.originalUrl);
});

// --- Media passthrough (optional helper for moderation UI) ---
app.get('/v1/media', (req, res) => {
  const rel = String(req.query.path || '').replace(/^\/+/, '');
  if(!rel) return res.status(400).send('missing path');
  const base = (process.env.MEDIA_ORIGIN || '').replace(/\/+$/,'');
  if(!base) return res.status(404).send('MEDIA_ORIGIN not configured');
  const url = base + '/' + rel;
  return res.redirect(url);
});

// --- Moderation auth (admin/supervisor) ---
// IMPORTANT: Render may restart containers at any time. In-memory sessions would be lost.
// Use a stateless signed token (JWT-like HS256) so tokens survive restarts.
const crypto = require('crypto');

function b64urlEncode(input){
  const b = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  return b.toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
function b64urlDecode(str){
  const s = String(str||'').replace(/-/g,'+').replace(/_/g,'/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return Buffer.from(s + pad, 'base64').toString('utf8');
}
function hmacSha256(data, secret){
  return crypto.createHmac('sha256', secret).update(data).digest();
}
function constantTimeEq(a,b){
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if(ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function authSecret(){
  // Use JWT_SECRET if present; fall back to ADMIN_PASSWORD (better than nothing);
  // but for production you SHOULD set JWT_SECRET.
  return String(process.env.JWT_SECRET || process.env.ADMIN_PASSWORD || process.env.ADMIN_PASS || 'CHANGE_ME').trim();
}

function signModToken(payload){
  const p = Object.assign({}, payload || {});
  // default 7 days expiry
  if(!p.exp){ p.exp = Math.floor(Date.now()/1000) + 7*24*3600; }
  return signStaffToken(p);
}

function signStaffToken(payload){
  const header = { alg:'HS256', typ:'JWT' };
  const secret = authSecret();
  const encodedHeader = b64urlEncode(JSON.stringify(header));
  const encodedPayload = b64urlEncode(JSON.stringify(payload));
  const body = `${encodedHeader}.${encodedPayload}`;
  const sig = b64urlEncode(hmacSha256(body, secret));
  return `${body}.${sig}`;
}

function verifyStaffToken(token){
  try{
    const parts = String(token||'').split('.');
    if(parts.length !== 3) return null;
    const [h,p,sig] = parts;
    const body = `${h}.${p}`;
    const secret = authSecret();
    const expected = b64urlEncode(hmacSha256(body, secret));
    if(!constantTimeEq(expected, sig)) return null;
    const payload = JSON.parse(b64urlDecode(p));
    const exp = Number(payload && payload.exp);
    if(exp && (Date.now()/1000) > exp) return null;
    return payload;
  }catch(_e){
    return null;
  }
}

function authFromReq(req){
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1] : (req.query.token ? String(req.query.token) : '');
  if(!token) return null;
  return verifyStaffToken(token);
}
function requireRole(roles){
  return (req, res, next) => {
    const s = authFromReq(req);
    if(!s || !roles.includes(s.role)) return res.status(401).json({ ok:false, error:'unauthorized' });
    req.mod = s;
    req.user = s; // compat
    next();
  };
}


// --- Customer auth (SzerelmesSzívek / ForroRandi frontend) ---
// Uses X-Site-Key header to separate data between sites.
const CUSTOMER_TOKEN_SECRET = process.env.CUSTOMER_TOKEN_SECRET || (process.env.JWT_SECRET || 'cust-secret-change-me');

function _b64url(buf){
  return Buffer.from(buf).toString('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
function _b64urlJson(obj){
  return _b64url(JSON.stringify(obj));
}
function _b64urlDecode(str){
  str = String(str||'').replace(/-/g,'+').replace(/_/g,'/');
  while(str.length % 4) str += '=';
  return Buffer.from(str,'base64').toString('utf8');
}
function signCustomerToken(payload){
  const body = _b64urlJson(payload);
  const sig = require('crypto').createHmac('sha256', CUSTOMER_TOKEN_SECRET).update(body).digest('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  return 'cust.' + body + '.' + sig;
}
function verifyCustomerToken(token){
  token = String(token||'');
  if(!token.startsWith('cust.')) return null;
  const parts = token.slice(5).split('.');
  if(parts.length !== 2) return null;
  const body = parts[0];
  const sig  = parts[1];
  const expect = require('crypto').createHmac('sha256', CUSTOMER_TOKEN_SECRET).update(body).digest('base64').replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  if(expect !== sig) return null;
  let payload = null;
  try{ payload = JSON.parse(_b64urlDecode(body)); }catch(_e){ return null; }
  if(payload && payload.exp && now() > Number(payload.exp)) return null;
  return payload;
}
function siteKeyFromReq(req){
  return String(req.headers['x-site-key'] || req.query.siteKey || (req.body && req.body.siteKey) || 'default').trim() || 'default';
}

// --- Site preferences (minimal multi-site) ---
function normalizeSiteKey(k){
  return String(k||'').trim().toLowerCase() || 'default';
}
function preferredCurrencyForSite(siteKey){
  const sk = normalizeSiteKey(siteKey);
  if(sk === 'hearthaven' || sk === 'hearthaven_us' || sk === 'heart-haven') return 'usd';
  return 'huf';
}
function aiDelayMsForSite(siteKey){
  const sk = normalizeSiteKey(siteKey);
  if(sk === 'hearthaven' || sk === 'hearthaven_us' || sk === 'heart-haven') return 25_000;
  return AI_REPLY_DELAY_MS;
}
function t(siteKey, key){
  const sk = normalizeSiteKey(siteKey);
  const en = (sk === 'hearthaven' || sk === 'hearthaven_us' || sk === 'heart-haven');
  const dict = {
    notEnoughCredits: en ? 'Not enough credits. Please top up to keep chatting.' : 'Nincs elég kredited. Tölts fel, hogy folytassuk a beszélgetést.',
    moderationRefusal: en ? "Sorry 😶 I can't continue with that. Please message something that fits a safe conversation." : 'Bocsi 😶 ezt így nem tudom folytatni. Írj inkább mást, ami belefér egy biztonságos beszélgetésbe.',
    minorDetected: en ? 'The user appears to be under 18.' : 'A felhasználó vélhetően kiskorú.',
    minorGate: en ? 'Hi! This chat is 18+ only. If you are not an adult yet, please do not message here.' : 'Szia! Itt csak 18+ felhasználók beszélgethetnek. Ha még nem vagy felnőtt, kérlek ne írj ide.'
  };
  return dict[key] || '';
}

function customerFromReq(req){
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  const token = m ? m[1] : '';
  const payload = verifyCustomerToken(token);
  if(!payload) return null;
  return payload;
}
function requireCustomer(req, res, next){
  const c = customerFromReq(req);
  if(!c) return res.status(401).json({ ok:false, error:'unauthorized' });
  req.customer = c;
  next();
}


function modLoginHandler(req,res){
  const body = req.body || {};
  const username = String(body.username ?? body.email ?? '').trim();
  const password = String(body.password ?? '').trim();

  // Default credentials (can be overridden by ENV on Render)
  const adminUser = process.env.ADMIN_USER || 'Admin';
  const adminPass = process.env.ADMIN_PASS || 'Sasfioka98';

  const sup1User  = process.env.SUP1_USER  || 'SupervisorGyuri';
  const sup1Pass  = process.env.SUP1_PASS  || 'Dobberman';

  const sup2User  = process.env.SUP2_USER  || 'Supervisor2';
  const sup2Pass  = process.env.SUP2_PASS  || 'Judit9895';

  let role = null;
  if (username === adminUser && password === adminPass) role = 'admin';
  else if ((username === sup1User && password === sup1Pass) || (username === sup2User && password === sup2Pass)) role = 'supervisor';

  if (!role) return res.status(401).json({ ok:false, error: 'unauthorized' });

  const token = signModToken({ role, username });
  return res.json({ token, role, username });
}

// Main login endpoint (new)
app.post('/api/mod/login', modLoginHandler);

// Compatibility alias (older Aenix builds)
app.post('/api/auth/login', modLoginHandler);

// --- Server-Sent Events (SSE) for near real-time moderation UI ---
// Aenix uses EventSource with ?token=... because SSE can't send Authorization headers.
const sseClients = new Set();
function sseSend(res, eventName, payload){
  try{
    res.write(`event: ${eventName}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }catch(_e){}
}
app.get('/api/events', requireRole(['admin','supervisor']), (req, res) => {
  const filterSiteKey = String(req.query.siteKey || '').trim();
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if(res.flushHeaders) res.flushHeaders();

  // Initial hello
  sseSend(res, 'hello', { ok:true, ts: now(), build: BUILD_ID, siteKey: filterSiteKey || null });

  const client = { res, siteKey: filterSiteKey || null, role: (req.mod && req.mod.role) || '', username: (req.mod && req.mod.username) || '' };
  sseClients.add(client);

  const heartbeat = setInterval(()=>{
    sseSend(res, 'ping', { ts: now() });
  }, 25_000);

  req.on('close', ()=>{
    clearInterval(heartbeat);
    sseClients.delete(client);
    try{ res.end(); }catch(_e){}
  });
});

// Broadcast store events to SSE clients
try{
  events.on('message', (evt)=>{
    for(const c of sseClients){
      if(c.siteKey && String(c.siteKey) !== String(evt.siteKey)) continue;
      sseSend(c.res, 'message', evt);
    }
  });
  events.on('credits', (evt)=>{
    for(const c of sseClients){
      if(c.siteKey && String(c.siteKey) !== String(evt.siteKey)) continue;
      sseSend(c.res, 'credits', evt);
    }
  });
  events.on('internal', (evt)=>{
    for(const c of sseClients){
      sseSend(c.res, 'internal', evt);
    }
  });
}catch(_e){}

// --- Sites management (Aenix top gombok) ---
app.get('/api/admin/sites', requireRole(['admin','supervisor']), (req, res) => {
  try{
    return res.json({ ok:true, sites: listSites() });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/sites', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || '').trim();
    if(!siteKey) return res.status(400).json({ ok:false, error:'siteKey_required' });
    addSite(siteKey);
    return res.json({ ok:true, siteKey });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Global training (központi tanítás) ---
app.get('/api/training/global', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const t = getGlobalTraining();
    return res.json({ ok:true, training: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/training/global', requireRole(['admin']), (req, res) => {
  try{
    const text = String(req.body.text || '');
    const t = setGlobalTraining(text, req.mod.username || req.mod.role);
    return res.json({ ok:true, training: t });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Audit endpoints ---
app.get('/api/threads', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const limit = Math.min(2000, Math.max(10, Number(req.query.limit || 400)));
    const threads = listThreads(siteKey, limit);
    const out = threads.map(t => {
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      const last = msgs.length ? msgs[msgs.length-1] : null;
      return {
        threadId: t.id,
        customerId: t.customerId,
        customerNick: cust.nick || t.customerId,
        profileId: t.profileId,
        profileNick: prof.nick || t.profileId,
        updatedAt: t.updatedAt,
        lastText: last ? (last.type==='image' ? '[KÉP]' : (last.text || '')) : '',
        suspended: !!cust.suspended
      };
    });
    return res.json({ ok:true, threads: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// ------------------------------
// Aenix "AUDIT + TANÍTÁS" kompatibilis API
// (Aenix_AUDIT_TRAIN.zip ezeket hívja)
// ------------------------------

// Login alias lives earlier (/api/mod/login) and is also exposed as /api/auth/login.

// Conversations list
app.get('/api/audit/conversations', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const threads = listThreads(siteKey, 5000);
    const out = threads.map(t => {
      const cust = getCustomer(siteKey, t.customerId) || { id:t.customerId, nick:t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id:t.profileId, nick:t.profileId };
      const msgs = getMessages(siteKey, t.id);
      const last = msgs.length ? msgs[msgs.length-1] : null;
      return {
        conversationId: t.id,
        updatedAt: t.updatedAt,
        customerNick: cust.nick || t.customerId,
        profileNick: prof.nick || t.profileId,
        lastText: last ? (last.type==='image' ? '[KÉP]' : (last.text || '')) : ''
      };
    });
    return res.json({ ok:true, conversations: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Conversation thread
app.get('/api/audit/thread', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });

    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    const conv = getConversationById(siteKey, conversationId);
    if(!conv) return res.status(404).json({ ok:false, error:'not_found' });

    const cust = getCustomer(siteKey, conv.customerId) || { id:conv.customerId, nick:conv.customerId };
    const prof = getProfile(siteKey, conv.profileId) || { id:conv.profileId, nick:conv.profileId };
    const messages = getMessages(siteKey, conv.id);
    const notes = noteList(siteKey, conv.id);

    // Backwards compatible payload: Aenix thread view historically expected top-level fields too.
    const payload = {
      id: conv.id,
      siteKey,
      updatedAt: conv.updatedAt || 0,
      customer: {
        id: cust.id,
        nick: cust.nick,
        email: cust.email || '',
        avatar: cust.avatar || '',
        county: cust.county,
        city: cust.city,
        age: cust.age,
        credits: Number(cust.credits||0),
        suspended: !!cust.suspended,
        suspendReason: cust.suspendReason || ''
      },
      profile: {
        id: prof.id,
        nick: prof.nick,
        county: prof.county,
        city: prof.city,
        age: prof.age,
        photos: prof.photos || [],
        systemPrompt: prof.systemPrompt || ''
      },
      memory: (conv.memory ? conv.memory : { facts:[], summary:'', updatedAt:0 }),
      notes,
      messages
    };

    return res.json({ ok:true, conversation: payload, customer: payload.customer, profile: payload.profile, notes, messages });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// --- Audit helpers: profiles -> threads (profilonkénti beszélgetések) ---
app.get('/api/audit/profiles', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profiles = listProfiles(siteKey, 5000);
    const threads = listThreads(siteKey, 5000);
    const map = new Map();
    for(const p of profiles){
      map.set(p.id, { id: p.id, nick: p.nick || p.id, threads: 0, customers: new Set() });
    }
    for(const t of threads){
      const pid = t.profileId;
      const cid = t.customerId;
      if(!map.has(pid)) map.set(pid, { id: pid, nick: pid, threads: 0, customers: new Set() });
      const it = map.get(pid);
      it.threads += 1;
      if(cid) it.customers.add(cid);
    }
    const out = Array.from(map.values()).map(x => ({ id:x.id, nick:x.nick, threads:x.threads, customers:x.customers.size }));
    out.sort((a,b)=> (b.threads-a.threads) || (a.nick.localeCompare(b.nick)));
    return res.json({ ok:true, profiles: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/audit/profileThreads', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profileId = String(req.query.profileId || '').trim();
    if(!profileId) return res.status(400).json({ ok:false, error:'profileId_required' });
    const threads = listThreads(siteKey, 5000).filter(t => String(t.profileId||'') === profileId);
    const out = threads.map(t => {
      const c = getCustomer(siteKey, t.customerId) || { id:t.customerId, nick:'(ismeretlen)' };
      return {
        id: t.id,
        updatedAt: t.updatedAt || 0,
        customerId: t.customerId,
        customerNick: c.nick || c.id,
        lastMessageAt: t.updatedAt || 0
      };
    });
    out.sort((a,b)=> (b.updatedAt-a.updatedAt));
    return res.json({ ok:true, threads: out });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Notes (GET list / POST add)
app.get('/api/audit/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.query.conversationId || '').trim();
    if(!conversationId) return res.status(400).json({ ok:false, error:'conversationId_required' });
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    return res.json({ ok:true, notes: noteList(siteKey, conversationId) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});
app.post('/api/audit/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const conversationId = String(req.body.conversationId || '').trim();
    const text = String(req.body.text || '').trim();
    if(!conversationId || !text) return res.status(400).json({ ok:false, error:'missing' });
    const siteKey = conversationId.split('__')[0] || 'forrorandi.hu';
    addNote(siteKey, conversationId, { by: req.mod.role, text });
    return res.json({ ok:true });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Training: list profiles + set per-profile systemPrompt
app.get('/api/training/profiles', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'forrorandi.hu');
    const profiles = listProfiles(siteKey, 5000).map(p => ({
      id: p.id,
      nick: p.nick || p.id,
      county: p.county || '',
      city: p.city || '',
      age: p.age || '',
      systemPrompt: p.systemPrompt || ''
    }));
    return res.json({ ok:true, profiles });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.put('/api/training/profile/:id', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || req.body.siteKey || 'forrorandi.hu');
    const id = String(req.params.id || '').trim();
    // Accept either {note} or {systemPrompt}; we treat it as an immutable training entry (append-only)
    const note = String(req.body.note || req.body.text || req.body.systemPrompt || '').trim();
    if(!id) return res.status(400).json({ ok:false, error:'profile_id_required' });
    if(!note) return res.status(400).json({ ok:false, error:'note_required' });

    const prev = getProfile(siteKey, id) || { id, nick: id };
    const training = Array.isArray(prev.training) ? prev.training.slice(0) : [];
    const entry = {
      id: nanoid(10),
      ts: now(),
      by: (req.user && req.user.role) ? req.user.role : 'staff',
      text: note
    };
    training.push(entry);

    // Build embedded prompt text (append-only, undeletable) for the AI persona
    const embedded = training
      .slice(-200) // keep last 200 entries in prompt to avoid runaway size
      .map(e => `• [${new Date(e.ts).toISOString().slice(0,19).replace('T',' ')} | ${e.by}] ${e.text}`)
      .join('\n');

    const systemPrompt = embedded;

    const updated = upsertProfile(siteKey, { ...prev, id, training, systemPrompt });
    return res.json({ ok:true, profile: { id: updated.id, systemPrompt: updated.systemPrompt || '', trainingCount: (updated.training||[]).length } });
  }catch(e){
    console.error('training update error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/thread', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.query.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    const conv = getConversationById(siteKey, threadId);
    if(!conv) return res.status(404).json({ ok:false, error:'not_found' });

    const cust = getCustomer(siteKey, conv.customerId) || { id: conv.customerId, nick: conv.customerId };
    const prof = getProfile(siteKey, conv.profileId) || { id: conv.profileId, nick: conv.profileId };

    const messages = getMessages(siteKey, conv.id).map(m => ({
      from: (m.from_kind === 'profile') ? 'operator' : 'client',
      ts: m.ts,
      text: m.text || '',
      img: m.img || ''
    }));

    return res.json({ ok:true, thread: {
      threadId: conv.id,
      userId: cust.id,
      profileNick: prof.nick,
      userMeta: { nick: cust.nick, age: cust.age, county: cust.county, city: cust.city },
      profileMeta: { age: prof.age, county: prof.county, city: prof.city },
      operatorId: 'AI',
      messages
    }});
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.query.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    return res.json({ ok:true, notes: noteList(siteKey, threadId) });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/notes', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const threadId = String(req.body.threadId || '').trim();
    if(!threadId) return res.status(400).json({ ok:false, error:'threadId_required' });
    const siteKey = threadId.split('__')[0] || 'default';
    const text = String(req.body.text || '').trim();
    if(!text) return res.status(400).json({ ok:false, error:'text_required' });
    const note = {
      id: nanoid(12),
      ts: now(),
      author: (req.mod && req.mod.id) ? req.mod.id : 'mod',
      text
    };
    addNote(siteKey, threadId, note);
    return res.json({ ok:true, note });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/admin/suspend', requireRole(['admin']), (req, res) => {
  try{
    const siteKey = String(req.body.siteKey || 'default');
    const customerId = String(req.body.customerId || '').trim();
    const suspended = !!req.body.suspended;
    const reason = String(req.body.reason || '');
    if(!customerId) return res.status(400).json({ ok:false, error:'customerId_required' });
    const c = setCustomerSuspended(siteKey, customerId, suspended, reason);
    return res.json({ ok:true, customer: { id: c.id, suspended: !!c.suspended, reason: c.suspendReason || '' } });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

// Legacy audit endpoints used by older pages
app.get('/api/audit/all', (req, res) => {
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const threads = listThreads(siteKey, 1200);
    const entries = [];
    for(const t of threads){
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      for(const m of msgs){
        entries.push({
          operatorId: 'AI',
          userId: cust.nick || cust.id,
          profileNick: prof.nick || prof.id,
          threadId: t.id,
          text: m.type==='image' ? '' : (m.text || ''),
          img: m.img || '',
          ts: m.ts,
          direction: (m.from_kind === 'user') ? 'in' : 'out'
        });
      }
    }
    return res.json({ ok:true, entries: entries.slice(-5000) });
  }catch(e){
    return res.status(500).json({ ok:false });
  }
});
app.get('/api/audit/operators', (req, res) => res.json({ ok:true, operators: ['AI'] }));

// --- Central OpenAI rules (editable) ---
app.get('/api/rules', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const r = getGlobalRules();
    return res.json({ ok:true, text: String(r.text || ''), updatedAt: Number(r.updatedAt||0), updatedBy: String(r.updatedBy||'') });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});


// --- Admin: import profiles.json for a siteKey (multipart or JSON) ---
app.post('/api/admin/importProfiles', requireRole(['admin','supervisor']), upload.single('file'), async (req, res) => {
  try{
    const siteKey = String((req.body && req.body.siteKey) || (req.query && req.query.siteKey) || 'forrorandi.hu').trim() || 'forrorandi.hu';
    let payload = null;

    if(req.file){
      const raw = fs.readFileSync(req.file.path, 'utf8');
      payload = JSON.parse(raw);
    }else if(req.body && req.body.profiles){
      payload = req.body;
    }else{
      return res.status(400).json({ ok:false, error:'no_profiles_payload' });
    }

    const profiles = Array.isArray(payload) ? payload : (Array.isArray(payload.profiles) ? payload.profiles : (Array.isArray(payload.items) ? payload.items : null));
    if(!profiles) return res.status(400).json({ ok:false, error:'profiles_array_required' });

    let count = 0;
    for(const p of profiles){
      if(!p) continue;
      const id = String(p.id || p.nick || '').trim();
      if(!id) continue;
      upsertProfile(siteKey, { ...p, id });
      count++;
    }

    return res.json({ ok:true, siteKey, imported: count });
  }catch(e){
    console.error('importProfiles error', e);
    return res.status(500).json({ ok:false, error:'server_error' });
  }finally{
    try{ if(req.file && req.file.path) fs.unlinkSync(req.file.path); }catch(_e){}
  }
});

// --- Internal chat (admin/supervisor) ---
app.get('/api/internal/messages', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const messages = listInternalMessages(2000);
    return res.json({ ok:true, messages });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/internal/messages', requireRole(['admin','supervisor']), (req, res) => {
  try{
    const text = String((req.body && req.body.text) || '').trim();
    if(!text) return res.status(400).json({ ok:false, error:'text_required' });
    const role = (req.mod && req.mod.role) ? req.mod.role : 'staff';
    const author = (req.mod && req.mod.username) ? String(req.mod.username) : ((req.mod && req.mod.id) ? String(req.mod.id) : '');
    const m = addInternalMessage(role, text, author);
    return res.json({ ok:true, message: m });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.post('/api/rules', requireRole(['admin']), (req, res) => {
  try{
    const text = String(req.body.text || '');
    const by = (req.mod && req.mod.id) ? String(req.mod.id) : 'mod';
    const r = setGlobalRules(text, by);
    return res.json({ ok:true, text: String(r.text||''), updatedAt: Number(r.updatedAt||0), updatedBy: String(r.updatedBy||'') });
  }catch(e){
    return res.status(500).json({ ok:false, error:'server_error' });
  }
});

app.get('/api/audit', (req, res) => {
  // Compatibility alias for older UIs (same as /api/audit/all)
  try{
    const siteKey = String(req.query.siteKey || 'default');
    const threads = listThreads(siteKey, 1200);
    const entries = [];
    for(const t of threads){
      const cust = getCustomer(siteKey, t.customerId) || { id: t.customerId, nick: t.customerId };
      const prof = getProfile(siteKey, t.profileId) || { id: t.profileId, nick: t.profileId };
      const msgs = getMessages(siteKey, t.id);
      for(const mm of msgs){
        entries.push({
          operatorId: 'AI',
          userId: cust.nick || cust.id,
          profileNick: prof.nick || prof.id,
          threadId: t.id,
          text: mm.type==='image' ? '' : (mm.text || ''),
          img: mm.img || '',
          ts: mm.ts,
          direction: (mm.from_kind === 'user') ? 'in' : 'out'
        });
      }
    }
    return res.json({ ok:true, entries: entries.slice(-5000) });
  }catch(e){
    return res.status(500).json({ ok:false });
  }
});


// --- 404 fallback (helps debugging wrong endpoints) ---
app.use((req, res) => {
  res.status(404).json({ ok:false, error:'not_found', method:req.method, path:req.path, build: BUILD_ID });
});

(async () => {
  await loadDb();
  // Process delayed replies in the background (debounced per conversation)
  // NOTE: If the instance restarts, pending replies are persisted in db.json and will continue.
  setInterval(() => {
    processDueReplies().catch(() => {});
  }, 2500);
  // Kick once on boot
  processDueReplies().catch(() => {});
  app.listen(PORT, () => {
    console.log(`ForroRandi AI backend listening on :${PORT}`);
  });
})();