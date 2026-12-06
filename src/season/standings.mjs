// Weekly standings: Breakeven, money, standings points, and the division table.
//
// THE TWO SCOREBOARDS
//
// Dutch runs two scoring systems at once and they reward different things.
//
//   MONEY is measured against the whole pool. Weekly winnings are
//   (your earnings - Breakeven) x pool_size, where Breakeven is the mean
//   earnings across all 64 owners that week. Beating your head-to-head
//   opponent pays nothing.
//
//   STANDINGS POINTS are what set playoff seeding: a win, plus two per
//   division owner you outscore, plus a bonus for clearing Breakeven.
//
// A week can go well on one scoreboard and badly on the other. Reporting only
// the head-to-head result, which is what the league site shows most
// prominently, hides the number that actually moves the bank balance.
//
// Everything here reads its constants from config.in_season, so a league with
// different rules needs a config edit rather than a code edit.

import { franchisesInDivision } from './mflIngest.mjs';

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function round(n, places = 3) {
  return n == null ? null : Number(n.toFixed(places));
}

/**
 * Breakeven: the mean score across every franchise that has been scored.
 *
 * Deliberately computed from the feed rather than read from anywhere, because
 * the league site does not publish it in any machine-readable form (the rules
 * doc says the commissioner maintains those figures by hand).
 *
 * Unscored franchises are excluded rather than counted as zero. On a mid-week
 * pull that means this returns null, which is the honest answer: a partial
 * Breakeven is worse than none, since it would make everyone look rich.
 */
export function breakeven(weeklyResults) {
  const scored = [...weeklyResults.byFranchise.values()].filter(f => f.scored);
  if (!scored.length) return null;
  if (scored.length !== weeklyResults.byFranchise.size) return null;
  return mean(scored.map(f => f.score));
}

/**
 * Weekly money for one franchise: (score - Breakeven) x pool size.
 *
 * Returns the components as well as the total, because the total on its own
 * invites the wrong reading. A negative week where you scored well simply
 * means the pool scored better.
 */
export function weeklyMoney(weeklyResults, franchiseId, config) {
  const f = weeklyResults.byFranchise.get(String(franchiseId));
  if (!f?.scored) return null;
  const be = breakeven(weeklyResults);
  if (be == null) return null;

  const poolSize = config?.in_season?.mfl?.pool_size ?? weeklyResults.byFranchise.size;
  return {
    score: f.score,
    breakeven: round(be, 4),
    margin: round(f.score - be),
    poolSize,
    dollars: round((f.score - be) * poolSize, 2),
  };
}

/**
 * Standings points for one franchise in one week.
 *
 * Rules come from config.in_season.standings_points. For Dutch that is 20 for
 * a win, 10 for a tie, 2 per division owner outscored, and 10 for clearing
 * Breakeven, which caps a week at 44.
 */
export function standingsPoints(weeklyResults, franchiseId, league, config) {
  const id = String(franchiseId);
  const f = weeklyResults.byFranchise.get(id);
  if (!f?.scored) return null;

  const rules = config?.in_season?.standings_points ?? {};
  const win = rules.win ?? 0;
  const tie = rules.tie ?? 0;
  const perOwner = rules.per_division_owner_outscored ?? 0;
  const beBonus = rules.breakeven_bonus ?? 0;

  const divisionId = config?.in_season?.mfl?.division_id;
  const peers = franchisesInDivision(league, divisionId)
    .filter(p => p.id !== id)
    .map(p => weeklyResults.byFranchise.get(p.id))
    .filter(p => p?.scored);

  const outscored = peers.filter(p => f.score > p.score).length;
  const be = breakeven(weeklyResults);
  const clearedBreakeven = be != null && f.score >= be;

  const fromResult = f.result === 'W' ? win : f.result === 'T' ? tie : 0;
  const fromPeers = outscored * perOwner;
  const fromBreakeven = clearedBreakeven ? beBonus : 0;

  return {
    result: f.result,
    outscored,
    peerCount: peers.length,
    clearedBreakeven,
    fromResult,
    fromPeers,
    fromBreakeven,
    total: fromResult + fromPeers + fromBreakeven,
    // Useful for sizing how much of a week was actually recoverable.
    maximum: win + peers.length * perOwner + beBonus,
  };
}

/**
 * One week's division table, sorted by score.
 *
 * benchGap is what the owner's own lineup decisions cost: the difference
 * between the best legal lineup available to them and what they started. MFL
 * computes the optimum for a played week, so this is measured, not modelled.
 * Reading it across the whole division is the point: an owner's gap only means
 * something next to what everyone else left behind, since nobody hits the
 * optimum and a league-wide gap of a dollar is the normal cost of not being
 * able to see the future.
 */
export function divisionTable(weeklyResults, league, config) {
  const divisionId = config?.in_season?.mfl?.division_id;
  const be = breakeven(weeklyResults);

  const poolSize = config?.in_season?.mfl?.pool_size ?? weeklyResults.byFranchise.size;

  const rows = franchisesInDivision(league, divisionId).map(fr => {
    const r = weeklyResults.byFranchise.get(fr.id);
    const margin = r?.scored && be != null ? r.score - be : null;
    return {
      id: fr.id,
      name: fr.name,
      owner: fr.owner,
      score: r?.score ?? null,
      optimalScore: r?.optimalScore ?? null,
      benchGap: r?.benchGap ?? null,
      result: r?.result ?? null,
      vsBreakeven: round(margin),
      // Computed here from the UNROUNDED margin. Deriving it in the UI from
      // the rounded vsBreakeven put -$30.08 in the table next to the -$30.10
      // in the summary, which is the kind of disagreement that makes a reader
      // stop trusting every other number on the page.
      money: margin == null ? null : round(margin * poolSize, 2),
    };
  });

  rows.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
  rows.forEach((r, i) => { r.rank = i + 1; });

  const scored = rows.filter(r => r.score != null);
  const gaps = rows.map(r => r.benchGap).filter(g => g != null);

  return {
    week: weeklyResults.week,
    breakeven: round(be, 4),
    rows,
    divisionMean: round(mean(scored.map(r => r.score))),
    meanBenchGap: round(mean(gaps)),
  };
}

/**
 * What a franchise's lineup decisions cost, relative to its peers.
 *
 * `gap` on its own reads as an indictment. `vsDivision` is the honest version:
 * the optimum is hindsight and nobody reaches it, so the recoverable amount is
 * the distance to what a typical owner leaves behind, not the distance to
 * perfection.
 */
export function benchGapContext(weeklyResults, franchiseId, league, config) {
  const table = divisionTable(weeklyResults, league, config);
  const me = table.rows.find(r => r.id === String(franchiseId));
  if (!me || me.benchGap == null) return null;

  const gaps = table.rows.map(r => r.benchGap).filter(g => g != null).sort((a, b) => a - b);
  const poolSize = config?.in_season?.mfl?.pool_size ?? weeklyResults.byFranchise.size;

  return {
    gap: me.benchGap,
    divisionMean: table.meanBenchGap,
    divisionBest: gaps[0],
    // Rank 1 is the owner who left the least behind.
    rank: gaps.indexOf(me.benchGap) + 1,
    of: gaps.length,
    // Positive means the owner left more behind than a typical peer.
    vsDivision: round(me.benchGap - table.meanBenchGap),
    // What closing the gap is worth, in weekly dollars. Shrinking the gap
    // RAISES the score, so both of these are (my gap - target gap) x pool.
    // Against the division mean the figure goes negative for an owner already
    // better than typical, which is the correct reading: there is nothing to
    // recover there.
    dollarsIfAverage: round((me.benchGap - table.meanBenchGap) * poolSize, 2),
    dollarsIfOptimal: round(me.benchGap * poolSize, 2),
  };
}
