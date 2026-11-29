'use strict';
// Nooliyodu Simulator - game server for Render (or any Node host).
// Zero dependencies: serves the game from /public and relays player positions over WebSocket (/ws).
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS, 10) || 60;
const AOI = parseInt(process.env.VIEW_RANGE, 10) || 1600;          // players farther than this are not sent
const TICK_MS = 100;                                                 // 10 updates per second
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const START = Date.now();
let skip = 0;                                                        // seconds skipped by sleeping

// ---------- static files (kept in memory, pre-gzipped) ----------
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };
const files = {};
(function load(dir, prefix) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
    const full = path.join(dir, e.name), url = prefix + e.name;
    if (e.isDirectory()) return load(full, url + '/');
    const buf = fs.readFileSync(full), ext = path.extname(e.name).toLowerCase();
    files['/' + url] = { buf: buf, gz: zlib.gzipSync(buf, { level: 9 }), type: TYPES[ext] || 'application/octet-stream', tag: '"' + crypto.createHash('md5').update(buf).digest('hex') + '"', html: ext === '.html' };
  });
})(PUB, '');
if (files['/index.html']) files['/'] = files['/index.html'];

const server = http.createServer(function (req, res) {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/stats') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify({ players: players.size, max: MAX_PLAYERS, uptime: Math.round((Date.now() - START) / 1000) })); }
  const f = files[url];
  if (!f || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  const h = { 'Content-Type': f.type, ETag: f.tag, 'Cache-Control': f.html ? 'no-cache' : 'public, max-age=86400', Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' };
  if (req.headers['if-none-match'] === f.tag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) h['Content-Encoding'] = 'gzip';
  const body = gz ? f.gz : f.buf; h['Content-Length'] = body.length;
  res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
});

// ---------- game clock (shared day/night + rain) ----------
function srvTime() { return (Date.now() - START) / 1000 + skip; }
function nightF(c) {
  const t = c % 600;
  if (t < 20) return 1 - t / 20; if (t < 280) return 0; if (t < 300) return (t - 280) / 20; if (t < 580) return 1; return 1 - (t - 580) / 20;
}

// ---------- minimal WebSocket (RFC 6455) ----------
const players = new Map();
let nextId = 1, lastSleep = 0;

function frame(op, payload) {
  const len = payload.length; let h;
  if (len < 126) h = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(len, 6); }
  return Buffer.concat([h, payload]);
}
function send(p, obj) {
  if (p.dead || p.socket.destroyed) return;
  try { p.socket.write(frame(1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)))); } catch (e) { kill(p); }
}
function broadcast(obj, except) { const s = JSON.stringify(obj); players.forEach(function (p) { if (p !== except && p.joined) send(p, s); }); }
function kill(p) {
  if (p.dead) return; p.dead = true;
  try { p.socket.destroy(); } catch (e) {}
  if (players.delete(p.id) && p.joined) { broadcast({ t: 'l', id: p.id, n: countJoined() }); if (p.team >= 0 && arenaPlayers().length < 2) { tdm.b = 0; tdm.r = 0; } }
}
function countJoined() { let n = 0; players.forEach(function (p) { if (p.joined) n++; }); return n; }

function cleanName(v) {
  if (typeof v !== 'string') return '';
  v = v.normalize('NFC').replace(/[^\p{L}\p{N}\p{M} ._-]/gu, '').replace(/\s+/g, ' ').trim();
  return Array.from(v).slice(0, 16).join('');
}
// ---------- online TDM arena ----------
const HPMAX = 200, ARENA = { x: 3500, y: 3350, w: 560, h: 560 }, TDM_TARGET = 15, REVIVE_MS = 3000, PROT_MS = 1500;
const tdm = { b: 0, r: 0 };
function inArena(s) { return s.x > ARENA.x + 4 && s.x < ARENA.x + ARENA.w - 4 && s.y > ARENA.y + 4 && s.y < ARENA.y + ARENA.h - 4; }
function arenaPlayers() { const a = []; players.forEach(function (q) { if (q.joined && q.team >= 0) a.push(q); }); return a; }
function toArena(obj, except) { const s = JSON.stringify(obj); arenaPlayers().forEach(function (q) { if (q !== except) send(q, s); }); }
function setTeam(p, t) { p.team = t; p.s.team = t; p.s.ver++; send(p, { t: 'tm', team: t }); }
function arenaCheck(p) {
  const inside = inArena(p.s);
  if (inside && p.team < 0) {
    let b = 0, r = 0; arenaPlayers().forEach(function (q) { if (q.team === 0) b++; else r++; });
    p.hp = HPMAX; p.s.hp = HPMAX; p.kills = 0; p.prot = Date.now() + PROT_MS; setTeam(p, b <= r ? 0 : 1);
  } else if (!inside && p.team >= 0) {
    p.hp = HPMAX; p.s.hp = HPMAX; setTeam(p, -1);
    if (arenaPlayers().length < 2) { tdm.b = 0; tdm.r = 0; }
  }
}
function onHit(p, d) {
  const now = Date.now();
  p.hitTok = Math.min(15, p.hitTok + (now - p.hitAt) / 1000 * 12); p.hitAt = now;
  if (p.hitTok < 1) return; p.hitTok -= 1;
  const v = players.get(d.id);
  if (!v || !v.joined || v === p || p.team < 0 || v.team < 0 || v.team === p.team) return;
  if (p.hp <= 0 || v.hp <= 0 || now < v.prot || now < p.prot) return;
  if (!(num(d.d, 1, 80))) return;
  if (Math.hypot(p.s.x - v.s.x, p.s.y - v.s.y) > 520) return;
  v.hp = Math.max(0, v.hp - Math.round(d.d)); v.s.hp = v.hp; v.s.ver++;
  send(v, { t: 'hp', hp: v.hp });
  if (v.hp > 0) return;
  v.deadAt = now + REVIVE_MS;
  if (p.team === 0) tdm.b++; else tdm.r++;
  p.kills++;
  let top = null; arenaPlayers().forEach(function (q) { if (!top || q.kills > top.kills) top = q; });
  toArena({ t: 'k', k: p.id, v: v.id, sb: tdm.b, sr: tdm.r, tn: top ? top.name : '', tk: top ? top.kills : 0 });
  if (tdm.b >= TDM_TARGET || tdm.r >= TDM_TARGET) {
    const win = tdm.b >= TDM_TARGET ? 0 : 1; tdm.b = 0; tdm.r = 0;
    arenaPlayers().forEach(function (q) { q.hp = HPMAX; q.s.hp = HPMAX; q.s.ver++; q.prot = now + PROT_MS; q.kills = 0; });
    toArena({ t: 'win', team: win });
  }
}
function num(v, lo, hi) { return typeof v === 'number' && isFinite(v) && v >= lo && v <= hi; }

function onText(p, text) {
  const now = Date.now();
  p.tokens = Math.min(40, p.tokens + (now - p.tokAt) / 1000 * 30); p.tokAt = now;       // 30 messages/s, burst 40
  if (p.tokens < 1) { if (++p.strikes > 200) kill(p); return; }
  p.tokens -= 1;
  let d; try { d = JSON.parse(text); } catch (e) { return; }
  if (Array.isArray(d)) {                                   // state: [0,x,y,ang,veh,col,floor,bldg,speed]
    if (!p.joined || d[0] !== 0) return;
    if (!(num(d[1], 0, 5400) && num(d[2], 0, 5400) && num(d[3], -10, 10) && Number.isInteger(d[4]) && d[4] >= -1 && d[4] <= 9 && d[4] !== 4 && Number.isInteger(d[6]) && d[6] >= 0 && d[6] <= 1 && Number.isInteger(d[7]) && d[7] >= -1 && d[7] < 1000 && num(d[8], 0, 900))) return;
    const col = typeof d[5] === 'string' && /^#[0-9a-fA-F]{6}$/.test(d[5]) ? d[5] : '';
    const s = p.s, changed = s.x !== d[1] || s.y !== d[2] || s.a !== d[3] || s.v !== d[4] || s.c !== col || s.f !== d[6] || s.b !== d[7] || s.spd !== d[8];
    if (changed) { s.x = d[1]; s.y = d[2]; s.a = d[3]; s.v = d[4]; s.c = col; s.f = d[6]; s.b = d[7]; s.spd = d[8]; s.ver++; }
    arenaCheck(p);
    return;
  }
  if (!d || typeof d !== 'object') return;
  if (d.t === 'h' && p.joined) return onHit(p, d);
  if (d.t === 'm' && p.joined) {                            // Vim: +50 hp, at most once per 2.2 s
    if (p.team < 0 || p.hp <= 0 || p.hp >= HPMAX || now - p.medAt < 2200) return;
    p.medAt = now; p.hp = Math.min(HPMAX, p.hp + 50); p.s.hp = p.hp; p.s.ver++; return send(p, { t: 'hp', hp: p.hp });
  }
  if (d.t === 'c' && p.joined) {
    if (now - p.chatAt < 700 || typeof d.m !== 'string') return; p.chatAt = now;
    const m = Array.from(d.m.replace(/[\u0000-\u001f\u007f<>]/g, '').trim()).slice(0, 120).join('');
    if (m) broadcast({ t: 'c', id: p.id, n: p.name, m: m }); return;
  }
  if (d.t === 's' && p.joined) {
    if (p.team < 0 || p.hp <= 0 || !Array.isArray(d.e) || !num(d.e[0], 0, 5400) || !num(d.e[1], 0, 5400)) return;
    return toArena({ t: 's', x: Math.round(p.s.x), y: Math.round(p.s.y), ex: Math.round(d.e[0]), ey: Math.round(d.e[1]) }, p);
  }
  if (d.t === 'hi' && !p.joined) {
    const name = cleanName(d.n);
    if (name.length < 3) return kill(p);
    if (countJoined() >= MAX_PLAYERS) { send(p, { t: 'full' }); return kill(p); }
    p.name = name; p.lk = Number.isInteger(d.lk) ? Math.abs(d.lk) % 1000 : 0; p.joined = true;
    const roster = []; players.forEach(function (q) { if (q !== p && q.joined) roster.push([q.id, q.name, q.lk]); });
    send(p, { t: 'w', id: p.id, st: srvTime(), n: countJoined(), p: roster });
    broadcast({ t: 'j', p: [p.id, p.name, p.lk], n: countJoined() }, p);
  } else if (d.t === 'z' && p.joined) {                    // sleep: skip the night for everyone (max once per 30 s)
    const c = 60 + srvTime();
    if (nightF(c) > 0.5 && now - lastSleep > 30000) { lastSleep = now; skip += (Math.floor(c / 600) + 1) * 600 + 10 - c; broadcast({ t: 'T', st: srvTime() }); }
  }
}

function onData(p, chunk) {
  p.buf = Buffer.concat([p.buf, chunk]);
  if (p.buf.length > 16384) return kill(p);
  for (;;) {
    const b = p.buf; if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0; let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2) !== 0) return kill(p); len = b.readUInt32BE(6); off = 10; }
    if (len > 2048 || !masked) return kill(p);
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4), data = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) data[i] = b[off + 4 + i] ^ mask[i & 3];
    p.buf = b.subarray(off + 4 + len);
    if (op === 1) { if (!fin) return kill(p); onText(p, data.toString('utf8')); }
    else if (op === 8) { try { p.socket.write(frame(8, data.subarray(0, 2))); } catch (e) {} return kill(p); }
    else if (op === 9) { try { p.socket.write(frame(10, data)); } catch (e) {} }
    else if (op === 10) p.alive = true;
    else return kill(p);
    if (p.dead) return;
  }
}

server.on('upgrade', function (req, socket) {
  const url = (req.url || '').split('?')[0], key = req.headers['sec-websocket-key'], origin = req.headers.origin;
  if (url !== '/ws' || !key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  if (ALLOWED.length && origin && ALLOWED.indexOf(origin) < 0) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  if (players.size >= MAX_PLAYERS + 10) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true); socket.setTimeout(0);
  const p = { id: nextId++, socket: socket, buf: Buffer.alloc(0), alive: true, joined: false, name: '', lk: 0, tokens: 40, tokAt: Date.now(), strikes: 0, vis: new Set(), seen: new Map(), team: -1, hp: HPMAX, kills: 0, medAt: 0, chatAt: 0, prot: 0, deadAt: 0, hitTok: 15, hitAt: Date.now(), s: { x: 0, y: 0, a: 0, v: -1, c: '', f: 0, b: -1, spd: 0, team: -1, hp: HPMAX, ver: 0 }, born: Date.now(), dead: false };
  players.set(p.id, p);
  socket.on('data', function (c) { onData(p, c); });
  socket.on('close', function () { kill(p); });
  socket.on('error', function () { kill(p); });
});

// ---------- 10 Hz world broadcast: only nearby players, only what changed ----------
setInterval(function () {
  const nowT = Date.now();
  players.forEach(function (q) { if (q.joined && q.team >= 0 && q.hp <= 0 && nowT >= q.deadAt) { q.hp = HPMAX; q.s.hp = HPMAX; q.s.ver++; q.prot = nowT + PROT_MS; send(q, { t: 'hp', hp: HPMAX }); } });
  const list = []; players.forEach(function (p) { if (p.joined && p.s.ver > 0) list.push(p); });
  const n = countJoined();
  players.forEach(function (me) {
    if (!me.joined) return;
    const upd = [], gone = [];
    for (let i = 0; i < list.length; i++) {
      const o = list[i]; if (o === me) continue;
      const dx = o.s.x - me.s.x, dy = o.s.y - me.s.y, near = dx * dx + dy * dy < AOI * AOI;
      if (near) {
        if (me.seen.get(o.id) !== o.s.ver) { me.seen.set(o.id, o.s.ver); me.vis.add(o.id); const s = o.s; upd.push([o.id, s.x, s.y, s.a, s.v, s.c, s.f, s.b, s.spd, s.team, s.hp]); }
      } else if (me.vis.has(o.id)) { me.vis.delete(o.id); me.seen.delete(o.id); gone.push(o.id); }
    }
    me.vis.forEach(function (id) { if (!players.has(id)) { me.vis.delete(id); me.seen.delete(id); } });
    if (upd.length) send(me, { t: 'u', n: n, a: upd });
    if (gone.length) send(me, { t: 'x', ids: gone });
  });
}, TICK_MS);

// ---------- keep-alive ----------
setInterval(function () {
  players.forEach(function (p) {
    if (!p.alive) return kill(p);
    p.alive = false; try { p.socket.write(frame(9, Buffer.alloc(0))); } catch (e) { kill(p); }
  });
}, 25000);

server.keepAliveTimeout = 65000; server.headersTimeout = 66000;
server.listen(PORT, '0.0.0.0', function () { console.log('Nooliyodu Simulator server on port ' + PORT + ' (max ' + MAX_PLAYERS + ' players)'); });
function bye() { server.close(); players.forEach(kill); setTimeout(function () { process.exit(0); }, 200); }
process.on('SIGTERM', bye); process.on('SIGINT', bye);
