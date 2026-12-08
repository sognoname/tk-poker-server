'use strict';
const crypto = require('crypto');
const { newDeck, shuffle } = require('./cards');
const { bestHand, compare } = require('./evaluator');
const bot = require('./bot');

const MAX_SEATS = 9; // the tenth place (top of the table) belongs to the croupier
/** bots never take the last seats – there's always room for friends to join */
const FREE_FOR_FRIENDS = 2;
/** computer players that keep one person company at a public table */
const BOT_COMPANY = 6;
const TOUR_LEVELS = [[10, 20], [15, 30], [25, 50], [50, 100], [75, 150], [100, 200], [150, 300], [200, 400], [300, 600],
  [400, 800], [600, 1200], [1000, 2000], [1500, 3000], [2500, 5000], [5000, 10000]];
const TOUR_STACK = 1500;
// 950–1049 pkt = poziom 5 (start: 1000), każde kolejne 100 pkt = poziom wyżej/niżej
const levelFor = (rating) => Math.max(1, Math.floor((rating - 950) / 100) + 5);
// cash games with rising stakes: blinds = base × this, one step every N hands
const BLIND_STEPS = [1, 2, 3, 4, 6, 8, 10, 15, 20, 30, 40, 60, 80, 100];
const PAUSE_VOTE_MS = 30_000;          // time to agree on a break
const PAUSE_MAX_MS = 15 * 60_000;       // a break ends by itself after 15 minutes
const DELAY = {
  afterAction: 350,      // short pause so animations can play
  street: 900,           // between streets
  runout: 1600,          // between streets when everyone is all-in
  showdownToNext: 6500,  // after showdown before next hand
  foldWinToNext: 3500,   // after everybody folded
  preAction: 450,
};

class Table {
  /**
   * @param {string} id room code
   * @param {object} settings { smallBlind, bigBlind, startStack, turnTime, timeBank }
   * @param {(table:Table)=>void} onChange called whenever state should be pushed
   * @param {(table:Table, evt:object)=>void} onEvent called for animation events
   */
  constructor(id, settings, onChange, onEvent) {
    this.id = id;
    this.settings = Object.assign(
      { smallBlind: 10, bigBlind: 20, startStack: 2000, turnTime: 20, timeBank: 30 },
      settings || {},
    );
    this.onChange = onChange;
    this.onEvent = onEvent;
    this.seats = new Array(MAX_SEATS).fill(null);
    this.hostId = null;
    this.started = false;
    this.phase = 'waiting';
    this.handNo = 0;
    this.dealer = -1;
    this.sbSeat = -1;
    this.bbSeat = -1;
    this.deck = [];
    this.board = [];
    this.hs = {}; // seat -> hand state
    this.currentBet = 0;
    this.minRaise = 0;
    this.toAct = -1;
    this.deadline = 0;
    this.turnStarted = 0;
    this.usingTimeBank = false;
    this.timer = null;
    this.flowTimer = null;
    // "chwilowa pauza": everybody at the table votes, then the clock stops until someone resumes
    this.pause = null;      // { phase: 'vote' | 'paused', by, byName, votes: Set, until, pausedAt }
    this.pauseTimer = null;
    this.frozen = null;     // turn interrupted by the pause: { seat, left, total }
    this.waitingStart = false;
    this.lastResult = null;
    this.revealed = false; // all-in run-out: live hands shown
    this.lastActivity = Date.now();
    // account hooks (set by the server)
    this.onHandResult = null;   // (table, entries) => void
    this.onCashOut = null;      // (table, player) => void  – chips go back to the account
    this.onTournamentEnd = null; // (table, places) => void
    this.tour = this.settings.tournament ? { item: this.settings.tournament.item, handsPerLevel: this.settings.tournament.handsPerLevel || 6, level: 0, places: [], finished: false } : null;
    if (this.tour) { this.settings.smallBlind = TOUR_LEVELS[0][0]; this.settings.bigBlind = TOUR_LEVELS[0][1]; this.settings.startStack = TOUR_STACK; }
    // permanent public tables (always open, reset when the last person leaves) and rising cash stakes
    this.permanent = !!this.settings.permanent;
    // how many players a public table keeps (people + computer players); never the full nine, so a newcomer always finds a chair
    this.size = Math.max(2, Math.min(MAX_SEATS - 1, Number(this.settings.size) || BOT_COMPANY + 1));
    this.name = this.settings.name || null;
    this.blindsEvery = this.tour ? 0 : (this.settings.blindsEvery || 0);
    this.baseBlinds = [this.settings.smallBlind, this.settings.bigBlind];
    this.blindLevel = 0;
  }

  // ---------------------------------------------------------------- players
  players() { return this.seats.filter(Boolean); }
  playerById(id) { return this.players().find((p) => p.id === id) || null; }
  playerByToken(token) { return this.players().find((p) => p.token === token) || null; }

  addPlayer(name, avatar, account) {
    if (this.tour && this.started) return { error: 'Turniej już trwa – nie można dosiąść się w trakcie.' };
    if (account && this.players().some((p) => p.accountId === account.id)) return { error: 'Już siedzisz przy tym stole.' };
    let clean = String(name || '').trim().slice(0, 14);
    let seat = -1;
    if (this.permanent && clean) {
      // public table: the newcomer takes the place of a computer player (see syncBots)
      const twin = this.players().find((p) => p.isBot && p.name.toLowerCase() === clean.toLowerCase());
      const humans = this.players().filter((p) => !p.isBot && !p.leaving).length + 1;
      const bots = this.players().filter((p) => p.isBot && !p.leaving);
      if (bots.length > Math.max(0, this.size - humans)) {
        const b = (twin && this.botIdle(twin) ? twin : null) || bots.find((x) => this.botIdle(x)) || twin || bots[0];
        if (this.botIdle(b)) { seat = b.seat; this.removePlayer(b); } else b.leaving = true; // busy in a hand: goes when it ends
      }
      // a bot with the same name that stays for now gets another name
      const still = this.players().find((p) => p.isBot && p.name.toLowerCase() === clean.toLowerCase());
      if (still) { const taken = new Set(this.players().map((p) => p.name)); still.name = bot.NAMES.find((n) => !taken.has(n) && n.toLowerCase() !== clean.toLowerCase()) || `Bot ${still.seat + 1}`; }
    }
    if (seat < 0) seat = this.freeSeat();
    if (seat < 0) return { error: `Stół jest pełny (max ${MAX_SEATS} graczy).` };
    clean = clean || `Gracz ${seat + 1}`;
    if (this.players().some((p) => p.name.toLowerCase() === clean.toLowerCase())) {
      return { error: 'Ten nick jest już zajęty przy stole.' };
    }
    const p = {
      id: crypto.randomUUID(),
      token: crypto.randomBytes(16).toString('hex'),
      name: clean,
      avatar: Number.isInteger(avatar) ? avatar % 12 : seat,
      seat,
      stack: this.settings.startStack,
      connected: true,
      sittingOut: false,
      leaving: false,
      timeouts: 0,
      timeBank: this.settings.timeBank,
      preAction: null,
      rebuys: 0,
      disconnectedAt: 0,
      accountId: account ? account.id : null,
      level: account ? levelFor(account.rating) : null,
      bestCat: account ? account.bestCat || 0 : 0, // best hand ever (7 kareta, 8 poker, 9 królewski) → reward frame
      frame: account ? account.frame || null : null, // photo frame won in the missions
      beers: account ? account.beersOwed || 0 : 0,
      bought: this.tour ? 0 : this.settings.startStack, // money taken from the account for this seat
      busted: false,
    };
    this.seats[seat] = p;
    if (!this.hostId) this.hostId = p.id;
    this.event({ e: 'join', seat, name: p.name });
    if (this.permanent) { this.started = true; this.syncBots(); } // public tables play by themselves, with computer players for company
    this.maybeStartHand();
    this.changed();
    return { player: p };
  }

  // ---------------------------------------------------------------- computer players at the public tables
  /** A bot that can leave right now: no hand is on, or it is not in it any more. */
  botIdle(b) { const h = this.hs[b.seat]; return !this.isHandRunning() || !h || h.folded; }

  /**
   * Public table: always `size` players. Computer players fill it up and play among themselves when nobody else is there;
   * every person who sits down takes the place of one of them (size 6: 6 bots → 1 person + 5 bots → 2 + 4 …).
   */
  syncBots() {
    if (!this.permanent || this.tour || this.syncing) return;
    this.syncing = true;
    try { this.syncBotsNow(); } finally { this.syncing = false; }
  }
  syncBotsNow() {
    const humans = this.players().filter((p) => !p.isBot && !p.leaving).length;
    const target = Math.max(0, this.size - humans);
    const bots = this.players().filter((p) => p.isBot && !p.leaving);
    let n = bots.length;
    for (const b of bots.slice().sort((x, y) => (this.botIdle(y) ? 1 : 0) - (this.botIdle(x) ? 1 : 0))) {
      if (n <= target) break;
      if (this.botIdle(b)) this.removePlayer(b); else b.leaving = true;
      n--;
    }
    while (n < target && this.freeSeat() >= 0) { if (this.addBot()) break; n++; }
  }

  /** Free seat as far as possible from everybody already sitting (players spread round the table). */
  freeSeat() {
    const taken = this.seats.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
    let best = -1; let bestD = -1;
    for (let i = 0; i < MAX_SEATS; i++) {
      if (this.seats[i]) continue;
      const d = taken.length ? Math.min(...taken.map((j) => Math.min(Math.abs(i - j), MAX_SEATS - Math.abs(i - j)))) : 99;
      if (d > bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /**
   * Between hands: move the bots so everybody sits evenly round the table (people never move).
   * Ideal spots are every MAX_SEATS/n seats starting from the first person; each person takes the nearest
   * spot, the bots fill the rest (nearest free seat to each remaining spot).
   */
  spreadBots() {
    const all = this.players();
    const n = all.length;
    const bots = all.filter((p) => p.isBot);
    if (n < 2 || n >= MAX_SEATS || !bots.length) return;
    const people = all.filter((p) => !p.isBot);
    const anchor = people.length ? people[0].seat : all[0].seat;
    const dist = (a, b) => { const d = Math.abs(a - b) % MAX_SEATS; return Math.min(d, MAX_SEATS - d); };
    let spots = Array.from({ length: n }, (_, k) => (anchor + Math.round((k * MAX_SEATS) / n)) % MAX_SEATS);
    for (const p of people) {
      if (!spots.length) break;
      let bi = 0;
      spots.forEach((sp, i) => { if (dist(sp, p.seat) < dist(spots[bi], p.seat)) bi = i; });
      spots.splice(bi, 1);
    }
    const peopleSeats = new Set(people.map((p) => p.seat));
    const used = new Set(peopleSeats);
    const targets = [];
    for (const sp of spots) {
      let best = -1;
      for (let i = 0; i < MAX_SEATS; i++) {
        if (used.has(i)) continue;
        if (best < 0 || dist(i, sp) < dist(best, sp)) best = i;
      }
      if (best < 0) return;
      used.add(best); targets.push(best);
    }
    // give each bot the target closest to where it sits (bots already in place stay)
    const left = [...bots];
    const plan = new Map();
    for (const t of targets.sort((x, y) => x - y)) {
      let bi = 0;
      left.forEach((b, i) => { if (dist(b.seat, t) < dist(left[bi].seat, t)) bi = i; });
      plan.set(left[bi], t); left.splice(bi, 1);
    }
    if ([...plan].every(([b, t]) => b.seat === t)) return;
    const dealerBot = bots.find((b) => b.seat === this.dealer);
    for (const b of bots) this.seats[b.seat] = null;
    for (const [b, t] of plan) { b.seat = t; this.seats[t] = b; }
    if (dealerBot) this.dealer = dealerBot.seat;
    this.changed();
  }

  addBot() {
    if (!this.permanent && MAX_SEATS - this.players().length <= FREE_FOR_FRIENDS) return `Zostaw ${FREE_FOR_FRIENDS} wolne miejsca dla znajomych.`;
    const seat = this.freeSeat();
    if (seat < 0) return 'Stół jest pełny.';
    const taken = new Set(this.players().map((p) => p.name));
    const free = bot.NAMES.filter((n) => !taken.has(n));
    const name = free.length ? free[crypto.randomInt(free.length)] : `Bot ${seat + 1}`;
    const p = {
      id: crypto.randomUUID(), token: crypto.randomBytes(16).toString('hex'), name,
      avatar: crypto.randomInt(12), seat, stack: this.settings.startStack, connected: true,
      sittingOut: false, leaving: false, timeouts: 0, timeBank: this.settings.timeBank,
      preAction: null, rebuys: 0, disconnectedAt: 0, isBot: true, brain: bot.randomPersonality(),
    };
    this.seats[seat] = p;
    this.event({ e: 'join', seat, name, bot: true });
    this.maybeStartHand();
    this.changed();
    return null;
  }

  removeBot(seat) {
    const p = this.seats[seat];
    if (!p || !p.isBot) return 'Na tym miejscu nie siedzi bot.';
    this.removePlayer(p);
    return null;
  }

  botThink(seat) {
    const p = this.seats[seat];
    if (!p || this.toAct !== seat) return;
    const h = this.hs[seat];
    const handNo = this.handNo;
    const v = this.view(p.id).me;
    const input = {
      hole: h.cards, board: this.board, opponents: this.live().length - 1,
      pot: Object.values(this.hs).reduce((a, x) => a + x.total, 0),
      toCall: v.toCall, currentBet: this.currentBet, minRaiseTo: v.minRaiseTo, maxRaiseTo: v.maxRaiseTo,
      canRaise: v.canRaise, canCheck: v.canCheck, bigBlind: this.settings.bigBlind, stack: p.stack, betNow: h.bet,
    };
    let d;
    try { d = bot.decide(p.brain, input); } catch (e) { d = { action: v.canCheck ? 'check' : 'fold' }; }
    // human-like timing: snap folds/checks, think longer before raising or facing big bets
    const base = { fold: 350, check: 450, call: 800, raise: 1100, allin: 1300 }[d.action] || 700;
    const think = base + Math.floor(Math.random() * (d.action === 'fold' || d.action === 'check' ? 700 : 1300))
      + (v.toCall > this.settings.bigBlind * 8 ? 900 : 0);
    setTimeout(() => {
      if (this.toAct !== seat || this.handNo !== handNo) return;
      const err = this.act(seat, d.action, d.amount || 0);
      if (err && this.toAct === seat) this.act(seat, v.canCheck ? 'check' : 'call');
    }, think);
  }

  removePlayer(p) {
    const h = this.hs[p.seat];
    if (h && h.inHand && !h.folded && this.isHandRunning()) {
      // leave after the hand: fold now if it's our turn, otherwise when it comes
      p.leaving = true;
      p.sittingOut = true;
      if (this.toAct === p.seat) this.act(p.seat, 'fold');
      this.changed();
      return;
    }
    if (this.tour && this.started && !p.busted && !this.tour.finished) this.bust(p); // leaving = forfeit
    if (!this.tour && this.onCashOut && !p.isBot) this.onCashOut(this, p);
    this.seats[p.seat] = null;
    if (h) h.inHand = false;
    this.event({ e: 'leave', seat: p.seat, name: p.name });
    if (this.hostId === p.id) {
      // the next person (never a bot) becomes the host
      const next = this.players().find((x) => !x.isBot && !x.leaving);
      this.hostId = next ? next.id : null;
      if (next && !this.permanent) this.event({ e: 'chat', seat: -1, name: 'Stół', text: `${next.name} jest teraz gospodarzem stołu ★`, emote: null });
    }
    if (this.permanent && !this.tour) {
      // public table: the computer players stay and play on; one of them takes the free chair
      if (!p.isBot) this.syncBots();
      this.maybeStartHand();
    } else if (!this.players().some((x) => !x.isBot)) {
      // nobody (human) left: the bots go too
      for (const b of this.players()) { this.seats[b.seat] = null; this.event({ e: 'leave', seat: b.seat, name: b.name }); }
      // the hand that was running has nobody left: stop it, so no bot timer acts for an empty seat
      clearTimeout(this.timer); clearTimeout(this.flowTimer); this.timer = null; this.flowTimer = null;
      this.toAct = -1; this.hs = {}; this.board = [];
      if (this.phase !== 'waiting') this.phase = 'waiting';
      if (this.permanent) this.resetEmpty();
    }
    this.changed();
  }

  /** Permanent table emptied: waiting for players again, stakes back to the start. */
  resetEmpty() {
    clearTimeout(this.timer); clearTimeout(this.flowTimer); clearTimeout(this.pauseTimer);
    this.flowTimer = null; this.timer = null; this.pause = null; this.frozen = null; this.waitingStart = false;
    this.started = false; this.phase = 'waiting'; this.handNo = 0; this.dealer = -1; this.toAct = -1;
    this.sbSeat = -1; this.bbSeat = -1; this.board = []; this.hs = {}; this.lastResult = null; this.hostId = null;
    this.blindLevel = 0; [this.settings.smallBlind, this.settings.bigBlind] = this.baseBlinds;
  }

  setConnected(p, connected) {
    p.connected = connected;
    p.disconnectedAt = connected ? 0 : Date.now();
    if (this.pause && this.pause.phase === 'vote' && this.checkPauseVotes()) return;
    this.changed();
  }

  // ---------------------------------------------------------------- pause
  get paused() { return !!(this.pause && this.pause.phase === 'paused'); }
  voters() { return this.players().filter((p) => !p.isBot && p.connected && !p.leaving); }
  systemChat(text) { this.event({ e: 'chat', seat: -1, name: '⏸ Przerwa', text, emote: null }); }

  requestPause(p) {
    if (p.isBot) return 'Bot nie potrzebuje przerwy.';
    if (this.pause) return this.paused ? 'Gra już jest wstrzymana.' : 'Głosowanie o przerwę już trwa.';
    this.pause = { phase: 'vote', by: p.id, byName: p.name, votes: new Set([p.id]), until: Date.now() + PAUSE_VOTE_MS };
    this.event({ e: 'pauseVote', seat: p.seat, name: p.name });
    this.systemChat(`${p.name} prosi o chwilę przerwy`);
    this.pauseTimer = setTimeout(() => this.cancelPause('Nie wszyscy się zgodzili – gramy dalej.'), PAUSE_VOTE_MS);
    if (!this.checkPauseVotes()) this.changed();
    return null;
  }

  votePause(p, yes) {
    if (!this.pause || this.pause.phase !== 'vote') return 'Nie ma głosowania o przerwę.';
    if (!yes) { this.cancelPause(`${p.name} nie zgadza się na przerwę – gramy dalej.`); return null; }
    this.pause.votes.add(p.id);
    if (!this.checkPauseVotes()) this.changed();
    return null;
  }

  /** true when everybody connected agreed and the pause started */
  checkPauseVotes() {
    const v = this.voters();
    if (v.length && v.every((x) => this.pause.votes.has(x.id))) { this.startPause(); return true; }
    return false;
  }

  cancelPause(text) {
    clearTimeout(this.pauseTimer);
    this.pause = null;
    this.event({ e: 'pauseEnd' });
    this.systemChat(text);
    this.changed();
  }

  startPause() {
    clearTimeout(this.pauseTimer);
    const now = Date.now();
    this.pause = { phase: 'paused', by: this.pause.by, byName: this.pause.byName, until: now + PAUSE_MAX_MS, pausedAt: now };
    if (this.toAct >= 0 && this.isHandRunning()) {
      clearTimeout(this.timer);
      this.frozen = { seat: this.toAct, left: Math.max(3000, this.deadline - now), total: this.deadline - (this.usingTimeBank ? this.bankStarted : this.turnStarted) };
    }
    this.event({ e: 'pauseStart', name: this.pause.byName });
    this.systemChat('Wszyscy się zgodzili – gra wstrzymana');
    this.pauseTimer = setTimeout(() => this.resume(null), PAUSE_MAX_MS);
    this.changed();
  }

  resume(p) {
    if (!this.paused) return 'Gra nie jest wstrzymana.';
    clearTimeout(this.pauseTimer);
    this.pause = null;
    const f = this.frozen;
    this.frozen = null;
    if (f && this.toAct === f.seat && this.isHandRunning()) {
      this.deadline = Date.now() + f.left;
      if (this.usingTimeBank) this.bankStarted = this.deadline - f.total; else this.turnStarted = this.deadline - f.total;
      this.timer = setTimeout(() => this.onTimeout(f.seat), f.left);
      const pl = this.seats[f.seat];
      if (pl && pl.isBot) setTimeout(() => this.botThink(f.seat), 700);
    }
    if (this.waitingStart) { this.waitingStart = false; this.maybeStartHand(true); }
    this.event({ e: 'pauseEnd' });
    this.systemChat(p ? `${p.name} wznawia grę ▶` : 'Koniec przerwy (15 min) – gramy dalej ▶');
    this.changed();
    return null;
  }

  pauseView(me) {
    const x = this.pause;
    if (!x) return null;
    const v = this.voters();
    return {
      phase: x.phase, byName: x.byName, leftMs: Math.max(0, x.until - Date.now()),
      yes: x.votes ? v.filter((p) => x.votes.has(p.id)).length : v.length, total: v.length,
      myVote: !!(me && x.votes && x.votes.has(me.id)), mine: !!(me && x.by === me.id),
    };
  }

  // ---------------------------------------------------------------- flow
  isHandRunning() { return ['preflop', 'flop', 'turn', 'river'].includes(this.phase); }

  start(p) {
    if (p.id !== this.hostId) return 'Tylko gospodarz może rozpocząć grę.';
    if (this.started) return null;
    if (this.eligible().length < 2) return 'Potrzeba co najmniej 2 graczy ze środkami.';
    this.started = true;
    this.maybeStartHand(true);
    return null;
  }

  eligible() {
    return this.seats
      .map((p, i) => (p && p.stack > 0 && !p.sittingOut && !p.leaving && !p.busted ? i : -1))
      .filter((i) => i >= 0);
  }

  maybeStartHand(now = false) {
    if (!this.started || this.isHandRunning() || this.flowTimer) return;
    if (this.eligible().length < 2) { this.phase = 'waiting'; return; }
    this.flowTimer = setTimeout(() => { this.flowTimer = null; this.startHand(); }, now ? 800 : 1500);
  }

  nextSeat(from, pred) {
    for (let k = 1; k <= MAX_SEATS; k++) {
      const i = (from + k + MAX_SEATS) % MAX_SEATS;
      if (pred(i)) return i;
    }
    return -1;
  }

  startHand() {
    if (this.isHandRunning()) return; // a second start in the queue (a player sat down while this hand was being set up)
    if (this.paused) { this.waitingStart = true; return; }
    // clean up leavers / long disconnected
    for (const p of this.players()) {
      if (p.leaving) this.removePlayer(p);
      else if (!p.connected && p.disconnectedAt && Date.now() - p.disconnectedAt > 120000) {
        p.leaving = true; this.removePlayer(p);
      }
    }
    if (this.tour && this.tour.finished) { this.phase = 'finished'; this.changed(); return; }
    this.syncBots();
    // bots alone at a public table: nobody's stack grows without end
    if (this.permanent && !this.tour && !this.players().some((p) => !p.isBot)) {
      for (const b of this.players()) if (b.stack > 3 * this.settings.startStack) b.stack = this.settings.startStack;
    }
    this.spreadBots();
    if (this.blindsEvery) {
      const lv = Math.min(BLIND_STEPS.length - 1, Math.floor(this.handNo / this.blindsEvery));
      if (lv !== this.blindLevel) {
        this.blindLevel = lv;
        this.settings.smallBlind = this.baseBlinds[0] * BLIND_STEPS[lv];
        this.settings.bigBlind = this.baseBlinds[1] * BLIND_STEPS[lv];
        this.event({ e: 'level', count: lv + 1 });
        this.event({ e: 'chat', seat: -1, name: 'Stół', text: `Stawki rosną: ${this.settings.smallBlind / 100}/${this.settings.bigBlind / 100}`, emote: null });
      }
    }
    if (this.tour) {
      const lv = Math.min(TOUR_LEVELS.length - 1, Math.floor(this.handNo / this.tour.handsPerLevel));
      if (lv !== this.tour.level) {
        this.tour.level = lv;
        [this.settings.smallBlind, this.settings.bigBlind] = TOUR_LEVELS[lv];
        this.event({ e: 'level', count: lv + 1 });
        this.event({ e: 'chat', seat: -1, name: 'Turniej', text: `Blindy rosną: ${TOUR_LEVELS[lv][0]}/${TOUR_LEVELS[lv][1]}`, emote: null });
      }
    }
    const elig = this.eligible();
    if (elig.length < 2) { this.phase = 'waiting'; this.changed(); return; }

    // seating computer players above may have queued another start: this hand is the start
    clearTimeout(this.flowTimer); this.flowTimer = null;
    this.handNo += 1;
    this.lastResult = null;
    this.revealed = false;
    this.board = [];
    this.hs = {};
    for (const i of elig) {
      this.hs[i] = {
        cards: [], bet: 0, total: 0, folded: false, allIn: false, acted: false,
        canRaise: true, inHand: true, lastAction: null, startStack: this.seats[i].stack,
      };
    }
    for (const p of this.players()) p.preAction = null;
    const inHand = (i) => this.hs[i] && this.hs[i].inHand;

    // move the button
    this.dealer = this.dealer < 0 ? elig[crypto.randomInt(elig.length)] : this.nextSeat(this.dealer, inHand);
    if (elig.length === 2) {
      this.sbSeat = this.dealer; // heads-up: button posts the small blind
      this.bbSeat = this.nextSeat(this.dealer, inHand);
    } else {
      this.sbSeat = this.nextSeat(this.dealer, inHand);
      this.bbSeat = this.nextSeat(this.sbSeat, inHand);
    }

    this.deck = shuffle(newDeck());
    // deal two rounds, one card at a time, starting left of the button
    const order = [];
    let s = this.dealer;
    for (let k = 0; k < elig.length; k++) { s = this.nextSeat(s, inHand); order.push(s); }
    for (let r = 0; r < 2; r++) for (const i of order) this.hs[i].cards.push(this.deck.pop());

    this.phase = 'preflop';
    this.currentBet = 0;
    this.minRaise = this.settings.bigBlind;
    this.event({ e: 'handStart', handNo: this.handNo, dealer: this.dealer, sb: this.sbSeat, bb: this.bbSeat, order });

    this.postBlind(this.sbSeat, this.settings.smallBlind, 'SB');
    this.postBlind(this.bbSeat, this.settings.bigBlind, 'BB');
    this.currentBet = this.settings.bigBlind;

    this.setTurn(this.nextToAct(this.bbSeat));
    this.changed();
  }

  postBlind(seat, amount, label) {
    const p = this.seats[seat];
    const h = this.hs[seat];
    const a = Math.min(amount, p.stack);
    p.stack -= a; h.bet += a; h.total += a;
    if (p.stack === 0) h.allIn = true;
    h.lastAction = label;
    this.event({ e: 'blind', seat, amount: a, label });
  }

  live() { return Object.keys(this.hs).map(Number).filter((i) => this.hs[i].inHand && !this.hs[i].folded); }
  canActSeats() { return this.live().filter((i) => !this.hs[i].allIn); }

  needsToAct(i) {
    const h = this.hs[i];
    return h && h.inHand && !h.folded && !h.allIn && (!h.acted || h.bet < this.currentBet);
  }

  nextToAct(from) { return this.nextSeat(from, (i) => this.needsToAct(i)); }

  // ---------------------------------------------------------------- timer
  setTurn(seat) {
    clearTimeout(this.timer);
    this.toAct = seat;
    if (seat < 0) return;
    const p = this.seats[seat];
    const ms = (p.connected ? this.settings.turnTime : Math.min(6, this.settings.turnTime)) * 1000;
    this.turnStarted = Date.now();
    this.deadline = this.turnStarted + ms;
    this.usingTimeBank = false;
    if (this.paused) { this.frozen = { seat, left: ms, total: ms }; return; }
    this.timer = setTimeout(() => this.onTimeout(seat), ms);
    if (p.isBot) {
      setTimeout(() => this.botThink(seat), 150);
      return;
    }

    // pre-selected actions ("Check/Pas", "Sprawdź", "Sprawdź wszystko")
    if (p.preAction || p.sittingOut) {
      const pa = p.sittingOut ? { type: 'checkFold' } : p.preAction;
      p.preAction = null;
      // while the chosen answer waits its moment the phone is told, so it shows that choice and not the full set of buttons
      p.autoAct = pa.type;
      setTimeout(() => {
        p.autoAct = null;
        if (this.toAct !== seat) return;
        const toCall = this.currentBet - this.hs[seat].bet;
        if (pa.type === 'checkFold') this.act(seat, toCall === 0 ? 'check' : 'fold');
        else if (pa.type === 'callAny') this.act(seat, toCall === 0 ? 'check' : 'call');
        else if (pa.type === 'call' && toCall === pa.amount) this.act(seat, toCall === 0 ? 'check' : 'call');
        else this.changed();
      }, DELAY.preAction);
    }
  }

  onTimeout(seat) {
    if (this.toAct !== seat) return;
    const p = this.seats[seat];
    if (!this.usingTimeBank && p.connected && p.timeBank >= 1) {
      this.usingTimeBank = true;
      this.bankStarted = Date.now();
      this.deadline = Date.now() + p.timeBank * 1000;
      this.timer = setTimeout(() => this.onTimeout(seat), p.timeBank * 1000);
      this.event({ e: 'timeBank', seat });
      this.changed();
      return;
    }
    if (this.usingTimeBank) p.timeBank = 0;
    p.timeouts += 1;
    if (p.timeouts >= 2 || !p.connected) p.sittingOut = true;
    const toCall = this.currentBet - this.hs[seat].bet;
    this.act(seat, toCall === 0 ? 'check' : 'fold', 0, true);
  }

  // ---------------------------------------------------------------- actions
  /** amount = for 'raise': total bet level to raise to. */
  act(seat, action, amount = 0, auto = false) {
    if (!this.isHandRunning() || this.toAct !== seat) return 'To nie jest Twój ruch.';
    if (this.paused) return 'Gra jest wstrzymana – przerwa.';
    const p = this.seats[seat];
    const h = this.hs[seat];
    if (!p || !h) return 'Tego gracza nie ma już przy stole.'; // the seat was emptied while a timer was still waiting
    const toCall = this.currentBet - h.bet;

    if (action === 'allin') {
      const to = h.bet + p.stack;
      action = to <= this.currentBet || !h.canRaise ? 'call' : 'raise';
      amount = to;
    }
    if (action === 'bet') action = 'raise';

    switch (action) {
      case 'fold':
        h.folded = true; h.lastAction = 'Pas';
        break;
      case 'check':
        if (toCall > 0) return 'Nie możesz czekać – musisz sprawdzić, podbić lub spasować.';
        h.lastAction = 'Czekam';
        break;
      case 'call': {
        if (toCall <= 0) return this.act(seat, 'check', 0, auto);
        const a = Math.min(toCall, p.stack);
        p.stack -= a; h.bet += a; h.total += a;
        if (p.stack === 0) { h.allIn = true; h.lastAction = 'All-in'; } else h.lastAction = 'Sprawdzam';
        this.event({ e: 'chips', seat, amount: a });
        break;
      }
      case 'raise': {
        amount = Math.floor(Number(amount) || 0);
        if (!h.canRaise) return 'Nie możesz już podbić w tej rundzie.';
        const maxTo = h.bet + p.stack;
        if (amount > maxTo) amount = maxTo;
        if (amount <= this.currentBet) return 'Za mała kwota podbicia.';
        const raiseSize = amount - this.currentBet;
        const isAllIn = amount === maxTo;
        if (raiseSize < this.minRaise && !isAllIn) {
          return `Minimalne podbicie do ${this.currentBet + this.minRaise}.`;
        }
        const a = amount - h.bet;
        p.stack -= a; h.bet = amount; h.total += a;
        const wasBet = this.currentBet === 0;
        const full = raiseSize >= this.minRaise;
        if (full) this.minRaise = raiseSize;
        this.currentBet = amount;
        // a bet / raise cancels everybody's "check / call" pre-choice – after every raise each player decides again
        for (const q of this.players()) if (q.seat !== seat && q.preAction && q.preAction.type !== 'checkFold') q.preAction = null;
        for (const i of this.live()) {
          if (i === seat || this.hs[i].allIn) continue;
          if (full) { this.hs[i].acted = false; this.hs[i].canRaise = true; }
          else if (this.hs[i].acted) { this.hs[i].acted = false; this.hs[i].canRaise = false; }
        }
        if (p.stack === 0) { h.allIn = true; h.lastAction = 'All-in'; } else h.lastAction = wasBet ? 'Stawiam' : 'Podbijam';
        this.event({ e: 'chips', seat, amount: a });
        break;
      }
      default:
        return 'Nieznana akcja.';
    }

    h.acted = true;
    if (!auto) p.timeouts = 0;
    if (this.usingTimeBank) {
      p.timeBank = Math.max(0, p.timeBank - Math.ceil((Date.now() - this.bankStarted) / 1000));
    }
    clearTimeout(this.timer);
    this.toAct = -1;
    this._lastActedSeat = seat;
    this.event({ e: 'action', seat, action: h.lastAction, bet: h.bet, stack: p.stack, auto });
    this.lastActivity = Date.now();
    this.changed();
    setTimeout(() => this.advance(), DELAY.afterAction);
    return null;
  }

  setPreAction(p, pa) {
    // "callAny" (auto-call any raise) is gone: every raise needs a decision
    if (!pa || !['checkFold', 'call'].includes(pa.type)) { p.preAction = null; return; }
    p.preAction = { type: pa.type, amount: Math.floor(Number(pa.amount) || 0) };
  }

  advance() {
    if (!this.isHandRunning()) return;
    const live = this.live();
    if (live.length === 1) return this.winWithoutShowdown(live[0]);

    const canAct = this.canActSeats();
    const maxBet = Math.max(...live.map((i) => this.hs[i].bet));
    let done;
    if (canAct.length === 0) done = true;
    else if (canAct.length === 1) {
      const h = this.hs[canAct[0]];
      done = h.bet >= maxBet && (h.acted || h.bet >= this.currentBet);
    } else done = canAct.every((i) => this.hs[i].acted && this.hs[i].bet === this.currentBet);

    if (!done) {
      const next = this.nextToAct(this.lastSeatActed());
      if (next < 0) return this.endStreet();
      this.setTurn(next);
      this.changed();
      return;
    }
    this.endStreet();
  }

  lastSeatActed() {
    // find the seat whose action we just processed: the most recent 'acted' in turn order
    return this._lastActedSeat !== undefined ? this._lastActedSeat : this.dealer;
  }

  endStreet() {
    // return uncalled part of the top bet
    const live = this.live();
    const bets = Object.keys(this.hs).map(Number).map((i) => [i, this.hs[i].bet]).sort((a, b) => b[1] - a[1]);
    if (bets.length >= 2 && bets[0][1] > bets[1][1] && live.includes(bets[0][0])) {
      const [seat, b] = bets[0];
      const back = b - bets[1][1];
      this.hs[seat].bet -= back; this.hs[seat].total -= back; this.seats[seat].stack += back;
      if (this.seats[seat].stack > 0) this.hs[seat].allIn = false;
      this.event({ e: 'uncalled', seat, amount: back });
    }
    for (const i of Object.keys(this.hs)) { this.hs[i].bet = 0; }
    this.event({ e: 'collect', pots: this.pots() });
    this.currentBet = 0;
    this.minRaise = this.settings.bigBlind;
    this.toAct = -1;

    if (this.phase === 'river') { this.changed(); return this.later(() => this.showdown(), DELAY.street); }

    const runout = this.canActSeats().length < 2;
    if (runout && !this.revealed) {
      this.revealed = true;
      this.event({ e: 'reveal', hands: this.live().map((i) => ({ seat: i, cards: this.hs[i].cards })) });
    }
    this.changed();
    this.later(() => this.dealStreet(), runout ? DELAY.runout : DELAY.street);
  }

  dealStreet() {
    this.deck.pop(); // burn
    let n = 1;
    if (this.phase === 'preflop') { this.phase = 'flop'; n = 3; }
    else if (this.phase === 'flop') this.phase = 'turn';
    else if (this.phase === 'turn') this.phase = 'river';
    const cards = [];
    for (let k = 0; k < n; k++) cards.push(this.deck.pop());
    this.board.push(...cards);
    for (const i of this.live()) {
      const h = this.hs[i];
      h.acted = false; h.canRaise = true;
      if (!h.allIn) h.lastAction = null;
    }
    this.event({ e: 'board', phase: this.phase, cards, board: this.board });

    if (this.canActSeats().length < 2) {
      this.changed();
      return this.later(() => this.endStreet(), DELAY.runout);
    }
    this._lastActedSeat = this.dealer;
    this.setTurn(this.nextToAct(this.dealer));
    this.changed();
  }

  later(fn, ms) {
    clearTimeout(this.flowTimer);
    this.flowTimer = setTimeout(() => { this.flowTimer = null; fn(); }, ms);
  }

  /** Main pot + side pots from total contributions. */
  pots() {
    const contrib = {};
    for (const i of Object.keys(this.hs).map(Number)) contrib[i] = this.hs[i].total - this.hs[i].bet;
    const live = new Set(this.live());
    const pots = [];
    let guard = 0;
    while (Object.values(contrib).some((v) => v > 0) && guard++ < 20) {
      const liveWith = Object.keys(contrib).map(Number).filter((i) => contrib[i] > 0 && live.has(i));
      if (!liveWith.length) {
        const rest = Object.values(contrib).reduce((a, b) => a + b, 0);
        if (pots.length) pots[pots.length - 1].amount += rest; else pots.push({ amount: rest, eligible: [...live] });
        break;
      }
      const level = Math.min(...liveWith.map((i) => contrib[i]));
      let amount = 0;
      for (const i of Object.keys(contrib)) {
        const a = Math.min(contrib[i], level);
        amount += a; contrib[i] -= a;
      }
      const eligible = liveWith.sort((a, b) => a - b);
      const prev = pots[pots.length - 1];
      if (prev && prev.eligible.join() === eligible.join()) prev.amount += amount;
      else pots.push({ amount, eligible });
    }
    return pots;
  }

  winWithoutShowdown(seat) {
    clearTimeout(this.timer);
    for (const i of Object.keys(this.hs)) this.hs[i].bet = 0;
    const total = Object.values(this.hs).reduce((a, h) => a + h.total, 0);
    this.seats[seat].stack += total;
    this.phase = 'showdown';
    this.toAct = -1;
    this.lastResult = { showdown: false, pots: [{ amount: total, winners: [seat], share: total }], hands: [] };
    this.event({ e: 'win', seat, amount: total, showdown: false });
    this.finishHand(DELAY.foldWinToNext);
  }

  showdown() {
    const live = this.live();
    const hands = {};
    for (const i of live) hands[i] = bestHand([...this.hs[i].cards, ...this.board]);
    const result = { showdown: true, pots: [], hands: live.map((i) => ({
      seat: i, cards: this.hs[i].cards, name: hands[i].name, best: hands[i].cards,
    })) };
    for (const pot of this.pots()) {
      let winners = [];
      for (const i of pot.eligible) {
        if (!winners.length) { winners = [i]; continue; }
        const c = compare(hands[i].score, hands[winners[0]].score);
        if (c > 0) winners = [i]; else if (c === 0) winners.push(i);
      }
      // odd chips go to the first winner left of the button
      winners.sort((a, b) => ((a - this.dealer + MAX_SEATS - 1) % MAX_SEATS) - ((b - this.dealer + MAX_SEATS - 1) % MAX_SEATS));
      const share = Math.floor(pot.amount / winners.length);
      let odd = pot.amount - share * winners.length;
      for (const w of winners) { this.seats[w].stack += share + (odd > 0 ? 1 : 0); odd--; }
      result.pots.push({ amount: pot.amount, winners, share, handName: hands[winners[0]].name });
    }
    this.phase = 'showdown';
    this.toAct = -1;
    this.revealed = true;
    this.lastResult = result;
    this.event({ e: 'showdown', result });
    // rare hands get announced to the whole table
    for (const i of live) {
      const c = hands[i].score[0];
      if (c >= 7) this.event({ e: 'chat', seat: -1, name: 'Stół', emote: null,
        text: `${c === 9 ? '👑' : c === 8 ? '🔥' : '💎'} ${this.seats[i].name}: ${hands[i].name}!` });
    }
    this.finishHand(DELAY.showdownToNext + 1200 * Math.max(0, result.pots.length - 1));
  }

  finishHand(delay) {
    this.reportHand();
    if (this.tour) {
      for (const p of this.players()) if (p.stack === 0 && !p.busted) this.bust(p);
      if (this.tour.finished) { this.changed(); return; }
    }
    for (const p of this.players()) {
      if (p.stack === 0) p.sittingOut = false; // busted: offered rebuy instead
      if (p.stack === 0 && p.isBot && !this.tour) {
        p.stack = this.settings.startStack; p.rebuys += 1;
        this.event({ e: 'rebuy', seat: p.seat, amount: p.stack });
      }
    }
    // bots sometimes react in the chat
    const res = this.lastResult;
    if (res) {
      for (const pot of res.pots) for (const w of pot.winners) {
        const p = this.seats[w];
        if (p && p.isBot && pot.amount >= this.settings.bigBlind * 30 && Math.random() < 0.35) {
          const msgs = ['😎', 'Dzięki za kasę!', '💰', 'Tak się gra 😉', 'nh mnie'];
          setTimeout(() => this.event({ e: 'chat', seat: w, name: p.name, text: msgs[crypto.randomInt(msgs.length)], emote: null }), 1500);
        }
      }
    }
    this.changed();
    this.later(() => {
      this.phase = 'between';
      this.flowTimer = null;
      this.startHand();
    }, delay);
  }

  /** Per-hand results for accounts: rating + stats. */
  reportHand() {
    if (!this.onHandResult || !this.lastResult) return;
    const winners = new Set(this.lastResult.pots.flatMap((x) => x.winners));
    const showdown = new Set((this.lastResult.hands || []).map((x) => x.seat));
    const bb = this.settings.bigBlind;
    const humans = Object.keys(this.hs).map(Number).filter((i) => this.seats[i] && this.seats[i].accountId).length;
    const entries = [];
    for (const i of Object.keys(this.hs).map(Number)) {
      const p = this.seats[i]; const h = this.hs[i];
      if (!p) continue;
      entries.push({
        id: p.accountId || null, seat: i,
        won: winners.has(i),
        involved: showdown.has(i) || h.total >= bb * 4,
        showdown: showdown.has(i), bb, allIn: !!h.allIn,
        pot: winners.has(i) ? p.stack - h.startStack + h.total : 0,
        best: (this.lastResult.hands || []).find((x) => x.seat === i)?.best || null,
        bust: !this.tour && p.stack === 0,
        ratingWeight: humans >= 2 ? 1 : 0.25, // games against bots count only a little
      });
    }
    this.onHandResult(this, entries);
  }

  /** Tournament: player is out; when one is left the tournament ends. */
  bust(p) {
    p.busted = true;
    p.sittingOut = true;
    const alive = this.players().filter((x) => !x.busted);
    this.tour.places.push({ id: p.accountId, name: p.name, place: alive.length + 1, seat: p.seat });
    this.event({ e: 'bust', seat: p.seat, place: alive.length + 1 });
    if (alive.length === 1) {
      const w = alive[0];
      this.tour.places.push({ id: w.accountId, name: w.name, place: 1, seat: w.seat });
      this.tour.finished = true;
      this.started = false;
      this.phase = 'finished';
      clearTimeout(this.timer); clearTimeout(this.flowTimer); this.flowTimer = null;
      this.event({ e: 'tournamentEnd', winner: w.seat, name: w.name, item: this.tour.item });
      if (this.onTournamentEnd) this.onTournamentEnd(this, this.tour.places.slice().sort((a, b) => a.place - b.place));
    }
  }

  rebuy(p) {
    if (this.tour) return 'W turnieju nie ma dokupień.';
    if (p.stack > 0) return 'Możesz dokupić dopiero, gdy skończą Ci się środki.';
    const h = this.hs[p.seat];
    if (h && h.inHand && !h.folded && this.isHandRunning()) return 'Poczekaj do końca rozdania.';
    p.stack = this.settings.startStack;
    p.rebuys += 1;
    this.event({ e: 'rebuy', seat: p.seat, amount: p.stack });
    this.maybeStartHand();
    this.changed();
    return null;
  }

  sitOut(p, value) {
    p.sittingOut = !!value;
    if (!value) p.timeouts = 0;
    if (value && this.toAct === p.seat) {
      const toCall = this.currentBet - this.hs[p.seat].bet;
      this.act(p.seat, toCall === 0 ? 'check' : 'fold');
    }
    this.maybeStartHand();
    this.changed();
  }

  // ---------------------------------------------------------------- output
  event(evt) { if (this.onEvent) this.onEvent(this, evt); }
  changed() { if (this.onChange) this.onChange(this); }

  /** Personalized snapshot – hole cards of others are never sent unless revealed. */
  view(viewerId) {
    const me = this.playerById(viewerId);
    const resultSeats = new Set((this.lastResult && this.lastResult.hands || []).map((h) => h.seat));
    const collected = Object.values(this.hs).reduce((a, h) => a + (h.total - h.bet), 0);
    const seats = this.seats.map((p, i) => {
      if (!p) return null;
      const h = this.hs[i];
      const inHand = !!(h && h.inHand);
      const show = inHand && !h.folded && (this.revealed || resultSeats.has(i));
      return {
        name: p.name, avatar: p.avatar, stack: p.stack, connected: p.connected, sittingOut: p.sittingOut,
        isHost: p.id === this.hostId, isMe: me ? p.id === me.id : false,
        inHand, folded: inHand ? h.folded : false, allIn: inHand ? h.allIn : false,
        bet: inHand ? h.bet : 0, lastAction: inHand ? h.lastAction : null,
        hasCards: inHand && !h.folded,
        cards: (me && p.id === me.id && inHand) || show ? h.cards : null,
        timeBank: p.timeBank, isBot: !!p.isBot, photo: p.photoId || null, accountId: p.accountId || null,
        level: p.level, bestCat: p.bestCat || 0, frame: p.frame || null, beers: p.beers || 0, busted: !!p.busted,
      };
    });
    let my = null;
    if (me) {
      const h = this.hs[me.seat];
      const myTurn = this.toAct === me.seat;
      const toCall = h ? Math.min(this.currentBet - h.bet, me.stack) : 0;
      const maxTo = h ? h.bet + me.stack : 0;
      const minTo = Math.min(this.currentBet + this.minRaise, maxTo);
      my = {
        seat: me.seat, myTurn, toCall, canCheck: toCall === 0,
        canRaise: !!(h && h.canRaise && maxTo > this.currentBet),
        minRaiseTo: minTo, maxRaiseTo: maxTo, betNow: h ? h.bet : 0,
        preAction: me.preAction, auto: (this.toAct === me.seat && me.autoAct) || null, sittingOut: me.sittingOut,
        canRebuy: !this.tour && me.stack === 0 && !(h && h.inHand && !h.folded && this.isHandRunning()),
        handName: h && h.inHand && this.board.length >= 3 ? bestHand([...h.cards, ...this.board]).name : null,
      };
    }
    return {
      t: 'state', room: this.id, settings: this.settings, started: this.started,
      isHost: me ? me.id === this.hostId : false,
      phase: this.phase, handNo: this.handNo, dealer: this.dealer, sb: this.sbSeat, bb: this.bbSeat,
      board: this.board, pot: this.isHandRunning() ? collected : 0, pots: this.isHandRunning() ? this.pots() : [],
      currentBet: this.currentBet, toAct: this.toAct,
      timeLeftMs: this.frozen ? this.frozen.left : this.toAct >= 0 ? Math.max(0, this.deadline - Date.now()) : 0,
      pause: this.pauseView(me),
      timeTotalMs: this.toAct >= 0 ? (this.usingTimeBank ? this.deadline - this.bankStarted : this.deadline - this.turnStarted) : 0,
      usingTimeBank: this.usingTimeBank,
      seats, me: my, result: this.lastResult,
      permanent: this.permanent, name: this.name,
      blindUp: this.blindsEvery ? {
        every: this.blindsEvery, level: this.blindLevel + 1,
        handsToNextLevel: this.blindsEvery - (this.handNo % this.blindsEvery),
        nextSb: this.baseBlinds[0] * BLIND_STEPS[Math.min(BLIND_STEPS.length - 1, this.blindLevel + 1)],
        nextBb: this.baseBlinds[1] * BLIND_STEPS[Math.min(BLIND_STEPS.length - 1, this.blindLevel + 1)],
      } : null,
      tour: this.tour ? {
        item: this.tour.item, level: this.tour.level + 1,
        handsToNextLevel: this.tour.handsPerLevel - (this.handNo % this.tour.handsPerLevel),
        nextSb: TOUR_LEVELS[Math.min(TOUR_LEVELS.length - 1, this.tour.level + 1)][0],
        nextBb: TOUR_LEVELS[Math.min(TOUR_LEVELS.length - 1, this.tour.level + 1)][1],
        playersLeft: this.players().filter((x) => !x.busted).length,
        finished: this.tour.finished,
        places: this.tour.finished ? this.tour.places.slice().sort((a, b) => a.place - b.place).map((x) => ({ name: x.name, place: x.place })) : [],
      } : null,
    };
  }

  destroy() { clearTimeout(this.timer); clearTimeout(this.flowTimer); clearTimeout(this.pauseTimer); }
}

module.exports = { Table, MAX_SEATS, FREE_FOR_FRIENDS, BOT_COMPANY };
