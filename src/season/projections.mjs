// Footballguys weekly projections -> each league's own scored value.
//
// Footballguys publishes one CSV per week covering every position, and it
// publishes RAW STATS rather than fantasy points. That is the useful shape: it
// means we run the numbers through each league's actual scoring rules instead
// of trying to reverse-engineer somebody else's point total. Dutch pays flat
// $0.25 per TD and Haven Hill pays 5 points plus PPR, so a single "projected
// fantasy points" column would have been wrong for both.
//
// WHAT THE FILE LOOKS LIKE
//
// Columns are stat categories with a group prefix: pass-, rush-, rec-, kck-,
// idp-, tmd-, pr-, kr-. Every row also carries set-id / set-name, because the
// file is not one projection but FOURTEEN, sliced two ways: by contributor
// (Maurile Tremblay, Dan Hindery, John Norton) and by position group. A given
// set-id covers exactly one slice, which is why the same name appears against
// several ids.
//
//   69612  Bottom Line Consensus   qb/rb/wr/te
//   69614  Bottom Line Consensus   pk
//   69613  Bottom Line Consensus   td   (team defense)
//   69552  Bottom Line Consensus   IDP
//
// Neither league starts IDP, so those rows are dropped: about 1,500 of the
// 3,258 in the week 2 file.
//
// WHY EXPECTATIONS, NOT LOOKUPS
//
// A projection is a mean, and several rules in both leagues are step
// functions: Haven Hill pays 3/4/5 for a field goal by distance and tiers
// points allowed, Dutch pays $0.25 per 100-yard rushing game. Scoring the tier
// AT the mean is not the same as the mean OF the tier, and it is biased in a
// direction that matters here: it pays a steady player for the bucket they sit
// in and pays a volatile one nothing for the bucket they often reach. Since
// the whole point of this tool is telling consistency apart from raw output,
// baking in that particular bias would be self-defeating.
//
// So the yardage bonuses go through src/engine/bonus_model.mjs, which converts
// a projection into the expected number of games clearing each threshold. It
// was fitted for season totals, but the model is
// G * Phi((total/G - T) / s), and a weekly row is just G = 1, where it reduces
// to the per-week probability of clearing T. No refit needed.

import { scorePlayer } from '../engine/scoring.mjs';
import { applyBonusModel, normalCdf } from '../engine/bonus_model.mjs';
import { standardTeam, positionForLeague } from './mflIngest.mjs';

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * A real CSV reader, because player names are quoted and several contain
 * commas and periods ("Marvin Harrison Jr.", "Amon-Ra St. Brown"). Splitting
 * on commas silently shifts every column right for exactly the players most
 * likely to be worth claiming.
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  const src = String(text ?? '').replace(/^﻿/, '');

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') { quoted = true; continue; }
    if (c === ',') { row.push(field); field = ''; continue; }
    if (c === '\r') continue;
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }

  return rows.filter(r => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

export function parseProjectionCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error('parseProjectionCsv: file is empty');
  const header = rows[0].map(h => h.trim());
  if (!header.includes('id') || !header.includes('pos') || !header.includes('set-id')) {
    throw new Error(`parseProjectionCsv: unexpected header, got [${header.slice(0, 6).join(', ')}...]`);
  }
  return rows.slice(1).map(r => {
    const o = {};
    header.forEach((h, i) => { o[h] = r[i] ?? ''; });
    return o;
  });
}

const num = v => {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : 0;
};

// ---------------------------------------------------------------------------
// Choosing which of the fourteen sets to believe
// ---------------------------------------------------------------------------

// Footballguys' own slice names for the position groups we care about.
export const SLICES = {
  offense: ['qb', 'rb', 'wr', 'te'],
  kicker: ['pk'],
  defense: ['td'],
};

// In preference order. "Bottom Line Consensus" is their published final number
// after late adjustments; "Projections Consensus" is the straight staff
// average. For week 2 the two were identical across all 404 offensive players
// and every stat compared, so the ordering costs nothing this week, but it is
// the right precedence when they do diverge.
export const SET_PREFERENCE = ['Bottom Line Consensus', 'Projections Consensus'];

/**
 * Work out which set-id to use for each slice. Returns the chosen id per slice
 * plus every candidate, so the build can report what it picked rather than
 * silently preferring one analyst.
 */
export function chooseSets(rows, preference = SET_PREFERENCE) {
  const out = {};
  for (const [slice, positions] of Object.entries(SLICES)) {
    const wanted = new Set(positions);
    const bySet = new Map();
    const totalRows = new Map();
    for (const r of rows) {
      totalRows.set(r['set-id'], (totalRows.get(r['set-id']) ?? 0) + 1);
    }
    for (const r of rows) {
      if (!wanted.has(r.pos)) continue;
      const key = r['set-id'];
      if (!bySet.has(key)) bySet.set(key, { setId: key, name: r['set-name'], rows: 0, focus: 0 });
      bySet.get(key).rows++;
    }
    // What share of the set is this slice. 1 means the set exists for this
    // slice and nothing else.
    for (const c of bySet.values()) c.focus = c.rows / (totalRows.get(c.setId) || c.rows);
    const candidates = [...bySet.values()].sort((a, b) =>
      b.rows - a.rows || b.focus - a.focus);
    // A set that covers only a handful of the slice's players is a fragment,
    // not a projection for the slice. Require most of the field.
    const best = candidates[0]?.rows ?? 0;
    const full = candidates.filter(c => c.rows >= best * 0.8);
    let chosen = null;
    for (const want of preference) {
      // Among sets that share the preferred name and cover the slice equally,
      // take the one most DEDICATED to it.
      //
      // The Sunday file for week 2 contained two sets called "Bottom Line
      // Consensus" carrying all 32 team defences: one that was nothing but
      // team defences, and one where they sat alongside 44 receivers, 26 backs
      // and 5 cornerbacks. Both covered the slice completely, so the previous
      // tie-break was whichever happened to appear first in the file, which is
      // not a decision at all. Focus makes it one: a set built for the slice
      // beats a set where the slice is incidental.
      const matches = full.filter(c => c.name === want);
      if (matches.length) {
        chosen = matches.reduce((a, b) => (b.focus > a.focus ? b : a));
        break;
      }
    }
    chosen = chosen ?? full[0] ?? null;
    out[slice] = { chosen, candidates };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Field goals
// ---------------------------------------------------------------------------

// The projections give an expected number of field goals made. They do not
// give the distances, and both leagues pay by distance. This is the one real
// approximation in the pipeline, so it is a named constant rather than a
// number buried in an expression.
//
// Distance mix of MADE field goals, league-wide. Made kicks skew shorter than
// attempts, which is why this is not the attempt distribution.
export const FG_MADE_MIX = [
  { under: 40, share: 0.55, midpoint: 32 },
  { under: 50, share: 0.28, midpoint: 44 },
  { under: 99, share: 0.17, midpoint: 53 },
];

// Dutch pays $0.005 per field goal yard on total FG yardage, so it needs an
// average made-kick distance rather than a bucket mix.
export const FG_AVG_MADE_YARDS = FG_MADE_MIX.reduce((a, b) => a + b.share * b.midpoint, 0);

/**
 * Haven Hill scores each field goal by its own distance (per_event scope), and
 * the engine needs a list of actual distances to do that. A projection of
 * "1.5 field goals" has no such list, so the expected value is computed here
 * against the mix above.
 *
 * The TIER TABLE still comes from the league config: only the distance
 * distribution lives in this file. That keeps the league's rules where every
 * other rule lives.
 */
export function expectedFgPoints(fgMade, tiers) {
  if (!tiers?.length || !(fgMade > 0)) return 0;
  const perKick = FG_MADE_MIX.reduce((sum, band) => {
    let points = 0;
    for (const t of tiers) if (band.midpoint >= t.at_least) points = t.points;
    return sum + band.share * points;
  }, 0);
  return fgMade * perKick;
}

// ---------------------------------------------------------------------------
// CSV columns -> the stat names the scoring configs use
// ---------------------------------------------------------------------------

/**
 * Both league configs name their stats the same way (passing_td, receptions,
 * points_allowed), so one mapping serves both. Anything a league does not
 * score is simply never read.
 */
export function statsFromRow(row) {
  const passAtt = num(row['pass-att']);
  const passCmp = num(row['pass-cmp']);
  const fgMade = num(row['kck-fgc']);

  return {
    passing_td: num(row['pass-td']),
    passing_yards: num(row['pass-yds']),
    passing_attempts: passAtt,
    passing_completions: passCmp,
    // A rate, not a count. The config marks the rule stat_is_rate, so it is
    // consumed as-is rather than divided by games.
    passing_completion_pct: passAtt > 0 ? (passCmp / passAtt) * 100 : 0,
    interceptions_thrown: num(row['pass-int']),
    sacks_taken: num(row['pass-sck']),

    rushing_td: num(row['rush-td']),
    rushing_yards: num(row['rush-yds']),
    rushing_attempts: num(row['rush-car']),

    receiving_td: num(row['rec-td']),
    receiving_yards: num(row['rec-yds']),
    receptions: num(row['rec-rec']),
    targets: num(row['rec-tgt']),

    // Dutch and Haven Hill both treat a two-point conversion as one event
    // regardless of how it was scored, so the three columns collapse.
    two_point_conversions: num(row['pass-2pt']) + num(row['rush-2pt']) + num(row['rec-2pt']),
    fumbles_lost: num(row['fum-lost']),
    return_td: num(row['pr-td']) + num(row['kr-td']),

    // Kicking. The column suffixes are attempted / converted / missed, which
    // the data confirms: xpa = xpc + xpm and fga = fgc + fgm on every row.
    extra_points_made: num(row['kck-xpc']),
    extra_points_attempted: num(row['kck-xpa']),
    field_goals_made: fgMade,
    field_goals_attempted: num(row['kck-fga']),
    field_goal_total_yards: fgMade * FG_AVG_MADE_YARDS,

    // Team defense.
    defensive_td: num(row['tmd-td']),
    safeties: num(row['tmd-saf']),
    defensive_2pt_return: num(row['tmd-2pr']),
    defensive_interceptions: num(row['tmd-int']),
    defensive_fumbles_recovered: num(row['tmd-fmr']),
    defensive_sacks: num(row['tmd-sck']),
    points_allowed: num(row['tmd-pa']),
    yards_allowed: num(row['tmd-ya']),
  };
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

/**
 * Footballguys position -> the position name this league's config scores.
 *
 * Dutch has no tight end: tight ends are drafted and scored as receivers, so
 * 'te' maps to WR there. Rather than hardcode that, the league's own starter
 * slots decide, which means a rules change is picked up without editing code.
 */
export function fgPositionToConfig(fgPos, config) {
  const eligible = new Set();
  for (const slot of config?.roster?.starters ?? []) {
    for (const e of slot.eligible ?? []) eligible.add(e);
  }
  const p = String(fgPos ?? '').toLowerCase();
  const direct = { qb: 'QB', rb: 'RB', wr: 'WR', te: 'TE', pk: 'K', td: 'DEF' }[p] ?? null;
  if (!direct) return null;
  if (direct === 'TE' && !eligible.has('TE')) return eligible.has('WR') ? 'WR' : null;
  return eligible.has(direct) ? direct : null;
}

// ---------------------------------------------------------------------------
// Joining to MFL
// ---------------------------------------------------------------------------

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

/**
 * Footballguys carries no MFL id and MFL's DETAILS=1 payload carries no
 * Footballguys id (it has cbs, espn, rotowire, sportsdata and others, but not
 * this one), so the join is on name and team. Normalising has to survive
 * diacritics, punctuation and generational suffixes.
 */
export function normalizeName(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[.'`’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(w => w && !SUFFIXES.has(w))
    .join(' ');
}

/**
 * The surname, for the last-resort match. MFL puts generational suffixes on
 * the wrong side of the comma ("Walker III, Kenneth"), so the suffix has to be
 * stripped before the last token is taken, or Kenneth Walker's surname reads
 * as "iii".
 *
 * Compound surnames ("Amon-Ra St. Brown") reduce to their final token, which
 * is imprecise but harmless: this index is only consulted when it holds
 * exactly one candidate for the team and position.
 */
export function surnameOf(naturalName) {
  const parts = normalizeName(naturalName).split(' ');
  return parts[parts.length - 1] ?? '';
}

/**
 * Index MFL's player list for lookup. Team entities (Def, Off) are keyed by
 * team code alone: MFL calls them "Bills, Buffalo" and Footballguys calls them
 * "Buffalo Bills", so matching on name would be pointless work when the team
 * code is already unambiguous.
 */
export function buildMflIndex(playersDoc, config) {
  const list = playersDoc?.players?.player ?? [];
  const byNameTeam = new Map();
  const byName = new Map();
  const bySurname = new Map();
  const defByTeam = new Map();
  const offByTeam = new Map();

  for (const p of Array.isArray(list) ? list : [list]) {
    const pos = String(p.position ?? '');
    const team = standardTeam(p.team);
    if (pos === 'Def') { defByTeam.set(team, p); continue; }
    if (pos === 'Off') { offByTeam.set(team, p); continue; }
    if (!['QB', 'RB', 'WR', 'TE', 'PK'].includes(pos)) continue;

    // MFL writes "Allen, Josh"; Footballguys writes "Josh Allen".
    const raw = String(p.name ?? '');
    const natural = raw.includes(',')
      ? `${raw.split(',').slice(1).join(',').trim()} ${raw.split(',')[0].trim()}`
      : raw;
    const key = normalizeName(natural);
    byNameTeam.set(`${key}|${team}`, p);
    // Free agents sit on team "FA" in MFL while Footballguys already has them
    // on their new club, so a name-only fallback is needed. Only useful when
    // the name is unique; ambiguous names are dropped rather than guessed.
    if (byName.has(key)) byName.set(key, null);
    else byName.set(key, p);

    // Surname, team and position. This exists because the two sources disagree
    // about first names more often than you would expect: Footballguys says
    // Kenny Gainwell, Chig Okonkwo, Matt Hibner and Hollywood Brown where MFL
    // says Kenneth, Chigoziem, Matthew and Marquise. Those are ordinary waiver
    // names, so dropping them would put holes in the board exactly where it is
    // meant to be useful. Position is the league's own (Dutch scores tight
    // ends as receivers), and a key with more than one candidate is poisoned
    // to null rather than guessed at.
    const sKey = `${surnameOf(natural)}|${team}|${positionForLeague(pos, config)}`;
    if (bySurname.has(sKey)) bySurname.set(sKey, null);
    else bySurname.set(sKey, p);
  }

  return { byNameTeam, byName, bySurname, defByTeam, offByTeam, config };
}

export function lookupMfl(index, { name, team, configPosition }) {
  const std = standardTeam(team);
  if (configPosition === 'DEF') return index.defByTeam.get(std) ?? null;
  if (configPosition === 'OT') return index.offByTeam.get(std) ?? null;
  const key = normalizeName(name);
  return index.byNameTeam.get(`${key}|${std}`)
    ?? index.byName.get(key)
    ?? index.bySurname.get(`${surnameOf(name)}|${std}|${configPosition}`)
    ?? null;
}

// ---------------------------------------------------------------------------
// Offensive team (Dutch only)
// ---------------------------------------------------------------------------

// Spread-to-win-probability sigma, reproducing the Wizard of Odds table Chris
// has used: -2.5 gives 0.575 against his 0.58, +3 gives 0.410 against his 0.40.
export const SPREAD_SIGMA = 13.2;

// MFL's nflSchedule export carries the spread but NOT the over/under, and
// there is no second source wired up, so the implied team total has to assume
// one. 44.5 is close to the recent league-wide average.
//
// What this costs: the RANKING of offensive teams is driven by the spread and
// is unaffected, since every game shares the same assumed total. The absolute
// dollars are off for games priced well away from the average, by about
// $0.01 for every two points the real total differs. A 52-point shootout is
// therefore understated by roughly four cents. Worth knowing, not worth
// blocking on.
export const DEFAULT_GAME_TOTAL = 44.5;

/**
 * Dutch starts an Offensive Team, scored on wins and points scored. Nobody
 * projects that as a stat line, but Vegas prices both: the implied team total
 * is (total - spread) / 2, and the win probability is the normal mass on the
 * favourable side of the spread.
 *
 * Returns null when there is no line, which is the normal state until
 * Thursday. A zero would read as "projected to score nothing".
 */
export function offensiveTeamStats({ spread, total = null }) {
  if (spread == null) return null;
  const t = total ?? DEFAULT_GAME_TOTAL;
  return {
    team_points_scored: (t - spread) / 2,
    team_wins: normalCdf(-spread / SPREAD_SIGMA),
    totalAssumed: total == null,
  };
}

/**
 * Team -> line, from an nflSchedule export, or null when the lines are not out.
 *
 * MFL writes 0 for a spread it does not have yet, which is indistinguishable
 * from a genuine pick-em on a single game. Across a full week it is not:
 * seventeen straight zeroes means the books have not posted, one zero among
 * sixteen real numbers means one pick-em. So the whole week decides.
 */
export function vegasFromSchedule(schedule) {
  const rows = [];
  for (const g of schedule?.games ?? []) {
    for (const t of g.teams ?? []) {
      if (t.spread == null) continue;
      rows.push([standardTeam(t.team), Number(t.spread)]);
    }
  }
  if (!rows.length) return null;
  if (rows.every(([, s]) => s === 0)) return null;
  return new Map(rows.map(([team, spread]) => [team, { spread, total: null }]));
}

// ---------------------------------------------------------------------------
// Ceiling, not just expectation
// ---------------------------------------------------------------------------

/**
 * How likely a player is to post a big week, and how likely he is to post
 * nothing.
 *
 * A projection is a mean, and a mean is the wrong number for a waiver claim.
 * Chris is not trying to add a tenth of a cent of expected value to Sunday; he
 * is trying to find someone who might win him a week later in the season. Two
 * players projected identically can have completely different distributions,
 * and in Dutch, where a touchdown pays a flat $0.25 regardless of length, the
 * distribution is almost entirely about whether the man scores.
 *
 * So touchdowns are modelled as Poisson on the projected count. That is a
 * reasonable fit for rare independent events and, more to the point, it turns
 * "0.5 projected touchdowns" into the two numbers that actually matter: a 61%
 * chance of not scoring at all, and a 9% chance of scoring twice.
 *
 * Yardage is deliberately left out. It contributes through the tier model
 * already, and folding it in here would blur the one signal this is for.
 */
export function touchdownOutlook(expectedTds) {
  const lambda = Math.max(0, Number(expectedTds) || 0);
  const p0 = Math.exp(-lambda);
  return {
    expected: Number(lambda.toFixed(3)),
    // Posts nothing in the category that drives the scoring.
    bust: Number(p0.toFixed(3)),
    // Two or more, which in Dutch is $0.50 and usually a won week at the
    // position.
    spike: Number((1 - p0 * (1 + lambda)).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// Floor on the combined-yardage bonus
// ---------------------------------------------------------------------------

/**
 * Stop projecting a combined-yardage bonus for players who are nowhere near it.
 *
 * Dutch pays $0.25 when a back or receiver's rushing and receiving yards sum
 * to 150 in a game AND neither figure reached 100 on its own. The bonus model
 * treats that as a probability rather than a yes-or-no test, which is right in
 * principle: a back projected for 120 combined yards really will post the odd
 * balanced 150-yard game, and scoring the condition once at his average pays
 * him nothing for it.
 *
 * Carried to its conclusion, though, every back in the league gets a sliver,
 * because a normal distribution assigns some probability to anything. Ty
 * Johnson projects 7.5 combined yards and still collects three hundredths of a
 * cent. Chris's instruction is that a player projected under 100 combined
 * yards should not carry a 150-yard bonus at all, and he is right: at that
 * distance the number is an artefact of the distribution's tail rather than a
 * real expectation, and the fitted spread was never validated that far out.
 *
 * Note this is a PROJECTION policy, not a league rule, which is why it lives
 * in the in_season block rather than in scoring.rules. The league still pays
 * the bonus to anyone who earns it; this only governs what gets forecast.
 *
 * Measured on the week 2 file: 75 players fell below the line for a combined
 * $0.1035, the largest single credit being De'Von Achane at $0.0060 on 91.0
 * projected yards.
 */
export function applyConditionalFloor(players, config) {
  const floor = config?.in_season?.projection?.conditional_bonus_min_combined;
  if (!(floor > 0)) return players;

  const rules = (config.scoring?.rules ?? []).filter(r => r.type === 'conditional_bonus');
  if (!rules.length) return players;

  for (const p of players) {
    for (const rule of rules) {
      if (!rule.positions.includes(p.position)) continue;
      if (p.tier_hits?.[rule.id] == null) continue;
      const sumCond = (rule.conditions ?? []).find(c => c.type === 'sum_at_least');
      if (!sumCond?.stats?.length) continue;
      const combined = sumCond.stats.reduce((a, s) => a + (p.stats?.[s] ?? 0), 0);
      if (combined < floor) p.tier_hits[rule.id] = 0;
    }
  }
  return players;
}

// ---------------------------------------------------------------------------
// Top level
// ---------------------------------------------------------------------------

/**
 * Score one week's projections under one league's rules.
 *
 * @returns {{players: Array, unmatched: Array, sets: object, notes: Array}}
 */
export function projectWeek({ csvText, playersDoc, config, bonusParams = null, vegas = null }) {
  const rows = parseProjectionCsv(csvText);
  const sets = chooseSets(rows);
  const index = buildMflIndex(playersDoc, config);
  const notes = [];

  const keep = new Set();
  for (const s of Object.values(sets)) if (s.chosen) keep.add(s.chosen.setId);
  if (!keep.size) throw new Error('projectWeek: no usable projection set found in the CSV');

  const fgRule = (config.scoring.rules ?? [])
    .find(r => r.stat === 'field_goal_yards' && r.scope === 'per_event');

  const staged = [];
  const unmatched = [];

  for (const row of rows) {
    if (!keep.has(row['set-id'])) continue;
    const position = fgPositionToConfig(row.pos, config);
    if (!position) continue; // IDP, or a position this league does not start

    const mfl = lookupMfl(index, { name: row.name, team: row.team, configPosition: position });
    if (!mfl) {
      unmatched.push({ name: row.name, team: row.team, pos: row.pos, position });
      continue;
    }

    staged.push({
      id: String(mfl.id),
      name: row.name,
      position,
      team: standardTeam(row.team),
      mflTeam: mfl.team,
      games_played: 1, // a weekly row: every per_game rule is exactly this game
      stats: statsFromRow(row),
      source: row['set-name'],
    });
  }

  // Dutch's Offensive Team has no projection row of its own; it is priced off
  // the Vegas line for each club.
  if (index.offByTeam.size && (config.roster?.starters ?? []).some(s => (s.eligible ?? []).includes('OT'))) {
    let priced = 0;
    for (const [team, p] of index.offByTeam) {
      const line = vegas?.get?.(team) ?? null;
      const stats = line ? offensiveTeamStats(line) : null;
      if (!stats) continue;
      staged.push({
        id: String(p.id), name: `${team} offense`, position: 'OT', team,
        mflTeam: p.team, games_played: 1, stats, source: 'vegas line',
      });
      priced++;
    }
    if (!priced) notes.push('Offensive Team is unpriced: no Vegas lines are loaded for this week. Run the fetcher to pull them.');
  }

  // Turn the step-function rules into expectations rather than lookups at the
  // mean. G = 1 here, so the fitted season model reduces to a per-week
  // probability of clearing each threshold.
  const withBonuses = bonusParams
    ? applyBonusModel(staged, config, bonusParams).players
    : staged;
  if (!bonusParams) notes.push('Bonus model params missing: yardage bonuses scored at the mean, which understates volatile players.');

  applyConditionalFloor(withBonuses, config);

  const players = withBonuses.map(p => {
    const { total, breakdown } = scorePlayer(p, config);
    let value = total;
    const extra = [];

    // Per-event field goal scoring needs real distances the projection does
    // not have, so it is computed against the made-kick distance mix using
    // this league's own tier table.
    if (fgRule && p.position === 'K') {
      const fgPoints = expectedFgPoints(p.stats.field_goals_made, fgRule.tiers);
      if (fgPoints) { value += fgPoints; extra.push({ ruleId: fgRule.id, points: fgPoints, note: 'expected over made-FG distance mix' }); }
    }

    const tds = (p.stats?.rushing_td ?? 0) + (p.stats?.receiving_td ?? 0) + (p.stats?.passing_td ?? 0);
    return {
      playerId: p.id,
      name: p.name,
      position: p.position,
      team: p.team,
      projected: Number(value.toFixed(3)),
      outlook: touchdownOutlook(tds),
      breakdown: [...breakdown, ...extra],
      source: p.source,
    };
  }).sort((a, b) => b.projected - a.projected);

  return { players, unmatched, sets, notes };
}
