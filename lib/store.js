const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// Simple process-wide event bus for near real-time UIs (Aenix audit, internal chat, etc.)
// NOTE: This is in-memory. It works for a single Render instance.
// If you ever scale to multiple instances, consider Redis/pubsub.
const events = new EventEmitter();

const DEFAULT_DB_PATH = (fs.existsSync('/var/data') ? path.join('/var/data','db.json') : path.join(__dirname, '..', 'data', 'db.json'));
const DB_PATH = process.env.DB_PATH || DEFAULT_DB_PATH;

const ADMIN_NICK = (process.env.ADMIN_NICK || 'Admin').toLowerCase();
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'admin@forrorandi.hu').toLowerCase();
const ADMIN_START_CREDITS = Number(process.env.ADMIN_START_CREDITS || 2000);


function ensureDirForFile(filePath){
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function now(){ return Date.now(); }

function normalizeSiteKey(siteKey){
  const k = String(siteKey||'').trim();
  if(!k) return 'default';
  if(k === 'undefined' || k === 'null') return 'default';
  return k;
}

let db = null;
let saveTimer = null;

function emptyDb(){
  return {
    _meta: { createdAt: now(), updatedAt: now(), rules: { text: '', updatedAt: 0, updatedBy: '' } },
    sites: {}
  };
}

// -------- Global training (központi tanítás) --------
function getGlobalTraining(){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.training = d._meta.training || { text: '', updatedAt: 0, updatedBy: '' };
  return d._meta.training;
}

function setGlobalTraining(text, updatedBy){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.training = d._meta.training || { text: '', updatedAt: 0, updatedBy: '' };
  d._meta.training.text = String(text || '');
  d._meta.training.updatedAt = now();
  d._meta.training.updatedBy = String(updatedBy || '');
  scheduleSave();
  return d._meta.training;
}

// -------- Sites listing / manual add --------
function listSites(){
  const d = getDb();
  d.sites = d.sites || {};
  return Object.keys(d.sites)
    .filter(k=>{ const s = String(k||'').trim(); return !!s && s !== 'undefined' && s !== 'null'; })
    .sort((a,b)=>a.localeCompare(b));
}

function addSite(siteKey){
  const k = normalizeSiteKey(siteKey);
  if(!k || k === 'default') throw new Error('siteKey_required');
  ensureSite(k);
  scheduleSave();
  return k;
}

async function loadDb(){
  ensureDirForFile(DB_PATH);
  try{
    const raw = await fsp.readFile(DB_PATH, 'utf8');
    db = JSON.parse(raw);
    if(!db || typeof db !== 'object') db = emptyDb();
    if(!db.sites) db.sites = {};
  } catch(e){
    db = emptyDb();
    await saveDb();
  }
  return db;
}

function getDb(){
  if(!db) throw new Error('db_not_loaded');
  return db;
}

function ensureSite(siteKey){
  const d = getDb();
  const k = normalizeSiteKey(siteKey);
  d.sites[k] = d.sites[k] || {
    customers: {},
    profiles: {},
    conversations: {},
    messages: {},
    notes: {},
    pendingReplies: {},
    stripe: { payments: [] },
    authUsers: {}
  };
  // Back-compat if older db.json doesn't have this field
  d.sites[k].pendingReplies = d.sites[k].pendingReplies || {};
  d.sites[k].authUsers = d.sites[k].authUsers || {};
  return d.sites[k];
}

// -------- Pending AI reply scheduling (delayed replies) --------
function schedulePendingReply(siteKey, conversationId, runAtMs, meta={}){
  const site = ensureSite(siteKey);
  const id = String(conversationId||'').trim();
  if(!id) throw new Error('conversationId_required');
  const runAt = Number(runAtMs || 0);
  if(!Number.isFinite(runAt) || runAt <= 0) throw new Error('runAt_required');
  site.pendingReplies = site.pendingReplies || {};
  site.pendingReplies[id] = {
    conversationId: id,
    runAt,
    updatedAt: now(),
    ...meta
  };
  scheduleSave();
  return site.pendingReplies[id];
}

function popDuePendingReplies(nowMs, limit=25){
  const d = getDb();
  const due = [];
  const t = Number(nowMs || now());
  for(const [siteKey, site] of Object.entries(d.sites || {})){
    const pr = (site && site.pendingReplies) ? site.pendingReplies : null;
    if(!pr) continue;
    for(const [cid, item] of Object.entries(pr)){
      const runAt = Number(item && item.runAt || 0);
      if(runAt && runAt <= t){
        due.push({ siteKey, conversationId: String(cid), runAt });
      }
    }
  }
  due.sort((a,b)=> (a.runAt||0) - (b.runAt||0));
  const out = due.slice(0, Math.max(1, Math.min(limit, 200)));
  // Remove from queue
  for(const it of out){
    try{
      const site = ensureSite(it.siteKey);
      if(site.pendingReplies) delete site.pendingReplies[it.conversationId];
    }catch(_e){}
  }
  if(out.length) scheduleSave();
  return out;
}

async function saveDb(){
  if(!db) return;
  db._meta.updatedAt = now();
  ensureDirForFile(DB_PATH);
  const tmp = DB_PATH + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(db, null, 2), 'utf8');
  await fsp.rename(tmp, DB_PATH);
}

function scheduleSave(){
  if(saveTimer) return;
  saveTimer = setTimeout(async ()=>{
    saveTimer = null;
    try{ await saveDb(); }catch(e){ console.error('DB save error', e); }
  }, 250);
}

function upsertCustomer(siteKey, customer){
  const site = ensureSite(siteKey);
  const id = String(customer && customer.id || '').trim();
  if(!id) throw new Error('customer_id_required');

  const prev = site.customers[id] || { id, createdAt: now(), credits: 0, suspended: false, minorStrike: 0 };
  const next = {
    ...prev,
    id,
    nick: String(customer.nick || prev.nick || ''),
    email: String(customer.email || prev.email || ''),
    avatar: String(customer.avatar || prev.avatar || ''),
    county: String(customer.county || prev.county || ''),
    city: String(customer.city || prev.city || ''),
    about: String(customer.about || prev.about || ''),
    dob: String(customer.dob || prev.dob || ''),
    gender: String(customer.gender || prev.gender || ''),
    age: (customer.age == null ? prev.age : Number(customer.age)),
    // Promo / ajándék kreditek (külön kezelve, hogy 3 üzenet után lenullázható legyen)
    promoCredits: (customer.promoCredits == null ? (prev.promoCredits || 0) : Number(customer.promoCredits)),
    promoMsgsLeft: (customer.promoMsgsLeft == null ? (prev.promoMsgsLeft || 0) : Number(customer.promoMsgsLeft)),
    promoGrantedAt: (customer.promoGrantedAt == null ? (prev.promoGrantedAt || 0) : Number(customer.promoGrantedAt)),
    updatedAt: now()
  };

  // Auto-seed credits for the admin customer account (to avoid 0-credit lockout)
  try{
    const nickLc = String(next.nick||'').toLowerCase();
    const emailLc = String(next.email||'').toLowerCase();
    const isAdminCustomer = (nickLc && nickLc === ADMIN_NICK) || (emailLc && emailLc === ADMIN_EMAIL);
    if(isAdminCustomer && Number.isFinite(ADMIN_START_CREDITS) && ADMIN_START_CREDITS > 0){
      const prevCredits = Number(next.credits||0);
      if(prevCredits < ADMIN_START_CREDITS) next.credits = ADMIN_START_CREDITS;
    }
  }catch(_e){}


  // Flag minors by declared age
  if(Number.isFinite(next.age) && next.age < 18){
    next.isMinor = true;
  } else if(Number.isFinite(next.age) && next.age >= 18){
    next.isMinor = false;
  }

  site.customers[id] = next;
  scheduleSave();
  return next;
}

function setCustomerPromo(siteKey, customerId, patch){
  const site = ensureSite(siteKey);
  const id = String(customerId||'').trim();
  if(!id) throw new Error('customer_id_required');
  const c = site.customers[id];
  if(!c) throw new Error('not_found');

  if(patch && Object.prototype.hasOwnProperty.call(patch, 'promoCredits')) c.promoCredits = Number(patch.promoCredits||0);
  if(patch && Object.prototype.hasOwnProperty.call(patch, 'promoMsgsLeft')) c.promoMsgsLeft = Number(patch.promoMsgsLeft||0);
  if(patch && Object.prototype.hasOwnProperty.call(patch, 'promoGrantedAt')) c.promoGrantedAt = Number(patch.promoGrantedAt||0);
  c.updatedAt = now();
  scheduleSave();
  return c;
}


function _hashPass(salt, password){
  return crypto.createHash('sha256').update(String(salt||'') + String(password||'')).digest('hex');
}

function registerAuthUser(siteKey, email, password, nickname){
  const site = ensureSite(siteKey);
  const e = String(email||'').trim().toLowerCase();
  const p = String(password||'').trim();
  if(!e || !p) throw new Error('email_password_required');
  if(site.authUsers[e]) throw new Error('email_exists');

  const salt = crypto.randomBytes(8).toString('hex');
  const passHash = _hashPass(salt, p);

  // Stable customerId derived from email (so duplicates across restarts won't create new ids)
  const customerId = 'u_' + crypto.createHash('sha1').update(e).digest('hex').slice(0, 16);

  const isNewCustomer = !site.customers[customerId];

  site.authUsers[e] = { email: e, salt, passHash, customerId, createdAt: now() };
  scheduleSave();

  // Ensure customer exists (also auto-seeds admin credits if email matches ADMIN_EMAIL)
  const c = upsertCustomer(siteKey, { id: customerId, email: e, nick: String(nickname||'') || e.split('@')[0] });

  // Ajándék kreditek: 30 kredit, 3 üzenet erejéig (10 kredit/üzenet)
  // Akkor is megadjuk, ha a customer rekord már létezett korábban (pl. vendég módból),
  // de még nem kapta meg (promoGrantedAt == 0).
  const existing = getCustomer(siteKey, customerId);
  const alreadyGranted = existing && Number(existing.promoGrantedAt || 0) > 0;
  if(!alreadyGranted){
    try{
      setCustomerPromo(siteKey, customerId, { promoCredits: 30, promoMsgsLeft: 3, promoGrantedAt: now() });
    }catch(_e){}
  }

  return getCustomer(siteKey, customerId) || c;
}

function loginAuthUser(siteKey, email, password){
  const site = ensureSite(siteKey);
  const e = String(email||'').trim().toLowerCase();
  const p = String(password||'').trim();
  if(!e || !p) throw new Error('email_password_required');

  // Convenience: auto-create admin account on first login attempt if it doesn't exist yet.
  if(!site.authUsers[e] && e === ADMIN_EMAIL){
    const c = registerAuthUser(siteKey, e, p, 'Admin');
    return c;
  }

  const rec = site.authUsers[e];
  if(!rec) throw new Error('not_found');
  const passHash = _hashPass(rec.salt, p);
  if(passHash !== rec.passHash) throw new Error('invalid_credentials');

  const c = getCustomer(siteKey, rec.customerId);
  if(!c) return upsertCustomer(siteKey, { id: rec.customerId, email: e, nick: e.split('@')[0] });
  return c;
}


function getCustomer(siteKey, customerId){
  const site = ensureSite(siteKey);
  const id = String(customerId || '').trim();
  return site.customers[id] || null;
}

function upsertProfile(siteKey, profile){
  const site = ensureSite(siteKey);
  const id = String(profile && profile.id || '').trim();
  if(!id) throw new Error('profile_id_required');
  const prev = site.profiles[id] || { id, createdAt: now() };
  const next = {
    ...prev,
    id,
    nick: String(profile.nick || prev.nick || ''),
    age: profile.age ?? prev.age ?? '',
    county: String(profile.county || prev.county || ''),
    city: String(profile.city || prev.city || ''),
    about: String(profile.about || prev.about || ''),
    photos: Array.isArray(profile.photos) ? profile.photos : (prev.photos || []),
    hair: String(profile.hair || prev.hair || ''),
    eyes: String(profile.eyes || prev.eyes || ''),
    body: String(profile.body || prev.body || ''),
    // Optional per-profile system prompt used by the AI (editable from Aenix audit/training).
    systemPrompt: String(profile.systemPrompt || prev.systemPrompt || ''),
    updatedAt: now()
  };
  site.profiles[id] = next;
  scheduleSave();
  return next;
}

function listProfiles(siteKey, limit=5000){
  const site = ensureSite(siteKey);
  const arr = Object.values(site.profiles || {});
  arr.sort((a,b)=> (b.updatedAt||0) - (a.updatedAt||0));
  return arr.slice(0, Math.max(1, Math.min(limit, 5000)));
}

function getProfile(siteKey, profileId){
  const site = ensureSite(siteKey);
  return site.profiles[String(profileId||'').trim()] || null;
}

function makeConversationId(siteKey, customerId, profileId){
  return `${String(siteKey||'default')}__${String(customerId)}__${String(profileId)}`;
}

function ensureConversation(siteKey, customerId, profileId){
  const site = ensureSite(siteKey);
  const id = makeConversationId(siteKey, customerId, profileId);
  const prev = site.conversations[id] || {
    id,
    siteKey: String(siteKey||'default'),
    customerId: String(customerId),
    profileId: String(profileId),
    createdAt: now(),
    updatedAt: now(),
    messageIds: [],
    clientMsgMap: {},
    memory: { facts: [], summary: '', updatedAt: 0 }
  };
  prev.updatedAt = now();
  site.conversations[id] = prev;
  scheduleSave();
  return prev;
}

function getConversationById(siteKey, conversationId){
  const site = ensureSite(siteKey);
  return site.conversations[String(conversationId||'').trim()] || null;
}

function listThreads(siteKey, limit=2000){
  const site = ensureSite(siteKey);
  const convs = Object.values(site.conversations || {});
  convs.sort((a,b)=> (b.updatedAt||0) - (a.updatedAt||0));
  return convs.slice(0, limit);
}

function addMessage(siteKey, conversationId, msg){
  const site = ensureSite(siteKey);
  const conv = site.conversations[conversationId];
  if(!conv) throw new Error('conversation_not_found');
  const id = String(msg.id || '').trim();
  if(!id) throw new Error('message_id_required');
  site.messages[id] = { ...msg };
  conv.messageIds.push(id);
  conv.updatedAt = now();
  scheduleSave();

  // Emit real-time event for UIs (audit/operator/internal dashboards)
  try{
    events.emit('message', {
      type: 'message',
      siteKey: normalizeSiteKey(siteKey),
      conversationId: String(conversationId||''),
      customerId: conv.customerId,
      profileId: conv.profileId,
      updatedAt: conv.updatedAt,
      message: site.messages[id]
    });
  }catch(_e){}
  return site.messages[id];
}

function getMessages(siteKey, conversationId){
  const site = ensureSite(siteKey);
  const conv = site.conversations[conversationId];
  if(!conv) return [];
  return (conv.messageIds || []).map(id => site.messages[id]).filter(Boolean).sort((a,b)=> (a.ts||0)-(b.ts||0));
}

function noteList(siteKey, threadId){
  const site = ensureSite(siteKey);
  const tid = String(threadId||'').trim();
  return Array.isArray(site.notes[tid]) ? site.notes[tid] : [];
}

function addNote(siteKey, threadId, note){
  const site = ensureSite(siteKey);
  const tid = String(threadId||'').trim();
  site.notes[tid] = Array.isArray(site.notes[tid]) ? site.notes[tid] : [];
  site.notes[tid].push(note);
  scheduleSave();
  return note;
}

function setConversationMemory(siteKey, conversationId, memory){
  const site = ensureSite(siteKey);
  const conv = site.conversations[conversationId];
  if(!conv) throw new Error('conversation_not_found');
  conv.memory = { ...conv.memory, ...memory, updatedAt: now() };
  scheduleSave();
  return conv.memory;
}

function adjustCredits(siteKey, customerId, delta){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.credits = Math.max(0, Number(c.credits||0) + Number(delta||0));
  c.updatedAt = now();
  scheduleSave();
  try{
    events.emit('credits', { type:'credits', siteKey: normalizeSiteKey(siteKey), customerId: String(customerId||''), credits: c.credits, delta: Number(delta||0), updatedAt: c.updatedAt });
  }catch(_e){}
  return c.credits;
}

function setCustomerSuspended(siteKey, customerId, suspended, reason=''){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.suspended = !!suspended;
  c.suspendReason = String(reason||'');
  c.updatedAt = now();
  scheduleSave();
  return c;
}

function incMinorStrike(siteKey, customerId){
  const c = getCustomer(siteKey, customerId);
  if(!c) throw new Error('customer_not_found');
  c.minorStrike = Number(c.minorStrike||0) + 1;
  c.updatedAt = now();
  scheduleSave();
  return c.minorStrike;
}


function getGlobalRules(){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.rules = d._meta.rules || { text: '', updatedAt: 0, updatedBy: '' };
  return d._meta.rules;
}

function setGlobalRules(text, updatedBy){
  const d = getDb();
  d._meta = d._meta || { createdAt: now(), updatedAt: now() };
  d._meta.rules = d._meta.rules || { text: '', updatedAt: 0, updatedBy: '' };
  d._meta.rules.text = String(text || '');
  d._meta.rules.updatedAt = now();
  d._meta.rules.updatedBy = String(updatedBy || '');
  scheduleSave();
  return d._meta.rules;
}



function listInternalMessages(limit=5000){
  const d = getDb();
  d._meta = d._meta || {};
  d._meta.internalChat = d._meta.internalChat || { messages: [] };
  const msgs = Array.isArray(d._meta.internalChat.messages) ? d._meta.internalChat.messages : [];
  return msgs.slice(-Math.max(1, Math.min(limit, 5000)));
}

function addInternalMessage(byRole, text, author=''){
  const d = getDb();
  d._meta = d._meta || {};
  d._meta.internalChat = d._meta.internalChat || { messages: [] };
  d._meta.internalChat.messages = Array.isArray(d._meta.internalChat.messages) ? d._meta.internalChat.messages : [];
  const m = {
    id: String(Date.now()) + '_' + Math.random().toString(16).slice(2),
    ts: now(),
    byRole: String(byRole||'staff'),
    author: String(author||''),
    text: String(text||'')
  };
  d._meta.internalChat.messages.push(m);
  scheduleSave();
  try{
    events.emit('internal', { type:'internal', message: m });
  }catch(_e){}
  return m;
}

module.exports = {
  events,
  listSites,
  addSite,
  getGlobalTraining,
  setGlobalTraining,
  listInternalMessages,
  addInternalMessage,
  getGlobalRules,
  setGlobalRules,
  DB_PATH,
  loadDb,
  getDb,
  ensureSite,
  schedulePendingReply,
  popDuePendingReplies,
  upsertCustomer,
  setCustomerPromo,
  getCustomer,
  upsertProfile,
  getProfile,
  listProfiles,
  makeConversationId,
  ensureConversation,
  getConversationById,
  listThreads,
  addMessage,
  getMessages,
  noteList,
  addNote,
  setConversationMemory,
  adjustCredits,
  setCustomerSuspended,
  incMinorStrike,
  registerAuthUser,
  loginAuthUser
};
