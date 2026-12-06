// Board assembly: raw projection inputs -> scored, VBD-annotated player board.
//
// WHY THIS EXISTS
// ---------------
// The load pipeline has a required ORDER, and getting it wrong is silent:
//
//   importFootballguys
//     -> remap (Dutch only: TE scores as WR, team players appended)
//     -> applyStatAdjustments        (adjust the stat line BEFORE scoring, so
//                                     PPR and the tiered yardage bonuses
//                                     recompute off the adjusted numbers)
//     -> attach bye weeks
//     -> applyBonusModel             (turn projected yardage into expected
//                                     per-bucket bonus-game counts)
//     -> scoreAllPlayers
//     -> applyPointsAdjustments      (escape hatch, after scoring)
//     -> computeVBD
//     -> attach league ADP
//
// ui/app.mjs owns that order today. This module exists so a headless caller
// (scripts/strategy_report.mjs, tests, anything else) reproduces it exactly
// instead of hand-rolling a second copy that drifts.
//
// IMPORTANT: ui/app.mjs does NOT yet call this module. Refactoring the UI is
// build_plan task 72. Until that lands there are two copies of the ordering,
// and board.test.mjs pins the exact numbers so drift fails the test suite
// rather than quietly changing the draft board. If you change the pipeline in
// app.mjs, change it here too and update the test.
//
// This module does no file I/O. Callers read the files (fetch in the browser,
// fs in Node) and hand the contents in. That keeps it usable from both.

import { scoreAllPlayers } from './scoring.mjs';
import { computeVBD } from './vbd.mjs';
import { importFootballguys } from './importers/footballguys.mjs';
import { applyStatAdjustments, applyPointsAdjustments } from './adjustments.mjs';
import { applyBonusModel } from './bonus_model.mjs';
import {
  computeLeagueAdp,
  parseFantasyProsRanks,
  applyOverrides,
  buildAdpMatcher,
} from './league_adp.mjs';
import { importMflDraftSummary, aggregatePosRankSlots } from './importers/mfl_draft_summary.mjs';

export const DEFAULT_SOURCES = Object.freeze({
  default: 'Jason Wood',
  overrides: { DEF: 'Aaron Rudnicki' },
});

/**
 * Build the scored, VBD-annotated player board from raw inputs.
 *
 * Every input beyond `config` and `projectionCsv` is optional; a missing
 * input degrades that one feature and pushes a warning rather than throwing.
 * That matters on draft day, where a half-working board beats no board.
 *
 * @param {Object}   input
 * @param {Object}   input.config            League config JSON.
 * @param {string}   input.projectionCsv     Footballguys multi-set CSV text.
 * @param {Object}   [input.byeWeeks]        nfl_bye_weeks JSON ({ byes: {TEAM: week} }).
 * @param {Object}   [input.bonusParams]     bonus_model_params JSON.
 * @param {Object}   [input.kickerDistance]  kicker_distance_params JSON.
 * @param {Object}   [input.adjustments]     <league>_projection_adjustments JSON.
 * @param {Object}   [input.overrides]       <league>_overrides JSON (ADP overrides + name aliases).
 * @param {string}   [input.currentSeasonRanksCsv]  Current-season positional
 *   ranks/ADP CSV (position,positional_rank,player_name,nfl_team,bye_week,ecr).
 *   Source-agnostic despite the shape's FantasyPros origins -- Haven Hill
 *   currently feeds this from a Footballguys consensus ADP export (see
 *   scripts/convert_footballguys_adp_pdf.py).
 * @param {string[]} [input.historyCsvs]     MFL draft-summary CSVs, oldest first.
 * @param {number}   [input.historyStartYear=2023] Year label for historyCsvs[0].
 * @param {Object}   [input.sources]         Projection source selection.
 * @returns {{
 *   players: Array,            // scored + vbd + positionRank + player.league_adp
 *   baselines: Object,
 *   starterCounts: Object,
 *   baselinePlayers: Object,
 *   strategy: string,
 *   histories: Array,          // parsed draft histories (empty if none supplied)
 *   warnings: string[]
 * }}
 */
export function buildBoard(input) {
  const {
    config,
    projectionCsv,
    byeWeeks = null,
    bonusParams = null,
    kickerDistance = null,
    adjustments = null,
    overrides = null,
    currentSeasonRanksCsv = null,
    historyCsvs = [],
    historyStartYear = 2023,
    sources = DEFAULT_SOURCES,
  } = input;

  if (!config) throw new Error('buildBoard: config is required');
  if (typeof projectionCsv !== 'string' || !projectionCsv.length) {
    throw new Error('buildBoard: projectionCsv is required');
  }

  const warnings = [];

  // 1. Import ------------------------------------------------------------
  const imported = importFootballguys(projectionCsv, {
    sources,
    kicker_distance_params: kickerDistance,
  });
  warnings.push(...imported.warnings);
  if (!kickerDistance) {
    warnings.push('Kicker distance params missing; every kicker gets league-average FG distance.');
  }
  let players = imported.players;

  // 2. Stat-level adjustments (before scoring, so bonuses recompute) ------
  const hasAdjustments = !!adjustments && (adjustments.adjustments ?? []).length > 0;
  if (hasAdjustments) {
    const { players: adjusted, unmatched } = applyStatAdjustments(players, adjustments);
    players = adjusted;
    for (const u of unmatched) {
      warnings.push(`Adjustment for "${u.player}" not applied: ${u.reason}`);
    }
  } else if (adjustments) {
    warnings.push('Adjustments file loaded but its adjustments array is empty; the board is raw projections.');
  }

  // 3. Bye weeks ---------------------------------------------------------
  const byes = byeWeeks?.byes ?? {};
  for (const p of players) p.bye_week = byes[p.team] ?? null;
  if (!byeWeeks) warnings.push('Bye weeks missing; bye-based filters will not work.');

  // 4. Bonus-game model (expected 100/150 and 300/400 game counts) --------
  if (bonusParams) {
    players = applyBonusModel(players, config, bonusParams).players;
  } else {
    warnings.push('Bonus model params missing; tiered yardage bonuses fall back to the naive per-game average.');
  }

  // 5. Score, then points-level adjustments ------------------------------
  let scored = scoreAllPlayers(players, config);
  if (hasAdjustments) {
    const { scored: adjScored, unmatched } = applyPointsAdjustments(scored, adjustments);
    scored = adjScored;
    for (const u of unmatched) {
      warnings.push(`Points adjustment for "${u.player}" not applied: ${u.reason}`);
    }
  }

  // 6. VBD ---------------------------------------------------------------
  const vbd = computeVBD(scored, config);
  const boardPlayers = vbd.players;

  // 7. League ADP --------------------------------------------------------
  // Historical positional-rank slots crossed with current-season positional
  // ranks. Haven Hill uses the Footballguys consensus ADP export plus the
  // overrides file. Dutch needs its own current-season ranking (its TEs fold
  // into WR), which lives in app.mjs; when Dutch runs through here, pass
  // currentSeasonRanksCsv = null and attach ADP yourself.
  const histories = historyCsvs
    .map((text, i) => (text ? importMflDraftSummary(text, { year: historyStartYear + i }) : null))
    .filter(Boolean);

  if (histories.length && currentSeasonRanksCsv) {
    const applied = applyOverrides(parseFantasyProsRanks(currentSeasonRanksCsv), overrides);
    const { byPlayerKey } = computeLeagueAdp(aggregatePosRankSlots(histories), applied.players, {
      forcedPicks: applied.forcedPicks,
    });
    const matchAdp = buildAdpMatcher(byPlayerKey, { aliases: overrides?.name_aliases ?? [] });
    const fuzzy = [];
    for (const s of boardPlayers) {
      const hit = matchAdp({
        name: s.player.name,
        position: s.player.position,
        team: s.player.team,
      });
      if (hit) {
        s.player.league_adp = hit.entry.expectedPick;
        s.player.league_adp_rank = hit.entry.leagueAdpRank;
        s.player.league_adp_match = hit.matchType;
        if (hit.matchType !== 'exact') fuzzy.push(`${s.player.name} -> ${hit.entry.player_name}`);
      } else {
        s.player.league_adp = null;
        s.player.league_adp_match = null;
      }
    }
    if (fuzzy.length) warnings.push(`ADP matched by name fallback: ${fuzzy.join('; ')}.`);
  } else {
    warnings.push('League ADP not computed (needs draft histories and a current-season rank file).');
  }

  return {
    players: boardPlayers,
    baselines: vbd.baselines,
    starterCounts: vbd.starterCounts,
    baselinePlayers: vbd.baselinePlayers,
    strategy: vbd.strategy,
    histories,
    warnings,
  };
}

/**
 * Group a board into per-position lists sorted by projected points, descending.
 * Positional rank N is index N-1. Used everywhere a "next best at this
 * position" question is asked.
 *
 * @param {Array} boardPlayers Output of buildBoard().players
 * @returns {Object<string, Array>}
 */
export function groupByPosition(boardPlayers) {
  const out = {};
  for (const s of boardPlayers) {
    (out[s.player.position] ??= []).push(s);
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => b.total - a.total);
  return out;
}
