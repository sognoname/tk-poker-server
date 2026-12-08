'use strict';
// Daily missions: three a day (easy, medium, hard), the same day for everybody, a different set for every player.
// Each one pays chips and stars; the stars add up for good and unlock profile extras (photo frames, profile backgrounds).
const crypto = require('crypto');

/** kind → what counts; target = how many times; min = extra condition (big pot in big blinds) */
const POOL = {
  easy: [
    { kind: 'play', target: 10 }, { kind: 'win', target: 1 }, { kind: 'showdown', target: 2 }, { kind: 'spin', target: 5 },
  ],
  medium: [
    { kind: 'play', target: 25 }, { kind: 'win', target: 4 }, { kind: 'winShow', target: 2 }, { kind: 'twoPair', target: 2 }, { kind: 'slotWin', target: 3 },
  ],
  hard: [
    { kind: 'win', target: 8 }, { kind: 'bigPot', target: 1, min: 30 }, { kind: 'straight', target: 1 }, { kind: 'play', target: 50 }, { kind: 'winShow', target: 5 },
  ],
};
const TIERS = ['easy', 'medium', 'hard'];
const REWARD = { easy: { chips: 3000, stars: 1 }, medium: { chips: 6000, stars: 2 }, hard: { chips: 10000, stars: 3 } }; // chips in 1/100

/** Profile extras and the number of stars that unlocks each (for good). */
const FRAMES = [
  { id: 'f_emerald', stars: 6 }, { id: 'f_fire', stars: 15 }, { id: 'f_neon', stars: 28 }, { id: 'f_rainbow', stars: 45 }, { id: 'f_royal', stars: 66 },
];
const BACKGROUNDS = [
  { id: 'b_navy', stars: 3 }, { id: 'b_ruby', stars: 10 }, { id: 'b_aurora', stars: 21 }, { id: 'b_gold', stars: 36 }, { id: 'b_galaxy', stars: 55 },
];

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
 * What an event adds to each kind. ev = { play, win, showdown, cat (hand category 0..9, only when shown), potBB, spin, slotWin }
 */
function gain(m, ev) {
  switch (m.kind) {
    case 'play': return ev.play || 0;
    case 'win': return ev.win ? 1 : 0;
    case 'showdown': return ev.showdown ? 1 : 0;
    case 'winShow': return ev.win && ev.showdown ? 1 : 0;
    case 'twoPair': return ev.win && ev.cat >= 2 ? 1 : 0;
    case 'straight': return ev.win && ev.cat >= 4 ? 1 : 0;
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

const unlocked = (list, stars) => list.filter((c) => stars >= c.stars).map((c) => c.id);

module.exports = { daily, current, apply, view, REWARD, FRAMES, BACKGROUNDS, unlocked };
