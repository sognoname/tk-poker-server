'use strict';
/* Poker bot: Monte-Carlo equity vs random hands + personality-based thresholds. */
const { newDeck } = require('./cards');
const { bestHand, compare } = require('./evaluator');

const NAMES = ['Marek', 'Kasia', 'Zbyszek', 'Agata', 'Rysiek', 'Ola', 'Bogdan', 'Ewelina', 'Janusz', 'Magda', 'Witek', 'Iza'];

const STYLES = [
  { style: 'Skała', tight: 0.85, aggr: 0.35, bluff: 0.05, station: 0.0 },
  { style: 'Rekin', tight: 0.6, aggr: 0.75, bluff: 0.25, station: 0.0 },
  { style: 'Maniak', tight: 0.2, aggr: 0.9, bluff: 0.45, station: 0.1 },
  { style: 'Stacja', tight: 0.3, aggr: 0.2, bluff: 0.05, station: 0.6 },
  { style: 'Solidny', tight: 0.55, aggr: 0.55, bluff: 0.15, station: 0.1 },
];

function randomPersonality(rnd = Math.random) { return { ...STYLES[Math.floor(rnd() * STYLES.length)] }; }

function equity(hole, board, opponents, iters = 300, rnd = Math.random) {
  if (opponents <= 0) return 1;
  const used = new Set([...hole, ...board]);
  const rest = newDeck().filter((c) => !used.has(c));
  let score = 0;
  for (let it = 0; it < iters; it++) {
    // partial shuffle: draw what we need
    const need = opponents * 2 + (5 - board.length);
    for (let i = 0; i < need; i++) {
      const j = i + Math.floor(rnd() * (rest.length - i));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    const fullBoard = board.concat(rest.slice(opponents * 2, need));
    const mine = bestHand(hole.concat(fullBoard)).score;
    let best = 1; let ties = 1;
    for (let o = 0; o < opponents; o++) {
      const s = bestHand([rest[o * 2], rest[o * 2 + 1], ...fullBoard]).score;
      const c = compare(mine, s);
      if (c < 0) { best = 0; break; }
      if (c === 0) ties++;
    }
    if (best) score += 1 / ties;
  }
  return score / iters;
}

/**
 * @param v decision input { hole, board, opponents, pot, toCall, currentBet, minRaiseTo, maxRaiseTo,
 *                           canRaise, canCheck, bigBlind, stack, betNow, phase }
 * @returns {{action:string, amount?:number}}
 */
function decide(p, v, rnd = Math.random) {
  const iters = v.board.length === 0 ? 200 : 300;
  // real opponents rarely all stay in: judge the hand against the 1–3 that usually do
  const n = Math.max(1, Math.min(v.opponents, v.board.length === 0 ? 2 : 3));
  const eq = equity(v.hole, v.board, n, iters, rnd);
  const fair = 1 / (n + 1);
  const potOdds = v.toCall > 0 ? v.toCall / (v.pot + v.toCall) : 0;
  const noise = (rnd() - 0.5) * 0.08;
  const strength = eq + noise;
  const raiseBar = fair * (1.45 + p.tight * 0.7) + (v.board.length === 0 ? 0.02 : 0);
  const stackBB = v.stack / v.bigBlind;

  const raiseTo = (frac) => {
    let to;
    if (v.board.length === 0 && v.currentBet <= v.bigBlind) to = v.bigBlind * (2.5 + rnd() * 1.0 + p.aggr * 0.5);
    else to = v.currentBet + (v.pot + v.toCall) * frac;
    to = Math.round(to / v.bigBlind) * v.bigBlind;
    to = Math.max(v.minRaiseTo, Math.min(v.maxRaiseTo, to));
    if (to >= v.maxRaiseTo * 0.75) to = v.maxRaiseTo;
    return to;
  };

  // short stack: push or fold
  if (v.canRaise && stackBB <= 12 && strength > raiseBar * 0.95) return { action: 'allin' };

  if (v.canRaise && strength > raiseBar) {
    const monster = strength > Math.min(0.9, raiseBar + 0.3);
    if (monster && rnd() < 0.25 * (1 - p.aggr) && v.board.length < 5) {
      return { action: v.canCheck ? 'check' : 'call' }; // slow-play
    }
    if (rnd() < 0.35 + p.aggr * 0.6) return { action: 'raise', amount: raiseTo(0.5 + rnd() * 0.5 + (monster ? 0.3 : 0)) };
  }
  if (v.canCheck) {
    if (v.canRaise && v.board.length > 0 && n <= 2 && rnd() < p.bluff * 0.35) return { action: 'raise', amount: raiseTo(0.4 + rnd() * 0.3) };
    return { action: 'check' };
  }
  // cheap price (up to ~3 big blinds) → bots stay in more often, like real players
  const cheap = v.toCall <= v.bigBlind * 3;
  const callBar = potOdds * (0.85 + p.tight * 0.3) - p.station * 0.15 - (cheap ? 0.06 : 0);
  if (strength >= callBar) return { action: 'call' };
  if (cheap && rnd() < 0.25 - p.tight * 0.15) return { action: 'call' }; // curious call
  if (v.canRaise && v.board.length > 0 && n === 1 && rnd() < p.bluff * 0.12) return { action: 'raise', amount: raiseTo(0.8) };
  return { action: 'fold' };
}

module.exports = { decide, equity, randomPersonality, NAMES };
