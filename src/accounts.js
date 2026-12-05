'use strict';
/* Accounts, balance, rating/levels, leaderboard, beer top-ups and debts. Amounts are grosze (1 zł = 100). */
const crypto = require('crypto');

const { bestHand: evalBest } = require('./evaluator');
const DAILY_LIMIT = 10000; // 100 zł
const DAILY_BONUS = 10000;
const CARD_RE = /^[2-9TJQKA][shdc]$/;
/** Validates 5-7 cards (e.g. ["Ah","Kh",...]) and returns { packed, name, cards } of the best five. */
function bestOf(cards) {
  if (!Array.isArray(cards) || cards.length < 5 || cards.length > 7 || !cards.every((c) => CARD_RE.test(c)) || new Set(cards).size !== cards.length) return null;
  const b = evalBest(cards);
  const packed = [0, 1, 2, 3, 4, 5].reduce((n, i) => n * 16 + (b.score[i] || 0), 0);
  return { packed, name: b.name, cards: b.cards };
}

const TOP_UP = 10000;          // 100 zł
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
/** Everyone starts at 1000 = level 5; +100 rating = +1 level, losing rating can drop a level. */
// 950–1049 pkt = poziom 5 (start: 1000), każde kolejne 100 pkt = poziom wyżej/niżej
const levelFor = (rating) => Math.max(1, Math.floor((rating - 950) / 100) + 5);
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

class Accounts {
  constructor(store) {
    this.store = store;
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

  async register(nick, password, avatar) {
    nick = String(nick || '').trim();
    password = String(password || '');
    if (!this.validNick(nick)) return { error: 'Nick: 3–14 znaków (litery, cyfry, spacja, _ . -).' };
    if (password.length < 4) return { error: 'Hasło musi mieć co najmniej 4 znaki.' };
    if (await this.store.playerByNick(nick)) return { error: 'Ten nick jest już zajęty.' };
    const p = await this.store.createPlayer({ nick, nick_lower: nick.toLowerCase(), pass_hash: hashPassword(password), avatar: Number(avatar) || 0 });
    const token = await this.store.createSession(p.id);
    return { token, player: p };
  }

  async login(nick, password) {
    const p = await this.store.playerByNick(String(nick || '').trim());
    if (!p || !checkPassword(String(password || ''), p.pass_hash)) return { error: 'Zły nick albo hasło.' };
    const token = await this.store.createSession(p.id);
    return { token, player: p };
  }

  async resume(token) {
    const id = await this.store.sessionPlayer(String(token || ''));
    if (!id) return { error: 'Sesja wygasła – zaloguj się ponownie.' };
    const p = await this.store.player(id);
    return p ? { token, player: p } : { error: 'Konto nie istnieje.' };
  }

  async profile(id) {
    const p = await this.store.player(id);
    if (!p) return null;
    const debts = await this.store.openDebtCounts([id]);
    return {
      id: p.id, nick: p.nick, avatar: p.avatar, balance: p.balance, inPlay: p.in_play, rating: p.rating, level: levelFor(p.rating),
      handsPlayed: p.hands_played, handsWon: p.hands_won, totalWon: p.total_won, biggestPot: p.biggest_pot,
      tournamentsPlayed: p.tournaments_played, tournamentsWon: p.tournaments_won, beersOwed: debts[id] || 0,
      bestCat: (p.best_hand_score || 0) >> 20, slots: Accounts.slotStats(p),
    };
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
      if (p.balance < amount) return { error: `Za mało środków na koncie (${(p.balance / 100).toFixed(2).replace('.', ',')} zł). Doładuj konto.` };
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

  async topUp(id) {
    return this.locked(id, async () => {
      const p = await this.store.player(id);
      // ran out of money and had to top up = a lost game in the statistics
      await this.store.updatePlayer(id, { balance: p.balance + TOP_UP, losses: (p.losses || 0) + 1 });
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
        });
      });
      if (item && winner && winner.id && pl.id !== winner.id) {
        await this.store.addDebt({ debtor_id: pl.id, creditor_id: winner.id, item, reason: `Turniej (${pl.place}. miejsce) – wygrał ${winner.name}` });
      }
    }
    await this.store.addTournament({ item: item || null, host: hostName || null, winner_id: winner ? winner.id : null, places });
  }

  // ------------------------------------------------------------ leaderboard
  /** Top 50 (+ my own row with my real place when I am further down). Photos are sent separately on request. */
  async leaderboard(kind, meId) {
    const order = kind === 'winnings' ? 'total_won' : kind === 'tournaments' ? 'tournaments_won' : 'rating';
    const rows = await this.store.top(order, 50);
    const withPhoto = new Set((await this.store.photosOf(rows.map((r) => r.id).concat(meId ? [meId] : []), false).catch(() => [])).map((r) => r.player_id));
    const row = (p, place) => ({
      place, id: p.id, nick: p.nick, avatar: p.avatar, rating: p.rating, level: levelFor(p.rating),
      totalWon: p.total_won, handsWon: p.hands_won, handsPlayed: p.hands_played,
      tournamentsWon: p.tournaments_won, beersOwed: 0, hasPhoto: withPhoto.has(p.id),
    });
    const out = rows.map((p, i) => row(p, i + 1));
    let mine = null;
    if (meId && !rows.some((r) => r.id === meId)) {
      const me = await this.store.player(meId);
      if (me) mine = row(me, (await this.store.countAbove(order, me[order])) + 1);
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
        linkId: l.id, id: p.id, nick: p.nick, avatar: p.avatar, level: levelFor(p.rating), online: pr.online, room: pr.room,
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

  /**
   * Daily help at 8:00: everybody with less than 100 zł (account + chips on tables) gets +100 zł, once per day.
   * No beer, no "lost game". Returns the ids that got it.
   */
  async dailyBonus(day) {
    const got = [];
    for (const row of await this.store.playersBelow(DAILY_LIMIT)) {
      await this.locked(row.id, async () => {
        const p = await this.store.player(row.id);
        if (!p || p.daily_bonus_day === day || p.balance + (p.in_play || 0) >= DAILY_LIMIT) return;
        await this.store.updatePlayer(p.id, { balance: p.balance + DAILY_BONUS, daily_bonus_day: day });
        got.push(p.id);
      });
    }
    return got;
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
      id: p.id, nick: p.nick, avatar: p.avatar, level: levelFor(p.rating), rating: p.rating,
      handsPlayed: p.hands_played, handsWon: p.hands_won, totalWon: p.total_won, biggestPot: p.biggest_pot,
      tournamentsPlayed: p.tournaments_played, tournamentsWon: p.tournaments_won, since: p.created_at || null,
      bestCat: (p.best_hand_score || 0) >> 20,
      losses: p.losses || 0, bestHand: p.best_hand || null, bestHandCards: p.best_hand_cards ? p.best_hand_cards.split(' ') : [],
      slots: Accounts.slotStats(p),
      photo: await this.photo(id), friend,
    };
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
