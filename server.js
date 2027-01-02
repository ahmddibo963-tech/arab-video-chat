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
  coins40:  { coins: 40,  price: 6,  link: 'https://buy.stripe.com/28EcMYey22K54PS0e4eEo03' },
  coins65:  { coins: 65,  price: 10, link: 'https://buy.stripe.com/cNi9AMahM0BX2HK6CseEo04' },
  coins100: { coins: 100, price: 15, link: 'https://buy.stripe.com/28E14g0Hcacxeqsf8YeEo00' },
  coins500: { coins: 500, price: 59, link: 'https://buy.stripe.com/5kQbIU9dI84paac8KAeEo01' },
  vip_monthly: { vipDays: 30, price: 49, link: 'https://buy.stripe.com/8x24gs0Hc1G18249OEeEo02' },
};
const FREE_COUNTRIES = ['سوريا','مصر','العراق','فلسطين','اليمن','ليبيا','السودان','موريتانيا','أخرى','كل الدول'];
const FILTER_COST = 6;
// Custom coin purchase: user types how many coins they want (e.g. 5) and the
// price is calculated for them. Rate matches the packs (40 coins = 6 kr =>
// 0.15 kr/coin = 15 öre). Stripe's minimum SEK charge is 3.00 kr, so any
// amount below 20 coins still costs 3 kr (20 coins = exactly 3 kr).
const CUSTOM_COIN_ORE = 15;
const CUSTOM_MIN_ORE = 300;
const CUSTOM_MAX_COINS = 10000;
function customCoinsValid(coins) {
  return Number.isInteger(coins) && coins >= 1 && coins <= CUSTOM_MAX_COINS;
}
function customPriceOre(coins) {
  return Math.max(CUSTOM_MIN_ORE, coins * CUSTOM_COIN_ORE);
}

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

const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.xml':'application/xml', '.txt':'text/plain', '.webmanifest':'application/manifest+json; charset=utf-8', '.ico':'image/x-icon', '.svg':'image/svg+xml', '.zip':'application/zip' };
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
  if (url.pathname === '/api/checkout/custom' && req.method === 'POST') {
    // Dynamic-price Stripe Checkout for a user-chosen coin amount. The price
    // is computed here on the server (never trusted from the client) and the
    // coin amount is stored in session metadata for the claim check below.
    const { id, coins } = await readBody(req);
    const n = Number(coins);
    if (!id || !customCoinsValid(n)) return sendJson(res, 400, { error: 'invalid_coins', max: CUSTOM_MAX_COINS });
    if (!STRIPE_SECRET_KEY) return sendJson(res, 503, { error: 'stripe_not_configured' });
    const priceOre = customPriceOre(n);
    const origin = `https://${req.headers.host}`;
    try {
      const body = new URLSearchParams({
        mode: 'payment',
        success_url: `${origin}/?paid=custom&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/?cancelled=1`,
        client_reference_id: `${id}_custom_${n}`,
        'metadata[kind]': 'custom_coins',
        'metadata[client_id]': String(id),
        'metadata[coins]': String(n),
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': 'sek',
        'line_items[0][price_data][unit_amount]': String(priceOre),
        'line_items[0][price_data][product_data][name]': `${n} عملة - Arab Video Chat`,
      });
      const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
                   'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const data = await r.json();
      if (!r.ok || !data.url) return sendJson(res, 502, { error: 'stripe_checkout_failed' });
      return sendJson(res, 200, { url: data.url, coins: n, priceOre });
    } catch (e) {
      return sendJson(res, 502, { error: 'stripe_checkout_failed' });
    }
  }
  if (url.pathname === '/api/claim' && req.method === 'POST') {
    const { id, pack, sessionId } = await readBody(req);
    const isCustom = pack === 'custom' || !!sessionId;
    if (!isCustom && !PACKS[pack]) return sendJson(res, 400, { error: 'unknown_pack' });
    if (!STRIPE_SECRET_KEY) return sendJson(res, 503, { error: 'stripe_not_configured' });
    try {
      let session = null;
      if (sessionId) {
        const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
          headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
        });
        if (r.ok) session = await r.json();
      } else {
        // Find a paid checkout session for this client+pack not yet claimed.
        const ref = `${id}_${pack}`;
        const r = await fetch('https://api.stripe.com/v1/checkout/sessions?limit=100', {
          headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
        });
        const data = await r.json();
        session = (data.data || []).find((s) => !claimedSessions.has(s.id) &&
          s.payment_status === 'paid' && (isCustom
            ? s.metadata && s.metadata.kind === 'custom_coins' && s.metadata.client_id === String(id)
            : s.client_reference_id === ref));
      }
      if (!session || session.payment_status !== 'paid' || claimedSessions.has(session.id)) {
        return sendJson(res, 404, { error: 'no_paid_session_yet' });
      }
      const w = wallet(id);
      if (isCustom) {
        // Verify the paid session really is this client's custom purchase and
        // the amount paid matches the server-side price for those coins.
        const coins = Number(session.metadata && session.metadata.coins);
        if (!session.metadata || session.metadata.kind !== 'custom_coins' ||
            session.metadata.client_id !== String(id) || !customCoinsValid(coins) ||
            session.currency !== 'sek' || session.amount_total !== customPriceOre(coins)) {
          return sendJson(res, 400, { error: 'session_mismatch' });
        }
        claimedSessions.add(session.id);
        w.coins += coins;
      } else {
        if (session.client_reference_id !== `${id}_${pack}`) {
          return sendJson(res, 400, { error: 'session_mismatch' });
        }
        claimedSessions.add(session.id);
        if (PACKS[pack].coins) w.coins += PACKS[pack].coins;
        if (PACKS[pack].vipDays) w.vipUntil = Math.max(Date.now(), w.vipUntil) + PACKS[pack].vipDays * 864e5;
      }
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
  const headers = { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
    'Permissions-Policy': 'camera=*, microphone=*' };
  if (file === '/sw.js' || file === '/manifest.webmanifest' || file === '/index.html') headers['Cache-Control'] = 'no-cache';
  if (file === '/arab-video-chat-windows.zip') headers['Content-Disposition'] = 'attachment; filename="arab-video-chat-windows.zip"';
  res.writeHead(200, headers);
  fs.createReadStream(fp).pipe(res);
});

// ---- WebSocket matching + signaling ----
const wss = new WebSocketServer({ server });
const clients = new Map(); // ws -> {id, name, gender, country, prefs, partner, blocked:Set}
let queue = [];

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcastOnline() { for (const ws of clients.keys()) send(ws, { t: 'online', n: clients.size }); }
function compatible(a, b) {
  const pa = a.prefs, pb = b.prefs;
  if (pa.wantGender !== 'all' && pa.wantGender !== b.gender) return false;
  if (pb.wantGender !== 'all' && pb.wantGender !== a.gender) return false;
  if (pa.wantCountry !== 'كل الدول' && pa.wantCountry !== b.country) return false;
  if (pb.wantCountry !== 'كل الدول' && pb.wantCountry !== a.country) return false;
  if (a.blocked.has(b.id) || b.blocked.has(a.id)) return false;
  return true;
}
function canAfford(c) {
  const cost = filterCost(c.prefs, wallet(c.id));
  return { cost, ok: wallet(c.id).coins >= cost };
}
function tryMatch(ws) {
  const me = clients.get(ws);
  if (!me) return;
  // Server-side enforcement, re-checked at match time (not just on join):
  // a paid filter with insufficient coins never enters the queue or a call.
  const mine = canAfford(me);
  if (!mine.ok) {
    queue = queue.filter((q) => q !== ws);
    return send(ws, { t: 'need_coins', cost: mine.cost, ...walletView(me.id) });
  }
  queue = queue.filter((q) => q !== ws && clients.has(q) && !clients.get(q).partner);
  const idx = queue.findIndex((q) => compatible(me, clients.get(q)));
  if (idx === -1) { queue.push(ws); send(ws, { t: 'waiting' }); return; }
  const other = queue.splice(idx, 1)[0];
  const them = clients.get(other);
  const theirs = canAfford(them);
  if (!theirs.ok) {
    // Queued partner can no longer afford their paid filter: block them and
    // keep searching for this user instead of matching/charging either side.
    send(other, { t: 'need_coins', cost: theirs.cost, ...walletView(them.id) });
    return tryMatch(ws);
  }
  // charge filter costs (both sides verified affordable above)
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
      leavePartner(ws);
      const cost = filterCost(me.prefs, wallet(me.id));
      if (wallet(me.id).coins < cost) {
        return send(ws, { t: 'need_coins', cost, ...walletView(me.id) });
      }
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
