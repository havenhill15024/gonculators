// What the rest of the season's bye weeks do to the lineup.
//
// WHY THIS EXISTS
//
// The waiver board looks exactly one week ahead. Its "gap" route asks whether
// THIS week's lineup has a slot that cannot be filled, which is the right
// question for a claim being made today and the wrong one for planning.
//
// Chris found the hole in week 7: Brock Purdy is on bye in week 8 and the
// board had nothing to say about it, because in week 7 the lineup is fine. The
// same blindness hid a second thing. He was considering C.J. Stroud as cover
// for that bye, and Houston's bye is ALSO week 8, so the claim would have
// bought a quarterback who is unavailable in the only week he was wanted. A
// one-week view cannot catch that; a forward scan catches it immediately.
//
// WHAT THIS IS NOT
//
// It is not a new reason to spend a claim. A bye eight weeks out is not a
// reason to act now: the free agent pool turns over every week, and spending a
// rationed pickup in October to patch a December afternoon is exactly the
// premature move the scarcity bar exists to prevent. So this reports, and only
// an IMMINENT hole feeds the claim logic. The distinction is deliberate.
//
// VALUES
//
// The caller supplies valueOf(player). For forward weeks that should be a
// season average rather than this week's projection, because the question
// spans months. Passing the weekly projection would price week 14 off one
// Sunday's matchup, which is worse than not asking.

import { optimalLineup } from './lineup.mjs';

/**
 * Who is actually available in a given week.
 *
 * A player whose club is on bye cannot be started. Anyone the caller has
 * already valued at null is carrying no usable estimate and is left in with a
 * zero, so he fills a slot rather than silently emptying it: "my worst man
 * starts" and "I have nobody" are different answers and the second one is the
 * only one worth acting on.
 */
export function availableInWeek(roster, week, byeWeeks = {}) {
  return roster
    .filter(p => byeWeeks[p.team] !== week)
    .map(p => ({ ...p, projected: Number.isFinite(p.value) ? p.value : 0 }));
}

/**
 * Week-by-week lineup strength for the rest of the season.
 *
 * `loss` is measured against the same roster with nobody on bye, so it isolates
 * the bye's cost from the roster simply being thin. `unfilled` is the harder
 * problem: a slot with no eligible body at all.
 *
 * @param {Array} roster      [{playerId, name, position, team, value}]
 * @param {Array} starters    the league's starting slots
 * @param {object} byeWeeks   team -> bye week
 * @param {number} from       first week to scan (usually the week ahead)
 * @param {number} to         last week of the regular season
 */
export function byeOutlook({ roster = [], starters = [], byeWeeks = {}, from = 1, to = 18 } = {}) {
  const fullStrength = optimalLineup(
    roster.map(p => ({ ...p, projected: Number.isFinite(p.value) ? p.value : 0 })), starters);

  const weeks = [];
  for (let week = from; week <= to; week++) {
    const live = availableInWeek(roster, week, byeWeeks);
    const lu = optimalLineup(live, starters);
    const onBye = roster.filter(p => byeWeeks[p.team] === week);

    // Which POSITIONS got worse, not which slots.
    //
    // Comparing slot by slot looked right and was wrong. When a man is lost,
    // the optimizer re-solves the whole lineup, so a player still starting can
    // move from FLEX into RB. The slot comparison then reads "RB: Bijan
    // Robinson -> Quinshon Judkins (-10.9)" in a week when no running back is
    // on bye at all, because Bijan simply moved. That phantom hole opened the
    // claim route for every free agent back in the league.
    //
    // Summing each position's contribution to the starting lineup is immune to
    // the shuffle: it asks how much the position is giving, which is what the
    // question was.
    const byPosition = lineup => {
      const m = new Map();
      for (const l of lineup) {
        if (!l.player) continue;
        const pos = l.player.position;
        m.set(pos, (m.get(pos) ?? 0) + (l.projected ?? 0));
      }
      return m;
    };
    const was = byPosition(fullStrength.lineup);
    const now = byPosition(lu.lineup);
    const degraded = [];
    for (const [pos, before] of was) {
      const drop = Number((before - (now.get(pos) ?? 0)).toFixed(3));
      if (drop <= 0.0005) continue;
      const lost = onBye.filter(p => p.position === pos).map(p => p.name);
      degraded.push({
        slot: pos,
        was: lost.join(', ') || null,
        now: null,
        drop,
      });
    }
    weeks.push({
      week,
      total: Number(lu.total.toFixed(3)),
      loss: Number((fullStrength.total - lu.total).toFixed(3)),
      unfilled: lu.unfilled,
      onBye: onBye.map(p => ({ name: p.name, position: p.position, team: p.team })),
      degraded: degraded.sort((a, b) => b.drop - a.drop),
    });
  }
  return { fullStrength: Number(fullStrength.total.toFixed(3)), weeks };
}

/**
 * The weeks worth doing something about.
 *
 * An unfillable slot always qualifies. Otherwise the loss has to clear a
 * threshold, which defaults to the league's own noise band so that a bye
 * costing less than the projections can measure is not treated as a problem.
 */
export function byeTrouble(outlook, { threshold = 0.05 } = {}) {
  return (outlook?.weeks ?? [])
    .filter(w => w.unfilled.length > 0 || w.loss > threshold)
    .sort((a, b) => (b.unfilled.length - a.unfilled.length) || (b.loss - a.loss));
}

/**
 * Would this free agent help in a bye week, and which?
 *
 * Checks the obvious thing the one-week view cannot: a candidate is no use for
 * a bye he shares. Returns the troubled weeks where the man is available AND
 * plays a position that actually degraded, each with what the slot lost.
 */
export function coversBye(candidate, trouble = [], byeWeeks = {}) {
  const out = [];
  for (const w of trouble) {
    if (byeWeeks[candidate.team] === w.week) continue;      // on bye himself
    const hit = w.degraded.filter(d => slotTakes(d.slot, candidate.position));
    const empty = w.unfilled.filter(s => slotTakes(s, candidate.position));
    if (!hit.length && !empty.length) continue;
    // What a replacement could actually win back, capped at the week's net
    // loss.
    //
    // The per-position drops are gross and do not sum to the net, because when
    // a tight end is lost a running back slides into the flex and absorbs part
    // of it. Losing a 16-point tight end from a lineup that drops 5 means a
    // replacement is worth at most 5, not 16. Reporting the gross figure made
    // every bye look like a crisis.
    out.push({
      week: w.week,
      fillsEmptySlot: empty.length > 0,
      recovers: Number(Math.min(
        hit.reduce((m, d) => Math.max(m, d.drop), 0),
        w.loss,
      ).toFixed(3)),
    });
  }
  return out;
}

/**
 * Does a slot name accept this position?
 *
 * expandSlots writes a dedicated slot as "RB/WR (RB)" and an open one as
 * "RB/WR", so the position is matched against the whole label rather than
 * parsed out of it.
 */
function slotTakes(slot, position) {
  if (!slot || !position) return false;
  return String(slot).split(/[^A-Za-z]+/).filter(Boolean).includes(position);
}
