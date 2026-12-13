'use strict';
/*
 * Persistence for accounts, sessions, debts and tournaments.
 *  - Supabase (Postgres via PostgREST) when SUPABASE_URL + SUPABASE_SERVICE_KEY are set
 *  - otherwise a JSON file (server/data/db.json) – handy for the laptop + tunnel setup
 * Only the game server talks to the database (service key never leaves the server).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PLAYER_DEFAULTS = {
  balance: 20000, rating: 1000, hands_played: 0, hands_won: 0, total_won: 0, biggest_pot: 0,
  tournaments_played: 0, tournaments_won: 0, in_play: 0, avatar: 0,
  losses: 0, best_hand_score: 0, best_hand: null, best_hand_cards: null, daily_bonus_day: null,
  slot_spins: 0, slot_wins: 0, slot_staked: 0, slot_paid: 0, slot_best: 0, last_seen: null,
  email: null, email_lower: null, email_verified: false, pass_day: 0, pass_date: null, topup_at: null, mission_date: null, missions: null, stars: 0, frame: null, profile_bg: null, feats: null, saper: null, saper_best0: null, saper_best1: null, saper_best2: null, pinball_best: 0, pinball_day: null, xp: 0, owned: [],
};
/** the first player number ("ID gracza"); every new account gets the next one */
const FIRST_PLAYER_NO = 10001;

// ------------------------------------------------------------------ JSON file store
function fileStore(file) {
  let db = { players: [], sessions: [], debts: [], tournaments: [], friends: [], push_tokens: [], photos: [], messages: [] };
  try { db = Object.assign(db, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (_) { /* fresh */ }
  let timer = null;
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, file);
    }, 50);
  };
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : null);
  return {
    kind: 'file',
    async playerByNick(nick) { return clone(db.players.find((p) => p.nick_lower === nick.toLowerCase())); },
    async playerByEmail(email) { const e = String(email).toLowerCase(); return clone(db.players.find((p) => p.email_lower === e)); },
    async player(id) { return clone(db.players.find((p) => p.id === id)); },
    async players(ids) { return clone(db.players.filter((p) => ids.includes(p.id))); },
    async createPlayer(row) {
      const no = db.players.reduce((m, x) => Math.max(m, x.player_no || 0), FIRST_PLAYER_NO - 1) + 1;
      const p = Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString(), player_no: no }, PLAYER_DEFAULTS, row);
      db.players.push(p); save(); return clone(p);
    },
    async updatePlayer(id, patch) {
      const p = db.players.find((x) => x.id === id); if (!p) return null;
      Object.assign(p, patch); save(); return clone(p);
    },
    async allPlayers(limit) { return clone([...db.players].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, limit)); },
    async playersWithInPlay() { return clone(db.players.filter((p) => p.in_play > 0)); },
    async playersBelow(balance) { return clone(db.players.filter((p) => p.balance < balance)); },
    async top(order, limit) { return clone([...db.players].sort((a, b) => b[order] - a[order]).slice(0, limit)); },
    async countAbove(order, value) { return db.players.filter((p) => p[order] > value).length; },
    async topAsc(order, limit) { return clone(db.players.filter((p) => p[order] > 0).sort((a, b) => a[order] - b[order]).slice(0, limit)); },
    async countBelow(order, value) { return db.players.filter((p) => p[order] > 0 && p[order] < value).length; },
    async photosOf(ids, withData) { return db.photos.filter((r) => ids.includes(r.player_id)).map((r) => (withData ? { player_id: r.player_id, data: r.data } : { player_id: r.player_id })); },
    async createSession(playerId) {
      const token = crypto.randomBytes(24).toString('hex');
      db.sessions.push({ token, player_id: playerId, created_at: new Date().toISOString() }); save(); return token;
    },
    async sessionPlayer(token) { const s = db.sessions.find((x) => x.token === token); return s ? s.player_id : null; },
    async addDebt(row) {
      const d = Object.assign({ id: crypto.randomUUID(), status: 'open', created_at: new Date().toISOString() }, row);
      db.debts.push(d); save(); return clone(d);
    },
    async debt(id) { return clone(db.debts.find((d) => d.id === id)); },
    async updateDebt(id, patch) { const d = db.debts.find((x) => x.id === id); if (!d) return null; Object.assign(d, patch); save(); return clone(d); },
    async debtsOf(playerId) {
      return clone(db.debts.filter((d) => d.status !== 'confirmed' && (d.debtor_id === playerId || d.creditor_id === playerId || d.creditor_id === null)));
    },
    async openDebtCounts(ids) {
      const out = {}; for (const id of ids) out[id] = db.debts.filter((d) => d.debtor_id === id && d.status !== 'confirmed').length;
      return out;
    },
    async addTournament(row) { const t = Object.assign({ id: crypto.randomUUID(), created_at: new Date().toISOString() }, row); db.tournaments.push(t); save(); return clone(t); },
    async friendLinks(playerId) { return clone(db.friends.filter((f) => f.from_id === playerId || f.to_id === playerId)); },
    async addFriendLink(row) {
      const f = Object.assign({ id: crypto.randomUUID(), status: 'pending', created_at: new Date().toISOString() }, row);
      db.friends.push(f); save(); return clone(f);
    },
    async updateFriendLink(id, patch) { const f = db.friends.find((x) => x.id === id); if (!f) return null; Object.assign(f, patch); save(); return clone(f); },
    async deleteFriendLink(id) { db.friends = db.friends.filter((f) => f.id !== id); save(); },
    async savePushToken(playerId, token) {
      db.push_tokens = db.push_tokens.filter((t) => t.token !== token);
      db.push_tokens.push({ token, player_id: playerId, updated_at: new Date().toISOString() }); save();
    },
    async pushTokens(playerId) { return db.push_tokens.filter((t) => t.player_id === playerId).map((t) => t.token); },
    async deletePushToken(token) { db.push_tokens = db.push_tokens.filter((t) => t.token !== token); save(); },
    async savePhoto(playerId, data) {
      db.photos = db.photos.filter((x) => x.player_id !== playerId);
      db.photos.push({ player_id: playerId, data, updated_at: new Date().toISOString() }); save();
    },
    async photo(playerId) { const x = db.photos.find((r) => r.player_id === playerId); return x ? x.data : null; },
    // messages between friends (kept until read and long after: the other side may be offline)
    async addMessage(row) {
      const m = Object.assign({ id: String((db.messages.reduce((x, y) => Math.max(x, Number(y.id) || 0), 0)) + 1), read: false, created_at: new Date().toISOString() }, row);
      db.messages.push(m); save(); return clone(m);
    },
    async conversation(a, b, limit) {
      return clone(db.messages.filter((m) => (m.from_id === a && m.to_id === b) || (m.from_id === b && m.to_id === a)).slice(-limit));
    },
    async recentMessages(id, limit) { return clone(db.messages.filter((m) => m.from_id === id || m.to_id === id).slice(-limit).reverse()); },
    async markRead(to, from) { let n = 0; for (const m of db.messages) if (m.to_id === to && m.from_id === from && !m.read) { m.read = true; n++; } if (n) save(); return n; },
    async unreadCount(id) { return db.messages.filter((m) => m.to_id === id && !m.read).length; },
    flush() { clearTimeout(timer); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(db)); },
  };
}

// ------------------------------------------------------------------ Supabase (PostgREST)
function supabaseStore(url, key, fetchImpl = fetch) {
  const base = url.replace(/\/$/, '') + '/rest/v1/';
  // legacy service_role key is a JWT and goes in both headers; a new secret key (sb_secret_…) only in apikey
  const headers = { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  async function req(method, table, query = '', body) {
    const res = await fetchImpl(base + table + (query ? '?' + query : ''), { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) throw new Error(`Supabase ${method} ${table}: ${res.status} ${await res.text()}`);
    const txt = await res.text();
    return txt ? JSON.parse(txt) : [];
  }
  const one = (rows) => (rows && rows.length ? rows[0] : null);
  const enc = encodeURIComponent;
  return {
    kind: 'supabase',
    async playerByNick(nick) { return one(await req('GET', 'players', `nick_lower=eq.${enc(nick.toLowerCase())}&limit=1`)); },
    async playerByEmail(email) { return one(await req('GET', 'players', `email_lower=eq.${enc(String(email).toLowerCase())}&limit=1`)); },
    async player(id) { return one(await req('GET', 'players', `id=eq.${enc(id)}&limit=1`)); },
    async players(ids) { return ids.length ? req('GET', 'players', `id=in.(${ids.map(enc).join(',')})`) : []; },
    async createPlayer(row) { return one(await req('POST', 'players', '', Object.assign({}, PLAYER_DEFAULTS, row))); },
    async updatePlayer(id, patch) { return one(await req('PATCH', 'players', `id=eq.${enc(id)}`, patch)); },
    async allPlayers(limit) { return req('GET', 'players', `select=id,player_no,nick,email,email_verified,created_at,last_seen,balance,in_play,hands_played&order=created_at.desc&limit=${Number(limit)}`); },
    async playersWithInPlay() { return req('GET', 'players', 'in_play=gt.0'); },
    async playersBelow(balance) { return req('GET', 'players', `balance=lt.${Number(balance)}`); },
    async top(order, limit) { return req('GET', 'players', `order=${order}.desc&limit=${limit}`); },
    async countAbove(order, value) { return (await req('GET', 'players', `select=id&${order}=gt.${Number(value)}`)).length; },
    async topAsc(order, limit) { return req('GET', 'players', `${order}=gt.0&order=${order}.asc&limit=${limit}`); },
    async countBelow(order, value) { return (await req('GET', 'players', `select=id&${order}=gt.0&${order}=lt.${Number(value)}`)).length; },
    async photosOf(ids, withData) {
      if (!ids.length) return [];
      return req('GET', 'photos', `select=player_id${withData ? ',data' : ''}&player_id=in.(${ids.map(enc).join(',')})`);
    },
    async createSession(playerId) {
      const token = crypto.randomBytes(24).toString('hex');
      await req('POST', 'sessions', '', { token, player_id: playerId }); return token;
    },
    async sessionPlayer(token) { const s = one(await req('GET', 'sessions', `token=eq.${enc(token)}&limit=1`)); return s ? s.player_id : null; },
    async addDebt(row) { return one(await req('POST', 'debts', '', Object.assign({ status: 'open' }, row))); },
    async debt(id) { return one(await req('GET', 'debts', `id=eq.${enc(id)}&limit=1`)); },
    async updateDebt(id, patch) { return one(await req('PATCH', 'debts', `id=eq.${enc(id)}`, patch)); },
    async debtsOf(playerId) {
      const id = enc(playerId);
      return req('GET', 'debts', `status=neq.confirmed&or=(debtor_id.eq.${id},creditor_id.eq.${id},creditor_id.is.null)&order=created_at.desc&limit=200`);
    },
    async openDebtCounts(ids) {
      const out = {}; for (const i of ids) out[i] = 0;
      if (!ids.length) return out;
      const rows = await req('GET', 'debts', `select=debtor_id&status=neq.confirmed&debtor_id=in.(${ids.map(enc).join(',')})`);
      for (const r of rows) out[r.debtor_id] = (out[r.debtor_id] || 0) + 1;
      return out;
    },
    async addTournament(row) { return one(await req('POST', 'tournaments', '', row)); },
    async friendLinks(playerId) { const id = enc(playerId); return req('GET', 'friends', `or=(from_id.eq.${id},to_id.eq.${id})&limit=500`); },
    async addFriendLink(row) { return one(await req('POST', 'friends', '', Object.assign({ status: 'pending' }, row))); },
    async updateFriendLink(id, patch) { return one(await req('PATCH', 'friends', `id=eq.${enc(id)}`, patch)); },
    async deleteFriendLink(id) { await req('DELETE', 'friends', `id=eq.${enc(id)}`); },
    async savePushToken(playerId, token) {
      await req('DELETE', 'push_tokens', `token=eq.${enc(token)}`);
      await req('POST', 'push_tokens', '', { token, player_id: playerId });
    },
    async pushTokens(playerId) { return (await req('GET', 'push_tokens', `select=token&player_id=eq.${enc(playerId)}`)).map((r) => r.token); },
    async deletePushToken(token) { await req('DELETE', 'push_tokens', `token=eq.${enc(token)}`); },
    async savePhoto(playerId, data) {
      await req('DELETE', 'photos', `player_id=eq.${enc(playerId)}`);
      await req('POST', 'photos', '', { player_id: playerId, data });
    },
    async photo(playerId) { const r = one(await req('GET', 'photos', `select=data&player_id=eq.${enc(playerId)}&limit=1`)); return r ? r.data : null; },
    async addMessage(row) { const m = one(await req('POST', 'messages', '', row)); if (m) m.id = String(m.id); return m; },
    async conversation(a, b, limit) {
      const x = enc(a), y = enc(b);
      const rows = await req('GET', 'messages', `or=(and(from_id.eq.${x},to_id.eq.${y}),and(from_id.eq.${y},to_id.eq.${x}))&order=id.desc&limit=${Number(limit)}`);
      return rows.reverse().map((m) => Object.assign(m, { id: String(m.id) }));
    },
    async recentMessages(id, limit) {
      const x = enc(id);
      return (await req('GET', 'messages', `or=(from_id.eq.${x},to_id.eq.${x})&order=id.desc&limit=${Number(limit)}`)).map((m) => Object.assign(m, { id: String(m.id) }));
    },
    async markRead(to, from) { return (await req('PATCH', 'messages', `to_id=eq.${enc(to)}&from_id=eq.${enc(from)}&read=eq.false`, { read: true })).length; },
    async unreadCount(id) { return (await req('GET', 'messages', `select=id&to_id=eq.${enc(id)}&read=eq.false&limit=500`)).length; },
    flush() {},
  };
}

function createStore() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (url && key) return supabaseStore(url, key);
  return fileStore(process.env.DB_FILE || path.join(__dirname, '..', 'data', 'db.json'));
}

module.exports = { createStore, fileStore, supabaseStore, PLAYER_DEFAULTS };
