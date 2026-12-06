// Per-kicker field-goal distance model.
//
// Footballguys projects FG counts but never distances, and distance projections
// are not available anywhere Chris can source them. Dutch pays $0.005 per FG
// yard, so distance is worth real money: a 55-yarder pays $0.275 against $0.15
// for a 30-yarder. Haven Hill also scores FGs on distance tiers. Assuming every
// kicker kicks from identical range (the old behavior) throws that away.
//
// Params come from scripts/fit_kicker_distance.py, which fits a career
// attempt-distance profile per kicker and shrinks it toward the league prior in
// proportion to sample size. See that script's docstring for the statistics and
// the limits. Two things worth carrying in your head when reading output:
//
//   1. Bucket-midpoint data caps the measurable spread, so per-kicker deltas
//      are a floor, not a point estimate.
//   2. The stable component is roughly twice as large grouped by kicker as by
//      team (reliability 0.097 vs 0.046), which is why this is keyed on the
//      kicker. Whether a profile travels through a team change is unresolved:
//      only 18 such transitions exist in five seasons, far too few to tell.
//
// This module is pure and league-agnostic. It produces per-event yardages and a
// scalar total; the scoring engine decides what to do with them.

/** Normalize a name for matching: lowercase, strip punctuation and suffixes. */
export function normalizeKickerName(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/&apos;|&#39;/g, "'")
    .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, '')
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build a fast lookup from a params file. Returns null when params are absent
 * so every caller can treat "no model" as a normal case.
 *
 * @param {Object|null} params Parsed kicker_distance_params.json
 * @returns {{ yardsPerMadeFg(name): number, leagueYardsPerMadeFg: number,
 *            has(name): boolean, size: number } | null}
 */
export function buildKickerDistanceLookup(params) {
  if (!params?.kickers) return null;
  const league = params.league_yards_per_made_fg;
  if (!Number.isFinite(league)) return null;

  const mids = params.bucket_midpoints;
  const leagueMadeShare = params.league_made_share;
  if (!mids || !leagueMadeShare) return null;
  const buckets = Object.keys(mids);

  const byName = new Map();
  for (const [name, v] of Object.entries(params.kickers)) {
    if (Number.isFinite(v?.yards_per_made_fg) && v?.made_share) {
      byName.set(normalizeKickerName(name), v);
    }
  }
  // Unknown kicker (rookie, or one with no history) gets the league profile.
  // That is the correct prior, not a failure mode: full shrinkage would land
  // him there anyway.
  const leagueEntry = { yards_per_made_fg: league, made_share: leagueMadeShare };
  const get = name => byName.get(normalizeKickerName(name)) ?? leagueEntry;

  return {
    leagueYardsPerMadeFg: league,
    size: byName.size,
    buckets,
    midpoints: mids,
    has: name => byName.has(normalizeKickerName(name)),
    yardsPerMadeFg: name => get(name).yards_per_made_fg,
    madeShare: name => get(name).made_share,
  };
}

/**
 * Synthesize per-event FG yardages from a made-distance share profile.
 *
 * Allocates `fgm` made kicks across the distance buckets in proportion to the
 * profile and emits the bucket midpoint for each. Using the kicker's own
 * profile (rather than shifting a league-shaped split) is what lets a
 * long-range kicker actually land more kicks in Haven Hill's top distance
 * tier, not just carry a higher average for Dutch's per-yard rule.
 *
 * Allocation uses largest-remainder so the counts sum to exactly round(fgm).
 *
 * @param {number} fgm Projected field goals made.
 * @param {Object<string,number>} madeShare bucket -> share of made kicks
 * @param {Object<string,number>} midpoints bucket -> representative yardage
 * @returns {number[]} per-event yardages, length = round(fgm)
 */
export function synthesizeFgYardages(fgm, madeShare, midpoints) {
  const n = Math.round(fgm);
  if (!(n > 0)) return [];

  const buckets = Object.keys(midpoints);
  const exact = buckets.map(b => n * (madeShare[b] ?? 0));
  const counts = exact.map(Math.floor);
  let remaining = n - counts.reduce((s, c) => s + c, 0);
  // Largest remainder first, so the rounding residual lands where it belongs.
  const order = exact
    .map((e, i) => ({ i, frac: e - Math.floor(e) }))
    .sort((a, b) => b.frac - a.frac);
  for (let j = 0; remaining > 0; j = (j + 1) % order.length) {
    counts[order[j].i]++;
    remaining--;
  }

  const out = [];
  buckets.forEach((b, i) => {
    for (let k = 0; k < counts[i]; k++) out.push(midpoints[b]);
  });
  return out;
}
