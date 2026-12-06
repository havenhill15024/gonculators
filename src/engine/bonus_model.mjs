// Yardage-bonus game model -> tier_hits generator.
//
// Converts a player's projected season yardage into the expected number of
// games they clear each bonus threshold, and writes those expected counts
// into player.tier_hits. The scoring engine already consumes tier_hits for
// exact per-bucket scoring (see docs/projections.md), so this replaces the
// naive per-game-average step function for the yardage bonuses.
//
// Model (fit in scripts/fit_bonus_model.py, params in
// data/current_season/bonus_model_params.json):
//
//   expected_games_over(T) = G * Phi( (total/G - T) / s )
//
// where G = games played (projected), total = projected season yards for the
// stat, T = threshold, s = position/stat game-to-game spread, Phi = standard
// normal CDF. For a rule's ascending tier thresholds [T1, T2, ...] the
// exclusive per-bucket counts are:
//
//   bucket(Ti) = expected_over(Ti) - expected_over(T(i+1))   (top tier: just expected_over)
//
// which is exactly what tier_hits expects: { T1: n_in_[T1,T2), T2: n_in_[T2,inf) }.
// Counts are expected values (fractional) and yield expected bonus points.
//
// League-agnostic. The function reads the loaded config's tiered per_game
// yardage rules and applies the model to any (position, stat) pair for which
// a fitted group exists. Rules with stat_is_rate (e.g. completion %) and
// per_event rules (e.g. FG distance) are left untouched. Players/positions
// without a fitted group fall back to the engine's existing behavior.

const GAMES_DEFAULT = 17;

// Map canonical stat keys to the short codes used in the params file.
const STAT_SHORT = {
  receiving_yards: 'rec',
  rushing_yards: 'rush',
  passing_yards: 'pass',
};

export function normalCdf(z) {
  // Abramowitz & Stegun 7.1.26 erf approximation.
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
  const cdf = 0.5 * (1 + Math.sign(z) * y);
  return cdf;
}

/**
 * Find the fitted group for a (position, stat) pair, e.g. WR + receiving_yards
 * -> "WR_rec". Returns the group object from params or null.
 */
function groupFor(position, stat, params) {
  const short = STAT_SHORT[stat];
  if (!short) return null;
  const key = `${position}_${short}`;
  return params?.groups?.[key] ?? null;
}

/**
 * Compute the expected per-bucket tier_hits for one rule and one player.
 * Returns an object keyed by threshold, or null if the model does not apply.
 */
export function expectedTierHitsForRule(player, rule, params) {
  const group = groupFor(player.position, rule.stat, params);
  if (!group) return null;

  const games = player.games_played ?? GAMES_DEFAULT;
  if (games <= 0) return null;
  const total = player.stats?.[rule.stat] ?? 0;
  const perGame = total / games;
  const s = group.spread_s;

  // Thresholds ascending. A `tiered` rule carries rule.tiers; a
  // `threshold_bonus` rule is the single-threshold sugar for the same thing
  // and carries rule.at_least. The scoring engine reads tier_hits identically
  // for both, so one code path covers them.
  const thresholds = Array.isArray(rule.tiers)
    ? rule.tiers.map(t => t.at_least)
    : [rule.at_least];
  const expectedOver = thresholds.map(T => games * normalCdf((perGame - T) / s));

  const hits = {};
  for (let i = 0; i < thresholds.length; i++) {
    const bucket = i < thresholds.length - 1
      ? expectedOver[i] - expectedOver[i + 1]
      : expectedOver[i];
    hits[thresholds[i]] = Math.max(0, round3(bucket));
  }
  return hits;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * Expected number of games a per_game conditional_bonus rule fires.
 *
 * The naive engine path evaluates the conditions once at the player's
 * season-average per-game line, which is all-or-nothing: a back averaging
 * 60 rush / 30 rec never sums to 150, so the rule pays $0 for the whole
 * season even though he will post a few balanced 150-yard games. This models
 * the two stats as independent per-game normals (means from the projection,
 * spreads from the same fitted params the yardage tiers use) and integrates
 * the joint probability.
 *
 * Handles the condition vocabulary actually in use:
 *   sum_at_least        { stats: [a, b], value: V }
 *   each_stat_less_than { stats: [a, b], value: L }
 *
 * With both present the region is { a + b >= V, a < L, b < L }, computed by
 * 1-D Simpson quadrature over a:
 *
 *   P = INT(0..L) f_a(x) * [ Phi((L - mb)/sb) - Phi((max(V-x,0) - mb)/sb) ]+ dx
 *
 * Returns the expected game count (a scalar), or null if the rule shape is not
 * recognized or no fitted spread exists for either stat, in which case the
 * caller leaves the rule alone and the engine's existing behavior applies.
 *
 * @returns {number|null}
 */
export function expectedConditionalGames(player, rule, params) {
  if ((rule.scope ?? 'per_game') !== 'per_game') return null;

  const sumCond = rule.conditions?.find(c => c.type === 'sum_at_least');
  const lessCond = rule.conditions?.find(c => c.type === 'each_stat_less_than');
  if (!sumCond || !Array.isArray(sumCond.stats) || sumCond.stats.length !== 2) return null;
  // Any condition type we do not model means we cannot trust the result.
  const known = new Set(['sum_at_least', 'each_stat_less_than']);
  if ((rule.conditions ?? []).some(c => !known.has(c.type))) return null;

  const games = player.games_played ?? GAMES_DEFAULT;
  if (games <= 0) return null;

  const [statA, statB] = sumCond.stats;
  const groupA = groupFor(player.position, statA, params);
  const groupB = groupFor(player.position, statB, params);
  if (!groupA || !groupB) return null;

  const V = sumCond.value;
  // No upper bound means integrate far enough out that the tail is negligible.
  const L = lessCond ? lessCond.value : Infinity;

  const mA = (player.stats?.[statA] ?? 0) / games;
  const mB = (player.stats?.[statB] ?? 0) / games;
  const sA = groupA.spread_s;
  const sB = groupB.spread_s;

  const upper = Number.isFinite(L) ? L : mA + 6 * sA;
  const pdfA = x => Math.exp(-((x - mA) ** 2) / (2 * sA * sA)) / (sA * Math.sqrt(2 * Math.PI));
  const bAllowed = Number.isFinite(L) ? normalCdf((L - mB) / sB) : 1;

  const inner = x => {
    const need = Math.max(V - x, 0);
    const p = bAllowed - normalCdf((need - mB) / sB);
    return p > 0 ? pdfA(x) * p : 0;
  };

  const prob = simpson(inner, 0, upper, 240);
  if (!Number.isFinite(prob) || prob <= 0) return 0;
  return round3(games * prob);
}

/** Composite Simpson's rule. n must be even. */
function simpson(f, a, b, n) {
  if (b <= a) return 0;
  const h = (b - a) / n;
  let sum = f(a) + f(b);
  for (let i = 1; i < n; i++) {
    sum += f(a + i * h) * (i % 2 === 0 ? 2 : 4);
  }
  return (h / 3) * sum;
}

/**
 * Populate tier_hits on players from the bonus model. Non-mutating: returns
 * cloned players. Only fills tiered per_game yardage rules (skips stat_is_rate
 * and per_event). Respects any tier_hits already present on a player (e.g.
 * hand-entered historical counts) and does not overwrite them.
 *
 * @param {Array} players Canonical players (adjusted stats already applied).
 * @param {Object} config League config.
 * @param {Object} params Parsed bonus_model_params.json.
 * @param {Object} [opts]
 * @returns {{ players: Array, report: Array }}
 */
export function applyBonusModel(players, config, params, opts = {}) {
  const rules = (config?.scoring?.rules ?? []).filter(r =>
    (r.type === 'tiered' || r.type === 'threshold_bonus')
    && (r.scope ?? 'per_game') === 'per_game'
    && !r.stat_is_rate
    && STAT_SHORT[r.stat]
  );

  const out = players.map(p => ({
    ...p,
    stats: { ...(p.stats ?? {}) },
    tier_hits: { ...(p.tier_hits ?? {}) },
  }));

  const conditionalRules = (config?.scoring?.rules ?? []).filter(r =>
    r.type === 'conditional_bonus' && (r.scope ?? 'per_game') === 'per_game'
  );

  const report = [];
  for (const player of out) {
    for (const rule of rules) {
      if (!rule.positions.includes(player.position)) continue;
      if (player.tier_hits[rule.id] !== undefined) continue; // respect manual/pre-existing
      const hits = expectedTierHitsForRule(player, rule, params);
      if (!hits) continue;
      const anyPositive = Object.values(hits).some(v => v > 0);
      player.tier_hits[rule.id] = hits;
      if (anyPositive) {
        report.push({ name: player.name, position: player.position, rule: rule.id, hits });
      }
    }
    for (const rule of conditionalRules) {
      if (!rule.positions.includes(player.position)) continue;
      if (player.tier_hits[rule.id] !== undefined) continue;
      const games = expectedConditionalGames(player, rule, params);
      if (games == null) continue;
      // Scalar (not per-threshold buckets): the scoring engine multiplies it
      // by rule.award.
      player.tier_hits[rule.id] = games;
      if (games > 0) {
        report.push({ name: player.name, position: player.position, rule: rule.id, games });
      }
    }
  }
  return { players: out, report };
}
