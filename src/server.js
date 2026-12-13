'use strict';
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Table, MAX_SEATS } = require('./table');
const { createStore } = require('./store');
const { Accounts, levelFor } = require('./accounts');

const store = createStore();
const mailer = require('./mail').createMailer();
console.log(`E-maile z kodami: ${mailer.enabled ? 'włączone (' + mailer.provider + ')' : 'wyłączone (brak BREVO_API_KEY / RESEND_API_KEY + MAIL_FROM)'}`);
const accounts = new Accounts(store, mailer);
const saper = require('./saper');
console.log(`Baza danych: ${store.kind === 'supabase' ? 'Supabase' : 'plik ' + (process.env.DB_FILE || 'data/db.json')}`);
accounts.refundInPlay().then((n) => { if (n) console.log(`Zwrócono środki ${n} graczom po poprzednim wyłączeniu serwera.`); })
  .catch((e) => console.error('refundInPlay', e.message));

const PORT = Number(process.env.PORT) || 8080;
const rooms = new Map();          // code -> Table
const sockets = new Map();        // ws -> { table, playerId }

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let c;
  do { c = Array.from({ length: 5 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); }
  while (rooms.has(c));
  return c;
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function clientsOf(table) {
  const out = [];
  for (const [ws, s] of sockets) if (s.table === table) out.push([ws, s]);
  return out;
}

// batch state pushes per tick
const dirty = new Set();
function pushState(table) {
  if (dirty.has(table)) return;
  dirty.add(table);
  setImmediate(() => {
    dirty.delete(table);
    for (const [ws, s] of clientsOf(table)) send(ws, table.view(s.playerId));
  });
}
function pushEvent(table, evt) {
  for (const [ws] of clientsOf(table)) send(ws, { t: 'event', ...evt });
}

function clampInt(v, min, max, def) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

function createTable(settings, fixedCode = null) {
  const bb = clampInt(settings.bigBlind, 2, 100000, 20);
  const s = {
    bigBlind: bb,
    smallBlind: clampInt(settings.smallBlind, 1, bb, Math.floor(bb / 2)),
    startStack: clampInt(settings.startStack, bb * 10, bb * 1000, bb * 100),
    turnTime: clampInt(settings.turnTime, 8, 60, 20),
    timeBank: clampInt(settings.timeBank, 0, 120, 30),
  };
  const item = settings.tournament && String(settings.tournament.item || '').trim().slice(0, 40);
  if (settings.tournament) s.tournament = { item: item || null, handsPerLevel: clampInt(settings.tournament.handsPerLevel, 3, 20, 6) };
  else if (settings.blindsEvery) s.blindsEvery = clampInt(settings.blindsEvery, 2, 50, 10);
  if (fixedCode) { s.permanent = true; s.name = String(settings.name || fixedCode); s.size = clampInt(settings.size, 2, 8, 7); }
  const code = fixedCode || newCode();
  const t = new Table(code, s, pushState, pushEvent);
  t.onHandResult = (table, entries) => {
    accounts.recordHand(entries.filter((e) => e.id))
      .then(() => refreshSeats(table))
      // mission progress moved during the hand: the players see it at once
      .then(() => { for (const e of entries) if (e.id && online.has(e.id)) for (const ws of online.get(e.id)) sendProfile(ws).catch(() => {}); })
      .catch((e) => console.error('recordHand', e.message));
    // keep "in play" equal to the chips on the table (refunded after a crash)
    if (!table.tour) for (const p of table.players()) if (p.accountId) store.updatePlayer(p.accountId, { in_play: p.stack }).catch(() => {});
  };
  t.onCashOut = (table, p) => {
    if (p.accountId) accounts.give(p.accountId, p.stack, p.bought, true).catch((e) => console.error('cashOut', e.message));
  };
  t.onTournamentEnd = (table, places) => {
    const host = table.playerById(table.hostId);
    accounts.recordTournament(places, table.tour.item, host && host.name)
      .then(() => refreshSeats(table)).catch((e) => console.error('tournament', e.message));
  };
  rooms.set(code, t);
  return t;
}

/** Re-read level + beers owed for everybody seated (after a hand, top-up, settled debt…). */
async function refreshSeats(table) {
  const ids = table.players().map((p) => p.accountId).filter(Boolean);
  if (!ids.length) return;
  const rows = await store.players(ids);
  const beers = await store.openDebtCounts(ids);
  for (const p of table.players()) {
    const a = rows.find((x) => x.id === p.accountId);
    if (a) { p.level = levelFor(a); p.beers = beers[a.id] || 0; p.bestCat = (a.best_hand_score || 0) >> 20; p.frame = a.frame || null; }
  }
  table.changed();
}
async function refreshAccountSeats(accountId) {
  for (const t of rooms.values()) if (t.players().some((p) => p.accountId === accountId)) await refreshSeats(t);
}

function attach(ws, table, player) {
  // only one live socket per player
  for (const [other, s] of sockets) {
    if (other !== ws && s.table === table && s.playerId === player.id) {
      sockets.delete(other);
      try { other.close(4000, 'replaced'); } catch (_) { /* ignore */ }
    }
  }
  sockets.set(ws, { table, playerId: player.id, chatTimes: [] });
  table.setConnected(player, true);
  send(ws, { t: 'joined', room: table.id, seat: player.seat, token: player.token, playerId: player.id });
  // photo avatars of everybody already at the table
  for (const p of table.players()) if (p.photo) send(ws, { t: 'photo', id: p.photoId, data: p.photo });
  send(ws, table.view(player.id));
}

function handle(ws, msg) {
  const ctx = sockets.get(ws);
  const table = ctx && ctx.table;
  const me = table && table.playerById(ctx.playerId);

  switch (msg.t) {
    case 'ping': return send(ws, { t: 'pong', ts: msg.ts });
    case 'tables': return send(ws, { t: 'tables', tables: publicTables(), tours: publicTours() });

    case 'create':
    case 'quick':
    case 'join':
      if (ctx) return send(ws, { t: 'error', msg: 'Jesteś już przy stole.' });
      if (!ws.accountId) return send(ws, { t: 'error', msg: 'Zaloguj się, żeby grać ze znajomymi.' });
      return sitDown(ws, msg).catch((e) => { console.error(e); send(ws, { t: 'error', msg: 'Błąd serwera.' }); });

    case 'rejoin': {
      const t = rooms.get(String(msg.room || '').toUpperCase());
      const p = t && t.playerByToken(String(msg.token || ''));
      if (!p) return send(ws, { t: 'rejoinFailed' });
      p.leaving = false;
      return attach(ws, t, p);
    }
  }

  if (ACCOUNT_MSGS.has(msg.t)) {
    return handleAccount(ws, msg).catch((e) => { console.error(e); send(ws, { t: 'error', msg: 'Błąd serwera (konto).' }); });
  }

  if (!table || !me) return send(ws, { t: 'error', msg: 'Nie siedzisz przy stole.' });
  let err = null;
  switch (msg.t) {
    case 'start': err = table.start(me); break;
    case 'action': err = table.act(me.seat, String(msg.action), msg.amount); break;
    case 'preAction': table.setPreAction(me, msg.value); table.changed(); break;
    case 'rebuy': {
      if (table.tour) { err = 'W turnieju nie ma dokupień.'; break; }
      if (!me.accountId) { err = table.rebuy(me); break; }
      const amount = table.settings.startStack;
      accounts.take(me.accountId, amount).then((r) => {
        if (r.error) return send(ws, { t: 'error', msg: r.error });
        const e = table.rebuy(me);
        if (e) { accounts.give(me.accountId, amount, amount); send(ws, { t: 'error', msg: e }); } else me.bought += amount;
      });
      break;
    }
    case 'addBot': err = table.permanent ? 'Przy tych stołach gracze komputerowi dosiadają się sami.' : me.id === table.hostId ? table.addBot() : 'Tylko gospodarz może dodawać boty.'; break;
    case 'removeBot': err = table.permanent ? 'Przy tych stołach gracze komputerowi dosiadają się sami.' : me.id === table.hostId ? table.removeBot(Number(msg.seat)) : 'Tylko gospodarz może usuwać boty.'; break;
    case 'sitOut': table.sitOut(me, !!msg.value); break;
    case 'pause': err = table.requestPause(me); break;
    case 'pauseVote': err = table.votePause(me, !!msg.yes); break;
    case 'resume': err = table.resume(me); break;
    case 'photo': {
      const data = String(msg.data || '');
      if (!Accounts.validPhoto(data)) { err = 'Nieprawidłowe zdjęcie.'; break; }
      if (data !== me.photo) showPhoto(table, me, data);
      // older apps only send the photo at the table: keep it with the account too
      if (me.accountId) accounts.photo(me.accountId).then((old) => { if (!old) accounts.setPhoto(me.accountId, data); }).catch(() => {});
      break;
    }
    case 'leave':
      sockets.delete(ws);
      table.removePlayer(me);
      send(ws, { t: 'left' });
      break;
    case 'chat': {
      const now = Date.now();
      ctx.chatTimes = ctx.chatTimes.filter((x) => now - x < 10000);
      if (ctx.chatTimes.length >= 5) { err = 'Zwolnij trochę z czatem.'; break; }
      ctx.chatTimes.push(now);
      const text = String(msg.text || '').slice(0, 160).trim();
      const emote = msg.emote ? String(msg.emote).slice(0, 8) : null;
      if (!text && !emote) break;
      pushEvent(table, { e: 'chat', seat: me.seat, name: me.name, text, emote });
      break;
    }
    default: err = 'Nieznana komenda.';
  }
  if (err) send(ws, { t: 'error', msg: err });
}

// ------------------------------------------------------------------ accounts
const push = require('./push').createPush(store);
console.log(`Powiadomienia push: ${push.enabled ? 'włączone (Firebase)' : 'wyłączone (brak FIREBASE_SERVICE_ACCOUNT)'}`);

const ACCOUNT_MSGS = new Set(['register', 'login', 'auth', 'logout', 'verifyCode', 'resetRequest', 'resetConfirm', 'setEmail', 'passClaim', 'profile', 'setAvatar', 'topUp', 'leaderboard', 'photos',
  'debts', 'debtPaid', 'debtConfirm', 'botBuyIn', 'botCashOut', 'botHand',
  'friends', 'friendAdd', 'friendAccept', 'friendRemove', 'invite', 'pushToken', 'setPhoto', 'playerInfo', 'slotSpin', 'adminPlayers', 'missionClaim', 'setCosmetics', 'saperWin', 'saperStart', 'saperOpen', 'pinballEnd', 'buyExtra', 'dmSend', 'dmList', 'dmInbox', 'rouletteSpin']);

/** Puts a photo on a seated player and shows it to everybody at that table. */
function showPhoto(table, p, data) {
  p.photo = data;
  p.photoId = crypto.createHash('sha1').update(data).digest('hex').slice(0, 12);
  for (const [w] of clientsOf(table)) send(w, { t: 'photo', id: p.photoId, data });
  table.changed();
}

// ------------------------------------------------------------------ presence (who is online, who sits where)
const online = new Map(); // accountId → Set<ws>
function setAccount(ws, id) {
  if (ws.accountId && online.has(ws.accountId)) {
    online.get(ws.accountId).delete(ws);
    if (!online.get(ws.accountId).size) {
      online.delete(ws.accountId);
      // "był 3 godz. temu" on friends' lists
      accounts.store.updatePlayer(ws.accountId, { last_seen: new Date().toISOString() }).catch(() => {});
    }
  }
  ws.accountId = id;
  if (id) {
    const cameOnline = !online.has(id);
    if (cameOnline) online.set(id, new Set());
    online.get(id).add(ws);
    if (cameOnline) announceOnline(id).catch((e) => console.error('online', e.message));
  }
}
/**
 * "X jest online": friends with the game open get a short message in the game, the others a notification on the phone.
 * At most once per player in ONLINE_NOTE_MIN minutes – a lost connection coming back must not ring everybody again.
 */
const lastOnlineNote = new Map(); // accountId → ms
const ONLINE_NOTE_MS = clampInt(process.env.ONLINE_NOTE_MIN, 0, 1440, 30) * 60000;
async function announceOnline(id) {
  const now = Date.now();
  if (lastOnlineNote.has(id) && now - lastOnlineNote.get(id) < ONLINE_NOTE_MS) return;
  lastOnlineNote.set(id, now);
  const me = await accounts.store.player(id);
  if (!me) return;
  const links = (await accounts.store.friendLinks(id)).filter((l) => l.status === 'accepted');
  for (const l of links) {
    const friendId = l.from_id === id ? l.to_id : l.from_id;
    if (online.has(friendId)) { pushTo(friendId, { t: 'toast', msg: `${me.nick} jest online 🟢` }); pushFriends(friendId).catch(() => {}); }
    else push.send(friendId, `${me.nick} jest online 🟢`, 'Twój znajomy właśnie wszedł do Arrow Poker – dołącz do gry!', { type: 'friend' }).catch(() => {});
  }
}
function roomOf(accountId) {
  for (const t of rooms.values()) if (t.players().some((p) => p.accountId === accountId && !p.leaving)) return t;
  return null;
}
function presence(accountId) {
  const t = roomOf(accountId);
  return { online: online.has(accountId), room: t ? t.id : null, sb: t ? t.settings.smallBlind : 0, bb: t ? t.settings.bigBlind : 0 };
}
function pushTo(accountId, msg) { for (const s of online.get(accountId) || []) send(s, msg); }
accounts.onUnlock = (id) => pushTo(id, { t: 'toast', msg: 'Nowy dodatek do profilu odblokowany! Zajrzyj do Misji 🎁' });
async function pushFriends(accountId) {
  if (!online.has(accountId)) return;
  const f = await accounts.friends(accountId, presence);
  pushTo(accountId, { t: 'friends', ...f });
}

async function sendProfile(ws) {
  if (!ws.accountId) return;
  const p = await accounts.profile(ws.accountId);
  if (p) send(ws, { t: 'profile', profile: p });
}

function signedIn(ws, r) {
  setAccount(ws, r.player.id); ws.nick = r.player.nick;
  send(ws, { t: 'authOk', token: r.token });
  return sendProfile(ws);
}

async function handleAccount(ws, msg) {
  switch (msg.t) {
    case 'register':
    case 'login':
    case 'auth': {
      const r = msg.t === 'register' ? await accounts.register(msg.nick, msg.password, msg.avatar, msg.email)
        : msg.t === 'login' ? await accounts.login(msg.nick, msg.password) : await accounts.resume(msg.token);
      if (r.error) return send(ws, { t: 'authError', msg: r.error, kind: msg.t });
      if (r.pending) return send(ws, { t: 'emailCode', purpose: 'register', email: r.email }); // the code is on its way
      return signedIn(ws, r);
    }
    case 'resetRequest': {
      const r = await accounts.resetRequest(msg.email);
      return send(ws, r.error ? { t: 'authError', msg: r.error, kind: 'reset' } : { t: 'emailCode', purpose: 'reset', email: r.email });
    }
    case 'resetConfirm': {
      const r = await accounts.resetConfirm(msg.email, msg.code, msg.password);
      if (r.error) return send(ws, { t: 'authError', msg: r.error, kind: 'code' });
      return signedIn(ws, r);
    }
    case 'verifyCode': {
      if (msg.purpose === 'register') {
        const r = await accounts.verifyRegister(msg.email, msg.code);
        if (r.error) return send(ws, { t: 'authError', msg: r.error, kind: 'code' });
        return signedIn(ws, r);
      }
      if (!ws.accountId) return send(ws, { t: 'authError', msg: 'Zaloguj się.', kind: 'auth' });
      const r = await accounts.verifyEmail(ws.accountId, msg.code);
      if (r.error) return send(ws, { t: 'authError', msg: r.error, kind: 'code' });
      send(ws, { t: 'emailOk' });
      return sendProfile(ws);
    }
    case 'logout': setAccount(ws, null); return send(ws, { t: 'loggedOut' });
  }
  if (!ws.accountId) return send(ws, { t: 'authError', msg: 'Zaloguj się.', kind: 'auth' });
  const id = ws.accountId;
  switch (msg.t) {
    case 'profile': return sendProfile(ws);
    case 'setEmail': {
      const r = await accounts.setEmail(id, msg.email);
      if (r.error) return send(ws, { t: 'authError', msg: r.error, kind: 'email' });
      if (r.pending) return send(ws, { t: 'emailCode', purpose: 'attach', email: r.email });
      send(ws, { t: 'emailOk' });
      return sendProfile(ws);
    }
    case 'passClaim': {
      const r = await accounts.passClaim(id);
      if (r.error) return send(ws, { t: 'toast', msg: r.error });
      send(ws, { t: 'passClaimed', amount: r.amount, day: r.day });
      return sendProfile(ws);
    }
    case 'saperWin': {   // phones up to 1.34: the board was played on the phone – the daily reward only, no time for the ranking
      const r = await accounts.saperWin(id, msg.level);
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      send(ws, { t: 'saperWon', level: r.level, amount: r.amount });
      return sendProfile(ws);
    }
    case 'pinballEnd': {
      const r = await accounts.pinballEnd(id, msg.score);
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      send(ws, { t: 'pinballDone', ...r });
      return sendProfile(ws);
    }
    case 'saperStart': {
      const g = saper.start(id, msg.level);
      if (!g) return send(ws, { t: 'error', msg: 'Nie ma takiego poziomu.' });
      return send(ws, { t: 'saperGame', game: g.id, level: g.level });
    }
    case 'saperOpen': {
      const g = saper.current(id, String(msg.game || ''));
      if (!g) return send(ws, { t: 'saperMove', game: String(msg.game || ''), gone: true });
      const r = g.openCells(Array.isArray(msg.cells) ? msg.cells.map(Number) : []);
      const out = { t: 'saperMove', game: g.id, ...r };
      if (r.won) {
        const w = await accounts.saperWin(id, g.level, r.timeMs);
        Object.assign(out, { amount: w.amount || 0, record: !!w.record, best: w.best || 0 });
        send(ws, out);
        return sendProfile(ws);
      }
      return send(ws, out);
    }
    case 'setAvatar': await accounts.setAvatar(id, msg.avatar); return sendProfile(ws);
    case 'setPhoto': {
      const r = await accounts.setPhoto(id, String(msg.data || ''));
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      for (const t of rooms.values()) { const p = t.players().find((x) => x.accountId === id); if (p && p.photo !== msg.data) showPhoto(t, p, msg.data); }
      return;
    }
    case 'slotSpin': {
      const r = await accounts.slotSpin(id, Number(msg.bet), msg.lines === undefined ? 1 : Number(msg.lines));
      if (r.error) return send(ws, { t: 'slot', error: r.error });
      await accounts.missionEvent(id, { spin: 1, slotWin: (r.win || 0) > 0 }).catch(() => {});
      send(ws, { t: 'slot', ...r });
      return sendProfile(ws);
    }
    case 'rouletteSpin': {
      const r = await accounts.rouletteSpin(id, msg.bets);
      send(ws, { t: 'roulette', ...r });
      return r.error ? undefined : sendProfile(ws);
    }
    case 'playerInfo': {
      const info = await accounts.playerInfo(id, String(msg.id || ''));
      if (info) { const pr = presence(info.id); info.online = pr.online; }
      return send(ws, { t: 'playerInfo', info });
    }
    case 'missionClaim': {
      const r = await accounts.missionClaim(id, String(msg.id || ''));
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      send(ws, { t: 'missionClaimed', id: String(msg.id), chips: r.chips, stars: r.stars, unlocked: r.unlocked });
      return sendProfile(ws);
    }
    case 'setCosmetics': {
      const r = await accounts.setCosmetics(id, msg.frame === undefined ? undefined : (msg.frame || null), msg.bg === undefined ? undefined : (msg.bg || null));
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      await refreshAccountSeats(id);
      return sendProfile(ws);
    }
    case 'buyExtra': {
      const r = await accounts.buyExtra(id, msg.id);
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      send(ws, { t: 'extraBought', ...r });
      return sendProfile(ws);
    }
    case 'adminPlayers': {
      // the owner's list of everybody who registered (newest first) – nobody else may ask for it
      if (!Accounts.isAdmin(await accounts.store.player(id))) return send(ws, { t: 'error', msg: 'Tylko dla administratora gry.' });
      const rows = await accounts.store.allPlayers(500);
      return send(ws, { t: 'adminPlayers', players: rows.map((p) => ({
        no: p.player_no || 0, nick: p.nick, email: p.email || null, emailVerified: !!p.email_verified,
        created: p.created_at || null, lastSeen: p.last_seen || null, balance: (p.balance || 0) + (p.in_play || 0),
        hands: p.hands_played || 0, online: online.has(p.id),
      })) });
    }
    case 'topUp': {
      const r = await accounts.topUp(id);
      send(ws, { t: 'toast', msg: r.error || '+100 żetonów na koncie 💰' });
      return sendProfile(ws);
    }
    case 'leaderboard': {
      const kind = ['rating', 'winnings', 'tournaments', 'saper0', 'saper1', 'saper2', 'pinball'].includes(msg.kind) ? msg.kind : 'rating';
      const lb = await accounts.leaderboard(kind, id, msg.scope === 'friends');
      return send(ws, { t: 'leaderboard', kind, scope: msg.scope === 'friends' ? 'friends' : 'all', rows: lb.rows, mine: lb.mine });
    }
    case 'photos': {
      return send(ws, { t: 'photos', items: await accounts.photos(msg.ids) });
    }
    case 'debts': return send(ws, { t: 'debts', ...(await accounts.debts(id)) });
    case 'debtPaid':
    case 'debtConfirm': {
      const r = msg.t === 'debtPaid' ? await accounts.markPaid(id, String(msg.id)) : await accounts.confirm(id, String(msg.id));
      if (r.error) send(ws, { t: 'error', msg: r.error });
      send(ws, { t: 'debts', ...(await accounts.debts(id)) });
      for (const t of rooms.values()) await refreshSeats(t);
      return sendProfile(ws);
    }
    // games against bots run on the phone; their buy-in / cash-out go through the account balance
    case 'botBuyIn': {
      const amount = clampInt(msg.amount, 1, 10_000_000, 0);
      const r = await accounts.take(id, amount);
      send(ws, { t: 'botBuyIn', ok: !r.error, msg: r.error || null, amount, req: msg.req });
      return sendProfile(ws);
    }
    case 'botCashOut': {
      const amount = clampInt(msg.amount, 0, 100_000_000, 0);
      const bought = clampInt(msg.bought, 0, 100_000_000, 0);
      await accounts.give(id, amount, bought);
      return sendProfile(ws);
    }
    case 'friends': return send(ws, { t: 'friends', ...(await accounts.friends(id, presence)) });
    case 'friendAdd': {
      const r = await accounts.addFriend(id, msg.nick);
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      send(ws, { t: 'toast', msg: r.accepted ? `${r.other.nick} jest teraz Twoim znajomym 🤝` : `Wysłano zaproszenie do ${r.other.nick}` });
      if (!r.accepted) {
        pushTo(r.other.id, { t: 'toast', msg: `${ws.nick} chce dodać Cię do znajomych – zajrzyj do Znajomych` });
        if (!online.has(r.other.id)) push.send(r.other.id, 'Nowy znajomy?', `${ws.nick} chce dodać Cię do znajomych w Arrow Poker`, { type: 'friend' });
      }
      await pushFriends(r.other.id);
      return pushFriends(id);
    }
    case 'friendAccept': {
      const r = await accounts.acceptFriend(id, String(msg.id));
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      pushTo(r.otherId, { t: 'toast', msg: `${ws.nick} przyjął Twoje zaproszenie do znajomych 🤝` });
      if (!online.has(r.otherId)) push.send(r.otherId, 'Macie się w znajomych 🤝', `${ws.nick} przyjął Twoje zaproszenie`, { type: 'friend' });
      await pushFriends(r.otherId);
      return pushFriends(id);
    }
    // ---- messages between friends
    case 'dmInbox': return send(ws, { t: 'dmInbox', ...(await accounts.inbox(id)) });
    case 'dmList': {
      const other = String(msg.with || '');
      send(ws, { t: 'dmList', with: other, rows: await accounts.conversation(id, other) });
      return send(ws, { t: 'dmInbox', ...(await accounts.inbox(id)) });
    }
    case 'dmSend': {
      // at most one message a second and thirty a minute from one player
      const now = Date.now(); ws.dmTimes = (ws.dmTimes || []).filter((x) => now - x < 60000);
      if (ws.dmTimes.length >= 30 || (ws.dmTimes.length && now - ws.dmTimes[ws.dmTimes.length - 1] < 1000)) return send(ws, { t: 'error', msg: 'Za szybko – poczekaj chwilę z kolejną wiadomością.' });
      const to = String(msg.to || '');
      const r = await accounts.sendMessage(id, to, msg.text);
      if (r.error) return send(ws, { t: 'error', msg: r.error });
      ws.dmTimes.push(now);
      pushTo(id, { t: 'dm', with: to, msg: r.msg });                                   // all my own devices
      if (online.has(to)) pushTo(to, { t: 'dm', with: id, nick: ws.nick, msg: r.msg });
      else push.send(to, `${ws.nick} pisze do Ciebie ✉️`, r.msg.text.slice(0, 140), { type: 'dm', from: id }).catch(() => {});
      return;
    }
    case 'friendRemove': {
      const other = String(msg.id);
      await accounts.removeFriend(id, other);
      await pushFriends(other);
      return pushFriends(id);
    }
    // invite a friend to the table I'm sitting at
    case 'invite': {
      const friendId = String(msg.id);
      const t = roomOf(id);
      if (!t) return send(ws, { t: 'error', msg: 'Najpierw usiądź przy stole – zaprosisz znajomych do niego.' });
      if (!(await accounts.areFriends(id, friendId))) return send(ws, { t: 'error', msg: 'Możesz zapraszać tylko znajomych.' });
      if (t.players().some((p) => p.accountId === friendId)) return send(ws, { t: 'toast', msg: 'Ten znajomy już siedzi przy Twoim stole.' });
      if (t.tour && t.started) return send(ws, { t: 'error', msg: 'Turniej już trwa – nowi gracze nie mogą dołączyć.' });
      const free = MAX_SEATS - t.players().length;
      if (free <= 0) return send(ws, { t: 'error', msg: 'Przy stole nie ma wolnego miejsca.' });
      const inv = {
        t: 'invite', fromId: id, from: ws.nick, room: t.id,
        item: t.tour ? t.tour.item : null, started: !!(t.tour && t.started),
        sb: t.settings.smallBlind, bb: t.settings.bigBlind, players: t.players().filter((p) => !p.leaving).length,
      };
      if (online.has(friendId)) { pushTo(friendId, inv); return send(ws, { t: 'toast', msg: 'Zaproszenie wysłane ✉️' }); }
      // app closed → notification on the phone; tapping it opens the game at this table
      const sent = await push.send(friendId, `${ws.nick} zaprasza Cię do gry! 🃏`,
        t.tour ? `Turniej o: ${t.tour.item} · stół ${t.id}` : `Stół ${t.id} · graczy ${t.players().length}/${MAX_SEATS}`,
        { type: 'invite', room: t.id, from: ws.nick, fromId: id, item: inv.item || '', sb: inv.sb, bb: inv.bb, players: inv.players }, true);
      return send(ws, sent ? { t: 'toast', msg: 'Znajomy nie ma otwartej gry – wysłano powiadomienie na telefon 📲' }
        : { t: 'error', msg: 'Ten znajomy nie ma teraz otwartej gry, a powiadomienia ma wyłączone.' });
    }
    case 'pushToken': {
      const tok = String(msg.token || '');
      if (tok.length > 20 && tok.length < 4096) await store.savePushToken(id, tok);
      return;
    }
    case 'botHand': {
      await accounts.recordHand([{ id, won: !!msg.won, involved: !!msg.involved, pot: clampInt(msg.pot, 0, 1e9, 0), ratingWeight: 0.25,
        bust: !!msg.bust, best: Array.isArray(msg.best) ? msg.best.map(String) : null }]);
      return;
    }
  }
}

async function sitDown(ws, msg) {
  const account = await accounts.profile(ws.accountId);
  if (!account) return send(ws, { t: 'error', msg: 'Brak konta.' });
  let t;
  if (msg.t === 'create') {
    if ((msg.settings || {}).tournament && !account.admin) return send(ws, { t: 'error', msg: 'Turnieje organizuje tylko administrator gry.' });
    t = createTable(msg.settings || {});
  }
  else if (msg.t === 'quick') {
    t = quickTable(Number(msg.sb) || 0, account.id);
    if (!t) return send(ws, { t: 'error', msg: 'Wszystkie stoły z tymi stawkami są pełne. Wybierz inne.' });
  } else {
    t = rooms.get(String(msg.room || '').toUpperCase().trim());
    if (!t) return send(ws, { t: 'error', msg: 'Nie ma stołu o takim kodzie.' });
  }
  const cost = t.tour ? 0 : t.settings.startStack;
  if (cost) {
    const r = await accounts.take(account.id, cost);
    if (r.error) { if (msg.t === 'create') rooms.delete(t.id); return send(ws, { t: 'error', msg: r.error }); }
  }
  const r = t.addPlayer(account.nick, account.avatar, account);
  if (r.error) {
    if (cost) await accounts.give(account.id, cost, cost);
    if (msg.t === 'create') rooms.delete(t.id);
    return send(ws, { t: 'error', msg: r.error });
  }
  const photo = await accounts.photo(account.id);
  if (photo) { r.player.photo = photo; r.player.photoId = crypto.createHash('sha1').update(photo).digest('hex').slice(0, 12); }
  attach(ws, t, r.player);
  if (photo) for (const [w] of clientsOf(t)) if (w !== ws) send(w, { t: 'photo', id: r.player.photoId, data: photo });
  // "Zagraj teraz" with bots on the server: friends can see the table and sit down too
  const bots = msg.t === 'create' && !t.tour ? clampInt((msg.settings || {}).bots, 0, 6, 0) : 0;
  if (bots) {
    for (let i = 0; i < bots; i++) if (t.addBot()) break;
    t.start(r.player);
  }
  sendProfile(ws);
}

// ------------------------------------------------------------------ APK download
// The newest APK sits in Supabase Storage (public bucket "apk"): latest.json + the file split in parts (50 MB limit per file).
const APK_STORE = (process.env.SUPABASE_URL || 'https://btktjkczizzbqsexitdv.supabase.co') + '/storage/v1/object/public/apk/';
let apkInfo = null; let apkInfoAt = 0;
async function latestApk() {
  if (Date.now() - apkInfoAt < 60000) return apkInfo;
  apkInfoAt = Date.now();
  try { const r = await fetch(APK_STORE + 'latest.json?t=' + Date.now()); if (r.ok) apkInfo = await r.json(); } catch (_) { /* keep the old one */ }
  return apkInfo;
}
async function sendApk(req, res) {
  const info = await latestApk();
  if (!info) { res.writeHead(503); res.end('APK niedostępny'); return; }
  res.writeHead(200, {
    'content-type': 'application/vnd.android.package-archive', 'content-length': info.size,
    'content-disposition': 'attachment; filename=poker.apk', 'cache-control': 'no-cache',
    'access-control-allow-origin': '*',
  });
  if (req.method === 'HEAD') { res.end(); return; }
  const { Readable } = require('stream');
  try {
    for (const part of info.parts) {
      const r = await fetch(APK_STORE + part);
      if (!r.ok) throw new Error('part ' + part + ' ' + r.status);
      await new Promise((ok, fail) => { const s = Readable.fromWeb(r.body); s.on('error', fail); s.on('end', ok); s.pipe(res, { end: false }); });
    }
    res.end();
  } catch (e) { console.error('APK:', e.message); res.destroy(); }
}

const server = http.createServer((req, res) => {
  // which app version is required / newest – the app asks at start and shows "update required" when it is too old.
  // MIN_APP_VERSION (Render) blocks older apps; "latest" is the newest published APK (or LATEST_APP_VERSION if higher).
  if (req.url === '/version') {
    latestApk().then((info) => {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({
        min: Number(process.env.MIN_APP_VERSION) || 0,
        latest: Math.max(Number(process.env.LATEST_APP_VERSION) || 0, (info && info.version) || 0),
        name: (info && info.name) || null, size: (info && info.size) || null,
        url: process.env.APP_UPDATE_URL || 'https://nadzoruj.com/poker/',
      }));
    });
    return;
  }
  if (req.url === '/poker.apk' || req.url.startsWith('/poker.apk?')) { sendApk(req, res); return; }
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, players: sockets.size }));
    return;
  }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ server, maxPayload: 160 * 1024 });
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (_) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    // messages of one socket are handled strictly in order (e.g. 'auth' finishes before 'create')
    ws.chain = (ws.chain || Promise.resolve()).then(() => handle(ws, msg)).catch((e) => {
      console.error(e);
      send(ws, { t: 'error', msg: 'Błąd serwera.' });
    });
  });
  ws.on('close', () => {
    setAccount(ws, null);
    const ctx = sockets.get(ws);
    sockets.delete(ws);
    if (!ctx) return;
    const p = ctx.table.playerById(ctx.playerId);
    if (p) ctx.table.setConnected(p, false);
  });
});

function closeRoom(code, t) {
  if (!t.tour) for (const p of t.players()) if (p.accountId && t.onCashOut) t.onCashOut(t, p);
  t.destroy(); rooms.delete(code);
}

// graceful shutdown (Ctrl+C on the laptop): everybody's chips go back to their accounts
let closing = false;
async function shutdown() {
  if (closing) return; closing = true;
  console.log('Zamykanie serwera – zwracam środki ze stołów…');
  for (const [code, t] of rooms) closeRoom(code, t);
  await new Promise((r) => setTimeout(r, 800));
  if (store.flush) store.flush();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// heartbeat + cleanup of abandoned rooms
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) { /* ignore */ }
  }
  for (const [code, t] of rooms) {
    const anyone = t.players().some((p) => p.connected && !p.isBot);
    const humans = t.players().filter((p) => !p.isBot);
    if (t.permanent) {
      // permanent tables never close; somebody gone for over 3 minutes loses the seat (chips back to the account)
      for (const p of humans) if (!p.connected && p.disconnectedAt && Date.now() - p.disconnectedAt > 180000 && !p.leaving) { p.leaving = true; t.removePlayer(p); }
      continue;
    }
    if (!humans.length) { closeRoom(code, t); continue; }
    if (!anyone && Date.now() - t.lastActivity > 10 * 60 * 1000) closeRoom(code, t);
    if (anyone) t.lastActivity = Math.max(t.lastActivity, Date.now() - 1);
  }
}, 15000);

// ------------------------------------------------------------------ ten permanent public tables
// Nobody creates tables: there are ten, always open. One person plays with six computer players; each further person takes a bot's place.
const STAKES = [
  { smallBlind: 100, bigBlind: 200, startStack: 4000 },
  { smallBlind: 500, bigBlind: 1000, startStack: 20000 },
  { smallBlind: 2500, bigBlind: 5000, startStack: 100000 },
];
// how many players each table keeps: a full ring, a duel or a big table – computer players fill it and play among themselves
const SIZES = [6, 2, 8, 6, 6, 2, 8, 6, 2, 8];
const PERMANENT = [0, 0, 0, 0, 1, 1, 1, 2, 2, 2].map((k, i) => ({ code: `STOL${i + 1}`, name: `Stół ${i + 1}`, size: SIZES[i], ...STAKES[k] }));
/** "Szybka gra": the table with these blinds where most people already sit (and a place is left); an empty one when nobody plays. */
function quickTable(smallBlind, accountId) {
  const sb = STAKES.map((x) => x.smallBlind).reduce((best, x) => (Math.abs(x - smallBlind) < Math.abs(best - smallBlind) ? x : best));
  let pick = null; let most = -1;
  for (const p of PERMANENT) {
    if (p.smallBlind !== sb) continue;
    const t = rooms.get(p.code); if (!t) continue;
    const people = t.players().filter((x) => !x.isBot);
    if (people.length >= MAX_SEATS || people.some((x) => x.accountId === accountId)) continue;
    if (people.length > most) { most = people.length; pick = t; }
  }
  return pick;
}
for (const p of PERMANENT) { const t = createTable({ ...p, turnTime: 20, timeBank: 30 }, p.code); t.started = true; t.syncBots(); t.maybeStartHand(); }
function publicTables() {
  return PERMANENT.map((p) => {
    const t = rooms.get(p.code);
    const ps = t ? t.players() : [];
    return {
      code: p.code, name: p.name, sb: t ? t.settings.smallBlind : p.smallBlind, bb: t ? t.settings.bigBlind : p.bigBlind,
      buyIn: p.startStack, players: ps.length, size: p.size, humans: ps.filter((x) => !x.isBot).map((x) => x.name), started: !!(t && t.started),
    };
  });
}
/** Tournaments set up by the administrator: everybody sees them and can sit down until the first hand is dealt. */
function publicTours() {
  const out = [];
  for (const t of rooms.values()) {
    if (!t.tour) continue;
    const ps = t.players();
    if (!ps.length) continue;
    out.push({ code: t.id, item: t.tour.item || '', players: ps.length, started: !!t.started, names: ps.map((x) => x.name) });
  }
  return out;
}

server.listen(PORT, () => console.log(`Poker server on :${PORT}`));

// ------------------------------------------------------------------ keep-alive (free Render plan)
// Render's free plan puts a web service to sleep after 15 min without inbound traffic, and a free Supabase
// project pauses after a week without database activity. On Render the server pings its own public address
// every 10 minutes (Render sets RENDER_EXTERNAL_URL itself) and touches the database once a day.
const KEEPALIVE_URL = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
const KEEPALIVE_MS = Number(process.env.KEEPALIVE_MS) || 10 * 60_000;
if (KEEPALIVE_URL && process.env.KEEPALIVE !== 'off') {
  const url = KEEPALIVE_URL.replace(/\/+$/, '') + '/health';
  console.log(`Keep-alive: ${url} co ${Math.round(KEEPALIVE_MS / 60000)} min`);
  let lastDb = 0;
  const tick = async () => {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'tk-poker-keepalive' }, signal: AbortSignal.timeout(20_000) });
      if (!r.ok) console.warn('keep-alive: HTTP', r.status);
    } catch (e) { console.warn('keep-alive:', e.message); }
    if (Date.now() - lastDb > 24 * 3600_000) {
      lastDb = Date.now();
      try { await store.top('rating', 1); } catch (e) { console.warn('keep-alive db:', e.message); }
    }
  };
  setInterval(tick, KEEPALIVE_MS).unref();
  setTimeout(tick, 5_000).unref();
}
module.exports = { server, store, accounts, rooms };
