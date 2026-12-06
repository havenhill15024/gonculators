// Fantasy Football scoring engine.
//
// Takes a league config (matching schema/league-config.schema.json) and a
// player with projected stats. Returns projected fantasy points.
//
// League-agnostic: all league rules live in the config. No scoring logic
// is hardcoded here beyond the five generic rule types (flat_per_occurrence,
// per_unit, tiered, threshold_bonus, conditional_bonus).
//
// For `per_game` scope tiered/threshold/conditional rules on season-total
// projections, the engine treats the season average as the per-game value
// (naive approximation). Two overrides are available:
//   1. `stat_is_rate: true` on a rule tells the engine the stat is already
//      a per-game rate (e.g. completion %). Uses the value as-is.
//   2. `player.tier_hits[rule.id]` tells the engine the exact per-tier hit
//      counts. If provided, the engine bypasses the naive approximation and
//      computes sum(count * tier.points) directly.

const DEFAULT_GAMES_PLAYED = 17;

export function scorePlayer(player, config, opts = {}) {
  const gamesPlayed = player.games_played ?? opts.default_games_played ?? DEFAULT_GAMES_PLAYED;
  const perGameOverride = opts.per_game_stats?.[player.id] ?? null;
  const stats = player.stats ?? {};
  const tierHits = player.tier_hits ?? {};

  const breakdown = [];
  let total = 0;

  for (const rule of config.scoring.rules) {
    if (!rule.positions.includes(player.position)) continue;

    let points = 0;
    let note;

    switch (rule.type) {
      case 'flat_per_occurrence':
        points = (stats[rule.stat] ?? 0) * rule.points_each;
        break;

      case 'per_unit': {
        const value = stats[rule.stat] ?? 0;
        const useFloor = rule.floor !== false;
        if (useFloor) {
          points = Math.floor(value / rule.unit_size) * rule.points_per_unit;
        } else {
          points = (value / rule.unit_size) * rule.points_per_unit;
        }
        break;
      }

      case 'tiered': {
        const scope = rule.scope ?? 'per_game';
        if (scope === 'per_event') {
          const events = coerceEventsArray(stats[rule.stat]);
          points = events.reduce((sum, e) => sum + tierLookup(e, rule.tiers), 0);
        } else if (tierHits[rule.id]) {
          // Direct tier hit counts provided: use exact math.
          const hits = tierHits[rule.id];
          let sum = 0;
          for (const tier of rule.tiers) {
            const key = String(tier.at_least);
            const count = Number(hits[key] ?? hits[tier.at_least] ?? 0);
            sum += count * tier.points;
          }
          points = sum;
          note = 'from tier_hits';
        } else if (rule.per_game_sd) {
          // Variance-aware: score the expected per-game tier points across the
          // player's game-to-game distribution instead of a single lookup at
          // the season average. Avoids the tier-boundary cliffs; captures that
          // a QB averaging 66% still posts 72%+ and sub-55% games. per_game_sd
          // is the game-to-game standard deviation of the stat (config value).
          const rawSeasonValue = stats[rule.stat] ?? 0;
          const perGameValue = perGameOverride?.[rule.stat]
            ?? (rule.stat_is_rate
                ? rawSeasonValue
                : (gamesPlayed > 0 ? rawSeasonValue / gamesPlayed : 0));
          const expected = expectedTierPointsNormal(perGameValue, rule.per_game_sd, rule.tiers);
          points = expected * gamesPlayed;
          note = `variance-aware (sd=${rule.per_game_sd})`;
        } else {
          // Naive per-game average approximation.
          const rawSeasonValue = stats[rule.stat] ?? 0;
          const perGameValue = perGameOverride?.[rule.stat]
            ?? (rule.stat_is_rate
                ? rawSeasonValue
                : (gamesPlayed > 0 ? rawSeasonValue / gamesPlayed : 0));
          const perGamePoints = tierLookup(perGameValue, rule.tiers);
          points = perGamePoints * gamesPlayed;
          if (!perGameOverride?.[rule.stat] && !rule.stat_is_rate) {
            note = `naive per-game avg = ${perGameValue.toFixed(2)}`;
          }
        }
        break;
      }

      case 'threshold_bonus': {
        const scope = rule.scope ?? 'per_game';
        if (scope === 'per_event') {
          const events = coerceEventsArray(stats[rule.stat]);
          points = events.reduce((sum, e) => sum + (e >= rule.at_least ? rule.points : 0), 0);
        } else if (tierHits[rule.id]) {
          const hits = tierHits[rule.id];
          const count = Number(hits[String(rule.at_least)] ?? hits[rule.at_least] ?? 0);
          points = count * rule.points;
          note = 'from tier_hits';
        } else {
          const rawSeasonValue = stats[rule.stat] ?? 0;
          const perGameValue = perGameOverride?.[rule.stat]
            ?? (rule.stat_is_rate
                ? rawSeasonValue
                : (gamesPlayed > 0 ? rawSeasonValue / gamesPlayed : 0));
          const perGamePoints = perGameValue >= rule.at_least ? rule.points : 0;
          points = perGamePoints * gamesPlayed;
        }
        break;
      }

      case 'conditional_bonus': {
        const scope = rule.scope ?? 'per_game';
        if (scope === 'season_total') {
          const met = rule.conditions.every(c => evaluateCondition(c, stats));
          points = met ? rule.award : 0;
        } else if (typeof tierHits[rule.id] === 'number') {
          // An expected count of games the condition fires, supplied by the
          // bonus model (or hand-entered). Replaces the all-or-nothing lookup
          // at the season-average line, which pays either every game or none.
          points = tierHits[rule.id] * rule.award;
          note = 'from tier_hits';
        } else {
          const perGameStats = {};
          const referencedStats = new Set();
          for (const c of rule.conditions) {
            if (c.stats) for (const s of c.stats) referencedStats.add(s);
            if (c.stat) referencedStats.add(c.stat);
          }
          for (const s of referencedStats) {
            perGameStats[s] = perGameOverride?.[s]
              ?? (gamesPlayed > 0 ? (stats[s] ?? 0) / gamesPlayed : 0);
          }
          const met = rule.conditions.every(c => evaluateCondition(c, perGameStats));
          points = met ? rule.award * gamesPlayed : 0;
        }
        break;
      }

      default:
        throw new Error(`Unknown rule type: ${rule.type} (rule id: ${rule.id})`);
    }

    if (points !== 0) {
      breakdown.push({ ruleId: rule.id, points, ...(note ? { note } : {}) });
      total += points;
    }
  }

  return { total: round3(total), breakdown };
}

export function scoreAllPlayers(players, config, opts = {}) {
  return players.map(p => ({ player: p, ...scorePlayer(p, config, opts) }));
}

export function validateConfig(config) {
  const issues = [];
  const positions = new Set(config.positions ?? []);

  for (const rule of config.scoring?.rules ?? []) {
    for (const p of rule.positions ?? []) {
      if (!positions.has(p)) {
        issues.push(`Rule '${rule.id}' references undefined position '${p}'`);
      }
    }
  }

  for (const slot of config.roster?.starters ?? []) {
    for (const p of slot.eligible ?? []) {
      if (!positions.has(p)) {
        issues.push(`Starter slot '${slot.slot_name}' references undefined position '${p}'`);
      }
    }
  }

  const draftSize = config.roster?.draft_size ?? config.roster?.size;
  if (draftSize != null && config.draft?.rounds !== draftSize) {
    issues.push(`draft.rounds (${config.draft?.rounds}) does not match roster ${config.roster?.draft_size != null ? 'draft_size' : 'size'} (${draftSize})`);
  }

  const ruleIds = (config.scoring?.rules ?? []).map(r => r.id);
  const seen = new Set();
  for (const id of ruleIds) {
    if (seen.has(id)) issues.push(`Duplicate rule ID: '${id}'`);
    seen.add(id);
  }

  // Mandatory position quotas must be arithmetically possible, or the draft
  // deadlocks partway through with picks left and nothing legal to take.
  const limits = config.roster?.position_limits;
  if (limits && Object.keys(limits).length > 0) {
    for (const [pos, lim] of Object.entries(limits)) {
      if (!positions.has(pos)) {
        issues.push(`position_limits references undefined position '${pos}'`);
      }
      if (lim.max != null && lim.min != null && lim.max < lim.min) {
        issues.push(`position_limits['${pos}']: max (${lim.max}) is below min (${lim.min})`);
      }
    }
    const totalMin = Object.values(limits).reduce((s, l) => s + (l.min ?? 0), 0);
    const totalMax = Object.values(limits).reduce((s, l) => s + (l.max ?? l.min ?? 0), 0);
    const rounds = config.draft?.rounds;
    const mandatory = config.roster?.mandatory_pick_rounds ?? totalMax;

    if (rounds != null && totalMin > rounds) {
      issues.push(`position_limits minimums total ${totalMin}, more than the ${rounds} draft rounds`);
    }
    if (mandatory > (rounds ?? Infinity)) {
      issues.push(`mandatory_pick_rounds (${mandatory}) exceeds draft.rounds (${rounds})`);
    }
    // The binding constraint: inside the mandatory phase a team may only draft
    // positions with quota room, so the maximums must cover every pick in the
    // phase, and the minimums must be reachable within it.
    if (totalMax < mandatory) {
      issues.push(
        `position_limits maximums total ${totalMax}, fewer than the ${mandatory} mandatory `
        + `pick rounds, so a team would run out of legal picks`);
    }
    if (totalMin > mandatory) {
      issues.push(
        `position_limits minimums total ${totalMin}, more than the ${mandatory} mandatory `
        + `pick rounds, so the minimums cannot all be met in the phase`);
    }
  }

  for (const rule of config.scoring?.rules ?? []) {
    if (rule.type === 'tiered' && Array.isArray(rule.tiers)) {
      let prev = -Infinity;
      for (const tier of rule.tiers) {
        if (tier.at_least < prev) {
          issues.push(`Rule '${rule.id}': tiers must be sorted ascending by at_least`);
          break;
        }
        prev = tier.at_least;
      }
    }
  }

  const totalStarters = (config.roster?.starters ?? []).reduce((s, x) => s + (x.count ?? 0), 0);
  if (config.roster?.size != null && totalStarters > config.roster.size) {
    issues.push(`Total starter slots (${totalStarters}) exceeds roster.size (${config.roster.size})`);
  }

  for (const slot of config.roster?.starters ?? []) {
    if (slot.min_per_position) {
      const totalMin = Object.values(slot.min_per_position).reduce((s, x) => s + x, 0);
      if (totalMin > slot.count) {
        issues.push(`Slot '${slot.slot_name}': sum of min_per_position (${totalMin}) exceeds slot count (${slot.count})`);
      }
    }
  }

  return issues;
}

// ---------- helpers ----------

function tierLookup(value, tiers) {
  let bestAtLeast = -Infinity;
  let bestPoints = 0;
  for (const tier of tiers) {
    if (value >= tier.at_least && tier.at_least > bestAtLeast) {
      bestAtLeast = tier.at_least;
      bestPoints = tier.points;
    }
  }
  return bestPoints;
}

// Expected per-game tier points when the per-game stat is treated as Normally
// distributed around `mean` with standard deviation `sd`. Numerically
// integrates tierLookup(x) against the normal density over mean +/- 6 sd
// (clamped at 0, since the stats this applies to are non-negative), then
// normalizes by the captured probability mass. Used for variance-aware
// scoring of per_game rate tiers (e.g. QB completion %).
function expectedTierPointsNormal(mean, sd, tiers) {
  if (!(sd > 0)) return tierLookup(mean, tiers);
  const lo = Math.max(0, mean - 6 * sd);
  const hi = mean + 6 * sd;
  const n = 2000;
  const step = (hi - lo) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i <= n; i++) {
    const x = lo + i * step;
    // Simpson's rule weights for accurate quadrature.
    const sw = (i === 0 || i === n) ? 1 : (i % 2 === 1 ? 4 : 2);
    const w = sw * Math.exp(-0.5 * ((x - mean) / sd) ** 2);
    num += w * tierLookup(x, tiers);
    den += w;
  }
  return den > 0 ? num / den : tierLookup(mean, tiers);
}

function evaluateCondition(cond, stats) {
  switch (cond.type) {
    case 'sum_at_least': {
      const total = cond.stats.reduce((s, name) => s + (stats[name] ?? 0), 0);
      return total >= cond.value;
    }
    case 'each_stat_less_than':
      return cond.stats.every(name => (stats[name] ?? 0) < cond.value);
    case 'stat_at_least':
      return (stats[cond.stat] ?? 0) >= cond.value;
    default:
      throw new Error(`Unknown condition type: ${cond.type}`);
  }
}

function coerceEventsArray(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  return [v];
}

// Round the scored total to 3 decimals. Haven Hill uses integer point values,
// so 3 vs 2 decimals is identical there. The Dutch league scores in half-cents
// ($0.005 per FG yard), where whole-cent rounding would drop the half-cent that
// is that league's smallest scoring unit. 3 decimals preserves it.
function round3(n) {
  return Math.round(n * 1000) / 1000;
}
