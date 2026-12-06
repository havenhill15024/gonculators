// Positional strength: where the roster is strong or weak against other teams.
//
// THREE DEPARTURES FROM COMPARING AGAINST THAT WEEK'S OPPONENT
//
// 1. IT MEASURES THE ROOM, NOT THE LINEUP.
//    Ranking on what you STARTED conflates two unrelated things. Starting the
//    wrong kicker shows up as a weak kicker group even when the best kicker
//    score in the division was sitting on your bench. That is a decision
//    problem, and benchGapContext in standings.mjs already measures it. Here
//    the figure is the BEST AVAILABLE score at each position group, which
//    isolates the asset question: do I need a better player, or do I need to
//    pick better? Started output is reported alongside, never mixed in.
//
//    Best available is taken from MFL's own `optimal` lineup for the week, so
//    there is no second optimizer to keep honest and it agrees by construction
//    with the bench-gap figures.
//
// 2. IT USES TWO REFERENCE GROUPS, BECAUSE THERE ARE TWO OBJECTIVES.
//    The seven division rivals are the right comparison for SEEDING, since
//    standings points come from outscoring them. All sixty-four owners are the
//    right comparison for MONEY, since Breakeven is the pool mean, and the
//    pool gives eight times the sample. They will sometimes disagree, and that
//    disagreement is information.
//
// 3. IT NORMALISES BY THE SPREAD, NOT JUST THE MEAN.
//    $0.30 above average means something very different at kicker, where every
//    starter scores every week, than at receiver, where the median starter in
//    a flat-TD league posts zero. A percentile against the pool answers "how
//    good is this group" in a way a raw dollar delta cannot.
//
// HONESTY ABOUT SAMPLE SIZE
//
// These figures stabilise at wildly different rates by position. Kickers,
// offensive teams and defenses score something every week. Backs and receivers
// either find the end zone or post $0.00, so that block takes most of a season
// to say anything. Rather than hardcode a waiting period per position, every
// delta is reported with the standard error of its own weekly variation, and
// flagged as not yet distinguishable from zero when it is smaller than that.
// With one week there is no variation to measure and everything reads unsettled,
// which is the correct answer.

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function round(n, places = 3) {
  return n == null || !Number.isFinite(n) ? null : Number(n.toFixed(places));
}

function stdev(xs) {
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((t, x) => t + (x - m) ** 2, 0) / (xs.length - 1));
}

/**
 * The lineup slots, as position GROUPS, taken from the league config.
 *
 * Derived rather than hardcoded so a league with different slots needs no code
 * change. For Dutch this yields QB, K, DEF, OT and the five-deep RB/WR block,
 * which are exactly the five rows of Chris's old Strength sheet. RB and WR are
 * deliberately NOT split: they share slots, so splitting them would invent a
 * distinction the lineup rules do not make.
 */
export function positionGroups(config) {
  return (config?.roster?.starters ?? []).map(s => ({
    name: s.slot_name,
    eligible: s.eligible ?? [],
    count: s.count ?? 1,
  }));
}

/** Which group a position belongs to, or null if it fills no starting slot. */
export function groupOf(position, groups) {
  return groups.find(g => g.eligible.includes(position))?.name ?? null;
}

/**
 * Split one franchise's week into per-group dollars, two ways.
 *
 * @returns {{best: Object, started: Object}} group name -> dollars
 */
export function franchiseWeekByGroup(weekly, franchiseId, positionOf, groups) {
  const f = weekly.byFranchise.get(String(franchiseId));
  const empty = Object.fromEntries(groups.map(g => [g.name, 0]));
  if (!f?.scored) return { best: null, started: null };

  const scoreOf = id => f.players.find(p => p.playerId === id)?.score ?? 0;
  const tally = ids => {
    const out = { ...empty };
    for (const id of ids) {
      const g = groupOf(positionOf(id), groups);
      if (g) out[g] += scoreOf(id);
    }
    // Floating point: dollars are two and three decimal places, and summing
    // five receiver scores drifts enough to show up in a table.
    for (const k of Object.keys(out)) out[k] = round(out[k]);
    return out;
  };

  return { best: tally(f.optimal), started: tally(f.starters) };
}

/**
 * One week of positional strength for one franchise.
 *
 * @param {Array<string>} divisionIds the seeding peer group (excluding me)
 * @param {Array<string>} poolIds every scored franchise (excluding me)
 */
export function weekStrength(weekly, franchiseId, { positionOf, groups, divisionIds, poolIds }) {
  const me = franchiseWeekByGroup(weekly, franchiseId, positionOf, groups);
  if (!me.best) return null;

  const others = ids => ids
    .filter(id => id !== String(franchiseId))
    .map(id => franchiseWeekByGroup(weekly, id, positionOf, groups).best)
    .filter(Boolean);

  const divisionBests = others(divisionIds);
  const poolBests = others(poolIds);

  const rows = groups.map(g => {
    const mine = me.best[g.name];
    const div = divisionBests.map(b => b[g.name]);
    const pool = poolBests.map(b => b[g.name]);
    const poolSorted = [...pool].sort((a, b) => a - b);
    const below = poolSorted.filter(v => v < mine).length;
    const equal = poolSorted.filter(v => v === mine).length;
    const sd = stdev(pool);

    return {
      group: g.name,
      slots: g.count,
      best: mine,
      started: me.started[g.name],
      // What the week's lineup call cost at this position specifically.
      leftOnBench: round(mine - me.started[g.name]),
      divisionMean: round(mean(div)),
      vsDivision: round(mine - mean(div)),
      poolMean: round(mean(pool)),
      vsPool: round(mine - mean(pool)),
      // Midpoint convention so ties do not systematically flatter or punish.
      poolPercentile: pool.length ? round((below + equal / 2) / pool.length, 3) : null,
      poolSd: round(sd),
      z: sd ? round((mine - mean(pool)) / sd, 2) : null,
    };
  });

  return { week: weekly.week, rows };
}

/**
 * Season-to-date strength, with an honest read on whether it means anything.
 *
 * The verdict is driven by the standard error of the franchise's OWN weekly
 * deltas rather than a fixed number of weeks per position. A group whose delta
 * swings between +$1 and -$1 needs far more weeks than one that sits steadily
 * at +$0.20, and the data says which is which without being told.
 */
export function seasonStrength(weeklyStrengths, config) {
  const groups = positionGroups(config);
  const weeks = weeklyStrengths.filter(Boolean);

  const rows = groups.map(g => {
    const cells = weeks.map(w => w.rows.find(r => r.group === g.name)).filter(Boolean);
    const divDeltas = cells.map(c => c.vsDivision).filter(v => v != null);
    const poolDeltas = cells.map(c => c.vsPool).filter(v => v != null);
    const percentiles = cells.map(c => c.poolPercentile).filter(v => v != null);

    const meanPoolDelta = mean(poolDeltas);
    const sd = stdev(poolDeltas);
    const se = sd != null && poolDeltas.length ? sd / Math.sqrt(poolDeltas.length) : null;

    // Not yet distinguishable from average unless the signal clears its own
    // noise. One week has no measurable noise, so it never clears.
    const settled = se != null && meanPoolDelta != null && Math.abs(meanPoolDelta) > se;

    return {
      group: g.name,
      slots: g.count,
      weeks: cells.length,
      bestPerWeek: round(mean(cells.map(c => c.best))),
      startedPerWeek: round(mean(cells.map(c => c.started))),
      leftOnBenchPerWeek: round(mean(cells.map(c => c.leftOnBench))),
      vsDivision: round(mean(divDeltas)),
      vsPool: round(meanPoolDelta),
      poolPercentile: round(mean(percentiles), 3),
      standardError: round(se),
      settled,
      verdict: !settled ? 'unsettled' : meanPoolDelta > 0 ? 'strength' : 'weakness',
      byWeek: cells.map(c => ({ week: weeks.find(w => w.rows.includes(c)).week, best: c.best, vsPool: c.vsPool })),
    };
  });

  // Rank weakest first: this view exists to answer "what should I fix".
  const ranked = [...rows].sort((a, b) => (a.vsPool ?? 0) - (b.vsPool ?? 0));
  ranked.forEach((r, i) => { r.weakestRank = i + 1; });

  return { rows, weeks: weeks.length };
}
