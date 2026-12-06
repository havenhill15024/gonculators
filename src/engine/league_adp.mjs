// League-adjusted ADP computation.
//
// Combines two inputs (Chris's methodology, 2026-07-08):
//
//   1. Historical positional-rank averages from past seasons of the league:
//      "RB1 has averaged pick 1.67 across 3 seasons of Haven Hill."
//      (Produced by aggregatePosRankSlots in mfl_draft_summary.mjs.)
//
//   2. Current-season positional rankings from FantasyPros consensus:
//      "Jahmyr Gibbs is currently RB1."
//
// Combined: Gibbs's expected pick in Haven Hill is 1.67 (the historical
// average pick for whoever ends up being the current-season RB1).
//
// For a positional rank not present in the historical data (e.g., WR73
// when history only observed WR1..WR40), linear extrapolation is used
// from the last two observed ranks. Fall back to overall ECR if no
// historical data exists for the position.

/**
 * @param {Object} posRankSlots
 *   Output of aggregatePosRankSlots(): { [pos]: { [rank]: {avgPick, ...} } }
 * @param {Array} currentSeasonPlayers
 *   [{ position, positional_rank, player_name, nfl_team, bye_week, ecr }]
 * @returns {{
 *   entries: Array,         // annotated with expectedPick, leagueAdpRank, source
 *   byPlayerKey: Map,       // normalized-name -> entry
 * }}
 */
export function computeLeagueAdp(posRankSlots, currentSeasonPlayers, opts = {}) {
  const forcedPicks = opts.forcedPicks ?? new Map();
  const entries = currentSeasonPlayers.map(p => {
    const forced = forcedPicks.get(normalizeName(p.player_name));
    let expectedPick;
    let source;
    if (forced != null) {
      expectedPick = forced;
      source = 'override';
    } else {
      const result = expectedPickFor(posRankSlots, p);
      expectedPick = result.expectedPick;
      source = result.source;
    }
    return {
      ...p,
      expectedPick: expectedPick != null ? Math.round(expectedPick * 100) / 100 : null,
      source,
    };
  });

  // Global rank across all players, sorted by expectedPick ascending.
  const sorted = [...entries].sort((a, b) => (a.expectedPick ?? 999) - (b.expectedPick ?? 999));
  sorted.forEach((e, i) => { e.leagueAdpRank = i + 1; });

  const byPlayerKey = new Map();
  for (const e of entries) {
    byPlayerKey.set(normalizeName(e.player_name), e);
  }
  return { entries, byPlayerKey };
}

function expectedPickFor(posRankSlots, p) {
  const posData = posRankSlots[p.position] || {};
  const direct = posData[p.positional_rank];
  if (direct) return { expectedPick: direct.avgPick, source: 'historical' };

  const availableRanks = Object.keys(posData).map(Number).sort((a, b) => a - b);
  if (availableRanks.length === 0) {
    // No history at all for this position -> fall back to ECR.
    return { expectedPick: p.ecr, source: 'ecr_fallback' };
  }

  const deepest = availableRanks[availableRanks.length - 1];
  if (p.positional_rank > deepest) {
    // Beyond the deepest observed positional rank: linear extrapolate
    // from the last two observed ranks.
    if (availableRanks.length >= 2) {
      const secondLast = availableRanks[availableRanks.length - 2];
      const slope = (posData[deepest].avgPick - posData[secondLast].avgPick)
                  / (deepest - secondLast);
      // A positional rank slot with only 1-2 seasons of data can produce a
      // noisy or even backwards (negative) slope purely by sample noise --
      // e.g. Haven Hill's own history has WR107 average later than WR111
      // (a single-sample fluke each). Extrapolating a non-positive slope out
      // over a large distance (now common with a full-depth ADP file, where
      // positional ranks run 150-200+ deep instead of the ~110 the old
      // curated file capped at) produces expectedPick values that are
      // negative or otherwise earlier than the deepest real observation --
      // i.e. the model claiming a WR200 should be drafted before Jahmyr
      // Gibbs. A non-positive slope isn't a trend, it's noise, so treat it
      // the same as "no history for this position": fall back to ECR.
      if (slope > 0) {
        return {
          expectedPick: posData[deepest].avgPick + slope * (p.positional_rank - deepest),
          source: 'extrapolated',
        };
      }
      return { expectedPick: p.ecr, source: 'ecr_fallback' };
    }
    return { expectedPick: posData[deepest].avgPick, source: 'extrapolated' };
  }

  // Interpolate between nearest known ranks.
  let lower = availableRanks[0];
  let upper = availableRanks[availableRanks.length - 1];
  for (const r of availableRanks) {
    if (r <= p.positional_rank) lower = r;
    if (r >= p.positional_rank) { upper = r; break; }
  }
  if (lower === upper) return { expectedPick: posData[lower].avgPick, source: 'historical' };
  const frac = (p.positional_rank - lower) / (upper - lower);
  return {
    expectedPick: posData[lower].avgPick + frac * (posData[upper].avgPick - posData[lower].avgPick),
    source: 'extrapolated',
  };
}

/**
 * Parse a current-season rank/ADP CSV into the canonical shape:
 * [{ position, positional_rank, player_name, nfl_team, bye_week, ecr }].
 *
 * Despite the name (kept for now to avoid a mechanical rename across every
 * call site), this is not FantasyPros-specific -- it's the shared shape any
 * current-season ranking source feeds computeLeagueAdp through. Haven Hill
 * ran on FantasyPros through 2026-08-10, then swapped to a Footballguys
 * consensus ADP export on 2026-08-24 (scripts/convert_footballguys_adp_pdf.py
 * writes format 1 below directly) with zero changes needed here -- that's
 * the point of keeping the canonical shape source-agnostic.
 *
 * Two source formats are recognized and auto-detected from the header:
 *
 *   1. The curated positional-rank CSV shape. Header: position,
 *      positional_rank,player_name,nfl_team,bye_week,ecr. Originally a
 *      hand-curated FantasyPros browser scrape; as of 2026-08-24 this is
 *      what the Footballguys ADP PDF converter also writes.
 *
 *   2. FantasyPros' native "Overall ADP Rankings" export (Draft > ADP tools).
 *      Header: Rank,Player (Bye),POS,ESPN,Sleeper,CBS,NFL,RTSports,Fantrax,
 *      AVG,Real-Time. Real multi-site ADP average rather than a single
 *      hand-scraped rank list. Not currently used for Haven Hill (see above)
 *      but left in place in case a league goes back to a FantasyPros source.
 */
export function parseFantasyProsRanks(csvText) {
  const lines = csvText.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length === 0) return [];
  const header = splitCsvLine(lines[0]).map(s => s.trim().toLowerCase());

  if (header.includes('player_name')) {
    return parseCuratedPositionalRanks(lines, header);
  }
  if (header.includes('player (bye)') && header.includes('pos')) {
    return parseOverallAdpExport(lines, header);
  }
  throw new Error(`Unrecognized FantasyPros CSV format. Header: ${lines[0]}`);
}

function parseCuratedPositionalRanks(lines, header) {
  const iPos = header.indexOf('position');
  const iRank = header.indexOf('positional_rank');
  const iName = header.indexOf('player_name');
  const iTeam = header.indexOf('nfl_team');
  const iBye = header.indexOf('bye_week');
  const iEcr = header.indexOf('ecr');
  if (iPos < 0 || iRank < 0 || iName < 0) {
    throw new Error(`Missing required columns in FantasyPros CSV. Header: ${lines[0]}`);
  }
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    out.push({
      position: cols[iPos],
      positional_rank: parseInt(cols[iRank], 10),
      player_name: cols[iName],
      nfl_team: cols[iTeam],
      bye_week: cols[iBye] ? parseInt(cols[iBye], 10) : null,
      ecr: cols[iEcr] ? parseInt(cols[iEcr], 10) : null,
    });
  }
  return out;
}

/**
 * Parse FantasyPros' native "Overall ADP Rankings" export.
 *
 * Row shape: Rank,"Player (Bye)",POS,ESPN,Sleeper,CBS,NFL,RTSports,Fantrax,AVG,Real-Time
 *   e.g. 1,"Jahmyr Gibbs   DET (6)",RB1,1,1,1,,1,1,1.0,1
 *
 * "Player (Bye)" packs three things into one field: name, team code, and bye
 * week in parens. Team defenses pack the literal string "DST" where a team
 * code would go (e.g. "Houston Texans DST   (8)"), and some rows (in-season
 * free agents, retirees at the bottom of the file) have no team/bye suffix
 * at all. POS packs position + positional rank together (e.g. "RB12").
 *
 * The overall Rank column stands in for `ecr`: same role (a global fallback
 * rank when no positional history exists for a player), just derived from
 * consensus ADP instead of a separate expert-rank poll.
 */
function parseOverallAdpExport(lines, header) {
  const iRank = header.indexOf('rank');
  const iPlayerBye = header.indexOf('player (bye)');
  const iPos = header.indexOf('pos');
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const posMatch = (cols[iPos] || '').trim().match(/^([A-Za-z]+)(\d+)$/);
    if (!posMatch) continue; // malformed/blank row

    let position = posMatch[1].toUpperCase();
    if (position === 'DST') position = 'DEF'; // align with the footballguys importer's code
    const positional_rank = parseInt(posMatch[2], 10);

    const { name, team, bye } = splitPlayerByeField(cols[iPlayerBye] || '');

    out.push({
      position,
      positional_rank,
      player_name: name,
      nfl_team: team,
      bye_week: bye,
      ecr: cols[iRank] ? parseInt(cols[iRank], 10) : null,
    });
  }
  return out;
}

/**
 * Split a "Player (Bye)" field into { name, team, bye }. Handles three shapes:
 *   "Jahmyr Gibbs   DET (6)"        -> name, team code, bye
 *   "Houston Texans DST   (8)"      -> name (sans "DST"), team null, bye
 *   "Tyreek Hill"                   -> name only, team/bye null (no team on file)
 */
function splitPlayerByeField(field) {
  const trimmed = field.trim();
  const m = trimmed.match(/^(.*?)\s+([A-Z]{2,4})\s*\((\d+)\)\s*$/);
  if (!m) return { name: trimmed, team: null, bye: null };
  const [, rawName, token, byeStr] = m;
  return {
    name: rawName.trim(),
    team: token === 'DST' ? null : token,
    bye: parseInt(byeStr, 10),
  };
}

/**
 * Normalize a player name for matching between sources. Strips diacritics and
 * punctuation, lowercases, drops common suffixes (Jr, Sr, II, III).
 *
 * Diacritic folding matters: Footballguys writes "Eddy Piñeiro" and
 * FantasyPros writes "Eddy Pineiro". Without folding, he silently loses his
 * ADP. NFD decomposes accented characters into base + combining mark, and the
 * combining marks are then removed.
 */
export function normalizeName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.'`,]/g, '')
    .replace(/\s+(jr|sr|ii|iii|iv|v)$/i, '')
    .trim();
}

// ---------------------------------------------------------------------------
// Cross-source name matching
//
// Exact normalized-name equality misses two mechanical cases:
//
//   1. Diacritics. Handled in normalizeName above.
//   2. First-name variants. Footballguys says "Ken Walker III", FantasyPros
//      says "Kenneth Walker III". Same player, different string.
//
// The fallback below keys on last name plus position, optionally plus team,
// and only accepts a match when it is unambiguous on BOTH sides and the first
// names are compatible (one a prefix of the other, e.g. ken/kenneth,
// mike/michael, cam/cameron). Both guards matter: without uniqueness, two
// different RBs named Taylor could cross-match; without the prefix check, a
// last-name-and-position collision between two genuinely different players
// would be accepted.
//
// Non-prefix nicknames (Hollywood/Marquise, Bill/William) are not derivable.
// Those go in the `aliases` option, sourced from the league's overrides file.
// ---------------------------------------------------------------------------

function nameParts(name) {
  const parts = normalizeName(name).split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return { first: '', last: parts[0] };
  return { first: parts[0], last: parts[parts.length - 1] };
}

function firstNamesCompatible(a, b) {
  if (!a || !b) return true;           // a single-token name can't disagree
  if (a === b) return true;
  return a.startsWith(b) || b.startsWith(a);
}

const teamKey = t => String(t || '').trim().toLowerCase();

/**
 * Build a matcher that resolves a projection-pool player to an ADP entry.
 *
 * @param {Map} byPlayerKey normalized-name -> ADP entry (from computeLeagueAdp)
 * @param {Object} opts
 *   aliases: [{ from, to }] manual name equivalences, applied in either
 *            direction, checked before the heuristic fallback.
 * @returns {(player: {name, position, team}) => {entry, matchType}|null}
 *   matchType is 'exact' | 'alias' | 'last_name_team' | 'last_name'
 */
export function buildAdpMatcher(byPlayerKey, opts = {}) {
  const aliasPairs = opts.aliases ?? [];
  const aliasMap = new Map();
  for (const a of aliasPairs) {
    if (!a || !a.from || !a.to) continue;
    aliasMap.set(normalizeName(a.from), normalizeName(a.to));
    aliasMap.set(normalizeName(a.to), normalizeName(a.from));
  }

  // Index the ADP side by last name + position (+ team). Anything ambiguous
  // is marked null so it can never produce a match.
  const byLastPosTeam = new Map();
  const byLastPos = new Map();
  const addTo = (map, key, entry) => {
    if (map.has(key)) map.set(key, null); // collision -> unusable
    else map.set(key, entry);
  };
  for (const entry of byPlayerKey.values()) {
    const np = nameParts(entry.player_name);
    if (!np) continue;
    const pos = String(entry.position || '').toUpperCase();
    addTo(byLastPosTeam, `${np.last}|${pos}|${teamKey(entry.nfl_team)}`, entry);
    addTo(byLastPos, `${np.last}|${pos}`, entry);
  };

  return function matchPlayer(player) {
    const key = normalizeName(player.name);
    const exact = byPlayerKey.get(key);
    if (exact) return { entry: exact, matchType: 'exact' };

    const aliased = aliasMap.get(key);
    if (aliased) {
      const hit = byPlayerKey.get(aliased);
      if (hit) return { entry: hit, matchType: 'alias' };
    }

    const np = nameParts(player.name);
    if (!np) return null;
    const pos = String(player.position || '').toUpperCase();

    const withTeam = byLastPosTeam.get(`${np.last}|${pos}|${teamKey(player.team)}`);
    if (withTeam && firstNamesCompatible(np.first, nameParts(withTeam.player_name)?.first)) {
      return { entry: withTeam, matchType: 'last_name_team' };
    }

    // Team codes disagree across sources often enough (FA, JAC/JAX, LA/LAR)
    // that a team-free pass is worth having, still gated on uniqueness and
    // first-name compatibility.
    const noTeam = byLastPos.get(`${np.last}|${pos}`);
    if (noTeam && firstNamesCompatible(np.first, nameParts(noTeam.player_name)?.first)) {
      return { entry: noTeam, matchType: 'last_name' };
    }

    return null;
  };
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += c;
    } else {
      if (c === ',') { out.push(cur); cur = ''; }
      else if (c === '"') inQuotes = true;
      else cur += c;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Apply user overrides to the current-season player list before computing
 * league ADP. Two override types are supported:
 *
 *   positional_rank: Renumber a player within their position, and reshuffle
 *     the ranks of other players accordingly. If Lamar Jackson (currently
 *     QB1) is overridden to QB4, then whoever was QB2 becomes QB1, QB3
 *     becomes QB2, and Lamar takes the QB4 slot. Anyone below QB4 is
 *     unaffected.
 *
 *   expected_pick: Bypass the historical model entirely for this player.
 *     Their expectedPick is set directly to the provided value. Useful for
 *     tier compression: pick a group of TEs and pin them all at pick 25.
 *
 * @param {Array} currentSeasonPlayers Parsed from parseFantasyProsRanks.
 * @param {Object} overridesJson Content of haven_hill_overrides.json.
 * @returns {{players: Array, forcedPicks: Map<string, number>}}
 *   players: the input array with positional_rank possibly renumbered.
 *   forcedPicks: normalized-name -> forced expected_pick (applied later in computeLeagueAdp).
 */
export function applyOverrides(currentSeasonPlayers, overridesJson) {
  const players = currentSeasonPlayers.map(p => ({ ...p }));
  const forcedPicks = new Map();
  if (!overridesJson || !Array.isArray(overridesJson.player_overrides)) {
    return { players, forcedPicks };
  }

  for (const ov of overridesJson.player_overrides) {
    const key = normalizeName(ov.player_name);
    const player = players.find(p => normalizeName(p.player_name) === key);
    if (!player) continue; // Silently ignore missing (name changes, cuts, etc.)

    if (ov.expected_pick != null) {
      forcedPicks.set(key, Number(ov.expected_pick));
    }

    if (ov.positional_rank != null) {
      renumberPosition(players, player, Number(ov.positional_rank));
      player.override_reason = ov.reason ?? null;
    } else if (ov.expected_pick != null) {
      player.override_reason = ov.reason ?? null;
    }
  }

  return { players, forcedPicks };
}

function renumberPosition(players, target, newRank) {
  const pos = target.position;
  const oldRank = target.positional_rank;
  if (oldRank === newRank) return;

  // Sort players at this position by current rank ascending.
  const inPos = players
    .filter(p => p.position === pos)
    .sort((a, b) => a.positional_rank - b.positional_rank);

  // Remove target, then reinsert at newRank position.
  const withoutTarget = inPos.filter(p => p !== target);
  const idx = Math.max(0, Math.min(withoutTarget.length, newRank - 1));
  withoutTarget.splice(idx, 0, target);

  // Reassign positional_rank sequentially 1..N.
  withoutTarget.forEach((p, i) => { p.positional_rank = i + 1; });
}
