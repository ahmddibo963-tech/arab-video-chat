// Arab Video Chat - standalone server (no Muse iframe => camera/mic permissions work)
// Env: PORT, OWNER_KEY (owner PIN), STRIPE_SECRET_KEY (optional, enables verified coin claims)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const OWNER_KEY = process.env.OWNER_KEY || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';

const PACKS = {
  custom:   { custom: true, link: '' },
  coins6:   { coins: 6,   price: 1,  link: '' },
  coins10:  { coins: 10,  price: 2,  link: '' },
  coins40:  { coins: 40,  price: 6,  link: 'https://buy.stripe.com/28EcMYey22K54PS0e4eEo03' },
  coins65:  { coins: 65,  price: 10, link: 'https://buy.stripe.com/cNi9AMahM0BX2HK6CseEo04' },
  coins100: { coins: 100, price: 15, link: 'https://buy.stripe.com/28E14g0Hcacxeqsf8YeEo00' },
  coins500: { coins: 500, price: 59, link: 'https://buy.stripe.com/5kQbIU9dI84paac8KAeEo01' },
  vip_monthly: { vipDays: 30, price: 49, link: 'https://buy.stripe.com/8x24gs0Hc1G18249OEeEo02' },
};
const FREE_COUNTRIES = ['سوريا','مصر','العراق','فلسطين','اليمن','ليبيا','السودان','موريتانيا','أخرى','كل الدول'];
const FILTER_COST = 6;

// wallets: clientId -> {coins, vipUntil, owner}
const wallets = new Map();
const claimedSessions = new Set();
const reports = [];
function wallet(id) {
  if (!wallets.has(id)) wallets.set(id, { coins: 0, vipUntil: 0, owner: false });
  return wallets.get(id);
}
function walletView(id) {
  const w = wallet(id);
  return { coins: w.coins, vip: w.vipUntil > Date.now(), vipUntil: w.vipUntil, owner: w.owner };
}
function filterCost(prefs, w) {
  if (w.owner || w.vipUntil > Date.now()) return 0;
  let c = 0;
  if (prefs.wantGender && prefs.wantGender !== 'all') c += FILTER_COST;
  if (prefs.wantCountry && !FREE_COUNTRIES.includes(prefs.wantCountry)) c += FILTER_COST;
  return c;
}

const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.xml':'application/xml', '.txt':'text/plain' };
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/wallet') {
    const id = url.searchParams.get('id') || '';
    return sendJson(res, 200, walletView(id));
  }
  if (url.pathname === '/api/owner' && req.method === 'POST') {
    const { id, key } = await readBody(req);
    if (!OWNER_KEY) return sendJson(res, 503, { error: 'owner_key_not_configured' });
    const ok = typeof key === 'string' && key.length === OWNER_KEY.length &&
      crypto.timingSafeEqual(Buffer.from(key), Buffer.from(OWNER_KEY));
    if (!ok) return sendJson(res, 403, { error: 'wrong_key' });
    wallet(id).owner = true;
    return sendJson(res, 200, walletView(id));
  }
  if (url.pathname === '/api/owner/logout' && req.method === 'POST') {
    const { id } = await readBody(req);
    wallet(id).owner = false;
    return sendJson(res, 200, walletView(id));
  }
  if (url.pathname === '/api/claim' && req.method === 'POST') {
    const { id, pack } = await readBody(req);
    const customMatch = /^custom_(\d+)$/.exec(pack || '');
    const customCoins = customMatch ? parseInt(customMatch[1], 10) : 0;
    if (!PACKS[pack] && !(customCoins >= 6 && customCoins <= 6000)) return sendJson(res, 400, { error: 'unknown_pack' });
    if (!STRIPE_SECRET_KEY) return sendJson(res, 503, { error: 'stripe_not_configured' });
    try {
      // Find a paid checkout session for this client+pack not yet claimed.
      const ref = `${id}_${pack}`;
      const r = await fetch('https://api.stripe.com/v1/checkout/sessions?limit=100', {
        headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
      });
      const data = await r.json();
      const session = (data.data || []).find((s) =>
        s.client_reference_id === ref && s.payment_status === 'paid' && !claimedSessions.has(s.id));
      if (!session) return sendJson(res, 404, { error: 'no_paid_session_yet' });
      if (customCoins) {
        const neededOre = Math.ceil(customCoins / 6) * 100; // 6 coins = 1 kr
        if ((session.amount_total || 0) < neededOre) return sendJson(res, 402, { error: 'amount_too_low' });
      }
      claimedSessions.add(session.id);
      const w = wallet(id);
      if (customCoins) w.coins += customCoins;
      else if (PACKS[pack].coins) w.coins += PACKS[pack].coins;
      if (PACKS[pack] && PACKS[pack].vipDays) w.vipUntil = Math.max(Date.now(), w.vipUntil) + PACKS[pack].vipDays * 864e5;
      return sendJson(res, 200, walletView(id));
    } catch (e) {
      return sendJson(res, 502, { error: 'stripe_check_failed' });
    }
  }
  if (url.pathname === '/api/packs') return sendJson(res, 200, PACKS);
  if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, online: clients.size });

  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const fp = path.join(__dirname, 'public', path.normalize(file));
  if (!fp.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404); return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
    'Permissions-Policy': 'camera=*, microphone=*' });
  fs.createReadStream(fp).pipe(res);
});

// ---- WebSocket matching + signaling ----
const wss = new WebSocketServer({ server });
const clients = new Map(); // ws -> {id, name, gender, country, prefs, partner, blocked:Set}
let queue = [];

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcastOnline() { for (const ws of clients.keys()) send(ws, { t: 'online', n: clients.size }); }
function canAfford(c) {
  const cost = filterCost(c.prefs, wallet(c.id));
  return { cost, ok: wallet(c.id).coins >= cost };
}
function compatible(a, b) {
  if (a.id && a.id === b.id) return false;
  const pa = a.prefs, pb = b.prefs;
  if (pa.wantGender !== 'all' && pa.wantGender !== b.gender) return false;
  if (pb.wantGender !== 'all' && pb.wantGender !== a.gender) return false;
  if (pa.wantCountry !== 'كل الدول' && pa.wantCountry !== b.country) return false;
  if (pb.wantCountry !== 'كل الدول' && pb.wantCountry !== a.country) return false;
  if (a.blocked.has(b.id) || b.blocked.has(a.id)) return false;
  return true;
}
function tryMatch(ws) {
  const me = clients.get(ws);
  if (!me || me.partner) return;
  // Re-check the balance at match time, not only at join time: a queued
  // user's balance may have been spent by another tab/connection meanwhile,
  // and a paid filter must never connect (or go negative) without coins.
  const mine = canAfford(me);
  if (!mine.ok) {
    queue = queue.filter((q) => q !== ws);
    send(ws, { t: 'need_coins', cost: mine.cost, ...walletView(me.id) });
    return;
  }
  queue = queue.filter((q) => q !== ws && clients.has(q) && !clients.get(q).partner);
  let other = null;
  while (true) {
    const idx = queue.findIndex((q) => compatible(me, clients.get(q)));
    if (idx === -1) break;
    const candidate = queue.splice(idx, 1)[0];
    const theirs = canAfford(clients.get(candidate));
    if (!theirs.ok) {
      send(candidate, { t: 'need_coins', cost: theirs.cost, ...walletView(clients.get(candidate).id) });
      continue;
    }
    other = candidate;
    break;
  }
  if (!other) { queue.push(ws); send(ws, { t: 'waiting' }); return; }
  const them = clients.get(other);
  // charge filter costs (both balances were just verified above)
  for (const [sock, c] of [[ws, me], [other, them]]) {
    const cost = filterCost(c.prefs, wallet(c.id));
    if (cost > 0) wallet(c.id).coins -= cost;
    send(sock, { t: 'wallet', ...walletView(c.id) });
  }
  me.partner = other; them.partner = ws;
  send(ws, { t: 'matched', initiator: true, partner: { name: them.name, gender: them.gender, country: them.country } });
  send(other, { t: 'matched', initiator: false, partner: { name: me.name, gender: me.gender, country: me.country } });
}
function leavePartner(ws, notify = true) {
  const me = clients.get(ws);
  queue = queue.filter((q) => q !== ws);
  if (me && me.partner) {
    const p = clients.get(me.partner);
    if (p) { p.partner = null; if (notify) send(me.partner, { t: 'partner_left' }); }
    me.partner = null;
  }
}

wss.on('connection', (ws) => {
  clients.set(ws, { id: '', name: 'زائر', gender: 'male', country: 'أخرى',
    prefs: { wantGender: 'all', wantCountry: 'كل الدول' }, partner: null, blocked: new Set() });
  broadcastOnline();
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const me = clients.get(ws);
    if (m.t === 'join') {
      me.id = String(m.id || '').slice(0, 64);
      me.name = String(m.name || 'زائر').slice(0, 30);
      me.gender = m.gender === 'female' ? 'female' : 'male';
      me.country = String(m.country || 'أخرى').slice(0, 40);
      me.prefs = { wantGender: ['all','male','female'].includes(m.wantGender) ? m.wantGender : 'all',
                   wantCountry: String(m.wantCountry || 'كل الدول').slice(0, 40) };
      me.blocked = new Set(Array.isArray(m.blocked) ? m.blocked.slice(0, 200) : []);
      const cost = filterCost(me.prefs, wallet(me.id));
      if (wallet(me.id).coins < cost) {
        // Remove any stale queue entry/partner first: updating prefs to a
        // paid filter must not leave this socket matchable from the queue.
        leavePartner(ws);
        return send(ws, { t: 'need_coins', cost, ...walletView(me.id) });
      }
      leavePartner(ws);
      tryMatch(ws);
    } else if (m.t === 'signal' && me.partner) {
      send(me.partner, { t: 'signal', data: m.data });
    } else if (m.t === 'chat' && me.partner) {
      send(me.partner, { t: 'chat', text: String(m.text || '').slice(0, 500) });
    } else if (m.t === 'next') {
      leavePartner(ws);
      const cost = filterCost(me.prefs, wallet(me.id));
      if (wallet(me.id).coins < cost) return send(ws, { t: 'need_coins', cost, ...walletView(me.id) });
      tryMatch(ws);
    } else if (m.t === 'stop') {
      leavePartner(ws);
    } else if (m.t === 'block' && me.partner) {
      const p = clients.get(me.partner);
      if (p) me.blocked.add(p.id);
      send(ws, { t: 'blocked', id: p ? p.id : null });
      leavePartner(ws);
    } else if (m.t === 'report' && me.partner) {
      const p = clients.get(me.partner);
      reports.push({ at: new Date().toISOString(), reporter: me.id, reported: p ? p.id : null });
      console.log('REPORT', reports[reports.length - 1]);
      send(ws, { t: 'reported' });
    }
  });
  ws.on('close', () => { leavePartner(ws); clients.delete(ws); broadcastOnline(); });
});

server.listen(PORT, () => console.log(`Arab Video Chat listening on ${PORT}`));
