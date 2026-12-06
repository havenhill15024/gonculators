// Consistency: who you can rely on, as distinct from who scores the most.
//
// WHY NOT COEFFICIENT OF VARIATION
//
// CV is the obvious metric and it gets this backwards. A kicker averaging
// $0.80 with a $0.30 standard deviation has a worse CV than one averaging
// $0.30 with a $0.10 deviation, and he is plainly the better kicker. CV
// punishes a player for scoring well, because a big week raises the variance
// exactly as much as a bad week does.
//
// What the owner actually cares about is the bad weeks. The lineup is nine
// slots deep out of a roster of twenty-five, so one position laying an egg is
// not diluted by anything. The metric therefore has to be one-sided: penalise
// shortfalls, ignore surpluses.
//
// WHAT PAR IS, AND WHY IT MOVES
//
// Every measure below is taken against POSITIONAL PAR, the median score among
// division starters at that position IN THAT WEEK. Not a fixed threshold.
// $0.50 from a kicker in a week when kickers averaged $0.30 is a good week;
// the same $0.50 in a week when they averaged $0.80 is a bad one. A fixed line
// would call both the same and would quietly rank whole positions against each
// other rather than ranking players within a position.
//
// WHICH WEEKS COUNT
//
// Only weeks the player actually played. Byes and did-not-plays are excluded
// from every denominator, matching the COUNT()/A convention in Chris's
// spreadsheet. Availability is reported separately and deliberately: being
// injury-prone and being streaky are different problems, and a single blended
// number hides both.

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function round(n, places = 3) {
  return n == null || !Number.isFinite(n) ? null : Number(n.toFixed(places));
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Percentile by linear interpolation, the same convention Excel's PERCENTILE
 * uses, so figures here line up with the spreadsheet they replace.
 */
export function percentile(xs, p) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 1) return s[0];
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

/**
 * Positional par for one week: the median score among division STARTERS at
 * each position.
 *
 * Starters only, on purpose. Including benched players would drag par down
 * toward the replacement level of a deep roster and make almost everyone look
 * reliable. Par is meant to be "what a competent owner got out of this slot
 * this week".
 *
 * @param {object} weekly parsed weeklyResults
 * @param {Array<string>} divisionIds franchise ids forming the peer group
 * @param {(playerId: string) => string|null} positionOf
 * @returns {Map<string, number>} position -> par
 */
export function positionalPar(weekly, divisionIds, positionOf) {
  const byPosition = new Map();
  for (const fid of divisionIds) {
    const f = weekly.byFranchise.get(String(fid));
    if (!f?.scored) continue;
    for (const p of f.players) {
      if (!p.started || p.score == null) continue;
      const pos = positionOf(p.playerId);
      if (!pos) continue;
      if (!byPosition.has(pos)) byPosition.set(pos, []);
      byPosition.get(pos).push(p.score);
    }
  }
  const par = new Map();
  for (const [pos, scores] of byPosition) par.set(pos, median(scores));
  return par;
}

/**
 * Consistency metrics for one player across the season so far.
 *
 * @param {Array<{week, status, score, par}>} weeks every week the player has
 *        been on the roster. status is the classifyPlayerWeek vocabulary:
 *        'played' | 'bye' | 'did_not_play' | 'pending'.
 * @param {object} config league config; reads in_season.consistency
 */
export function playerConsistency(weeks, config) {
  const tune = config?.in_season?.consistency ?? {};
  const floorPct = tune.floor_percentile ?? 20;
  const lambda = tune.downside_lambda ?? 0.5;
  const recentN = tune.recent_form_weeks ?? 4;

  const played = weeks.filter(w => w.status === 'played' && w.score != null);
  const scores = played.map(w => w.score);

  // Availability counts only weeks the player COULD have played. A bye is not
  // a fitness problem and a pending week has not happened yet, so neither
  // belongs in the denominator.
  const couldHavePlayed = weeks.filter(w => w.status === 'played' || w.status === 'did_not_play');
  const missed = couldHavePlayed.length - played.length;

  const withPar = played.filter(w => w.par != null);
  const shortfalls = withPar.filter(w => w.score < w.par).map(w => w.par - w.score);
  const downsideDeviation = withPar.length
    ? Math.sqrt(shortfalls.reduce((t, d) => t + d * d, 0) / withPar.length)
    : null;

  const avg = mean(scores);
  const recent = played.slice(-recentN).map(w => w.score);

  return {
    weeksPlayed: played.length,
    weeksMissed: missed,
    weeksOnBye: weeks.filter(w => w.status === 'bye').length,
    total: round(scores.reduce((a, b) => a + b, 0)),
    perWeek: round(avg),
    best: scores.length ? round(Math.max(...scores)) : null,
    worst: scores.length ? round(Math.min(...scores)) : null,
    floor: round(percentile(scores, floorPct)),
    // Share of played weeks at or above positional par.
    reliability: withPar.length ? round(withPar.filter(w => w.score >= w.par).length / withPar.length) : null,
    downsideDeviation: round(downsideDeviation),
    // The headline. Mean, less a one-sided penalty for falling short of par.
    value: avg != null && downsideDeviation != null ? round(avg - lambda * downsideDeviation) : round(avg),
    recentForm: recent.length ? round(mean(recent)) : null,
    recentWeeks: recent.length,
    // Reported apart from consistency, never blended into it.
    availability: couldHavePlayed.length ? round(played.length / couldHavePlayed.length) : null,
    lambda,
  };
}

/**
 * Rank a set of players within their position.
 *
 * Ranking across positions would be meaningless here: Dutch kickers outscore
 * receivers most weeks, so a single table would just sort by position.
 */
export function rankWithinPosition(players, key = 'value') {
  const byPos = new Map();
  for (const p of players) {
    const pos = p.position ?? '?';
    if (!byPos.has(pos)) byPos.set(pos, []);
    byPos.get(pos).push(p);
  }
  for (const list of byPos.values()) {
    list.sort((a, b) => (b.consistency?.[key] ?? -Infinity) - (a.consistency?.[key] ?? -Infinity));
    list.forEach((p, i) => {
      p.positionRank = i + 1;
      p.positionCount = list.length;
    });
  }
  return players;
}
