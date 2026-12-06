// MFL Draft Dominator "Draft Summary" CSV importer.
//
// Parses draft history exports for league historical ADP. Two variants
// exist in the wild:
//
//   Newer (2024+): 6 columns
//     Pick, Pos, Player, Team, Selected By, Status
//     Pick wrapped in Excel text-forcing quotes: ="01.01"
//     Pos includes positional rank: "WR3", "RB1", "TE1"
//     Rows in draft order.
//
//   Older (2023):  7 columns
//     Pick, Pos, Ovr Pick, Player, Team, Selected By, Status
//     Pick unquoted: 01.01
//     Pos is bare position code: "WR", "RB"
//     Rows sorted by position, not by pick.
//
// This parser detects the variant automatically, strips Excel quoting,
// derives positional rank when missing (by walking picks in draft order),
// and returns a canonical DraftHistory object.
//
// Canonical shape:
//   {
//     year: number,
//     teams: number,        // derived from max posInRound seen
//     rounds: number,       // derived from max round seen
//     picks: [
//       {
//         pickNumber,          // 1-indexed absolute (1..teams*rounds)
//         round,               // 1-indexed
//         posInRound,          // 1-indexed
//         position,            // canonical code: QB, RB, WR, TE, K, DEF
//         positionRankAtTime,  // Nth player at this position drafted so far
//         playerName,
//         nflTeam,             // e.g., "Cin"
//         byeWeek,             // integer or null (from the "Cin/10" cell)
//         drafterTeamName,
//       }
//     ]
//   }
//
// MFL position code translation follows the same map used elsewhere in
// this project. "PK" -> "K", "Def" -> "DEF", etc.

const POSITION_MAP = {
  QB: 'QB',
  RB: 'RB',
  WR: 'WR',
  TE: 'TE',
  K:  'K',   // some exports
  PK: 'K',   // Draft Dominator convention for kickers
  DEF: 'DEF',
  Def: 'DEF',
  DE:  'DEF', // rare; treat as team defense to be safe
};

/**
 * Parse a Draft Dominator CSV export.
 * @param {string} csvText  Raw file contents.
 * @param {Object} [opts]
 * @param {number} [opts.year]  Season year. Falls back to null.
 * @returns {{year, teams, rounds, picks: Array}}
 */
export function importMflDraftSummary(csvText, opts = {}) {
  const year = opts.year ?? null;
  const { headers, rows } = parseCsv(csvText);

  const cols = headers.map(h => h.trim().toLowerCase());
  const idx = (name) => cols.indexOf(name);

  const iPick     = idx('pick');
  const iPos      = idx('pos');
  const iPlayer   = idx('player');
  const iTeam     = idx('team');
  const iDrafter  = idx('selected by');

  if (iPick < 0 || iPos < 0 || iPlayer < 0 || iTeam < 0 || iDrafter < 0) {
    throw new Error(
      `Missing required columns. Found: ${headers.join(', ')}. ` +
      `Need at least: Pick, Pos, Player, Team, Selected By.`
    );
  }

  // Parse each row into an intermediate object.
  const intermediate = rows.map(row => {
    const pickCell = stripExcelQuote(row[iPick]).trim();
    const [roundStr, posInRoundStr] = pickCell.split('.');
    const round = parseInt(roundStr, 10);
    const posInRound = parseInt(posInRoundStr, 10);

    if (!Number.isFinite(round) || !Number.isFinite(posInRound)) {
      throw new Error(`Cannot parse Pick value: ${row[iPick]}`);
    }

    const rawPos = (row[iPos] || '').trim();
    // Newer format: "WR3". Older format: "WR". Extract position + rank if
    // present, otherwise leave rank null and derive later.
    const posMatch = rawPos.match(/^([A-Za-z]+)(\d+)?$/);
    if (!posMatch) throw new Error(`Cannot parse Pos value: ${rawPos}`);
    const rawPositionCode = posMatch[1];
    const explicitRank = posMatch[2] ? parseInt(posMatch[2], 10) : null;
    const position = POSITION_MAP[rawPositionCode] ?? rawPositionCode;

    // Team column looks like "Cin/10". Split into NFL team and bye week.
    const teamCell = (row[iTeam] || '').trim();
    const [nflTeam, byeStr] = teamCell.split('/');
    const byeWeek = byeStr ? parseInt(byeStr, 10) : null;

    return {
      round,
      posInRound,
      position,
      positionRankAtTime: explicitRank,
      playerName: (row[iPlayer] || '').trim(),
      nflTeam: (nflTeam || '').trim(),
      byeWeek: Number.isFinite(byeWeek) ? byeWeek : null,
      drafterTeamName: (row[iDrafter] || '').trim(),
    };
  });

  // Sort by (round, posInRound) so we can safely derive absolute pick
  // numbers and positional ranks by walking in draft order.
  intermediate.sort((a, b) => (a.round - b.round) || (a.posInRound - b.posInRound));

  const teams = Math.max(...intermediate.map(p => p.posInRound));
  const rounds = Math.max(...intermediate.map(p => p.round));

  // Assign absolute pick number and, if missing, derive positional rank
  // by counting picks at that position up to and including this pick.
  const positionCounts = {};
  const picks = intermediate.map(p => {
    const pickNumber = (p.round - 1) * teams + p.posInRound;
    positionCounts[p.position] = (positionCounts[p.position] ?? 0) + 1;
    const positionRankAtTime = p.positionRankAtTime ?? positionCounts[p.position];
    return { ...p, pickNumber, positionRankAtTime };
  });

  return { year, teams, rounds, picks };
}

/**
 * Combine multiple parsed draft histories into a single aggregate keyed
 * by pick slot. Used downstream to build the positional probability
 * distribution.
 *
 * Returns:
 *   {
 *     seasons: [ {year, teams, rounds, picks} ],  // input, preserved
 *     byPickSlot: Map<pickNumber, Array<{position, positionRankAtTime, year, weight}>>,
 *     positions: Set<string>,
 *   }
 *
 * @param {Array} histories  Parsed histories from importMflDraftSummary.
 * @param {Object} [opts]
 * @param {Object} [opts.weights]  Map of year -> weight. Defaults to 1.0 each.
 */
export function aggregateDraftHistories(histories, opts = {}) {
  const weights = opts.weights ?? {};
  const byPickSlot = new Map();
  const positions = new Set();

  for (const h of histories) {
    const weight = h.year != null ? (weights[h.year] ?? 1) : 1;
    for (const p of h.picks) {
      positions.add(p.position);
      if (!byPickSlot.has(p.pickNumber)) byPickSlot.set(p.pickNumber, []);
      byPickSlot.get(p.pickNumber).push({
        position: p.position,
        positionRankAtTime: p.positionRankAtTime,
        year: h.year,
        weight,
      });
    }
  }

  return { seasons: histories, byPickSlot, positions };
}

// -------- helpers --------

function stripExcelQuote(s) {
  if (typeof s !== 'string') return s;
  // Excel's text-forcing prefix looks like ="value"
  const m = s.match(/^="?(.*?)"?$/);
  return m ? m[1] : s;
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = splitCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const row = splitCsvLine(lines[i]);
    if (row.length === 0 || (row.length === 1 && row[0] === '')) continue;
    rows.push(row);
  }
  return { headers, rows };
}

function splitCsvLine(line) {
  // Simple CSV splitter that handles double-quoted fields.
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else {
        cur += c;
      }
    } else {
      if (c === ',') { out.push(cur); cur = ''; }
      else if (c === '"') { inQuotes = true; }
      else cur += c;
    }
  }
  out.push(cur);
  return out;
}

/**
 * For each (position, positionRankAtTime) tuple across all historical
 * seasons, compute the average pick number.
 *
 * This is the input to the "league-adjusted ADP" model per Chris's
 * methodology: RB1 averages pick 1.3, WR1 averages 1.4, QB1 averages 1.8
 * in Haven Hill, so a current-season RB1 gets expected pick 1.3, etc.
 *
 * @param {Array} histories Parsed histories from importMflDraftSummary.
 * @param {Object} [opts]
 * @param {Object} [opts.weights] Map of year -> weight (defaults to 1.0).
 * @returns {Object} { [position]: { [rank]: { avgPick, seasonsSeen, samples } } }
 */
export function aggregatePosRankSlots(histories, opts = {}) {
  const weights = opts.weights ?? {};
  const buckets = {}; // { pos: { rank: [{pick, year, weight}, ...] } }

  for (const h of histories) {
    const weight = h.year != null ? (weights[h.year] ?? 1) : 1;
    for (const p of h.picks) {
      if (!buckets[p.position]) buckets[p.position] = {};
      if (!buckets[p.position][p.positionRankAtTime]) {
        buckets[p.position][p.positionRankAtTime] = [];
      }
      buckets[p.position][p.positionRankAtTime].push({
        pick: p.pickNumber,
        year: h.year,
        weight,
      });
    }
  }

  const out = {};
  for (const [pos, ranks] of Object.entries(buckets)) {
    out[pos] = {};
    for (const [rank, obs] of Object.entries(ranks)) {
      const totalWeight = obs.reduce((s, o) => s + o.weight, 0);
      const weightedSum = obs.reduce((s, o) => s + o.pick * o.weight, 0);
      out[pos][rank] = {
        avgPick: totalWeight > 0 ? weightedSum / totalWeight : 0,
        seasonsSeen: new Set(obs.map(o => o.year).filter(y => y != null)).size,
        samples: obs.map(o => o.pick),
      };
    }
  }
  return out;
}
