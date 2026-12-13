'use strict';
// Daily missions: three a day (easy, medium, hard), the same day for everybody, a different set for every player.
// Each one pays chips and stars; the stars add up for good and unlock profile extras (photo frames, profile backgrounds).
const crypto = require('crypto');

/** kind → what counts; target = how many times; min = extra condition (big pot in big blinds) */
const POOL = {
  easy: [
    { kind: 'play', target: 30 }, { kind: 'win', target: 6 }, { kind: 'showdown', target: 8 }, { kind: 'spin', target: 25 },
  ],
  medium: [
    { kind: 'play', target: 60 }, { kind: 'win', target: 14 }, { kind: 'winShow', target: 7 }, { kind: 'twoPair', target: 6 },
    { kind: 'slotWin', target: 12 }, { kind: 'allInWin', target: 2 },
  ],
  hard: [
    { kind: 'win', target: 25 }, { kind: 'bigPot', target: 2, min: 50 }, { kind: 'straight', target: 3 }, { kind: 'flush', target: 1 },
    { kind: 'play', target: 100 }, { kind: 'winShow', target: 12 }, { kind: 'allInWin', target: 4 },
  ],
};
const TIERS = ['easy', 'medium', 'hard'];
const REWARD = { easy: { chips: 3000, stars: 1 }, medium: { chips: 6000, stars: 2 }, hard: { chips: 10000, stars: 3 } }; // chips in 1/100

/**
 * Profile extras. Each needs stars from the missions AND a feat at the tables, counted for good from the first hand
 * after the missions came in: feat = which counter, need = how many.
 * Counters: hands, wins, showWins (won at the showdown), allInWins, flush / full / quads / sf (won with at least that hand), pot100 (won a pot of 100 big blinds).
 */
const FRAMES = [
  { id: 'f_emerald', stars: 10, feat: 'wins', need: 50 }, { id: 'f_fire', stars: 25, feat: 'allInWins', need: 10 },
  { id: 'f_neon', stars: 45, feat: 'full', need: 5 }, { id: 'f_rainbow', stars: 70, feat: 'quads', need: 1 },
  { id: 'f_royal', stars: 100, feat: 'sf', need: 1 },
];
const BACKGROUNDS = [
  { id: 'b_navy', stars: 5, feat: 'hands', need: 100 }, { id: 'b_ruby', stars: 18, feat: 'showWins', need: 25 },
  { id: 'b_aurora', stars: 35, feat: 'flush', need: 3 }, { id: 'b_gold', stars: 55, feat: 'pot100', need: 1 },
  { id: 'b_galaxy', stars: 85, feat: 'allInWins', need: 25 },
];

/** What a hand adds to the lifetime counters (null = nothing). ev as in gain(). */
function featGain(ev) {
  if (!ev.play) return null;
  const g = { hands: 1 };
  if (ev.win) {
    g.wins = 1;
    if (ev.showdown) g.showWins = 1;
    if (ev.allIn && ev.showdown) g.allInWins = 1;
    if (ev.cat >= 5) g.flush = 1;
    if (ev.cat >= 6) g.full = 1;
    if (ev.cat >= 7) g.quads = 1;
    if (ev.cat >= 8) g.sf = 1;
    if ((ev.potBB || 0) >= 100) g.pot100 = 1;
  }
  return g;
}
function addFeats(feats, g) {
  const out = { ...(feats || {}) };
  for (const k of Object.keys(g)) out[k] = (out[k] || 0) + g[k];
  return out;
}

/** Today's three missions of a player – always the same for the same player and day. */
function daily(playerId, day) {
  const h = crypto.createHash('sha256').update(`${playerId}|${day}`).digest();
  return TIERS.map((tier, i) => {
    const m = POOL[tier][h[i] % POOL[tier].length];
    return { id: tier, tier, kind: m.kind, target: m.target, ...(m.min ? { min: m.min } : {}), progress: 0, claimed: false };
  });
}

/** The player's missions for `day`: the stored ones while they are from today, otherwise a fresh set. */
function current(p, day) {
  if (p.mission_date === day && Array.isArray(p.missions) && p.missions.length === 3) return p.missions;
  return daily(p.id, day);
}

/**
 * What an event adds to each kind. ev = { play, win, showdown, allIn, cat (hand category 0..9, only when shown), potBB, spin, slotWin }
 */
function gain(m, ev) {
  switch (m.kind) {
    case 'play': return ev.play || 0;
    case 'win': return ev.win ? 1 : 0;
    case 'showdown': return ev.showdown ? 1 : 0;
    case 'winShow': return ev.win && ev.showdown ? 1 : 0;
    case 'twoPair': return ev.win && ev.cat >= 2 ? 1 : 0;
    case 'straight': return ev.win && ev.cat >= 4 ? 1 : 0;
    case 'flush': return ev.win && ev.cat >= 5 ? 1 : 0;
    case 'allInWin': return ev.win && ev.allIn && ev.showdown ? 1 : 0;
    case 'bigPot': return ev.win && (ev.potBB || 0) >= (m.min || 0) ? 1 : 0;
    case 'spin': return ev.spin || 0;
    case 'slotWin': return ev.slotWin ? 1 : 0;
    default: return 0;
  }
}

/** Applies an event; returns the new list, or null when nothing moved. */
function apply(list, ev) {
  let moved = false;
  const out = list.map((m) => {
    if (m.claimed || m.progress >= m.target) return m;
    const g = gain(m, ev);
    if (!g) return m;
    moved = true;
    return { ...m, progress: Math.min(m.target, m.progress + g) };
  });
  return moved ? out : null;
}

function view(list) {
  return list.map((m) => ({ ...m, done: m.progress >= m.target, chips: REWARD[m.tier].chips, stars: REWARD[m.tier].stars }));
}

const open = (c, stars, feats) => stars >= c.stars && ((feats || {})[c.feat] || 0) >= c.need;
const unlocked = (list, stars, feats) => list.filter((c) => open(c, stars, feats)).map((c) => c.id);
/** Every extra with its price in gems (`stars`) and whether the player owns it – for the phone. Extras are bought, nothing else is needed. */
const extras = (owned) => [...FRAMES, ...BACKGROUNDS].map((c) => ({ id: c.id, stars: c.stars, feat: '', need: 0, have: 0, open: (owned || []).includes(c.id) }));
const price = (id) => { const c = [...FRAMES, ...BACKGROUNDS].find((x) => x.id === id); return c ? c.stars : null; };

module.exports = { daily, current, apply, view, REWARD, FRAMES, BACKGROUNDS, unlocked, extras, price, featGain, addFeats };
