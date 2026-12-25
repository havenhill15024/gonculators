// MFL in-season ingest: turn the saved export?TYPE=... payloads into the
// shapes the season modules consume.
//
// WHY THIS IS A SEPARATE MODULE FROM src/mfl/draftResults.mjs
//
// draftResults.mjs owns the LIVE DRAFT feed: an XML file that only exists
// while a draft is running, parsed under time pressure, where a wrong id
// drafts the wrong human. This module owns the SEASON exports: stable JSON,
// pulled once or twice a week, where the cost of an error is a wrong number in
// a report. Different feeds, different failure modes, different tolerances.
//
// What is shared is deliberately imported rather than copied: the MFL position
// codes and the "Last, First" name convention are the same in both feeds, so
// mflPositionToConfig and mflNameToNatural come from draftResults.mjs. Do not
// reimplement them here.
//
// SOURCE OF THE PAYLOADS, AND THE TWO-HOST GOTCHA
//
// League-scoped exports go to the league's own server:
//
//   https://<host>.myfantasyleague.com/<year>/export?TYPE=<kind>&L=<league>&JSON=1
//
// That covers league, rosters, weeklyResults, playerScores and freeAgents.
// Dutch is host www49, league 48645. Haven Hill is league 71627, host www45.
//
// Pool-wide exports that are not about one league go to the API host instead:
//
//   https://api.myfantasyleague.com/<year>/export?TYPE=<kind>&JSON=1
//
// That covers nflSchedule, which classifyPlayerWeek needs for its finalTeams
// set. Sending a pool-wide TYPE to a league server does not redirect; it
// returns {"error":{"$t":"Invalid request. This API request must go to
// api.myfantasyleague.com"}} with an HTTP 200, so a naive fetch stores an
// error document as if it were data. Confirmed the hard way, 2026-09-15.
//
// The league export is public for Dutch: TYPE=rosters returns all 64
// franchises, not just the requesting owner's, which is what makes the
// division comparison possible without an API key.
//
// VERIFIED AGAINST REAL CAPTURES. Unlike the live draft feed, every parser
// here is pinned to an actual saved response in data/mfl_samples/ (captured
// 2026-09-14, week 1). Shape tolerance is still present where MFL's JSON
// encoder is known to vary, but the happy path is a fixture, not a guess.

import { mflPositionToConfig, mflNameToNatural } from '../mfl/draftResults.mjs';

// ---------------------------------------------------------------------------
// Shape helpers
//
// MFL's JSON encoder collapses a single-element list into a bare object. Every
// list access has to survive that, so it goes through asArray.
// ---------------------------------------------------------------------------

/** Normalize MFL's "list or lone object or missing" into an array. */
export function asArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function asDoc(json) {
  return typeof json === 'string' ? JSON.parse(json) : json;
}

/** MFL sends everything as strings. Parse to a finite number or return null. */
function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Split MFL's trailing-comma id lists ("1,2,3,") into a clean array. */
export function splitIdList(s) {
  return String(s ?? '')
    .split(',')
    .map(x => x.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Export kind detection
//
// The saved files are named by whoever saved them, so classify by content
// rather than filename. This is what lets the weekly capture be a folder of
// arbitrarily named .json files instead of a naming convention nobody will
// remember in November.
// ---------------------------------------------------------------------------

const KIND_BY_TOP_KEY = {
  league: 'league',
  rosters: 'rosters',
  weeklyResults: 'weeklyResults',
  players: 'players',
  playerScores: 'playerScores',
  freeAgents: 'freeAgents',
  nflSchedule: 'nflSchedule',
  injuries: 'injuries',
};

/** @returns {string|null} the export TYPE this payload came from. */
export function detectExportKind(json) {
  const doc = asDoc(json);
  if (!doc || typeof doc !== 'object') return null;
  for (const key of Object.keys(doc)) {
    if (KIND_BY_TOP_KEY[key]) return KIND_BY_TOP_KEY[key];
  }
  return null;
}

/**
 * Read MFL's error envelope, if this payload is one.
 *
 * MFL returns errors with HTTP 200 and a body of
 * {"error":{"$t":"..."},"version":"1.0","encoding":"utf-8"}, so a saved
 * response can look perfectly healthy on disk while containing nothing but a
 * complaint. Wrong-host requests are the common case: sending a pool-wide TYPE
 * to a league server yields "This API request must go to
 * api.myfantasyleague.com". Surface these by name rather than letting them
 * fall through as an unrecognized file.
 *
 * @returns {string|null} the error text, or null if this is not an error.
 */
export function mflErrorText(json) {
  const doc = asDoc(json);
  const err = doc?.error;
  if (err == null) return null;
  if (typeof err === 'string') return err;
  return String(err.$t ?? err.message ?? JSON.stringify(err));
}

// ---------------------------------------------------------------------------
// TYPE=league
// ---------------------------------------------------------------------------

/**
 * @returns {{
 *   id: string, name: string,
 *   divisions: Array<{id: string, name: string}>,
 *   franchises: Array<{id, name, owner, division, email, waiverOrder}>,
 * }}
 */
export function parseLeagueJson(json) {
  const L = asDoc(json)?.league;
  if (!L) throw new Error('parseLeagueJson: no "league" key; wrong export TYPE?');

  const divisions = asArray(L.divisions?.division).map(d => ({
    id: String(d.id ?? ''),
    // MFL preserves whatever the commissioner typed, including the double
    // space in "Green  Mountain". Collapse it so display and lookup agree.
    name: String(d.name ?? '').replace(/\s+/g, ' ').trim(),
  }));

  const franchises = asArray(L.franchises?.franchise).map(f => ({
    id: String(f.id ?? ''),
    name: String(f.name ?? '').trim(),
    owner: String(f.owner_name ?? '').trim(),
    division: f.division == null ? null : String(f.division),
    email: String(f.email ?? '').trim().toLowerCase(),
    waiverOrder: num(f.waiverSortOrder),
  }));

  return {
    id: String(L.id ?? ''),
    name: String(L.name ?? '').trim(),
    divisions,
    franchises,
  };
}

/** Franchises in one division, ordered by id so output is stable. */
export function franchisesInDivision(league, divisionId) {
  const want = String(divisionId);
  return league.franchises
    .filter(f => f.division === want)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Locate one franchise by owner name, franchise name, or email.
 *
 * Throws on ambiguity rather than picking one. Dutch has two Dinnins in the
 * same division, so a substring match on "Dinnin" is genuinely ambiguous and
 * silently choosing would attribute Tom's roster to Chris.
 */
export function findFranchise(league, needle) {
  const q = String(needle ?? '').trim().toLowerCase();
  if (!q) throw new Error('findFranchise: empty search term');

  const exact = league.franchises.filter(f =>
    f.id.toLowerCase() === q ||
    f.owner.toLowerCase() === q ||
    f.name.toLowerCase() === q ||
    f.email === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(`findFranchise: "${needle}" matches ${exact.length} franchises exactly: ` +
      exact.map(f => `${f.id} ${f.name}`).join(', '));
  }

  const loose = league.franchises.filter(f =>
    f.owner.toLowerCase().includes(q) || f.name.toLowerCase().includes(q));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) {
    throw new Error(`findFranchise: "${needle}" is ambiguous, matches: ` +
      loose.map(f => `${f.id} ${f.name} (${f.owner})`).join(', ') +
      '. Use the franchise id instead.');
  }
  throw new Error(`findFranchise: no franchise matches "${needle}"`);
}

// ---------------------------------------------------------------------------
// TYPE=players&DETAILS=1
// ---------------------------------------------------------------------------

/**
 * Index the player dictionary by MFL id.
 *
 * NOTE FOR THE PROJECTION JOIN. DETAILS=1 returns foreign ids for CBS, ESPN,
 * Rotowire, Sportsdata, Fleaflicker and the Stats global id, but NOT a
 * Footballguys id. So the MFL-to-Footballguys join cannot be done on a shared
 * key and has to fall back to name matching via buildPlayerIdMap. That is the
 * main integration risk in the weekly projection path; it does not affect
 * anything in this module, which is id-native throughout.
 *
 * @returns {Map<string, {id, name, rawName, position, mflPosition, team}>}
 */
export function parsePlayersJson(json) {
  const list = asArray(asDoc(json)?.players?.player);
  const byId = new Map();
  for (const p of list) {
    const id = String(p.id ?? '');
    if (!id) continue;
    byId.set(id, {
      id,
      name: mflNameToNatural(p.name ?? ''),
      rawName: String(p.name ?? ''),
      // Config-space position under the SHARED map. Per-league overrides (such
      // as Dutch folding TE into WR) are applied later by positionForLeague,
      // because the same MFL player is a TE in Haven Hill and a WR in Dutch.
      position: mflPositionToConfig(p.position),
      mflPosition: String(p.position ?? ''),
      team: String(p.team ?? '').toUpperCase(),
    });
  }
  return byId;
}

/**
 * Apply a league's position overrides on top of the shared MFL mapping.
 *
 * League behaviour belongs in the league config, so the override table lives
 * at config.in_season.mfl.position_map. Dutch needs two entries the shared map
 * cannot carry: "Off" is an offensive team (a position that only exists in
 * this pool), and "TE" collapses to "WR" because Dutch has no tight end slot.
 */
export function positionForLeague(mflPosition, config) {
  const overrides = config?.in_season?.mfl?.position_map ?? {};
  const raw = String(mflPosition ?? '').trim();
  if (Object.hasOwn(overrides, raw)) return overrides[raw];
  const upper = raw.toUpperCase();
  for (const [k, v] of Object.entries(overrides)) {
    if (k.toUpperCase() === upper) return v;
  }
  return mflPositionToConfig(raw);
}

// ---------------------------------------------------------------------------
// TYPE=rosters
// ---------------------------------------------------------------------------

/**
 * @returns {{week: number|null, byFranchise: Map<string, Array<{playerId, drafted, status}>>}}
 */
export function parseRostersJson(json) {
  const list = asArray(asDoc(json)?.rosters?.franchise);
  if (!list.length) throw new Error('parseRostersJson: no "rosters" key; wrong export TYPE?');

  let week = null;
  const byFranchise = new Map();
  for (const f of list) {
    if (week == null) week = num(f.week);
    byFranchise.set(String(f.id ?? ''), asArray(f.player).map(p => ({
      playerId: String(p.id ?? ''),
      // "1.08" is round.pick within the division draft. Kept because it is the
      // only durable record of where a player came from once the season starts.
      drafted: p.drafted == null ? null : String(p.drafted),
      status: String(p.status ?? '').toUpperCase() || null,
    })));
  }
  return { week, byFranchise };
}

/**
 * Split a roster into the men who count against the active limit and the men
 * who do not.
 *
 * Haven Hill carries one injured reserve slot that sits outside the sixteen,
 * which is why that roster reads 17 against a limit of 16 and why the tool
 * spent three weeks reporting a cut that was never due. MFL already says so:
 * every roster entry carries a status, and the league export gives the number
 * of IR and taxi slots (`injuredReserve`, `taxiSquad`), so none of this needs
 * to be configured by hand or inferred from the overshoot.
 *
 * An absent status means an ordinary roster spot. Dutch sends no status at all
 * on some entries and has zero IR slots, so the default has to be active.
 */
export function splitRosterByStatus(entries = []) {
  const active = [];
  const injuredReserve = [];
  const taxi = [];
  for (const e of entries) {
    const st = String(e?.status ?? e?.rosterStatus ?? '').toUpperCase();
    if (st === 'INJURED_RESERVE') injuredReserve.push(e);
    else if (st === 'TAXI_SQUAD') taxi.push(e);
    else active.push(e);
  }
  return { active, injuredReserve, taxi };
}

/**
 * Join a franchise's roster to the player dictionary and to league positions.
 *
 * Unknown ids are returned with a null name rather than dropped. A roster that
 * silently loses a player is worse than one that shows a gap, because the
 * consistency denominators are computed off roster size.
 */
export function resolveRoster(rosterEntries, playersById, config) {
  return asArray(rosterEntries).map(e => {
    const p = playersById.get(e.playerId) ?? null;
    return {
      playerId: e.playerId,
      drafted: e.drafted,
      rosterStatus: e.status,
      name: p?.name ?? null,
      team: p?.team ?? null,
      mflPosition: p?.mflPosition ?? null,
      position: p ? positionForLeague(p.mflPosition, config) : null,
      resolved: Boolean(p),
    };
  });
}

// ---------------------------------------------------------------------------
// TYPE=weeklyResults
// ---------------------------------------------------------------------------

/**
 * Parse the weekly matchup feed.
 *
 * THIS FEED IS EMPTY UNTIL THE WEEK IS SCORED, THEN IT IS THE RICHEST ONE.
 *
 * Pulled mid-week (before Monday night), every franchise comes back result
 * "T", spread "0", no franchise score, and per-player entries carrying only
 * {id, status}. Pulled after the commissioner scores the week, the same URL
 * returns franchise `score`, real W/L results, a per-player `score`, and two
 * fields worth the trip on their own:
 *
 *   opt_pts     what the franchise's BEST legal lineup would have scored.
 *   optimal     the ids making up that lineup.
 *   shouldStart per-player flag for membership in it.
 *
 * MFL therefore computes the retrospective lineup optimum for us, which means
 * the season tool never needs to reimplement it for weeks already played. A
 * prospective optimizer is still needed for projections, and MFL's answer is
 * the natural thing to validate it against.
 *
 * DIVISION OF LABOUR WITH TYPE=playerScores. This feed covers rostered players
 * only, franchise by franchise. playerScores covers the whole player universe
 * including free agents, which is what the waiver view needs. Use this one for
 * anything about a roster, that one for the available pool.
 *
 * A player who did not play carries NO score field here, exactly as he carries
 * no row in playerScores. Same rule: absence is the signal, not a zero.
 */
export function parseWeeklyResultsJson(json) {
  const W = asDoc(json)?.weeklyResults;
  if (!W) throw new Error('parseWeeklyResultsJson: no "weeklyResults" key; wrong export TYPE?');

  const week = num(W.week);
  const byFranchise = new Map();

  const toEntry = f => {
      const entry = {
        id: String(f.id ?? ''),
        result: String(f.result ?? '').toUpperCase() || null,
        isHome: f.isHome === '1' || f.isHome === 1,
        spread: num(f.spread),
        // All four of these are null on a mid-week pull and populated once the
        // week is scored. `scored` is the flag to branch on.
        score: num(f.score),
        optimalScore: num(f.opt_pts),
        optimal: splitIdList(f.optimal),
        starters: splitIdList(f.starters),
        nonstarters: splitIdList(f.nonstarters),
        // The per-player list repeats the starter split. Keep it as the
        // authoritative source when the comma lists and it disagree.
        players: asArray(f.player).map(p => ({
          playerId: String(p.id ?? ''),
          started: String(p.status ?? '').toLowerCase() === 'starter',
          shouldStart: p.shouldStart == null ? null : (p.shouldStart === '1' || p.shouldStart === 1),
          // Absent for a player who did not play. Null, never zero.
          score: num(p.score),
        })),
      };
      entry.scored = entry.score != null;
      // What the week cost in lineup decisions. Null until the week is scored.
      entry.benchGap = entry.scored && entry.optimalScore != null
        ? Number((entry.optimalScore - entry.score).toFixed(3))
        : null;
      byFranchise.set(entry.id, entry);
      return entry;
  };

  const matchups = asArray(W.matchup).map(m => {
    const franchises = asArray(m.franchise).map(toEntry);
    return { franchises, regularSeason: m.regularSeason === '1' || m.regularSeason === 1 };
  });

  // Teams with no game that week are listed flat under weeklyResults.franchise,
  // outside any matchup. This happens in the playoff weeks to every team that
  // is not in a playoff game. They still have scores, so they still count as a
  // scored week for that team. Missing this kept the Gonculators' page on week
  // 15 after week 15 was over (2026-12-25), because the page decides which
  // week comes next from the last week it sees as scored for its own team.
  for (const f of asArray(W.franchise)) {
    if (!byFranchise.has(String(f.id ?? ''))) toEntry(f);
  }

  return { week, matchups, byFranchise };
}

/** The opposing franchise id for one franchise in a given week, or null. */
export function opponentOf(weeklyResults, franchiseId) {
  const want = String(franchiseId);
  for (const m of weeklyResults.matchups) {
    const ids = m.franchises.map(f => f.id);
    if (!ids.includes(want)) continue;
    const other = ids.find(id => id !== want);
    return other ?? null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// TYPE=playerScores
//
// THE IMPORTANT THING ABOUT THIS FEED: ABSENCE IS THE SIGNAL, NOT A FIELD.
//
// A player who has not played carries no row at all. He is not present with a
// zero; he is simply missing. In the week 1 capture, 212 of the 239 rostered
// players across the pool had rows and 27 did not, and 18 of those 27 were
// Denver or Kansas City, whose game had not kicked off when the capture was
// taken. A score of 0.000 therefore means "played, scored nothing", which is a
// real bad week. A missing row means "no result yet", which is not.
//
// "isAvailable" DOES NOT MEAN WHAT ITS NAME SUGGESTS. Every one of the 482
// rows in the real capture carries isAvailable = "1", including players whose
// games were long finished. It carries no play-status signal in this export
// and must not be used to infer one. The field is parsed and passed through
// for completeness only.
// ---------------------------------------------------------------------------

/**
 * @returns {{
 *   week: number|null,
 *   byPlayer: Map<string, {score: number, isAvailable: boolean|null, week: number|null}>,
 * }}
 */
export function parsePlayerScoresJson(json) {
  const S = asDoc(json)?.playerScores;
  if (!S) throw new Error('parsePlayerScoresJson: no "playerScores" key; wrong export TYPE?');

  // The documented element is "playerScore"; neighbouring exports use "player".
  const list = asArray(S.playerScore ?? S.player);
  const byPlayer = new Map();
  for (const p of list) {
    const id = String(p.id ?? '');
    if (!id) continue;
    byPlayer.set(id, {
      score: num(p.score ?? p.points ?? p.pts),
      isAvailable: p.isAvailable == null ? null : (p.isAvailable === '1' || p.isAvailable === 1),
      week: num(p.week ?? S.week),
    });
  }
  return { week: num(S.week), byPlayer };
}

// ---------------------------------------------------------------------------
// TYPE=nflSchedule
//
// HOST WARNING, see the header: this is a POOL-WIDE export and must be fetched
// from api.myfantasyleague.com. The league server answers with an error
// envelope and an HTTP 200.
//
// What it gives us, all of it useful:
//   gameSecondsRemaining  0 means final. This is the finalTeams source that
//                         lets an absent player be read as did-not-play
//                         rather than not-yet-played.
//   score                 per team, which independently reproduces the Dutch
//                         OT and DEF dollars (win + $0.01/point, and
//                         -$0.01/point allowed).
//   spread                a real line, not a placeholder. Week 1 carried
//                         spreads from 1.5 to 10.5. Pulling next week's
//                         schedule therefore supplies half the Vegas layer
//                         without hand entry. There is NO over/under total,
//                         so the total still has to come from elsewhere.
// ---------------------------------------------------------------------------

/**
 * @returns {{week: number|null, games: Array<{kickoff, secondsRemaining, isFinal, teams}>}}
 */
export function parseNflScheduleJson(json) {
  const S = asDoc(json)?.nflSchedule;
  if (!S) throw new Error('parseNflScheduleJson: no "nflSchedule" key; wrong export TYPE? (this one lives on api.myfantasyleague.com)');

  const games = asArray(S.matchup).map(m => {
    const secondsRemaining = num(m.gameSecondsRemaining);
    return {
      kickoff: num(m.kickoff),
      secondsRemaining,
      isFinal: secondsRemaining === 0,
      teams: asArray(m.team).map(t => ({
        team: String(t.id ?? '').toUpperCase(),
        score: num(t.score),
        spread: num(t.spread),
        isHome: t.isHome === '1' || t.isHome === 1,
      })),
    };
  });
  return { week: num(S.week), games };
}

/** Team codes whose week is complete. Feed this to classifyPlayerWeek. */
export function finalTeams(schedule) {
  const out = new Set();
  for (const g of schedule.games) {
    if (!g.isFinal) continue;
    for (const t of g.teams) out.add(t.team);
  }
  return out;
}

/**
 * Per-team result view: points scored, points allowed, and whether they won.
 *
 * These are exactly the inputs Dutch scores offensive and defensive teams on,
 * so this doubles as an independent check on the playerScores feed.
 *
 * @returns {Map<string, {score, allowed, won, tied, spread, isHome, isFinal}>}
 */
export function teamResults(schedule) {
  const out = new Map();
  for (const g of schedule.games) {
    if (g.teams.length !== 2) continue;
    const [a, b] = g.teams;
    for (const [me, them] of [[a, b], [b, a]]) {
      out.set(me.team, {
        score: me.score,
        allowed: them.score,
        won: me.score != null && them.score != null ? me.score > them.score : null,
        tied: me.score != null && them.score != null ? me.score === them.score : null,
        spread: me.spread,
        isHome: me.isHome,
        isFinal: g.isFinal,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Team codes
//
// MFL and Footballguys disagree on eight of the thirty-two teams. The bye
// chart (data/nfl_bye_weeks_2026.json) and the projection CSVs use the
// Footballguys spelling; every MFL feed uses its own. Left unreconciled this
// fails SILENTLY: a bye lookup on "KCC" misses a chart keyed "KC", the bye
// week reads as an ordinary week, and Kansas City players quietly carry a
// zero they never earned. Eight teams, once a season each, is enough to move
// a consistency ranking.
// ---------------------------------------------------------------------------

export const MFL_TEAM_TO_STANDARD = {
  KCC: 'KC', SFO: 'SF', NOS: 'NO', TBB: 'TB',
  NEP: 'NE', GBP: 'GB', LVR: 'LV', JAC: 'JAX',
};

/** MFL team code to the spelling used by the bye chart and projection CSVs. */
export function standardTeam(code) {
  const c = String(code ?? '').trim().toUpperCase();
  return MFL_TEAM_TO_STANDARD[c] ?? c;
}

// ---------------------------------------------------------------------------
// Week status: the yellow, blue, and genuinely-bad-week distinction
// ---------------------------------------------------------------------------

/**
 * Classify one player's week.
 *
 * The weekly grid colours bye weeks yellow and did-not-play weeks blue, and
 * both are excluded from the consistency denominators. A zero that the player
 * actually earned is neither: it counts, and it should hurt.
 *
 * Absence from playerScores alone cannot tell "did not dress" from "game has
 * not kicked off yet", so this needs to know which teams have finished their
 * week. Pass `finalTeams` as the set of NFL team codes whose week-N game is
 * complete; MFL's TYPE=nflSchedule&W=<n> is the intended source. Omit it and
 * every absence degrades to 'pending', which is the safe direction: a pending
 * week is skipped rather than recorded as a zero the player never earned.
 *
 * @returns {'bye'|'played'|'did_not_play'|'pending'}
 */
export function classifyPlayerWeek({ playerId, team, week, scores, byeWeeks = {}, finalTeams = null }) {
  // Normalize before the bye lookup. The chart is keyed in Footballguys
  // spelling; `team` arrives from MFL. See MFL_TEAM_TO_STANDARD above.
  const std = standardTeam(team);
  if (byeWeeks[std] === week) return 'bye';

  const row = scores?.byPlayer?.get(String(playerId));
  if (row && row.score != null) return 'played';

  if (finalTeams == null) return 'pending';
  // finalTeams comes from the MFL schedule, so compare in either spelling.
  return finalTeams.has(String(team ?? '').toUpperCase()) || finalTeams.has(std)
    ? 'did_not_play'
    : 'pending';
}

/** Weeks that count toward a player's averages: played only. */
export const COUNTING_STATUSES = new Set(['played']);

// ---------------------------------------------------------------------------
// Loading a folder of saved exports
// ---------------------------------------------------------------------------

/**
 * Read every .json in a directory and classify by content.
 *
 * Returns the LAST file of each kind by sorted filename, so a folder holding
 * both "extract 1" and a later "rosters wk3" resolves to the newer capture
 * without any naming discipline. Files that do not look like an MFL export are
 * reported in `skipped` rather than throwing, because the sample folder also
 * holds screenshots and notes.
 *
 * @param {string} dir
 * @param {{readFileSync: Function, readdirSync: Function}} fs injected for testability
 */
export function loadExportDir(dir, fs) {
  const { readFileSync, readdirSync } = fs;
  const found = {};
  const skipped = [];

  for (const file of readdirSync(dir).filter(f => f.toLowerCase().endsWith('.json')).sort()) {
    const path = `${dir}/${file}`;
    let doc;
    try {
      doc = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      skipped.push({ file, reason: `unparseable JSON: ${err.message}` });
      continue;
    }
    // Check for the error envelope first. These arrive with HTTP 200 and look
    // like a normal saved response, so reporting "no recognized MFL export
    // key" would send someone hunting for a parser bug that does not exist.
    const errText = mflErrorText(doc);
    if (errText) {
      skipped.push({ file, reason: `MFL returned an error, not data: ${errText}` });
      continue;
    }

    const kind = detectExportKind(doc);
    if (!kind) {
      skipped.push({ file, reason: 'no recognized MFL export key' });
      continue;
    }
    found[kind] = { file, doc };
  }

  return { found, skipped };
}
