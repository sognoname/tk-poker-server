'use strict';
/* Experience: points for everything a player does; the level comes from them alone (never from winning chips or rating). */

/** what each thing is worth */
const XP = {
  hand: 10, handWin: 15, spin: 2, roulette: 2, slotWin: 3,
  mission: { easy: 100, medium: 200, hard: 300 },
  saper: [40, 80, 150],
  /** pinball: 1 XP per 100 000 points, between 10 and 200 a game */
  tournament: 100, tournamentWin: 500,
  pinball: (score) => Math.max(10, Math.min(200, Math.floor(score / 100000))),
};

/** total XP needed to reach a level: 0, 100, 300, 600, 1000 … (each level costs 100 more than the one before) */
const need = (level) => 50 * level * (level - 1);

/** { level, into, span }: the level, the XP gathered inside it, and how much the whole level takes */
function state(xp) {
  const x = Math.max(0, Math.floor(Number(xp) || 0));
  let level = Math.max(1, Math.floor((1 + Math.sqrt(1 + 8 * x / 100)) / 2));
  while (need(level + 1) <= x) level++;
  while (need(level) > x) level--;
  return { level, into: x - need(level), span: need(level + 1) - need(level) };
}
const levelFor = (xp) => state(xp).level;

/** XP for something the tables or the slot machine report (the same events the missions count) */
function forEvent(ev) {
  let g = 0;
  if (ev.play) g += XP.hand * ev.play;
  if (ev.play && ev.win) g += XP.handWin;
  if (ev.spin) g += XP.spin * ev.spin;
  if (ev.slotWin) g += XP.slotWin;
  return g;
}

module.exports = { XP, need, state, levelFor, forEvent };
