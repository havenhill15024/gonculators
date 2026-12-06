// Projection adjustment layer.
//
// Sits between the projection importer and the scoring engine. Takes the
// baseline canonical players (e.g. from importFootballguys) and a data-driven
// adjustments file, and produces adjusted players plus an audit report.
//
// Two adjustment mechanisms:
//   1. Stat-level (primary). Rewrites entries in player.stats via a
//      multiplier and/or additive delta. Applied BEFORE scoring, so PPR,
//      tier bonuses, and everything downstream (VBD, DVBD) recompute
//      correctly. This is the path to prefer for anything that maps to a
//      real stat.
//   2. Points-level (escape hatch). A multiplier and/or delta applied to a
//      player's final scored total AFTER scoring. For gut calls that can't
//      be attributed to a specific stat. Bypasses PPR/tier interactions, so
//      use sparingly.
//
// League-agnostic. Nothing about a specific player or league is hardcoded;
// all adjustments live in the JSON file. The same mechanism carries into the
// Dutch League or any future league, and into in-season tools, unchanged.
//
// Design principles:
//   - Adjustments are data, not code. One JSON file, editable by hand.
//   - Every delta is auditable. The returned report shows, per stat, the
//     original value, the multiplier applied, the additive delta, the final
//     value, and which sources/notes contributed.
//   - Multiple entries can target the same player (e.g. a Warren Sharp read
//     and a personal bounce-back thesis). They STACK: multipliers multiply,
//     deltas sum.
//   - A per-player-per-stat cap clamps the cumulative multiplier so no
//     stacked adjustment runs away. Default range [0.7, 1.3]. Configurable
//     in the file's `settings` block. The cap applies to the multiplier
//     component only; explicit additive deltas are the user's deliberate
//     choice and are not clamped (but are reported).

import { normalizeName } from './league_adp.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  max_total_multiplier: 1.3,
  min_total_multiplier: 0.7,
});

// Stats that are arrays or otherwise not simple numeric season totals.
// Multiplier/delta math does not apply cleanly; we skip and report them.
const NON_NUMERIC_STATS = new Set(['field_goal_yards']);

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

/**
 * Build a name+position lookup over players. Key is normalized name.
 * Value is an array of { idx, player } (array because names can collide).
 */
function buildIndex(players) {
  const byName = new Map();
  players.forEach((player, idx) => {
    const key = normalizeName(player.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push({ idx, player });
  });
  return byName;
}

/**
 * Resolve one adjustment entry to a single player index.
 * Returns { idx } on success, or { error } describing why it did not match.
 */
function resolveTarget(entry, byName) {
  const key = normalizeName(entry.player);
  const candidates = byName.get(key);
  if (!candidates || candidates.length === 0) {
    return { error: 'no_match' };
  }
  if (candidates.length === 1) {
    // If a position was specified, verify it agrees.
    if (entry.position && candidates[0].player.position !== entry.position) {
      return { error: 'position_mismatch', found: candidates[0].player.position };
    }
    return { idx: candidates[0].idx };
  }
  // Multiple players share this name. Disambiguate by position.
  if (!entry.position) {
    return { error: 'ambiguous', count: candidates.length };
  }
  const match = candidates.find(c => c.player.position === entry.position);
  if (!match) return { error: 'position_mismatch_among_dupes' };
  return { idx: match.idx };
}

/**
 * Collect the stat-level adjustments for every player, stacking multiple
 * entries. Returns a Map: playerIdx -> { stats: { statKey: {mult, add, sources[]} } }.
 */
function collectStatAdjustments(entries, byName, unmatched) {
  const perPlayer = new Map();

  for (const entry of entries) {
    if (!entry.stats || Object.keys(entry.stats).length === 0) continue;

    const target = resolveTarget(entry, byName);
    if (target.error) {
      unmatched.push({ player: entry.player, position: entry.position ?? null, reason: target.error, source: entry.source ?? null });
      continue;
    }

    if (!perPlayer.has(target.idx)) perPlayer.set(target.idx, { stats: {} });
    const acc = perPlayer.get(target.idx).stats;

    for (const [statKey, spec] of Object.entries(entry.stats)) {
      if (!acc[statKey]) acc[statKey] = { mult: 1, add: 0, sources: [] };
      const mult = spec.mult ?? 1;
      const add = spec.add ?? 0;
      acc[statKey].mult *= mult;
      acc[statKey].add += add;
      acc[statKey].sources.push({
        source: entry.source ?? null,
        note: entry.note ?? null,
        mult: spec.mult ?? null,
        add: spec.add ?? null,
      });
    }
  }
  return perPlayer;
}

/**
 * Apply stat-level adjustments to a set of canonical players.
 *
 * Does not mutate the input. Returns cloned players with adjusted stats,
 * an audit report, and a list of unmatched/ambiguous entries.
 *
 * @param {Array} players Canonical players (from an importer).
 * @param {Object} adjustmentsFile Parsed projection_adjustments.json.
 * @param {Object} [opts]
 * @returns {{ players: Array, report: Array, unmatched: Array, settings: Object }}
 */
export function applyStatAdjustments(players, adjustmentsFile, opts = {}) {
  const entries = adjustmentsFile?.adjustments ?? [];
  const settings = { ...DEFAULT_SETTINGS, ...(adjustmentsFile?.settings ?? {}), ...(opts.settings ?? {}) };
  const minMult = settings.min_total_multiplier;
  const maxMult = settings.max_total_multiplier;

  // Deep clone so downstream mutation is impossible on the caller's data.
  const out = players.map(p => ({ ...p, stats: { ...(p.stats ?? {}) } }));

  const byName = buildIndex(out);
  const unmatched = [];
  const perPlayer = collectStatAdjustments(entries, byName, unmatched);

  const report = [];

  for (const [idx, { stats }] of perPlayer) {
    const player = out[idx];
    const statDeltas = [];

    for (const [statKey, agg] of Object.entries(stats)) {
      const orig = player.stats[statKey];

      if (NON_NUMERIC_STATS.has(statKey) || Array.isArray(orig)) {
        statDeltas.push({ stat: statKey, skipped: 'non_numeric', sources: agg.sources });
        continue;
      }

      const origVal = typeof orig === 'number' ? orig : 0;
      const requestedMult = agg.mult;
      const appliedMult = clamp(agg.mult, minMult, maxMult);
      const clamped = appliedMult !== requestedMult;
      const newVal = round2(origVal * appliedMult + agg.add);

      player.stats[statKey] = newVal;

      statDeltas.push({
        stat: statKey,
        orig: round2(origVal),
        requested_mult: round4(requestedMult),
        applied_mult: round4(appliedMult),
        clamped,
        add: round2(agg.add),
        new: newVal,
        sources: agg.sources,
      });
    }

    report.push({
      idx,
      name: player.name,
      position: player.position,
      team: player.team,
      stat_deltas: statDeltas,
    });
  }

  return { players: out, report, unmatched, settings };
}

/**
 * Collect points-level (escape hatch) adjustments per player. Stacks like the
 * stat version. Returns Map: playerIdx -> { mult, add, sources[] }.
 */
function collectPointsAdjustments(entries, byName, unmatched) {
  const perPlayer = new Map();
  for (const entry of entries) {
    if (!entry.points) continue;
    const target = resolveTarget(entry, byName);
    if (target.error) {
      unmatched.push({ player: entry.player, position: entry.position ?? null, reason: target.error, source: entry.source ?? null, scope: 'points' });
      continue;
    }
    if (!perPlayer.has(target.idx)) perPlayer.set(target.idx, { mult: 1, add: 0, sources: [] });
    const acc = perPlayer.get(target.idx);
    acc.mult *= entry.points.mult ?? 1;
    acc.add += entry.points.add ?? 0;
    acc.sources.push({ source: entry.source ?? null, note: entry.note ?? null, mult: entry.points.mult ?? null, add: entry.points.add ?? null });
  }
  return perPlayer;
}

/**
 * Apply points-level adjustments to scored players AFTER scoring and BEFORE
 * VBD. Scored objects have the shape { player, total, breakdown } from
 * scoreAllPlayers. Mutates the `total` field in place on cloned objects.
 *
 * Uses the SAME cap as the stat layer (from the adjustments file settings).
 *
 * @param {Array<{player, total, breakdown}>} scored Output of scoreAllPlayers.
 * @param {Object} adjustmentsFile Parsed projection_adjustments.json.
 * @param {Object} [opts]
 * @returns {{ scored: Array, report: Array, unmatched: Array }}
 */
export function applyPointsAdjustments(scored, adjustmentsFile, opts = {}) {
  const entries = adjustmentsFile?.adjustments ?? [];
  const settings = { ...DEFAULT_SETTINGS, ...(adjustmentsFile?.settings ?? {}), ...(opts.settings ?? {}) };
  const minMult = settings.min_total_multiplier;
  const maxMult = settings.max_total_multiplier;

  const out = scored.map(s => ({ ...s }));
  // Index players inside the scored wrapper.
  const byName = buildIndex(out.map(s => s.player));
  const unmatched = [];
  const perPlayer = collectPointsAdjustments(entries, byName, unmatched);

  const report = [];
  for (const [idx, agg] of perPlayer) {
    const before = out[idx].total;
    const requestedMult = agg.mult;
    const appliedMult = clamp(agg.mult, minMult, maxMult);
    const after = round2(before * appliedMult + agg.add);
    out[idx].total = after;
    report.push({
      idx,
      name: out[idx].player.name,
      position: out[idx].player.position,
      before: round2(before),
      requested_mult: round4(requestedMult),
      applied_mult: round4(appliedMult),
      clamped: appliedMult !== requestedMult,
      add: round2(agg.add),
      after,
      sources: agg.sources,
    });
  }

  return { scored: out, report, unmatched };
}

/**
 * Merge multiple parsed adjustment files into one, in the order given.
 *
 * Used to combine the shared, league-agnostic adjustments file with a
 * league's own (optional) per-league file before handing the result to
 * applyStatAdjustments/applyPointsAdjustments. `adjustments` arrays are
 * concatenated in argument order (so entries from a later file are applied
 * after, and stack with, entries from an earlier file targeting the same
 * player/stat -- see the stacking rule at the top of this module).
 * `settings` are shallow-merged in argument order, so a later file's
 * settings win on key conflicts. This lets a league's own file override the
 * shared multiplier cap for that league only, without touching the shared
 * file. Null/undefined entries are ignored, so callers can pass an optional
 * per-league file straight through even when it wasn't loaded.
 *
 * @param {...(Object|null|undefined)} files Parsed adjustment JSON files.
 * @returns {Object|null} Merged { adjustments, settings }, or null if every
 *   input was null/undefined.
 */
export function mergeAdjustmentFiles(...files) {
  const present = files.filter(Boolean);
  if (present.length === 0) return null;
  return {
    adjustments: present.flatMap(f => f.adjustments ?? []),
    settings: Object.assign({}, ...present.map(f => f.settings ?? {})),
  };
}
