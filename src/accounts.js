'use strict';
/* Accounts, balance, rating/levels, leaderboard, beer top-ups and debts. Amounts are grosze (1 zł = 100). */
const crypto = require('crypto');

const { bestHand: evalBest } = require('./evaluator');
const DAILY_LIMIT = 10000; // 100 zł
const DAILY_BONUS = 10000;
const CARD_RE = /^[2-9TJQKA][shdc]$/;
/** Validates 5-7 cards (e.g. ["Ah","Kh",...]) and returns { packed, name, cards } of the best five. */
const missions = require('./missions');
const LEADERBOARD_MAX = 500;
/** Minesweeper: chips for the first win of the day on each level (easy, medium, hard), in 1/100 */
const SAPER_REWARDS = [1000, 2000, 4000];
/** Pinball: once a day a game of at least `threshold` points pays `reward` chips (1/100); scores above `max` are not believed */
const PINBALL = { threshold: 5000000, reward: 3000, max: 2000000000 };
function bestOf(cards) {
  if (!Array.isArray(cards) || cards.length < 5 || cards.length > 7 || !cards.every((c) => CARD_RE.test(c)) || new Set(cards).size !== cards.length) return null;
  const b = evalBest(cards);
  const packed = [0, 1, 2, 3, 4, 5].reduce((n, i) => n * 16 + (b.score[i] || 0), 0);
  return { packed, name: b.name, cards: b.cards };
}

const TOP_UP = 10000;          // 100 chips
// Free chips are a lifeline, not a tap: only for a player who cannot afford the cheapest table, and once a day.
const TOP_UP_BELOW = 4000;     // 40 chips = buy-in of the cheapest table
const TOP_UP_EVERY_MS = 24 * 3600 * 1000;
const TOP_UP_ITEM = 'piwo dla ekipy';

// ---------------------------------------------------------------- passwords (scrypt, no native deps)
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, salt, hash] = String(stored || '').split('$');
  if (!salt || !hash) return false;
  const h = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}

// ---------------------------------------------------------------- rating → level
/** Everyone starts at rating 1000. The rating orders the league; the level is a matter of experience (see xp.js). */
// 950–1049 pkt = poziom 5 (start: 1000), każde kolejne 100 pkt = poziom wyżej/niżej
const xp = require('./xp');
/** the level comes from experience (XP), not from the rating */
const levelFor = (p) => xp.levelFor(p && p.xp);
const expected = (me, opp) => 1 / (1 + Math.pow(10, (opp - me) / 400));

/** Rating change for one hand. Winning moves you up clearly, losing only nudges you down. */
function handDelta(me, oppAvg, won, weight = 1) {
  const e = expected(me, oppAvg);
  const d = won ? Math.max(1, Math.round(12 * (1 - e) * weight)) : -Math.max(weight >= 1 ? 1 : 0, Math.round(3 * e * weight));
  return d;
}
/** Tournament placement bonus (place 1 = winner, n players). */
function placeDelta(place, n) {
  if (place === 1) return 25 + 5 * (n - 2);
  if (place === 2) return 10;
  if (place === 3 && n >= 5) return 3;
  return -5;
}

/** weekly pass: chips (grosze) for seven days of logging in, day after day; a missed day starts the week again */
const PASS_REWARDS = [10000, 10000, 15000, 15000, 20000, 20000, 50000];
const CODE_TTL = 15 * 60_000;     // an e-mail code is good for 15 minutes
const CODE_RESEND = 45_000;       // and can be sent again after 45 s
const CODE_TRIES = 5;
const warsawDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const dayBefore = (day) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };

class Accounts {
  constructor(store, mailer = null) {
    this.store = store;
    this.mailer = mailer && mailer.enabled ? mailer : null;
    this.codes = new Map(); // "register:<email>" | "attach:<playerId>" | "reset:<email>" → { code, exp, tries, sentAt, data }
    this.today = warsawDay; // tests replace it
    this.locks = new Map(); // playerId -> promise chain (serialise balance updates)
  }

  /** Run fn for one player at a time (read-modify-write on the balance). */
  locked(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(id, next.catch(() => {}));
    return next;
  }

  // ------------------------------------------------------------ auth
  validNick(n) { return /^[\p{L}\p{N}_ .-]{3,14}$/u.test(n) && n.trim() === n; }

  validEmail(e) { return typeof e === 'string' && e.length <= 120 && /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/.test(e); }

  /** Sends a fresh 6-digit code to [email] and remembers it under [key]. */
  async sendCode(key, email, data, what) {
    const old = this.codes.get(key);
    if (old && Date.now() - old.sentAt < CODE_RESEND && old.exp > Date.now()) {
      // the same request again within a moment: keep the code already on its way (and the newest data)
      old.data = data; old.email = email;
      return { pending: true, email };
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const text = `Twój kod do Arrow Poker (${what}): ${code}\n\nKod jest ważny 15 minut. Jeśli to nie Ty, zignoruj tę wiadomość.`;
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222"><p>Twój kod do <b>Arrow Poker</b> (${what}):</p>`
      + `<p style="font-size:30px;font-weight:bold;letter-spacing:6px;margin:14px 0">${code}</p>`
      + '<p>Kod jest ważny 15 minut. Jeśli to nie Ty, zignoruj tę wiadomość.</p></div>';
    try { await this.mailer.send(email, `Kod Arrow Poker: ${code}`, text, html); }
    catch (e) { console.error('mail', e.message); return { error: 'Nie udało się wysłać e-maila z kodem. Spróbuj za chwilę.' }; }
    this.codes.set(key, { code, exp: Date.now() + CODE_TTL, tries: 0, sentAt: Date.now(), data, email });
    return { pending: true, email };
  }

  /** The remembered entry when [code] is right, otherwise { error }. A right code is used up. */
  takeCode(key, code) {
    const c = this.codes.get(key);
    if (!c || c.exp < Date.now()) { this.codes.delete(key); return { error: 'Kod wygasł. Wyślij nowy.' }; }
    if (c.tries >= CODE_TRIES) { this.codes.delete(key); return { error: 'Za dużo prób. Wyślij nowy kod.' }; }
    const given = String(code || '').replace(/\D/g, '');
    if (given.length !== 6 || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(c.code))) { c.tries++; return { error: 'Zły kod.' }; }
    this.codes.delete(key);
    return c;
  }

  async openSession(p) { return { token: await this.store.createSession(p.id), player: p }; }

  /**
   * New account. [email] undefined = an old app version (nick + password only).
   * With the mailer on, the account is made only after the code from the e-mail comes back (verifyRegister).
   */
  async register(nick, password, avatar, email) {
    nick = String(nick || '').trim();
    password = String(password || '');
    if (!this.validNick(nick)) return { error: 'Nick: 3–14 znaków (litery, cyfry, spacja, _ . -).' };
    if (password.length < 4) return { error: 'Hasło musi mieć co najmniej 4 znaki.' };
    if (await this.store.playerByNick(nick)) return { error: 'Ten nick jest już zajęty.' };
    const row = { nick, nick_lower: nick.toLowerCase(), pass_hash: hashPassword(password), avatar: Number(avatar) || 0 };
    if (email === undefined || email === null) return this.openSession(await this.store.createPlayer(row));
    email = String(email).trim();
    if (!this.validEmail(email)) return { error: 'Podaj poprawny adres e-mail.' };
    if (await this.store.playerByEmail(email)) return { error: 'Ten e-mail ma już konto. Zaloguj się albo użyj „Nie pamiętam hasła”.' };
    Object.assign(row, { email, email_lower: email.toLowerCase() });
    if (!this.mailer) return this.openSession(await this.store.createPlayer(row));
    return this.sendCode('register:' + row.email_lower, email, row, 'rejestracja');
  }

  async verifyRegister(email, code) {
    const key = 'register:' + String(email || '').trim().toLowerCase();
    const c = this.takeCode(key, code);
    if (c.error) return c;
    const row = c.data;
    if (await this.store.playerByNick(row.nick)) return { error: 'Ten nick jest już zajęty. Zarejestruj się jeszcze raz z innym.' };
    if (await this.store.playerByEmail(row.email)) return { error: 'Ten e-mail ma już konto.' };
    return this.openSession(await this.store.createPlayer(Object.assign({}, row, { email_verified: true })));
  }

  /** Adds or changes the e-mail of an existing account (old accounts have none). */
  async setEmail(id, email) {
    email = String(email || '').trim();
    if (!this.validEmail(email)) return { error: 'Podaj poprawny adres e-mail.' };
    const other = await this.store.playerByEmail(email);
    if (other && other.id !== id) return { error: 'Ten e-mail jest już przypisany do innego konta.' };
    if (other && other.email_verified) return { ok: true };
    if (!this.mailer) { await this.store.updatePlayer(id, { email, email_lower: email.toLowerCase(), email_verified: false }); return { ok: true }; }
    return this.sendCode('attach:' + id, email, { email }, 'potwierdzenie adresu');
  }

  async verifyEmail(id, code) {
    const c = this.takeCode('attach:' + id, code);
    if (c.error) return c;
    const other = await this.store.playerByEmail(c.data.email);
    if (other && other.id !== id) return { error: 'Ten e-mail jest już przypisany do innego konta.' };
    await this.store.updatePlayer(id, { email: c.data.email, email_lower: c.data.email.toLowerCase(), email_verified: true });
    return { ok: true };
  }

  /** Password reset: the answer is the same whether the address has an account or not. */
  async resetRequest(email) {
    email = String(email || '').trim();
    if (!this.validEmail(email)) return { error: 'Podaj poprawny adres e-mail.' };
    if (!this.mailer) return { error: 'Reset hasła e-mailem nie jest jeszcze włączony.' };
    const p = await this.store.playerByEmail(email);
    if (!p) return { pending: true, email };
    const r = await this.sendCode('reset:' + p.email_lower, p.email, { id: p.id }, 'nowe hasło');
    return r.error ? r : { pending: true, email };
  }

  async resetConfirm(email, code, password) {
    password = String(password || '');
    if (password.length < 4) return { error: 'Hasło musi mieć co najmniej 4 znaki.' };
    const c = this.takeCode('reset:' + String(email || '').trim().toLowerCase(), code);
    if (c.error) return c;
    // whoever read the code owns the mailbox, so the address counts as confirmed too
    const p = await this.store.updatePlayer(c.data.id, { pass_hash: hashPassword(password), email_verified: true });
    return p ? this.openSession(p) : { error: 'Konto nie istnieje.' };
  }

  /** Log in with the nick or with the e-mail. */
  async login(nick, password) {
    nick = String(nick || '').trim();
    const p = nick.includes('@') ? await this.store.playerByEmail(nick) : await this.store.playerByNick(nick);
    if (!p || !checkPassword(String(password || ''), p.pass_hash)) return { error: 'Zły nick/e-mail albo hasło.' };
    return this.openSession(p);
  }

  // ------------------------------------------------------------ weekly pass
  /** Where the player stands in the 7-day pass: days already taken in this run, the day that can be taken, and whether today is open. */
  passState(p) {
    const today = this.today();
    const done = p.pass_day || 0;
    const claimedToday = p.pass_date === today;
    const running = claimedToday || (p.pass_date === dayBefore(today) && done < 7);
    return {
      day: running ? done : 0,                       // tiles already collected
      next: claimedToday ? null : (running ? done + 1 : 1),
      canClaim: !claimedToday,
      rewards: PASS_REWARDS,
    };
  }

  passClaim(id) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      const st = this.passState(p);
      if (!st.canClaim) return { error: 'Dzisiejsza nagroda jest już odebrana. Wróć jutro!' };
      const amount = PASS_REWARDS[st.next - 1];
      await this.store.updatePlayer(id, { balance: p.balance + amount, pass_day: st.next, pass_date: this.today() });
      return { amount, day: st.next };
    });
  }

  pinballState(p) {
    return { best: p.pinball_best || 0, rewardDone: p.pinball_day === this.today(), threshold: PINBALL.threshold, reward: PINBALL.reward };
  }

  /** A finished game of pinball (played on the phone): the best score goes to the ranking, a good game pays once a day. */
  pinballEnd(id, score) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      const sc = Math.floor(Number(score));
      if (!Number.isFinite(sc) || sc < 0 || sc > PINBALL.max) return { error: 'Nieprawidłowy wynik.' };
      const upd = { xp: (p.xp || 0) + xp.XP.pinball(sc) };
      const record = sc > (p.pinball_best || 0);
      if (record) upd.pinball_best = sc;
      const amount = sc >= PINBALL.threshold && p.pinball_day !== this.today() ? PINBALL.reward : 0;
      if (amount) Object.assign(upd, { balance: p.balance + amount, pinball_day: this.today() });
      if (Object.keys(upd).length) await this.store.updatePlayer(id, upd);
      return { score: sc, record, best: Math.max(sc, p.pinball_best || 0), amount };
    });
  }

  /** Minesweeper: which levels already paid today. */
  saperState(p) {
    const s = p.saper && p.saper.day === this.today() ? p.saper : { day: this.today(), done: [] };
    return { done: s.done, rewards: SAPER_REWARDS, best: [p.saper_best0 || 0, p.saper_best1 || 0, p.saper_best2 || 0] };
  }

  /**
   * A won game of minesweeper: the first one of the day on each level pays a few chips.
   * timeMs (only from a game played on the server) goes to the ranking when it is the player's best on that level.
   */
  saperWin(id, level, timeMs = 0) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      const lv = Number(level);
      if (!Number.isInteger(lv) || lv < 0 || lv >= SAPER_REWARDS.length) return { error: 'Nie ma takiego poziomu.' };
      const st = this.saperState(p);
      const upd = { xp: (p.xp || 0) + xp.XP.saper[lv] };
      const col = `saper_best${lv}`;
      const record = timeMs > 0 && (!p[col] || timeMs < p[col]);
      if (record) upd[col] = Math.round(timeMs);
      const amount = st.done.includes(lv) ? 0 : SAPER_REWARDS[lv];
      if (amount) Object.assign(upd, { balance: p.balance + amount, saper: { day: this.today(), done: [...st.done, lv] } });
      if (Object.keys(upd).length) await this.store.updatePlayer(id, upd);
      return { amount, level: lv, record, best: record ? Math.round(timeMs) : (p[col] || 0) };
    });
  }

  async resume(token) {
    const id = await this.store.sessionPlayer(String(token || ''));
    if (!id) return { error: 'Sesja wygasła – zaloguj się ponownie.' };
    const p = await this.store.player(id);
    return p ? { token, player: p } : { error: 'Konto nie istnieje.' };
  }

  /** Only the owner of the game may start tournaments (ADMIN_PLAYERS = player numbers, comma separated; * = everybody, for tests). */
  static isAdmin(p) {
    const list = String(process.env.ADMIN_PLAYERS || '10001').split(',').map((x) => x.trim());
    return list.includes('*') || (!!p && p.player_no != null && list.includes(String(p.player_no)));
  }

  async profile(id) {
    const p = await this.store.player(id);
    if (!p) return null;
    const debts = await this.store.openDebtCounts([id]);
    return {
      id: p.id, nick: p.nick, avatar: p.avatar, balance: p.balance, inPlay: p.in_play, rating: p.rating, level: levelFor(p), dm: true, roulette: true,
      handsPlayed: p.hands_played, handsWon: p.hands_won, totalWon: p.total_won, biggestPot: p.biggest_pot,
      tournamentsPlayed: p.tournaments_played, tournamentsWon: p.tournaments_won, beersOwed: debts[id] || 0,
      bestCat: (p.best_hand_score || 0) >> 20, slots: Accounts.slotStats(p),
      playerNo: p.player_no || null, admin: Accounts.isAdmin(p), topUp: Accounts.topUpState(p), email: p.email || null, emailVerified: !!p.email_verified, mailOn: !!this.mailer,
      pass: this.passState(p),
      xp: p.xp || 0, xpInto: xp.state(p.xp).into, xpSpan: xp.state(p.xp).span,
      missions: this.missionState(p), stars: p.stars || 0, frame: p.frame || null, bg: p.profile_bg || null,
      extras: missions.extras(this.owned(p)),
      saper: this.saperState(p), pinball: this.pinballState(p),
    };
  }

  // ------------------------------------------------------------ daily missions & profile extras
  missionState(p) {
    const day = this.today();
    // time left to midnight in Warsaw: the moment the next day's string starts
    let ms = 0;
    for (let lo = 0, hi = 86400000; hi - lo > 1000;) { const mid = (lo + hi) >> 1; if (warsawDay(new Date(Date.now() + mid)) === day) lo = mid; else hi = mid; ms = hi; }
    return { day, resetInMs: ms, list: missions.view(missions.current(p, day)) };
  }

  /** Something happened that missions count (a hand played, a spin…): ev as in missions.gain. Returns true when progress moved. */
  missionEvent(id, ev) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return false;
      const day = this.today();
      const list = missions.apply(missions.current(p, day), ev);
      const g = missions.featGain(ev);
      const gained = xp.forEvent(ev);
      if (!list && !g && !gained) return false;
      const upd = {};
      if (gained) upd.xp = (p.xp || 0) + gained;
      if (list) Object.assign(upd, { mission_date: day, missions: list });
      if (g) upd.feats = missions.addFeats(p.feats, g);   // lifetime feats, for the statistics
      await this.store.updatePlayer(id, upd);
      return true;
    });
  }

  missionClaim(id, missionId) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      const day = this.today();
      const list = missions.current(p, day);
      const m = list.find((x) => x.id === missionId);
      if (!m) return { error: 'Nie ma takiej misji.' };
      if (m.claimed) return { error: 'Nagroda za tę misję jest już odebrana.' };
      if (m.progress < m.target) return { error: 'Ta misja nie jest jeszcze wykonana.' };
      const r = missions.REWARD[m.tier];
      const before = p.stars || 0; const after = before + r.stars;
      await this.store.updatePlayer(id, {
        balance: p.balance + r.chips, stars: after, mission_date: day, xp: (p.xp || 0) + xp.XP.mission[m.tier],
        missions: list.map((x) => (x.id === missionId ? { ...x, claimed: true } : x)),
      });
      return { chips: r.chips, stars: r.stars, unlocked: [] };
    });
  }

  /**
   * The extras a player owns. Accounts from before extras were sold (owned = null) keep what they had unlocked
   * under the old rule (gems gathered and a feat at the tables), at no cost.
   */
  owned(p) {
    if (Array.isArray(p.owned)) return p.owned;
    return missions.unlocked([...missions.FRAMES, ...missions.BACKGROUNDS], p.stars || 0, p.feats);
  }

  /** Buy a photo frame / profile background for gems (the `stars` column). */
  buyExtra(id, extraId) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      const cost = missions.price(String(extraId));
      if (cost === null) return { error: 'Nie ma takiego dodatku.' };
      const owned = this.owned(p);
      if (owned.includes(extraId)) return { error: 'Ten dodatek już masz.' };
      if ((p.stars || 0) < cost) return { error: `Za mało klejnotów: potrzeba ${cost}, masz ${p.stars || 0}.` };
      await this.store.updatePlayer(id, { stars: (p.stars || 0) - cost, owned: [...owned, extraId] });
      return { id: extraId, cost, stars: (p.stars || 0) - cost };
    });
  }

  /** Wear a photo frame / profile background (null = none). Only what the player has bought. */
  setCosmetics(id, frame, bg) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      const owned = this.owned(p);
      const upd = {};
      if (frame !== undefined) {
        if (frame !== null && !owned.includes(frame)) return { error: 'Ta ramka nie jest jeszcze kupiona.' };
        upd.frame = frame;
      }
      if (bg !== undefined) {
        if (bg !== null && !owned.includes(bg)) return { error: 'To tło nie jest jeszcze kupione.' };
        upd.profile_bg = bg;
      }
      await this.store.updatePlayer(id, upd);
      return { ok: true };
    });
  }

  /** one-armed bandit totals shown next to the poker stats (grosze) */
  static slotStats(p) {
    return { spins: p.slot_spins || 0, wins: p.slot_wins || 0, staked: p.slot_staked || 0, paid: p.slot_paid || 0, best: p.slot_best || 0 };
  }

  async setAvatar(id, avatar) { await this.store.updatePlayer(id, { avatar: Number(avatar) || 0 }); }

  // ------------------------------------------------------------ money
  /** Take money from the balance into play (table buy-in, rebuy, bot game). */
  take(id, amount) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return { error: 'Brak konta.' };
      if (p.balance < amount) return { error: `Za mało żetonów na koncie (${(p.balance / 100).toFixed(2).replace('.', ',')}). Doładuj konto.` };
      await this.store.updatePlayer(id, { balance: p.balance - amount, in_play: p.in_play + amount });
      return { ok: true };
    });
  }

  /**
   * Bring chips back from play to the balance; profit = amount - what was taken.
   * leftTable: a real table keeps in_play equal to its current stack, so leaving it clears in_play.
   */
  give(id, amount, taken, leftTable = false) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p) return;
      await this.store.updatePlayer(id, {
        balance: p.balance + amount, in_play: leftTable ? 0 : Math.max(0, p.in_play - taken),
        total_won: p.total_won + (amount - taken),
      });
    });
  }

  /** On server start: anything left "in play" after a crash goes back to the balance. */
  async refundInPlay() {
    const rows = await this.store.playersWithInPlay();
    for (const p of rows) await this.store.updatePlayer(p.id, { balance: p.balance + p.in_play, in_play: 0 });
    return rows.length;
  }

  /** May this player take the free chips now? broke = cannot afford the cheapest table (chips on a table count too). */
  static topUpState(p, now = Date.now()) {
    const broke = (p.balance || 0) + (p.in_play || 0) < TOP_UP_BELOW;
    const last = p.topup_at ? new Date(p.topup_at).getTime() : 0;
    const waitMs = Math.max(0, last + TOP_UP_EVERY_MS - now);
    return { broke, waitMs, available: broke && waitMs === 0 };
  }

  async topUp(id) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      const st = Accounts.topUpState(p);
      if (!st.broke) return { error: 'Darmowe żetony są tylko dla gracza, którego nie stać na najtańszy stół.' };
      if (st.waitMs > 0) return { error: `Darmowe żetony już dziś odebrane. Następne za ${Math.max(1, Math.ceil(st.waitMs / 3600000))} godz.` };
      // ran out of money and had to top up = a lost game in the statistics
      await this.store.updatePlayer(id, { balance: p.balance + TOP_UP, losses: (p.losses || 0) + 1, topup_at: new Date().toISOString() });
      // (until 1.24 this cost a beer for the game's creator – switched off)
      return { ok: true };
    });
  }

  // ------------------------------------------------------------ hands & rating
  /**
   * @param hands [{ id, ratingWeight, won, involved, pot }] – one entry per account dealt into the hand
   */
  async recordHand(hands) {
    const ids = hands.map((h) => h.id).filter(Boolean);
    if (!ids.length) return;
    const players = await this.store.players(ids);
    const rating = Object.fromEntries(players.map((p) => [p.id, p.rating]));
    for (const h of hands) {
      if (!h.id || rating[h.id] === undefined) continue;
      const opp = hands.filter((x) => x !== h).map((x) => (x.id && rating[x.id] !== undefined ? rating[x.id] : 1000));
      const oppAvg = opp.length ? opp.reduce((a, b) => a + b, 0) / opp.length : 1000;
      const delta = h.won || h.involved ? handDelta(rating[h.id], oppAvg, h.won, h.ratingWeight) : 0;
      await this.locked(h.id, async () => {
        const p = await this.store.player(h.id);
        const upd = {
          rating: Math.max(100, p.rating + delta), hands_played: p.hands_played + 1,
          hands_won: p.hands_won + (h.won ? 1 : 0), biggest_pot: Math.max(p.biggest_pot, h.won ? h.pot : 0),
        };
        // busted (all chips gone, has to buy in again) counts as a lost game – also against bots
        if (h.bust) upd.losses = (p.losses || 0) + 1;
        // best hand ever shown down
        const best = bestOf(h.best);
        if (best && best.packed > (p.best_hand_score || 0)) Object.assign(upd, { best_hand_score: best.packed, best_hand: best.name, best_hand_cards: best.cards.join(' ') });
        await this.store.updatePlayer(h.id, upd);
      });
      // daily missions (real tables only – hands reported by the phone from an offline game do not count)
      if (h.seat !== undefined) {
        await this.missionEvent(h.id, {
          play: 1, win: !!h.won, showdown: !!h.showdown, allIn: !!h.allIn, cat: h.best ? ((bestOf(h.best) || {}).packed || 0) >> 20 : -1,
          potBB: h.bb ? h.pot / h.bb : 0,
        }).catch(() => {});
      }
    }
  }

  /** Tournament result: places = [{id, name, place}], item = stake ("flaszka"). Every loser owes the winner one item. */
  async recordTournament(places, item, hostName) {
    const n = places.length;
    const winner = places.find((p) => p.place === 1);
    for (const pl of places) {
      if (!pl.id) continue;
      await this.locked(pl.id, async () => {
        const p = await this.store.player(pl.id);
        await this.store.updatePlayer(pl.id, {
          rating: Math.max(100, p.rating + placeDelta(pl.place, n)),
          tournaments_played: p.tournaments_played + 1, tournaments_won: p.tournaments_won + (pl.place === 1 ? 1 : 0),
          xp: (p.xp || 0) + xp.XP.tournament + (pl.place === 1 ? xp.XP.tournamentWin : 0),
        });
      });
      if (item && winner && winner.id && pl.id !== winner.id) {
        await this.store.addDebt({ debtor_id: pl.id, creditor_id: winner.id, item, reason: `Turniej (${pl.place}. miejsce) – wygrał ${winner.name}` });
      }
    }
    await this.store.addTournament({ item: item || null, host: hostName || null, winner_id: winner ? winner.id : null, places });
  }

  // ------------------------------------------------------------ leaderboard
  /**
   * Every player on the server, best first (up to LEADERBOARD_MAX; + my own row with my real place when I am further down).
   * friendsOnly: just me and my friends, placed among ourselves. Photos are sent separately on request.
   */
  async leaderboard(kind, meId, friendsOnly = false) {
    // minesweeper: the best time on a level – the shortest first, only those who have won there
    const saper = /^saper[0-2]$/.test(kind);
    const pinball = kind === 'pinball';   // the best score, only those who have played
    const order = saper ? `saper_best${kind.slice(5)}` : pinball ? 'pinball_best' : kind === 'winnings' ? 'total_won' : kind === 'tournaments' ? 'tournaments_won' : 'rating';
    let rows;
    if (friendsOnly && meId) {
      const links = (await this.store.friendLinks(meId)).filter((l) => l.status === 'accepted');
      const ids = [...new Set(links.map((l) => (l.from_id === meId ? l.to_id : l.from_id)).concat(meId))];
      rows = await this.store.players(ids);
      rows = saper ? rows.filter((r) => r[order] > 0).sort((a, b) => a[order] - b[order]) : rows.sort((a, b) => (b[order] || 0) - (a[order] || 0));
    } else rows = saper ? await this.store.topAsc(order, LEADERBOARD_MAX) : await this.store.top(order, LEADERBOARD_MAX);
    if (pinball) rows = rows.filter((r) => r.pinball_best > 0);
    const withPhoto = new Set((await this.store.photosOf(rows.map((r) => r.id).concat(meId ? [meId] : []), false).catch(() => [])).map((r) => r.player_id));
    const row = (p, place) => ({
      place, id: p.id, nick: p.nick, avatar: p.avatar, rating: p.rating, level: levelFor(p),
      totalWon: p.total_won, handsWon: p.hands_won, handsPlayed: p.hands_played,
      tournamentsWon: p.tournaments_won, beersOwed: 0, hasPhoto: withPhoto.has(p.id),
      ...(saper ? { saperMs: p[order] || 0 } : {}), ...(pinball ? { pinballScore: p.pinball_best || 0 } : {}),
    });
    const out = rows.map((p, i) => row(p, i + 1));
    let mine = null;
    if (meId && !rows.some((r) => r.id === meId)) {
      const me = await this.store.player(meId);
      if (me && saper) { if (me[order] > 0) mine = row(me, (await this.store.countBelow(order, me[order])) + 1); }
      else if (me && pinball) { if (me.pinball_best > 0) mine = row(me, (await this.store.countAbove(order, me[order])) + 1); }
      else if (me) mine = row(me, (await this.store.countAbove(order, me[order])) + 1);
    }
    return { rows: out, mine };
  }

  /** photos of several players at once (ranking): [{ id, data }] */
  async photos(ids) {
    const list = (ids || []).filter((x) => typeof x === 'string').slice(0, 60);
    return (await this.store.photosOf(list, true).catch(() => [])).map((r) => ({ id: r.player_id, data: r.data }));
  }

  // ------------------------------------------------------------ debts
  async debts(id) {
    const rows = await this.store.debtsOf(id);
    const ids = [...new Set(rows.flatMap((d) => [d.debtor_id, d.creditor_id]).filter(Boolean))];
    const names = Object.fromEntries((await this.store.players(ids)).map((p) => [p.id, p.nick]));
    const view = (d) => ({
      id: d.id, item: d.item, reason: d.reason, status: d.status, createdAt: d.created_at,
      debtor: names[d.debtor_id] || '?', creditor: d.creditor_id ? (names[d.creditor_id] || '?') : 'ekipa',
      canMarkPaid: d.debtor_id === id && d.status === 'open',
      canConfirm: d.debtor_id !== id && (d.creditor_id === id || d.creditor_id === null),
    });
    return {
      owe: rows.filter((d) => d.debtor_id === id).map(view),
      owed: rows.filter((d) => d.creditor_id === id).map(view),
      team: rows.filter((d) => d.creditor_id === null && d.debtor_id !== id).map(view),
    };
  }

  // ------------------------------------------------------------ friends
  /** presence(id) → { online, room } is supplied by the server (who is connected / seated where). */
  async friends(id, presence) {
    const links = await this.store.friendLinks(id);
    const other = (l) => (l.from_id === id ? l.to_id : l.from_id);
    const people = Object.fromEntries((await this.store.players([...new Set(links.map(other))])).map((p) => [p.id, p]));
    const withPhoto = new Set((await this.store.photosOf(Object.keys(people), false).catch(() => [])).map((r) => r.player_id));
    const view = (l) => {
      const p = people[other(l)];
      if (!p) return null;
      const pr = presence(p.id);
      return {
        linkId: l.id, id: p.id, nick: p.nick, avatar: p.avatar, level: levelFor(p), online: pr.online, room: pr.room,
        sb: pr.sb || 0, bb: pr.bb || 0, lastSeen: p.last_seen || null, hasPhoto: withPhoto.has(p.id),
      };
    };
    const byNick = (a, b) => (b.online - a.online) || a.nick.localeCompare(b.nick, 'pl');
    return {
      friends: links.filter((l) => l.status === 'accepted').map(view).filter(Boolean).sort(byNick),
      incoming: links.filter((l) => l.status === 'pending' && l.to_id === id).map(view).filter(Boolean),
      outgoing: links.filter((l) => l.status === 'pending' && l.from_id === id).map(view).filter(Boolean),
    };
  }

  /** Sends a request; if that player already asked us, it is accepted at once. */
  async addFriend(id, nick) {
    const p = await this.store.playerByNick(String(nick || '').trim());
    if (!p) return { error: 'Nie ma gracza o takim nicku.' };
    if (p.id === id) return { error: 'Nie możesz dodać samego siebie 😉' };
    const links = await this.store.friendLinks(id);
    const l = links.find((x) => x.from_id === p.id || x.to_id === p.id);
    if (l && l.status === 'accepted') return { error: `${p.nick} już jest na Twojej liście znajomych.` };
    if (l && l.from_id === id) return { error: `Zaproszenie do ${p.nick} już czeka na akceptację.` };
    if (l) { await this.store.updateFriendLink(l.id, { status: 'accepted' }); return { ok: true, accepted: true, other: p }; }
    await this.store.addFriendLink({ from_id: id, to_id: p.id, status: 'pending' });
    return { ok: true, accepted: false, other: p };
  }

  async acceptFriend(id, linkId) {
    const l = (await this.store.friendLinks(id)).find((x) => x.id === linkId);
    if (!l || l.to_id !== id) return { error: 'Nie ma takiego zaproszenia.' };
    await this.store.updateFriendLink(l.id, { status: 'accepted' });
    return { ok: true, otherId: l.from_id };
  }

  /** Removes a friend, cancels our request or declines theirs. */
  async removeFriend(id, otherId) {
    const l = (await this.store.friendLinks(id)).find((x) => x.from_id === otherId || x.to_id === otherId);
    if (l) await this.store.deleteFriendLink(l.id);
    return { ok: true };
  }

  /** One-armed bandit: the bet comes from the account, the win goes back to it. */
  async slotSpin(id, bet, lines = 1) {
    const slots = require('./slots');
    if (!slots.BETS.includes(bet)) return { error: 'Nieprawidłowa stawka.' };
    if (!Number.isInteger(lines) || lines < 1 || lines > slots.LINES.length) return { error: 'Nieprawidłowa liczba linii.' };
    const cost = bet * lines; // the stake is per line
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p || p.balance < cost) return { error: 'Za mało środków na koncie.' };
      const r = slots.spin(lines);
      const win = bet * r.mult;
      await this.store.updatePlayer(id, {
        balance: p.balance - cost + win,
        slot_spins: (p.slot_spins || 0) + 1, slot_wins: (p.slot_wins || 0) + (win > 0 ? 1 : 0),
        slot_staked: (p.slot_staked || 0) + cost, slot_paid: (p.slot_paid || 0) + win, slot_best: Math.max(p.slot_best || 0, win),
      });
      return { grid: r.grid, wins: r.wins, mult: r.mult, win, bet, lines, balance: p.balance - cost + win };
    });
  }

  /** One spin of the roulette: the stakes leave the balance, the server draws the number, the winning bets come back with their prize. */
  async rouletteSpin(id, list) {
    const roulette = require('./roulette');
    const c = roulette.clean(list);
    if (c.error) return { error: c.error };
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      if (!p || p.balance < c.total) return { error: 'Za mało środków na koncie.' };
      const n = roulette.spin();
      const win = roulette.back(c.bets, n);
      const balance = p.balance - c.total + win;
      await this.store.updatePlayer(id, { balance, xp: (p.xp || 0) + xp.XP.roulette });
      return { n, win, stake: c.total, balance };
    });
  }

  /** Profile photo (base64 JPEG) kept with the account, so every phone and every table sees it. */
  static validPhoto(data) { return typeof data === 'string' && data.length <= 70000 && data.startsWith('/9j/') && /^[A-Za-z0-9+/=]+$/.test(data); }
  async setPhoto(id, data) {
    if (!Accounts.validPhoto(data)) return { error: 'Nieprawidłowe zdjęcie.' };
    await this.store.savePhoto(id, data); return {};
  }
  async photo(id) { try { return await this.store.photo(id); } catch (_) { return null; } }

  /** What others see after tapping a player at the table. */
  async playerInfo(viewerId, id) {
    const p = await this.store.player(id);
    if (!p) return null;
    let friend = 'no';
    if (viewerId === id) friend = 'me';
    else {
      const l = (await this.store.friendLinks(viewerId)).find((x) => x.from_id === id || x.to_id === id);
      if (l) friend = l.status === 'accepted' ? 'yes' : 'pending';
    }
    return {
      id: p.id, nick: p.nick, avatar: p.avatar, level: levelFor(p), rating: p.rating,
      handsPlayed: p.hands_played, handsWon: p.hands_won, totalWon: p.total_won, biggestPot: p.biggest_pot,
      tournamentsPlayed: p.tournaments_played, tournamentsWon: p.tournaments_won, since: p.created_at || null,
      bestCat: (p.best_hand_score || 0) >> 20,
      stars: p.stars || 0, frame: p.frame || null, bg: p.profile_bg || null,
      losses: p.losses || 0, bestHand: p.best_hand || null, bestHandCards: p.best_hand_cards ? p.best_hand_cards.split(' ') : [],
      slots: Accounts.slotStats(p),
      photo: await this.photo(id), friend,
    };
  }

  // ---------------------------------------------------------------- messages between friends
  /** A message to a friend; it waits in the database if the friend is not in the game. */
  async sendMessage(from, to, text) {
    const clean = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!clean) return { error: 'Napisz coś, zanim wyślesz.' };
    if (!to || to === from) return { error: 'Nie ma takiego znajomego.' };
    if (!(await this.areFriends(from, to))) return { error: 'Pisać można tylko do znajomych.' };
    const m = await this.store.addMessage({ from_id: from, to_id: to, text: clean });
    return { msg: { id: String(m.id), from, to, text: clean, at: m.created_at } };
  }

  /** The last messages exchanged with one person, oldest first; reading them marks theirs as read. */
  async conversation(id, other) {
    const rows = await this.store.conversation(id, other, 80);
    await this.store.markRead(id, other);
    return rows.map((m) => ({ id: String(m.id), from: m.from_id, to: m.to_id, text: m.text, at: m.created_at }));
  }

  /** Everybody I have exchanged messages with: the last message of each and how many I have not read. */
  async inbox(id) {
    const rows = await this.store.recentMessages(id, 400);
    const by = new Map();
    for (const m of rows) {   // newest first
      const other = m.from_id === id ? m.to_id : m.from_id;
      let c = by.get(other);
      if (!c) { c = { id: other, text: m.text, at: m.created_at, mine: m.from_id === id, unread: 0 }; by.set(other, c); }
      if (m.to_id === id && !m.read) c.unread++;
    }
    const people = Object.fromEntries((await this.store.players([...by.keys()])).map((p) => [p.id, p]));
    const withPhoto = new Set((await this.store.photosOf(Object.keys(people), false).catch(() => [])).map((r) => r.player_id));
    const list = [...by.values()].filter((c) => people[c.id]).map((c) => Object.assign(c, { nick: people[c.id].nick, avatar: people[c.id].avatar, hasPhoto: withPhoto.has(c.id) }));
    return { rows: list, unread: list.reduce((n, c) => n + c.unread, 0) };
  }

  async areFriends(a, b) {
    return (await this.store.friendLinks(a)).some((l) => l.status === 'accepted' && (l.from_id === b || l.to_id === b));
  }

  /** Debtor says "oddane"; it is crossed out only after the creditor (or, for team debts, anyone else) confirms. */
  async markPaid(id, debtId) {
    const d = await this.store.debt(debtId);
    if (!d || d.debtor_id !== id) return { error: 'To nie Twój dług.' };
    if (d.status !== 'open') return { ok: true };
    await this.store.updateDebt(debtId, { status: 'paid', paid_at: new Date().toISOString() });
    return { ok: true };
  }

  async confirm(id, debtId) {
    const d = await this.store.debt(debtId);
    if (!d) return { error: 'Nie ma takiego długu.' };
    if (d.debtor_id === id) return { error: 'Swojego długu nie potwierdzisz sam 😉' };
    if (d.creditor_id !== null && d.creditor_id !== id) return { error: 'Potwierdza tylko ten, komu się należy.' };
    await this.store.updateDebt(debtId, { status: 'confirmed', confirmed_at: new Date().toISOString(), confirmed_by: id });
    return { ok: true };
  }
}

module.exports = { Accounts, levelFor, handDelta, placeDelta, hashPassword, checkPassword, TOP_UP };
