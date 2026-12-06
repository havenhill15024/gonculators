// Footballguys projection CSV importer.
//
// Reads a Footballguys projection CSV (multi-set format with columns like
// pass-yds, rush-td, tmd-pa, etc.) and produces canonical player objects
// consumable by the scoring engine.
//
// Usage:
//   import { importFootballguys } from './importers/footballguys.mjs';
//   const { players, warnings } = importFootballguys(csvText, {
//     sources: { default: 'Jason Wood', overrides: { DEF: 'Aaron Rudnicki' } }
//   });
//
// Pass opts.kicker_distance_params (parsed kicker_distance_params.json) to give
// each kicker his own modeled FG distance instead of one league-average value.
// Omit it and every kicker gets the league mean, which is the prior behavior.
//
// See docs/projections.md for the canonical player object shape.

import { buildKickerDistanceLookup, synthesizeFgYardages } from '../kicker_distance.mjs';

// Footballguys position code -> canonical league position code.
const POSITION_MAP = {
  qb: 'QB',
  rb: 'RB',
  wr: 'WR',
  te: 'TE',
  pk: 'K',
  td: 'DEF',   // Footballguys uses "td" for team defense
  // IDP positions are dropped (not scored in Haven Hill or Dutch)
};

// League-average FG distance distribution used to synthesize per-event yardages
// from Footballguys' total-only FG count. Rough NFL kicker distribution across
// recent seasons: 55% short (0-39), 30% mid (40-49), 15% long (50+).
const DEFAULT_FG_DISTRIBUTION = {
  short: { pct: 0.55, yards: 30 },
  mid:   { pct: 0.30, yards: 45 },
  long:  { pct: 0.15, yards: 55 }
};

const CONSENSUS = 'Consensus';
// Footballguys renamed its blended "Consensus" set at some point in the
// 2026 preseason cycle (seen 2026-09-07: no row is ever literally named
// "Consensus" anymore, replaced by "Projections Consensus" and a separate
// "Bottom Line Consensus"). Kickers are the position most exposed to this,
// since no named individual analyst covers the full kicker pool the way
// Jason Wood covers skill positions, so every kicker fell through past
// Consensus to an arbitrary single analyst (whichever set-name happened to
// be first in the CSV for that player, e.g. a thin 44-row "Clayton Gray"
// source) instead of a real broad average. Try the known rename aliases,
// in order, before giving up and taking whatever is first available.
const CONSENSUS_ALIASES = ['Projections Consensus', 'Bottom Line Consensus'];

/**
 * @param {string} csvText - Raw CSV file contents from Footballguys export
 * @param {Object} opts
 * @param {Object} opts.sources - { default: string, overrides: { [position]: string } }
 *   e.g., { default: 'Jason Wood', overrides: { DEF: 'Aaron Rudnicki' } }
 *   Falls back to Consensus for any player not present in the specified source.
 * @param {Object} [opts.fg_distribution] - Override FG distance distribution
 * @returns {{ players: Array, warnings: Array<string>, summary: Object }}
 */
export function importFootballguys(csvText, opts = {}) {
  const sources = opts.sources ?? { default: CONSENSUS, overrides: {} };
  const fgDist = opts.fg_distribution ?? DEFAULT_FG_DISTRIBUTION;
  const kickerDistance = buildKickerDistanceLookup(opts.kicker_distance_params ?? null);

  const { headers, rows } = parseCsv(csvText);

  // Group rows by player id, keeping only rows with a set-name we might use.
  // Structure: playerRows.get(playerId) = { canonicalPos, rows: { [setName]: row } }
  const playerRows = new Map();
  for (const row of rows) {
    const rawPos = (row.pos || '').toLowerCase();
    const canonicalPos = POSITION_MAP[rawPos];
    if (!canonicalPos) continue;  // Skip IDP or unknown positions

    const setName = row['set-name'] || '';
    const id = row.id;
    if (!id) continue;

    if (!playerRows.has(id)) {
      playerRows.set(id, { canonicalPos, rows: {} });
    }
    const entry = playerRows.get(id);
    // If the same player appears in multiple sets, keep them all keyed by set name
    if (!entry.rows[setName]) {
      entry.rows[setName] = row;
    }
  }

  const warnings = [];
  const players = [];
  const sourceCounts = {};  // For summary: { [sourceUsed]: count }

  for (const [id, entry] of playerRows) {
    const { canonicalPos, rows: rowsBySource } = entry;
    const requestedSource = sources.overrides?.[canonicalPos] ?? sources.default;

    // Try requested source, then Consensus, then any available row as last resort
    let sourceUsed = requestedSource;
    let row = rowsBySource[requestedSource];
    if (!row) {
      row = rowsBySource[CONSENSUS];
      sourceUsed = CONSENSUS;
      warnings.push(`Player ${id} (${canonicalPos}) not in "${requestedSource}", fell back to Consensus`);
    }
    if (!row) {
      // The literal "Consensus" set-name may not exist this cycle (renamed
      // by Footballguys); try known aliases before falling through to an
      // arbitrary single-analyst source.
      for (const alias of CONSENSUS_ALIASES) {
        if (rowsBySource[alias]) {
          row = rowsBySource[alias];
          sourceUsed = alias;
          warnings.push(`Player ${id} (${canonicalPos}) not in "${requestedSource}" or "Consensus", fell back to "${alias}"`);
          break;
        }
      }
    }
    if (!row) {
      // Take the first available non-empty source
      const availableSources = Object.keys(rowsBySource).filter(s => s);
      if (availableSources.length === 0) continue;
      sourceUsed = availableSources[0];
      row = rowsBySource[sourceUsed];
      warnings.push(`Player ${id} (${canonicalPos}) missing from "${requestedSource}" and Consensus, using "${sourceUsed}"`);
    }

    players.push(mapRowToPlayer(id, canonicalPos, row, fgDist, kickerDistance));
    sourceCounts[sourceUsed] = (sourceCounts[sourceUsed] ?? 0) + 1;
  }

  const summary = {
    total_players: players.length,
    sources_used: sourceCounts,
    positions: countBy(players, p => p.position),
    fallback_count: warnings.length
  };

  return { players, warnings, summary };
}

/**
 * Map a single Footballguys row to a canonical player object.
 */
function mapRowToPlayer(id, canonicalPos, row, fgDist, kickerDistance) {
  const num = (key) => parseFloat(row[key]) || 0;

  const player = {
    id,
    name: cleanName(row.name),
    position: canonicalPos,
    team: row.team,
    games_played: num('ssn-gms') || 17,
    stats: {}
  };

  // Passing stats (QB primarily, but K can throw on fake kicks)
  if (canonicalPos === 'QB' || canonicalPos === 'K') {
    player.stats.passing_yards = num('pass-yds');
    player.stats.passing_td = num('pass-td');
    player.stats.interceptions_thrown = num('pass-int');
    const att = num('pass-att');
    const cmp = num('pass-cmp');
    if (att > 0) {
      // Completion % is a per-game rate (stat_is_rate: true on the rule)
      player.stats.passing_completion_pct = Math.round((cmp / att) * 10000) / 100;  // 2 decimals
    }
  }

  // Rushing stats (all offensive positions technically, though QB rules exclude yardage in Haven Hill)
  player.stats.rushing_yards = num('rush-yds');
  player.stats.rushing_td = num('rush-td');

  // Receiving stats
  player.stats.receiving_yards = num('rec-yds');
  player.stats.receiving_td = num('rec-td');
  player.stats.receptions = num('rec-rec');

  // Two-point conversions: sum pass/rush/rec
  player.stats.two_point_conversions = num('pass-2pt') + num('rush-2pt') + num('rec-2pt');

  // Return TDs: punt + kickoff
  player.stats.return_td = num('pr-td') + num('kr-td');

  // Offensive fumble recovery TD: not in Footballguys CSV, default to 0
  player.stats.fumble_recovery_td = 0;

  // Kicker stats. Footballguys column semantics:
  //   kck-xpa = XP attempts, kck-xpc = XP conversions (made), kck-xpm = XP missed
  //   kck-fga = FG attempts, kck-fgc = FG conversions (made), kck-fgm = FG missed
  if (canonicalPos === 'K') {
    player.stats.extra_points_made = num('kck-xpc');
    const fgMade = num('kck-fgc');
    // Distance is not projected anywhere, so it is modeled. With a params file
    // each kicker gets his own shrunk expected yards per made FG; without one
    // everybody gets the league value, which is the old flat behavior.
    if (kickerDistance) {
      player.stats.field_goal_yards = synthesizeFgYardages(
        fgMade, kickerDistance.madeShare(player.name), kickerDistance.midpoints);
      player.stats.expected_yards_per_made_fg =
        round2(kickerDistance.yardsPerMadeFg(player.name));
    } else {
      // No params: the original flat league-average split.
      player.stats.field_goal_yards = synthesizeFlatFgYards(fgMade, fgDist);
      player.stats.expected_yards_per_made_fg = round2(leagueMeanYards(fgDist));
    }
    // Scalar total FG yardage. Haven Hill scores FGs per_event off the array
    // above (distance tiers); the Dutch league pays $0.005 per FG yard, which
    // is a per_unit rule and cannot divide an array, so it needs the sum.
    // Without this the Dutch fg_per_yard rule silently scored $0 and kicker
    // value came entirely from extra points, which inverted the K rankings
    // (a kicker on a high-scoring offense outranked a high-volume FG kicker).
    player.stats.field_goal_total_yards =
      round2(player.stats.field_goal_yards.reduce((sum, y) => sum + y, 0));
  }

  // Team defense stats
  if (canonicalPos === 'DEF') {
    player.stats.defensive_fumbles_recovered = num('tmd-fmr');
    player.stats.defensive_interceptions = num('tmd-int');
    player.stats.safeties = num('tmd-saf');
    player.stats.defensive_td = num('tmd-td');
    player.stats.defensive_2pt_return = num('tmd-2pr');
    player.stats.points_allowed = num('tmd-pa');
    player.stats.yards_allowed = num('tmd-ya');
  }

  return player;
}

/**
 * Original flat synthesis: split the FG count by the league-average
 * short/mid/long percentages and emit each bucket's representative yardage.
 * Retained as the fallback when no per-kicker distance params are supplied.
 */
function synthesizeFlatFgYards(fgm, fgDist) {
  const n = Math.round(fgm);
  if (n <= 0) return [];
  const short = Math.round(n * fgDist.short.pct);
  const long = Math.round(n * fgDist.long.pct);
  const mid = Math.max(0, n - short - long);
  const arr = [];
  for (let i = 0; i < short; i++) arr.push(fgDist.short.yards);
  for (let i = 0; i < mid; i++) arr.push(fgDist.mid.yards);
  for (let i = 0; i < long; i++) arr.push(fgDist.long.yards);
  return arr;
}

/**
 * Mean FG yardage implied by the league-average distribution. Used when no
 * per-kicker distance params are supplied, reproducing the prior behavior.
 */
function leagueMeanYards(fgDist) {
  return fgDist.short.pct * fgDist.short.yards
    + fgDist.mid.pct * fgDist.mid.yards
    + fgDist.long.pct * fgDist.long.yards;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Footballguys uses HTML entities in names (Ja&apos;Marr Chase). Decode common ones.
function cleanName(name) {
  if (!name) return '';
  return name
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

// Simple CSV parser: handles quoted fields with embedded commas and escaped quotes.
function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  const headers = parseCsvRow(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = parseCsvRow(lines[i]);
    const obj = {};
    for (let j = 0; j < headers.length; j++) obj[headers[j]] = cells[j] ?? '';
    rows.push(obj);
  }
  return { headers, rows };
}

function parseCsvRow(row) {
  const cells = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (inQuotes) {
      if (c === '"' && row[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else cell += c;
    } else {
      if (c === ',') { cells.push(cell); cell = ''; }
      else if (c === '"' && cell === '') inQuotes = true;
      else cell += c;
    }
  }
  cells.push(cell);
  return cells;
}

function countBy(arr, fn) {
  const out = {};
  for (const x of arr) {
    const k = fn(x);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}
