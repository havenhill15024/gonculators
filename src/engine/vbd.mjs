// Static Value-Based Drafting (VBD) engine.
//
// Given a set of already-scored players and a league config, compute:
//   - starter counts per position (including flex allocation)
//   - baseline projected points per position
//   - VBD (projected_points - baseline_points) for every player
//
// "Static" means the baselines are computed once at draft start from the
// projection set and roster settings. Baselines do not change as picks come
// in. Dynamic VBD (DVBD) is a later task and belongs in its own module.
//
// League-agnostic: no positions or slot names are hardcoded. Everything is
// derived from config.roster.starters and config.positions. Supports:
//   - Position-locked starter slots (single-position eligible list)
//   - Multi-eligible flex slots (with or without min_per_position)
//   - The three common baseline conventions
//
// Baseline conventions (Joe Bryant / Footballguys terminology):
//   'last_starter'         Nth ranked player, where N = total league
//                          starters at that position. Footballguys Draft
//                          Dominator default. Last starter has VBD = 0.
//   'first_bench'          (N+1)th ranked player. Every starter has strictly
//                          positive VBD.
//   'starters_plus_backup' (N + teams)th ranked player. Assumes each team
//                          drafts one backup at each position. Deepens the
//                          baseline; useful when you want VBD to reflect
//                          real draft depth rather than starters only.
//   'best_of_n'            For leagues with mandatory position minimums
//                          (config.roster.position_limits). See below.
//
// The 'best_of_n' baseline
// ------------------------
// The three conventions above all assume roster construction is discretionary.
// The Dutch league is not: every team MUST draft 3 QB, 3 K, 5 RB, 5 WR, 2 DEF
// and 2 OT in the first 20 rounds, but starts only 1 QB / 1 K / 1 DEF / 1 OT
// and 5 combined RB-WR each week. That breaks both ends of the usual reasoning:
//
//   - last_starter puts the QB baseline at QB8, ignoring that 24 QBs actually
//     come off the board. It understates any position with forced depth.
//   - a drafted-pool baseline (teams x minimum, i.e. QB24) overstates it the
//     other way, because it values a starting QB against a third-stringer who
//     would never start a game.
//
// The real question VBD is asking is "what do I get if I skip this player?"
// If you punt a position you still have to fill its minimum, so you end up
// with the last N drafted there. With T teams each taking N, the punting
// team's slots are D-N+1 .. D (D = T*N).
//
// You then start your best S of those N, where S is that position's weekly
// starter count. VBD's baseline is the MARGINAL starter, so the index is the
// Sth best of the punt team's N, one-based at N*(T-1) + S. Getting S right
// matters: Dutch starts five combined RB-WR while forcing 5 RB and 5 WR onto
// every roster, so a naive "best of N" would compare an elite back against a
// punt team's single best RB rather than against its third-best, and overrate
// the position. With S = 1 (QB, K, DEF, OT) the two collapse to the same thing.
//
// Known conservative bias: the projections are season totals, so "best of N"
// is evaluated on projected season value. In practice you pick the best of
// your N every week, which beats the season-projection best because of
// week-to-week variance and matchups. Modeling that would need per-game
// variance on total dollars, which we do not have. The baseline is therefore
// slightly too generous to the punt strategy, which makes VBD at forced-depth
// positions slightly conservative. Acceptable, and documented rather than
// fudged.
//
// Falls back to the last_starter index at any position with no configured
// minimum, so a league without position_limits behaves exactly as before.
//
// The engine consumes the output of scoreAllPlayers() from scoring.mjs, i.e.
// an array of { player, total, breakdown }. See docs/projections.md for the
// player object shape.

export const BASELINE_STRATEGY = Object.freeze({
  LAST_STARTER: 'last_starter',
  FIRST_BENCH: 'first_bench',
  STARTERS_PLUS_BACKUP: 'starters_plus_backup',
  BEST_OF_N: 'best_of_n',
});

const DEFAULT_STRATEGY = BASELINE_STRATEGY.LAST_STARTER;

/**
 * Compute the total number of league-wide starter slots per position,
 * including flex allocation.
 *
 * Position-locked slots contribute directly. Multi-eligible (flex) slots
 * are allocated in two passes: (a) any min_per_position quotas lock in
 * first, (b) the remaining flex pool is distributed to the top-ranked
 * eligible players across all eligible positions.
 *
 * @param {Array<{player, total}>} scoredPlayers Output of scoreAllPlayers.
 * @param {Object} config League config.
 * @returns {Object<string, number>} { positionCode: starterCount }
 */
export function computeStarterCounts(scoredPlayers, config) {
  const numTeams = config?.draft?.teams;
  if (!Number.isFinite(numTeams) || numTeams <= 0) {
    throw new Error('config.draft.teams must be a positive integer');
  }

  const starterSlots = config?.roster?.starters ?? [];
  const counts = {};
  for (const pos of config.positions ?? []) counts[pos] = 0;

  // Group slots into position-locked and multi-eligible.
  const flexSlots = [];
  for (const slot of starterSlots) {
    const eligible = slot.eligible ?? [];
    if (eligible.length === 1) {
      counts[eligible[0]] = (counts[eligible[0]] ?? 0) + slot.count * numTeams;
    } else if (eligible.length > 1) {
      flexSlots.push({
        eligible: [...eligible],
        minPerPosition: slot.min_per_position ?? {},
        count: slot.count,
        slotName: slot.slot_name,
      });
    }
  }

  // First pass: lock in min_per_position quotas.
  for (const flex of flexSlots) {
    for (const [pos, min] of Object.entries(flex.minPerPosition)) {
      counts[pos] = (counts[pos] ?? 0) + min * numTeams;
    }
  }

  // Second pass: iteratively assign remaining flex slots to the highest-
  // ranked eligible player not yet counted as a starter.
  const byPosition = groupSortedByPosition(scoredPlayers);
  const usedIdx = { ...counts }; // next unclaimed index per position

  for (const flex of flexSlots) {
    const minTotal = Object.values(flex.minPerPosition).reduce((s, x) => s + x, 0);
    const remainingPerTeam = flex.count - minTotal;
    const totalRemaining = remainingPerTeam * numTeams;
    for (let i = 0; i < totalRemaining; i++) {
      let bestPos = null;
      let bestPoints = -Infinity;
      for (const pos of flex.eligible) {
        const list = byPosition[pos] ?? [];
        const idx = usedIdx[pos] ?? 0;
        if (idx < list.length && list[idx].total > bestPoints) {
          bestPoints = list[idx].total;
          bestPos = pos;
        }
      }
      if (bestPos == null) break; // ran out of players; unusual
      counts[bestPos]++;
      usedIdx[bestPos]++;
    }
  }

  return counts;
}

/**
 * Compute the baseline projected points at each position.
 *
 * @param {Array<{player, total}>} scoredPlayers
 * @param {Object} config
 * @param {Object} [opts]
 * @param {string} [opts.strategy] One of BASELINE_STRATEGY values.
 * @returns {{
 *   baselines: Object<string, number>,
 *   starterCounts: Object<string, number>,
 *   baselinePlayers: Object<string, {player, total}>,
 *   strategy: string
 * }}
 */
export function computeBaselines(scoredPlayers, config, opts = {}) {
  // Precedence: explicit call option, then the league config, then the
  // default. Config-driven so adding a league stays a data change.
  const strategy = opts.strategy ?? config?.scoring?.baseline_strategy ?? DEFAULT_STRATEGY;
  if (!Object.values(BASELINE_STRATEGY).includes(strategy)) {
    throw new Error(`Unknown baseline strategy: ${strategy}`);
  }

  const starterCounts = computeStarterCounts(scoredPlayers, config);
  const byPosition = groupSortedByPosition(scoredPlayers);
  const numTeams = config.draft.teams;

  const baselines = {};
  const baselinePlayers = {};

  const positionLimits = config?.roster?.position_limits ?? {};

  for (const [pos, n] of Object.entries(starterCounts)) {
    const list = byPosition[pos] ?? [];
    let idx;
    switch (strategy) {
      case BASELINE_STRATEGY.LAST_STARTER:
        idx = n - 1;
        break;
      case BASELINE_STRATEGY.FIRST_BENCH:
        idx = n;
        break;
      case BASELINE_STRATEGY.STARTERS_PLUS_BACKUP:
        idx = n + numTeams - 1;
        break;
      case BASELINE_STRATEGY.BEST_OF_N: {
        // Mandatory minimum at this position, if the league has one.
        const minN = positionLimits[pos]?.min;
        if (!Number.isFinite(minN) || minN <= 0) {
          idx = n - 1; // no forced depth here: behave as last_starter
          break;
        }
        // The punting team's N players are the last N of the T*N drafted,
        // and it starts its best S of them (S = league starter slots at this
        // position / teams, which is what starterCounts already encodes at
        // league scale). The baseline is the MARGINAL starter, so we want the
        // Sth best of those N, one-based at minN*(T-1) + S. Zero-based:
        const startersPerTeam = Math.max(1, Math.round(n / numTeams));
        idx = minN * (numTeams - 1) + startersPerTeam - 1;
        // Never shallower than the last-starter baseline. Guards a league
        // whose minimum is smaller than its starter count at a position.
        if (idx < n - 1) idx = n - 1;
        break;
      }
    }
    // Clamp into range. If the projection set doesn't have enough players
    // at a position to reach the ideal baseline index, fall back to the
    // last available player. If N is zero (position not rostered), baseline
    // is zero and no baseline player is recorded.
    if (n <= 0 || list.length === 0) {
      baselines[pos] = 0;
      continue;
    }
    if (idx < 0) idx = 0;
    if (idx >= list.length) idx = list.length - 1;
    baselines[pos] = list[idx].total;
    baselinePlayers[pos] = list[idx];
  }

  return { baselines, starterCounts, baselinePlayers, strategy };
}

/**
 * Compute VBD for every player. Returns the baseline metadata plus a new
 * array of scored players annotated with vbd, positionRank, and baseline.
 * Does not mutate the input array.
 *
 * @param {Array<{player, total}>} scoredPlayers
 * @param {Object} config
 * @param {Object} [opts] Passed through to computeBaselines.
 * @returns {{
 *   players: Array<{player, total, vbd, positionRank, baseline}>,
 *   baselines: Object<string, number>,
 *   starterCounts: Object<string, number>,
 *   baselinePlayers: Object<string, {player, total}>,
 *   strategy: string
 * }}
 */
export function computeVBD(scoredPlayers, config, opts = {}) {
  const { baselines, starterCounts, baselinePlayers, strategy } =
    computeBaselines(scoredPlayers, config, opts);

  // Positional VBD multipliers (commercial-tool convention). K and DEF
  // projections have high year-over-year variance and their paper VBD
  // overstates real draft value, so most tools scale them down. Defaults
  // to 1.0 for any position not listed. Config sets these under
  // scoring.vbd_multipliers, e.g. { "K": 0.5, "DEF": 0.5 }. opts.multipliers
  // overrides the config value at call time (used mainly for tests).
  const configMultipliers = config?.scoring?.vbd_multipliers ?? {};
  const multipliers = { ...configMultipliers, ...(opts.multipliers ?? {}) };

  const byPosition = groupSortedByPosition(scoredPlayers);
  const rankById = new Map();
  for (const [pos, list] of Object.entries(byPosition)) {
    list.forEach((s, i) => rankById.set(s.player.id, i + 1));
  }

  const players = scoredPlayers.map(s => {
    const pos = s.player.position;
    const baseline = baselines[pos] ?? 0;
    const rawVbd = s.total - baseline;
    const mult = multipliers[pos] ?? 1.0;
    return {
      ...s,
      vbd: round3(rawVbd * mult),
      vbdRaw: round3(rawVbd),
      vbdMultiplier: mult,
      positionRank: rankById.get(s.player.id) ?? null,
      baseline,
    };
  });

  return { players, baselines, starterCounts, baselinePlayers, strategy, multipliers };
}

// ---------- helpers ----------

function groupSortedByPosition(scoredPlayers) {
  const by = {};
  for (const s of scoredPlayers) {
    const pos = s.player.position;
    if (!by[pos]) by[pos] = [];
    by[pos].push(s);
  }
  for (const pos of Object.keys(by)) {
    by[pos].sort((a, b) => b.total - a.total);
  }
  return by;
}

// Match scoring.mjs, which rounds totals to 3 decimals. Haven Hill scores in
// whole points so 2 vs 3 decimals is identical there, but the Dutch league
// scores in dollars where the smallest real unit is the half-cent ($0.005 per
// FG yard) and the modeled per-game bonuses are fractional. Rounding VBD to
// cents was quantizing that away and manufacturing ties, which then fed
// garbage adjacent-gap values into the tier engine.
function round3(n) {
  return Math.round(n * 1000) / 1000;
}
