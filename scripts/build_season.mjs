// Build the season dashboard's data file.
//
// Reads every data/current_season/weeks/wk*/ folder, runs the season modules
// over them, and writes ONE file that the UI fetches:
//
//     data/current_season/season.json
//
// WHY A BUILD STEP RATHER THAN COMPUTING IN THE BROWSER
//
// Three reasons, in order of how much they matter.
//
// 1. A browser cannot list a directory. The weekly captures are saved by hand
//    with whatever name the browser gave them, and loadExportDir classifies by
//    content precisely so that naming does not matter. That only works with a
//    filesystem, so it belongs in Node.
// 2. Every number the page shows then comes from the same tested modules the
//    test suites pin. A second implementation in the UI is how the draft tool
//    accumulated its app.mjs duplication debt; not repeating that here.
// 3. The output is a single small JSON file, which means the page loads
//    instantly and the same file can be handed to anything else later.
//
// Run: node scripts/build_season.mjs [--league dutch]

import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  loadExportDir, parseLeagueJson, parsePlayersJson, parseRostersJson, splitRosterByStatus,
  parseWeeklyResultsJson, parseNflScheduleJson, parsePlayerScoresJson,
  franchisesInDivision, findFranchise, positionForLeague, classifyPlayerWeek,
  finalTeams, teamResults, standardTeam,
} from '../src/season/mflIngest.mjs';
import { breakeven, weeklyMoney, standingsPoints, divisionTable, benchGapContext } from '../src/season/standings.mjs';
import { positionalPar, playerConsistency, rankWithinPosition } from '../src/season/consistency.mjs';
import { positionGroups, weekStrength, seasonStrength } from '../src/season/strength.mjs';
import { projectWeek, vegasFromSchedule, normalizeName, buildMflIndex, lookupMfl, fgPositionToConfig } from '../src/season/projections.mjs';
import { parseEspnScoreboard, vegasFromLines } from '../src/season/lines.mjs';
import { waiverBoard, parseFreeAgentsJson, freeAgentUnitFor } from '../src/season/waivers.mjs';
import { parseWaiverArticle, indexArticle, articleScore } from '../src/season/article.mjs';
import {
  acquisitionHistory, pickupsFromSnapshots, pickupsFromTransactions,
  pickupBudget, claimWorth,
} from '../src/season/pickups.mjs';
import { byeOutlook, byeTrouble, coversBye } from '../src/season/byes.mjs';
import { parseMatchups, matchupFor } from '../src/season/matchup.mjs';
import { rosterDiff, describeMoves, latestSnapshot } from '../src/season/transactions.mjs';
import { optimalLineup } from '../src/season/lineup.mjs';
import { loadOverrides, applyOverrides } from '../src/season/overrides.mjs';

const fs = { readFileSync, readdirSync };
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// ---------------------------------------------------------------------------
// League selection
//
// With --league <id> this builds one league. With no argument it discovers
// every league config carrying an in_season block and a reference folder, and
// re-runs itself once per league. Each writes its OWN output file: they used
// to share data/current_season/season.json, so building Haven Hill silently
// destroyed the Dutch dashboard. Found 2026-09-15, the first time a second
// league was built.
// ---------------------------------------------------------------------------

const argIdx = process.argv.indexOf('--league');
if (argIdx < 0) {
  const { execFileSync } = await import('node:child_process');
  const leaguesDir = join(root, 'leagues');
  const built = [];
  for (const file of readdirSync(leaguesDir).filter(f => f.endsWith('.json')).sort()) {
    const id = file.replace(/\.json$/, '');
    let cfg;
    try { cfg = JSON.parse(readFileSync(join(leaguesDir, file), 'utf8')); } catch { continue; }
    if (!cfg.in_season?.mfl) continue;
    if (!existsSync(join(root, 'data', id, 'reference')) && id !== 'dutch') {
      console.log(`Skipping ${id}: no data/${id}/reference/ yet.`);
      continue;
    }
    console.log(`\n=== ${id} ===`);
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--league', id], { stdio: 'inherit' });
    built.push({
      id,
      name: cfg.league?.name ?? id,
      // A short label for the switcher. The full MFL names run to
      // "Mullen's NFL Fantasy Football Pool (Dutch Division)", which is
      // unreadable as a button. The folder id is how Chris refers to them.
      shortName: id.split('_').map(w => w[0].toUpperCase() + w.slice(1)).join(' '),
      franchiseName: cfg.in_season.mfl.franchise_name ?? null,
      // Only Dutch keeps a pool Breakeven and standings points. Without them
      // the Division and Strength views have nothing to say, so the index
      // tells the UI which tabs are meaningful rather than the UI guessing.
      hasMoneyModel: Boolean(cfg.in_season.standings_points),
    });
  }
  writeFileSync(join(root, 'data', 'current_season', 'season.index.json'),
    JSON.stringify({ generated: new Date().toISOString(), defaultLeague: built.find(b => b.hasMoneyModel)?.id ?? built[0]?.id ?? null, leagues: built }, null, 2) + '\n', 'utf8');
  console.log(`\nWrote season.index.json (${built.length} league${built.length === 1 ? '' : 's'}).`);
  process.exit(0);
}
const leagueId = process.argv[argIdx + 1];

const config = JSON.parse(readFileSync(join(root, 'leagues', `${leagueId}.json`), 'utf8'));
const season = config.in_season?.mfl ?? {};
// Dutch measures money against a 64-owner Breakeven and converts results to
// standings points. Haven Hill does neither: it is a plain points league.
// Running the Dutch maths over it produced a confident "$198.10" that meant
// nothing at all, so the model is gated on the config declaring it.
const hasMoneyModel = Boolean(config.in_season?.standings_points);
const weeksRoot = join(root, 'data', 'current_season', 'weeks');
const byeWeeks = JSON.parse(readFileSync(join(root, 'data', 'nfl_bye_weeks_2026.json'), 'utf8')).byes;

// ---------------------------------------------------------------------------
// Reference data: the league and player dictionaries, plus the post-draft
// roster snapshot. These change rarely and are not per-week.
//
// PER LEAGUE, not shared. loadExportDir returns one payload of each kind, so
// two leagues' `league` exports in the same folder would silently overwrite
// each other and the build would report the wrong franchises. Each league gets
// data/<leagueId>/reference/.
//
// data/mfl_samples/ is kept as the legacy fallback for Dutch, and remains the
// pinned fixture set the test suites read. Do not repurpose it.
// ---------------------------------------------------------------------------

const referenceDir = join(root, 'data', leagueId, 'reference');
const usingFallback = !existsSync(referenceDir);
const ref = loadExportDir(usingFallback ? join(root, 'data', 'mfl_samples') : referenceDir, fs).found;

if (!ref.league || !ref.players) {
  const host = season.host ?? '<host>';
  console.error(`Missing the league or players export for "${leagueId}".`);
  console.error(`Expected them in: data/${leagueId}/reference/`);
  console.error('Pull each once per season and drop them in that folder:');
  console.error(`  https://${host}.myfantasyleague.com/${season.season}/export?TYPE=league&L=${season.league_id}&JSON=1`);
  console.error(`  https://${host}.myfantasyleague.com/${season.season}/export?TYPE=players&L=${season.league_id}&DETAILS=1&JSON=1`);
  console.error(`  https://${host}.myfantasyleague.com/${season.season}/export?TYPE=rosters&L=${season.league_id}&JSON=1`);
  process.exit(1);
}

const league = parseLeagueJson(ref.league.doc);
// Guard against pointing a league at another league's reference folder, which
// would otherwise produce a clean-looking build full of the wrong franchises.
if (season.league_id && league.id && String(league.id) !== String(season.league_id)) {
  console.error(`Reference data is for MFL league ${league.id} ("${league.name}"), but ${leagueId} is configured as ${season.league_id}.`);
  console.error(`It was read from ${usingFallback ? 'data/mfl_samples (the legacy fallback, which is Dutch)' : `data/${leagueId}/reference`}.`);
  console.error(`Put this league's own league/players/rosters exports in data/${leagueId}/reference/.`);
  process.exit(1);
}
const players = parsePlayersJson(ref.players.doc);
const me = findFranchise(league, season.franchise_id);
const division = franchisesInDivision(league, season.division_id);
const divisionIds = division.map(f => f.id);

const positionOf = id => {
  const p = players.get(String(id));
  return p ? positionForLeague(p.mflPosition, config) : null;
};
const teamOf = id => players.get(String(id))?.team ?? null;
const nameOf = id => players.get(String(id))?.name ?? `(unknown ${id})`;

// ---------------------------------------------------------------------------
// Walk the week folders
// ---------------------------------------------------------------------------

function weekFolders() {
  if (!existsSync(weeksRoot)) return [];
  return readdirSync(weeksRoot)
    .filter(n => /^wk\d+$/i.test(n))
    .filter(n => statSync(join(weeksRoot, n)).isDirectory())
    .map(n => ({ name: n, week: Number(n.slice(2)), path: join(weeksRoot, n) }))
    .sort((a, b) => a.week - b.week);
}

const weeks = [];
const warnings = [];
// Things worth saying that are not problems. A warning the reader learns to
// scroll past stops being a warning, so anything that does not need acting on
// goes here instead.
const notes = [];

// Rosters change during the season via waivers and trades, so a week folder's
// own rosters export wins. Before any has been captured, fall back to the
// post-draft snapshot in the reference folder rather than showing no players.
let latestRoster = ref.rosters ? parseRostersJson(ref.rosters.doc) : null;
if (!latestRoster) warnings.push('No rosters export anywhere; the player grid will be empty.');

for (const folder of weekFolders()) {
  // Shared files sit at the week root, league exports in a league subfolder.
  const shared = loadExportDir(folder.path, fs);
  const leagueDir = join(folder.path, leagueId);
  const own = existsSync(leagueDir) ? loadExportDir(leagueDir, fs) : { found: {}, skipped: [] };

  for (const s of [...shared.skipped, ...own.skipped]) {
    if (s.reason.startsWith('MFL returned an error')) {
      warnings.push(`${folder.name}: ${s.file} is an MFL error response, not data. ${s.reason}`);
    }
  }

  const schedule = shared.found.nflSchedule ? parseNflScheduleJson(shared.found.nflSchedule.doc) : null;
  const weekly = own.found.weeklyResults ? parseWeeklyResultsJson(own.found.weeklyResults.doc) : null;
  const scores = own.found.playerScores ? parsePlayerScoresJson(own.found.playerScores.doc) : null;
  if (own.found.rosters) latestRoster = parseRostersJson(own.found.rosters.doc);

  if (!weekly) {
    // A week folder with no weeklyResults is the NORMAL state for a week that
    // has not been played yet: the projections, schedule and articles get
    // staged there days before any result exists. Warning about it would put a
    // standing alarm on the page every single week, which trains the reader to
    // ignore the warnings box. Stay quiet and let the This Week tab handle it.
    continue;
  }

  const mine = weekly.byFranchise.get(me.id);
  const scoredWeek = Boolean(mine?.scored);
  if (!scoredWeek) {
    warnings.push(`${folder.name}: weeklyResults has no scores yet. Re-pull after the Monday night game.`);
  }

  const table = scoredWeek ? divisionTable(weekly, league, config) : null;
  const opponentId = (() => {
    for (const m of weekly.matchups) {
      const ids = m.franchises.map(f => f.id);
      if (ids.includes(me.id)) return ids.find(i => i !== me.id) ?? null;
    }
    return null;
  })();

  weeks.push({
    week: weekly.week ?? folder.week,
    scored: scoredWeek,
    breakeven: scoredWeek && hasMoneyModel ? Number(breakeven(weekly)?.toFixed(4)) : null,
    hasSchedule: Boolean(schedule),
    me: scoredWeek ? {
      score: mine.score,
      optimalScore: mine.optimalScore,
      benchGap: mine.benchGap,
      result: mine.result,
      rank: table.rows.find(r => r.id === me.id)?.rank ?? null,
      money: hasMoneyModel ? weeklyMoney(weekly, me.id, config) : null,
      points: hasMoneyModel ? standingsPoints(weekly, me.id, league, config) : null,
      benchContext: benchGapContext(weekly, me.id, league, config),
      opponentId,
      opponentName: opponentId ? league.franchises.find(f => f.id === opponentId)?.name ?? opponentId : null,
    } : null,
    division: table?.rows ?? null,
    divisionMean: table?.divisionMean ?? null,
    meanBenchGap: table?.meanBenchGap ?? null,
    // Kept for the player grid below.
    _weekly: weekly,
    _schedule: schedule,
    _scores: scores,
  });
}

// ---------------------------------------------------------------------------
// Player grid
//
// One row per player currently on the roster, one cell per week. The cell
// carries a STATUS as well as a score, because a bye, an absence and a genuine
// zero look identical in a bare number and mean completely different things.
// ---------------------------------------------------------------------------

const rosterIds = latestRoster?.byFranchise.get(me.id)?.map(p => p.playerId) ?? [];
const draftedBy = new Map((latestRoster?.byFranchise.get(me.id) ?? []).map(p => [p.playerId, p.drafted]));

const parByWeek = new Map();
for (const w of weeks) {
  if (!w.scored) continue;
  parByWeek.set(w.week, positionalPar(w._weekly, divisionIds, positionOf));
}

const playerRows = rosterIds.map(id => {
  const position = positionOf(id);
  const team = teamOf(id);

  const weekCells = weeks.map(w => {
    const f = w._weekly.byFranchise.get(me.id);
    const entry = f?.players.find(p => p.playerId === id) ?? null;

    // A player acquired mid-season has no entry in weeklyResults for the weeks
    // before Chris owned him, because that export only lists each franchise's
    // own players. Reading it alone made every earlier week look like
    // "did not play": Jalen Coker, claimed in week 2, showed a blank week 1
    // when he had in fact scored $0.750, which was the best any receiver
    // managed that week and precisely the reason to claim him.
    //
    // playerScores is the league-wide capture and has everyone regardless of
    // who owned them, so it fills the gap. The distinction is kept rather than
    // erased: `owned` says whether the score was earned for this team, so the
    // page can show a full career here without implying Chris banked any of it.
    const owned = Boolean(entry);
    const score = entry?.score ?? w._scores?.byPlayer?.get(String(id))?.score ?? null;

    const status = classifyPlayerWeek({
      playerId: id,
      team,
      week: w.week,
      // classifyPlayerWeek reads a playerScores-shaped map, so hand it whichever
      // source produced the score.
      scores: { byPlayer: new Map(score != null ? [[String(id), { score }]] : []) },
      byeWeeks,
      finalTeams: w._schedule ? finalTeams(w._schedule) : null,
    });
    return {
      week: w.week,
      status,
      score,
      owned,
      // Only meaningful for a week Chris actually owned him. A player he did
      // not have cannot have been started or benched by him.
      started: entry?.started ?? null,
      shouldStart: entry?.shouldStart ?? null,
      par: parByWeek.get(w.week)?.get(position) ?? null,
    };
  });

  return {
    playerId: id,
    name: nameOf(id),
    position,
    team,
    standardTeam: standardTeam(team),
    bye: byeWeeks[standardTeam(team)] ?? null,
    drafted: draftedBy.get(id) ?? null,
    // Weeks he was on someone else's roster, which the page marks so a strong
    // history does not read as points this team banked.
    weeksBeforeAcquired: weekCells.filter(c => !c.owned && c.score != null).length,
    weeks: weekCells,
    consistency: playerConsistency(weekCells, config),
  };
});

rankWithinPosition(playerRows);

// ---------------------------------------------------------------------------
// Positional strength
//
// Best available per group, against both the division and the whole pool. See
// the header of src/season/strength.mjs for why it measures the room rather
// than the lineup.
// ---------------------------------------------------------------------------

// Gated with the money model for now, and for a second reason worth naming:
// groupOf() returns the FIRST slot whose eligible list contains a position, so
// in a league with both a dedicated RB slot and a RB/WR/TE FLEX, every back
// lands in "RB" and FLEX never receives anyone. Harmless while strength is
// Dutch-only; must be fixed before running this for Haven Hill.
const groups = hasMoneyModel ? positionGroups(config) : [];
const weeklyStrength = !hasMoneyModel ? [] : weeks.filter(w => w.scored).map(w => weekStrength(w._weekly, me.id, {
  positionOf,
  groups,
  divisionIds,
  poolIds: [...w._weekly.byFranchise.keys()],
}));
const strength = hasMoneyModel ? seasonStrength(weeklyStrength, config) : null;

// ---------------------------------------------------------------------------
// Season totals
// ---------------------------------------------------------------------------

const scoredWeeks = weeks.filter(w => w.scored);
const seasonTotals = {
  weeksScored: scoredWeeks.length,
  money: Number(scoredWeeks.reduce((t, w) => t + (w.me?.money?.dollars ?? 0), 0).toFixed(2)),
  points: scoredWeeks.reduce((t, w) => t + (w.me?.points?.total ?? 0), 0),
  pointsPossible: scoredWeeks.reduce((t, w) => t + (w.me?.points?.maximum ?? 0), 0),
  benchGap: Number(scoredWeeks.reduce((t, w) => t + (w.me?.benchGap ?? 0), 0).toFixed(3)),
  record: {
    w: scoredWeeks.filter(w => w.me?.result === 'W').length,
    l: scoredWeeks.filter(w => w.me?.result === 'L').length,
    t: scoredWeeks.filter(w => w.me?.result === 'T').length,
  },
};

// Cumulative division standings, so "how am I doing against the others" has a
// season answer and not only a weekly one.
const divisionSeason = division.map(f => {
  const rows = scoredWeeks.map(w => w.division?.find(r => r.id === f.id)).filter(Boolean);
  const scores = rows.map(r => r.score).filter(s => s != null);
  const gaps = rows.map(r => r.benchGap).filter(g => g != null);
  // Sum the per-week dollar figures the standings module computed at full
  // precision, rather than re-deriving them from the rounded margins.
  const money = scoredWeeks.reduce((t, w) => {
    const row = w.division?.find(r => r.id === f.id);
    return t + (row?.money ?? 0);
  }, 0);
  return {
    id: f.id,
    name: f.name,
    owner: f.owner,
    isMe: f.id === me.id,
    total: Number(scores.reduce((a, b) => a + b, 0).toFixed(3)),
    perWeek: scores.length ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(3)) : null,
    money: Number(money.toFixed(2)),
    benchGap: gaps.length ? Number((gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(3)) : null,
  };
}).sort((a, b) => b.total - a.total);
divisionSeason.forEach((r, i) => { r.rank = i + 1; });

// ---------------------------------------------------------------------------
// This week's projection: scaffolded, not yet fed
// ---------------------------------------------------------------------------

const nextWeek = (scoredWeeks.at(-1)?.week ?? 0) + 1;
// Find the week's projection CSV wherever it actually is.
//
// The documented home is wk<NN>/projections/, but a file saved straight into
// wk<NN>/ is the obvious mistake and the build used to respond by reporting no
// projections at all, which looks identical to not having downloaded them. The
// same principle as loadExportDir: identify the file by what is in it, not by
// where somebody remembered to put it.
//
// A CSV only counts if its header looks like a projection set, so an exports
// spreadsheet or a stray download in the folder is ignored rather than parsed
// into nonsense.
const weekDir = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`);
const projectionDir = join(weekDir, 'projections');

function looksLikeProjectionCsv(path) {
  try {
    const head = readFileSync(path, 'utf8').slice(0, 2000).split(/\r?\n/)[0] ?? '';
    return /(^|,)id(,|$)/.test(head) && /(^|,)pos(,|$)/.test(head) && head.includes('set-id');
  } catch { return false; }
}

const projectionCandidates = [
  ...(existsSync(projectionDir)
    ? readdirSync(projectionDir).filter(f => f.toLowerCase().endsWith('.csv')).map(f => join(projectionDir, f))
    : []),
  ...(existsSync(weekDir)
    ? readdirSync(weekDir).filter(f => f.toLowerCase().endsWith('.csv')).map(f => join(weekDir, f))
    : []),
].filter(looksLikeProjectionCsv).sort();

const projectionPath = projectionCandidates[0] ?? null;

// Hand corrections for news the projection source has not caught up with
// (src/season/overrides.mjs). Applied to every week's CSV before scoring.
const projectionOverrides = (() => {
  try { return loadOverrides(join(root, 'data', 'projection_overrides.json')); }
  catch (err) { warnings.push(`projection_overrides.json could not be read: ${err.message}`); return []; }
})();
const overridesApplied = [];
const withOverrides = (csvText, week) => {
  const r = applyOverrides(csvText, week, projectionOverrides);
  overridesApplied.push(...r.applied);
  for (const a of r.applied.filter(x => !x.ok)) warnings.push(`Override for ${a.name} (week ${a.week}): ${a.note}`);
  return r.csvText;
};
const projectionFiles = projectionCandidates.map(f => f.slice(weekDir.length + 1));
if (projectionPath && !projectionPath.startsWith(projectionDir)) {
  warnings.push(`Projections were read from the week folder rather than its projections/ subfolder (${projectionFiles[0]}). That works, but projections/ keeps the folder tidy.`);
}

const upcomingSchedule = (() => {
  const dir = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`);
  if (!existsSync(dir)) return null;
  const found = loadExportDir(dir, fs).found;
  return found.nflSchedule ? parseNflScheduleJson(found.nflSchedule.doc) : null;
})();

// ---------------------------------------------------------------------------
// Projections and the waiver board
//
// Both hang off the same CSV, so they are built together and both degrade to
// null rather than throwing. A missing projection file is the normal state
// early in the week, not an error.
// ---------------------------------------------------------------------------

// Lines, in order of trust.
//
// ESPN first, because it publishes days ahead and carries the over/under, so
// the implied team total is a real number rather than an assumed 44.5. MFL's
// schedule second, because it does populate close to kickoff and a tool that
// stops working when one service is unreachable is worse than one that
// degrades. Its spreads carry no total, so anything priced from it still
// leans on the assumption.
const lineSource = (() => {
  const linesPath = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, 'lines.json');
  if (existsSync(linesPath)) {
    try {
      const parsed = parseEspnScoreboard(JSON.parse(readFileSync(linesPath, 'utf8')));
      const v = vegasFromLines(parsed);
      if (v) {
        if (parsed.unknownTeams.length) {
          warnings.push(`Unrecognised team code(s) in the lines file: ${parsed.unknownTeams.join(', ')}. Those teams have no line.`);
        }
        if (parsed.gamesWithoutOdds.length) {
          warnings.push(`Not yet priced: ${parsed.gamesWithoutOdds.join('; ')}.`);
        }
        // The favourite named in the text disagreeing with the sign of the
        // number means the source changed its convention. Every away
        // favourite would silently invert, so this is loud.
        if (parsed.disagreements.length) {
          warnings.push(`LINE SIGN MISMATCH, do not trust the offensive team values: ${parsed.disagreements.join('; ')}`);
        }
        return { vegas: v, source: `ESPN${parsed.provider ? ` / ${parsed.provider}` : ''}`, hasTotals: true };
      }
    } catch (err) {
      warnings.push(`Lines file could not be read (${err.message}); falling back to MFL spreads.`);
    }
  }
  const fallback = upcomingSchedule ? vegasFromSchedule(upcomingSchedule) : null;
  return fallback
    ? { vegas: fallback, source: 'MFL schedule (no over/under, so totals are assumed)', hasTotals: false }
    : { vegas: null, source: null, hasTotals: false };
})();

const vegas = lineSource.vegas;

// Opponent and defensive ranks for the coming week. MFL's schedule export
// already carries all four ranks for all 32 teams, so this costs no new
// source. Rank 1 is the BEST defence: verified against nfl.com rather than
// assumed, because a table that showed it the other way round would look
// entirely plausible while pointing at the wrong starts.
const matchups = (() => {
  const dir = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`);
  const found = existsSync(dir) ? loadExportDir(dir, fs).found : {};
  if (!found.nflSchedule) return new Map();
  try {
    return parseMatchups(found.nflSchedule.doc, { standardTeam });
  } catch (err) {
    warnings.push(`Matchup ranks unavailable: ${err.message}`);
    return new Map();
  }
})();

const projection = (() => {
  if (!projectionPath) return null;
  try {
    const csvText = withOverrides(readFileSync(projectionPath, 'utf8'), nextWeek);
    const paramsPath = join(root, 'data', 'current_season', 'bonus_model_params.json');
    const bonusParams = existsSync(paramsPath) ? JSON.parse(readFileSync(paramsPath, 'utf8')) : null;
    const playersDoc = ref.players?.doc ?? null;
    if (!playersDoc) { warnings.push('No players export, so projections cannot be joined to MFL ids.'); return null; }
    return projectWeek({ csvText, playersDoc, config, bonusParams, vegas });
  } catch (err) {
    warnings.push(`Projections could not be read: ${err.message}`);
    return null;
  }
})();

if (projection) {
  for (const n of projection.notes) warnings.push(n);
  // A handful of unmatched names is normal (deep practice-squad bodies nobody
  // can roster). A lot of them means the join broke, and a broken join shows
  // up as a thin waiver board rather than as an error, so it gets a warning.
  const total = projection.players.length + projection.unmatched.length;
  if (total && projection.unmatched.length / total > 0.05) {
    warnings.push(`${projection.unmatched.length} of ${total} projected players did not match an MFL id.`);
  }
}

// This week's injury report, saved by fetch_sleeper.mjs beside the
// projections. Joined to MFL ids with the same index the projections use, so
// a name that matches for projections matches here too.
//
// Statuses that mean the player will not play are also enforced in the
// lineup below, whatever his projection says. Sleeper should already have
// zeroed such a player, but if its projection lags the ruling by a few hours
// the page must not start a man who has been declared out.
const INJURY_LABEL = { Questionable: 'Q', Doubtful: 'D', Out: 'Out', IR: 'IR', PUP: 'PUP', Sus: 'Susp', NA: 'Out', COV: 'Out', DNR: 'Out' };
const WILL_NOT_PLAY = new Set(['Out', 'IR', 'PUP', 'Sus', 'NA', 'COV', 'DNR']);
const injuriesById = (() => {
  const map = new Map();
  const path = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, 'injuries.json');
  if (!existsSync(path) || !ref.players?.doc) return map;
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const index = buildMflIndex(ref.players.doc, config);
    for (const r of doc.players ?? []) {
      const configPosition = fgPositionToConfig(r.pos, config);
      if (!configPosition) continue;
      const hit = lookupMfl(index, { name: r.name, team: r.team, configPosition });
      if (!hit) continue;
      map.set(String(hit.id), {
        status: r.status,
        label: INJURY_LABEL[r.status] ?? r.status,
        bodyPart: r.bodyPart ?? null,
        out: WILL_NOT_PLAY.has(r.status),
      });
    }
  } catch (err) {
    warnings.push(`Injury report could not be read: ${err.message}`);
  }
  return map;
})();
const injuryOf = id => injuriesById.get(String(id)) ?? null;

// Footballguys' weekly upgrades/downgrades list, when it has been saved next
// to the week's data. It is a second opinion from people watching snap counts
// and depth charts, which a one-week projection cannot see: a back who just
// inherited a backfield and one about to lose it project the same for Sunday
// and differ hugely thereafter.
const article = (() => {
  const dir = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`);
  // A league's own article wins over the shared one.
  //
  // Footballguys' Upgrades and Downgrades export is synced to a specific
  // league, so there is one per league and they differ in the two things that
  // matter: which players it prices, and who owns them. Reading Dutch's copy
  // while building Haven Hill would quietly apply the wrong availability and
  // the wrong bids. The shared file stays the fallback for the formats that
  // are not league-specific, such as the emailed list.
  const own = join(dir, leagueId, 'waiver_article.txt');
  const shared = join(dir, 'waiver_article.txt');
  const txt = existsSync(own) ? own : shared;
  if (!existsSync(txt)) {
    // A saved PDF with no extracted text is a common half-finished state, and
    // silently ignoring it looks identical to there being no article at all.
    if (existsSync(dir) && readdirSync(dir).some(f => /\.pdf$/i.test(f))) {
      warnings.push('A PDF is in the week folder but no waiver_article.txt, so the upgrades/downgrades list is not being used. Run: node scripts/extract_article.mjs');
    }
    return null;
  }
  try {
    const parsed = parseWaiverArticle(readFileSync(txt, 'utf8'));
    if (!parsed.entries.length) { warnings.push('waiver_article.txt parsed to zero entries; the format may have changed.'); return null; }
    // A league-synced export in the shared slot used to warn here, on my
    // assumption that one league's copy would corrupt the other's board.
    // Tested against weeks 5 and 6, where both copies exist: it does not.
    // The two files carry the same players with the same direction and the
    // same magnitude, differing only in who is listed as owner and in a
    // handful of bids (2 of 87 in week 5, 0 of 78 in week 6). Rebuilding the
    // Dutch board from Haven Hill's copy produced identical verdicts, routes
    // and scores on every row.
    //
    // The reason is that availability never comes from the article. It comes
    // from MFL's freeAgents export, scoped to the right unit. The article only
    // contributes direction, magnitude and bid, and the page does not display
    // its ownership at all. So one export a week is enough, and this is a note
    // rather than a warning.
    if (parsed.format === 'upgrades-synced' && txt !== own) {
      notes.push('Using the shared Upgrades and Downgrades export. It is synced to one league, but only its ownership differs between leagues and nothing here reads that, so the board is unaffected.');
    }
    return { ...parsed, scope: txt === own ? leagueId : 'shared' };
  } catch (err) {
    warnings.push(`Waiver article could not be read: ${err.message}`);
    return null;
  }
})();

// How many roster spots are free. In Dutch this is the difference between a
// claim that costs a player and one that does not, and it is the first thing
// to know before reading the drop list.
//
// Injured reserve sits OUTSIDE that limit where a league has it. Haven Hill
// carries one IR slot beside its sixteen, so a 17-entry roster with a man on
// IR is full rather than over, and the tool spent three weeks announcing a cut
// that was never due. MFL states both halves of this itself: the per-player
// status on the roster export and the slot counts on the league export.
const rosterLimit = Number(ref.league.doc?.league?.rosterSize) || null;
const irLimit = Number(ref.league.doc?.league?.injuredReserve) || 0;
const taxiLimit = Number(ref.league.doc?.league?.taxiSquad) || 0;
const myRoster = splitRosterByStatus(latestRoster?.byFranchise.get(me.id) ?? []);
const reserved = [...myRoster.injuredReserve, ...myRoster.taxi].map(e => ({
  playerId: e.playerId,
  name: players.get(String(e.playerId))?.name ?? e.playerId,
  position: players.get(String(e.playerId))
    ? positionForLeague(players.get(String(e.playerId)).mflPosition, config) : null,
  status: String(e.status ?? '').toUpperCase() === 'TAXI_SQUAD' ? 'taxi' : 'injured reserve',
}));

// The rest of the season's byes.
//
// The waiver board looks one week ahead, which is right for a claim made today
// and blind to a bye three weeks out. This scans every remaining week and
// prices what each bye costs the lineup.
//
// Valued on SEASON AVERAGE, not this week's projection. The question spans
// months, and pricing week 14 off one Sunday's matchup would be worse than not
// asking at all. Players with no history yet carry null and are treated as
// zero rather than removed, so a thin position reads as weak rather than as a
// hole that is not there.
const byes = (() => {
  if (!latestRoster) return null;
  const perWeek = new Map();
  for (const w of weeks) {
    for (const [id, row] of (w._scores?.byPlayer ?? new Map())) {
      if (!perWeek.has(String(id))) perWeek.set(String(id), []);
      perWeek.get(String(id)).push(Number(row?.score ?? 0) || 0);
    }
  }
  const avg = id => {
    const a = perWeek.get(String(id)) ?? [];
    return a.length ? a.reduce((s, n) => s + n, 0) / a.length : null;
  };
  const roster = myRoster.active.map(e => {
    const pl = players.get(String(e.playerId));
    return {
      playerId: String(e.playerId),
      name: pl?.name ?? String(e.playerId),
      position: pl ? positionForLeague(pl.mflPosition, config) : null,
      team: pl ? standardTeam(pl.team) : null,
      value: avg(e.playerId),
    };
  }).filter(p => p.position && p.team);
  if (!roster.length) return null;

  const endWeek = config.in_season?.waivers?.season_end_week
    ?? (Number(ref.league.doc?.league?.endWeek) || 18);
  const band = config?.in_season?.projection?.waiver_close_band
    ?? (config?.scoring?.point_unit === 'usd' ? 0.05 : 2);
  const outlook = byeOutlook({
    roster, starters: config.roster.starters, byeWeeks, from: nextWeek, to: endWeek,
  });
  return { ...outlook, trouble: byeTrouble(outlook, { threshold: band }), band };
})();

const waivers = (() => {
  if (!projection) return null;
  const weekDir = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, leagueId);
  if (!existsSync(weekDir)) return null;
  try {
    const found = loadExportDir(weekDir, fs).found;
    if (!found.freeAgents) return null;
    const unit = freeAgentUnitFor(ref.league.doc, me.id, found.freeAgents.doc);
    const fa = parseFreeAgentsJson(found.freeAgents.doc, { unit });
    // Active men only. Somebody parked on IR is not a drop candidate, does not
    // set the floor for his position, and is not a surprise absence to flag.
    const roster = myRoster.active.map(r => {
      const p = players.get(String(r.playerId));
      return {
        playerId: String(r.playerId),
        name: p?.name ?? String(r.playerId),
        team: p ? standardTeam(p.team) : null,
        position: p ? positionForLeague(p.mflPosition, config) : null,
      };
    }).filter(p => p.position);

    return { unit, allFreeAgentIds: [...fa.ids], ...waiverBoard({
      projections: projection.players,
      freeAgentIds: fa.ids,
      roster, config, byeWeeks, week: nextWeek, limit: 20,
      articleIndex: article ? indexArticle(article, normalizeName) : null,
      articleScore, normalize: normalizeName,
    }) };
  } catch (err) {
    warnings.push(`Waiver board could not be built: ${err.message}`);
    return null;
  }
})();


// How many of the season's pickups are already gone.
//
// Dutch rations claims and the board was reporting the full allowance every
// week, which made the scarcity it is supposed to respect invisible. Two
// sources, in order of authority:
//
//   1. MFL's transaction log, when the fetcher has pulled it. It sees every
//      claim regardless of when any file happened to be written.
//   2. The roster snapshot series, which is what exists without it: the
//      post-draft reference roster, every archived copy the fetcher kept
//      before overwriting, and the roster as it stands now. That is a floor
//      rather than a count, because an add and a drop of the same man entirely
//      between two snapshots leaves no trace.
//
// A count from snapshots says so, so that a number which might be low is never
// mistaken for one that cannot be.
const pickupsUsed = (() => {
  const rosterIdsOf = doc => (parseRostersJson(doc).byFranchise.get(me.id) ?? []).map(p => String(p.playerId));

  const txFile = join(root, 'data', 'current_season', leagueId, 'transactions.json');
  if (existsSync(txFile)) {
    try {
      const r = pickupsFromTransactions(JSON.parse(readFileSync(txFile, 'utf8')), { franchiseId: me.id });
      // The log stores ids. Resolve them here so the console and the page both
      // read as names, the way the snapshot path already does.
      const named = r.claims.map(c => ({
        at: c.at,
        added: c.added.map(id => players.get(String(id))?.name ?? id),
        dropped: c.dropped.map(id => players.get(String(id))?.name ?? id),
      }));
      return { used: r.used, source: 'transaction log', exact: true, moves: named };
    } catch (err) {
      warnings.push(`Transaction log could not be read, falling back to roster snapshots: ${err.message}`);
    }
  }

  try {
    const snaps = [];
    if (ref.rosters) snaps.push({ label: 'after the draft', at: null, ids: rosterIdsOf(ref.rosters.doc) });
    // Every archived roster across every week, oldest first. The filenames
    // carry the capture time, so sorting them sorts the series.
    const archives = [];
    for (const wk of readdirSync(weeksRoot).filter(n => /^wk\d+$/i.test(n))) {
      const h = join(weeksRoot, wk, leagueId, 'history');
      if (!existsSync(h)) continue;
      for (const f of readdirSync(h).filter(n => /^rosters-.*\.json$/.test(n))) {
        archives.push({ sort: f.replace(/^rosters-/, ''), path: join(h, f), label: `${wk} ${f.slice(8, 18)}` });
      }
    }
    archives.sort((a, b) => a.sort.localeCompare(b.sort));
    for (const a of archives) {
      snaps.push({ label: a.label, at: a.sort.slice(0, 10), ids: rosterIdsOf(JSON.parse(readFileSync(a.path, 'utf8'))) });
    }
    if (latestRoster) snaps.push({ label: 'now', at: null, ids: (latestRoster.byFranchise.get(me.id) ?? []).map(p => String(p.playerId)) });
    if (snaps.length < 2) return { used: 0, source: 'no history', exact: false, moves: [] };
    const moves = acquisitionHistory(snaps).map(m => ({
      ...m,
      added: m.added.map(id => players.get(String(id))?.name ?? id),
      dropped: m.dropped.map(id => players.get(String(id))?.name ?? id),
    }));
    return { used: pickupsFromSnapshots(snaps), source: 'roster snapshots', exact: false, moves };
  } catch (err) {
    warnings.push(`Could not count pickups used: ${err.message}`);
    return { used: 0, source: 'unavailable', exact: false, moves: [] };
  }
})();

// Positions where the alternative to a claim is starting nobody.
//
// This is the exception to the scarcity bar. A rental is the right answer when
// a slot is empty, a starter is on bye, or a starter is not projected at all,
// which in practice means he is out. Chris: a short-term move is fine when
// there is a real gap from injury or byes.
// A gap is a starting slot the roster cannot fill, not a thin bench.
//
// The first version of this counted any unprojected player, which let an
// injured fifth running back open the gap route for every free agent back in
// the league. Wrong twice over: a bench player being out costs nothing this
// week, and the optimizer had already filled every slot without him.
//
// The only two things that mean "the alternative is starting nobody" are a
// slot the optimizer could not fill at all, and a slot filled by someone
// projected at zero. A starter on bye is neither, because his replacement is
// already in the lineup and the loss shows up as a smaller margin, which is
// what the ordinary bar is for.
const gapPositions = (() => {
  const out = new Set();
  if (!waivers) return out;
  for (const slot of waivers.unfilled ?? []) {
    // unfilled carries slot names; a slot like "RB" or "RB/WR" names the
    // positions that could fill it.
    for (const pos of String(slot).split('/')) out.add(pos.trim());
  }
  for (const z of waivers.zeroStarters ?? []) if (z?.position) out.add(z.position);
  return out;
})();

const budget = pickupBudget({
  allowed: config.in_season?.waivers?.pickups_per_season ?? null,
  used: pickupsUsed.used,
  week: nextWeek,
  endWeek: config.in_season?.waivers?.season_end_week
    ?? (Number(ref.league.doc?.league?.endWeek) || 18),
  reserveCount: config.in_season?.waivers?.reserve_for_late_season ?? 0,
  reserveFromWeek: config.in_season?.waivers?.reserve_from_week ?? null,
});

// Hang the verdict on each candidate rather than recomputing it in the UI, so
// the page and the console cannot disagree about what the tool recommends.
if (waivers) {
  const conviction = config.in_season?.waivers?.role_change_conviction ?? 20;
  const rosterUsed = myRoster.active.length;
  const rosterFull = rosterLimit != null && rosterUsed >= rosterLimit;
  // Two different floors, for two different questions.
  //
  // dropFloor is what the roster loses: the cheapest body on it, which is the
  // man who goes to make room. The lowest projection among the drop
  // candidates, not the first of them, because that list ranks by how surplus
  // a player is to his own position rather than by what he is worth.
  //
  // positionFloor is whether the candidate ever plays: the worst man already
  // rostered at HIS position, whose place in the depth order he would take.
  // Comparing a candidate to dropFloor alone rates a fourth kicker as an
  // upgrade over a fifth running back.
  const dropFloor = rosterFull
    ? (waivers.dropCandidates ?? [])
        .map(d => d.projected)
        .filter(n => Number.isFinite(n))
        .reduce((lo, n) => (lo == null || n < lo ? n : lo), null)
    : null;

  const positionFloor = (() => {
    if (!rosterFull) return null;
    const byPos = new Map();
    const proj = new Map((projection?.players ?? []).map(p => [String(p.playerId), p.projected]));
    for (const r of myRoster.active) {
      const pl = players.get(String(r.playerId));
      if (!pl) continue;
      const pos = positionForLeague(pl.mflPosition, config);
      const v = proj.get(String(r.playerId));
      // An unprojected player is out, not worst. Counting him as the floor
      // would let anyone at that position in.
      if (pos == null || !Number.isFinite(v)) continue;
      if (!byPos.has(pos) || v < byPos.get(pos)) byPos.set(pos, v);
    }
    return byPos;
  })();

  // How far ahead a bye counts as a reason to act.
  //
  // A bye eight weeks out is not a reason to spend a rationed claim now: the
  // free agent pool turns over weekly, and the man who fixes week 14 is
  // probably not on this list yet. A bye landing next week is different,
  // because this is the last board before it. So the scan always REPORTS, and
  // only a hole inside this horizon can clear the bar.
  const byeHorizon = config.in_season?.waivers?.bye_horizon_weeks ?? 2;
  const imminent = (byes?.trouble ?? []).filter(w => w.week - nextWeek <= byeHorizon);

  for (const b of waivers.board) {
    // Which future byes this man would actually cover. The obvious trap is a
    // candidate who shares the bye he is being bought for.
    b.coversBye = byes ? coversBye(b, byes.trouble, byeWeeks) : [];
    // Imminent is not enough on its own; it has to be worth something. A week
    // can be flagged as trouble because the lineup drops $0.25 at quarterback
    // while the same week's running back slot slips $0.008, and without this
    // every free agent back in the league cleared the bar on a bye that was
    // costing nothing at his position.
    const coversSoon = b.coversBye.filter(c =>
      c.week - nextWeek <= byeHorizon
      && (c.fillsEmptySlot || c.recovers >= waivers.closeBand));
    b.claim = claimWorth(b, {
      budget, band: waivers.closeBand,
      // An imminent hole at his position is a gap, on the same footing as one
      // in this week's lineup.
      gapPositions: coversSoon.length ? new Set([...gapPositions, b.position]) : gapPositions,
      conviction, rosterFull, dropFloor, positionFloor,
      depthMultiple: config.in_season?.waivers?.depth_multiple ?? 2,
    });
    if (coversSoon.length && b.claim.route === 'gap') {
      b.claim.reasons = [`covers the week ${coversSoon[0].week} bye, which costs ${coversSoon[0].recovers} at ${b.position}`];
    }
  }
  waivers.budget = { ...budget, countedFrom: pickupsUsed.source, exact: pickupsUsed.exact };
  waivers.acquisitions = pickupsUsed.moves ?? pickupsUsed.claims ?? [];
  waivers.gapPositions = [...gapPositions];

  // Which claim to actually make.
  //
  // Per-candidate verdicts answer "is this one worth a pickup", and several
  // can say yes in the same week. That is not a recommendation: Dutch allows
  // one claim a week, and reading five "spend" verdicts as five claims would
  // burn most of a season's allowance on a single Tuesday.
  //
  // So the spend-worthy are ranked and the list is cut to what the rules and
  // the roster actually permit. A gap comes first because it is the only route
  // where passing costs points this Sunday. A role change comes next, because
  // it is the route the projections cannot see and therefore the one most
  // likely to be right for longer than a week.
  const ROUTE_ORDER = { gap: 0, 'role change': 1, weekly: 2, depth: 3 };
  const perWeek = config.in_season?.waivers?.max_per_week ?? null;
  // Within a route, rank by that route's own currency. A role change is worth
  // what Footballguys say it is worth; a depth swap is worth the gap it closes
  // on the depth chart. Sorting both by article score would put a 10% listing
  // ahead of an eight-point upgrade nobody wrote about.
  const within = b => b.claim.route === 'depth'
    ? (b.claim.over ?? b.margin)
    : (b.article?.score ?? 0);
  const ranked = waivers.board
    .filter(b => b.claim?.verdict === 'spend')
    .sort((a, b) =>
      ROUTE_ORDER[a.claim.route] - ROUTE_ORDER[b.claim.route]
      || within(b) - within(a)
      || b.margin - a.margin);

  const spotsFree = rosterLimit ? rosterLimit - rosterUsed : null;
  const cap = Math.min(
    perWeek ?? Infinity,
    budget.unlimited ? Infinity : budget.spendable,
  );
  waivers.recommendation = {
    take: ranked.slice(0, Number.isFinite(cap) ? cap : ranked.length),
    alsoWorthIt: ranked.slice(Number.isFinite(cap) ? cap : ranked.length),
    cap: Number.isFinite(cap) ? cap : null,
    capReason: perWeek != null && perWeek <= (budget.spendable ?? Infinity)
      ? `the league allows ${perWeek} claim${perWeek === 1 ? '' : 's'} a week`
      : (budget.unlimited
        ? (config.in_season?.waivers?.fee_per_claim_usd
          ? `no claim limit, but each costs $${config.in_season.waivers.fee_per_claim_usd} and a roster spot`
          : null)
        : `${budget.spendable} pickup${budget.spendable === 1 ? '' : 's'} spendable before the week ${budget.inReserveWindow ? '' : '17 reserve'}`),
    spotsFree,
    costsAPlayer: spotsFree != null && spotsFree <= 0,
    dropFloor,
    positionFloor: positionFloor ? Object.fromEntries(positionFloor) : null,
    // Over the limit is not the same as full. Being over means a cut is due
    // regardless of whether a claim is made, and saying "an add costs a
    // player" would understate it by one.
    mustCutFirst: spotsFree != null && spotsFree < 0 ? -spotsFree : 0,
  };
  if (waivers.recommendation.mustCutFirst) {
    warnings.push(`Roster is ${rosterUsed} of ${rosterLimit}: ${waivers.recommendation.mustCutFirst} cut(s) due before the week locks, before any claim.`);
  }
}

// What everyone in the division did since the last roster capture. MFL will
// not sell you yesterday's roster, so this only works because the fetcher
// archives the file it is about to overwrite; with no archive there is nothing
// to report and nothing is invented.
const divisionMoves = (() => {
  const dir = join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, leagueId);
  const histDir = join(dir, 'history');
  if (!existsSync(histDir) || !latestRoster) return null;
  try {
    const snap = latestSnapshot(readdirSync(histDir));
    if (!snap) return null;
    const before = parseRostersJson(JSON.parse(readFileSync(join(histDir, snap), 'utf8')));
    const peers = hasMoneyModel
      ? new Set(franchisesInDivision(league, me.division).map(f => f.id))
      : new Set(league.franchises.map(f => f.id));
    const diff = rosterDiff(before.byFranchise, latestRoster.byFranchise, {
      franchises: peers,
      players,
      position: p => positionForLeague(p.mflPosition, config),
    });
    const names = new Map(league.franchises.map(f => [f.id, f.name]));
    return { since: snap.replace(/^rosters-|\.json$/g, '').replace(/-/g, ':').replace(/^(\d{4}):(\d{2}):(\d{2})T/, '$1-$2-$3 '), moves: describeMoves(diff, names) };
  } catch (err) {
    warnings.push(`Could not compare rosters: ${err.message}`);
    return null;
  }
})();


// This week's best lineup from the roster's own projections.
//
// Added for the Gonculators' phone page, which leads with "who do I start".
// The waiver board already solves this matching internally to price each
// pickup; this exposes the answer instead of making the page re-derive it
// (the rule: if a figure needs calculating, calculate it in the builder).
// Players with no projection this week (bye, out, or simply not covered by
// the source) are left out of the matching and listed separately, so the page
// can say why someone is not starting rather than silently benching him.
const lineupThisWeek = (() => {
  if (!projection) return null;
  const projById = new Map(projection.players.map(p => [String(p.playerId), p]));
  const pool = [];
  const unprojected = [];
  const onIr = new Set(reserved.map(r => String(r.playerId)));
  for (const p of playerRows) {
    // MFL will not start a player on injured reserve, so he is never in the
    // matching. He is shown in the page's own IR section instead.
    if (onIr.has(String(p.playerId))) continue;
    const pr = projById.get(String(p.playerId));
    const onBye = byeWeeks[p.standardTeam] === nextWeek;
    const injury = injuryOf(p.playerId);
    if (!pr || onBye || injury?.out) {
      unprojected.push({ playerId: p.playerId, name: p.name, position: p.position, injury,
        reason: onBye ? 'bye' : injury?.out ? 'out' : 'no projection' });
      continue;
    }
    pool.push({ playerId: p.playerId, name: p.name, position: p.position, team: p.standardTeam ?? p.team, projected: pr.projected, injury });
  }
  const best = optimalLineup(pool, config.roster?.starters ?? []);
  const starting = new Set(best.lineup.filter(l => l.player).map(l => String(l.player.playerId)));
  const bench = pool.filter(p => !starting.has(String(p.playerId))).sort((a, b) => b.projected - a.projected);
  // A close call is a benched player who could fill this slot and projects
  // within the waiver board's own close band (2 points by default) of the
  // starter. The board already treats that gap as noise; the lineup should
  // say so too rather than presenting a coin flip as a decision.
  const band = waivers?.closeBand ?? 2;
  const closeCallFor = l => {
    if (!l.player) return null;
    // A doubtful backup is not a coin flip with a healthy starter, so he is
    // skipped in favour of the next man who could fill the slot.
    const rival = bench.find(b => l.eligible.includes(b.position) && b.injury?.label !== 'D');
    if (!rival || l.projected - rival.projected > band) return null;
    return { name: rival.name, projected: Number(rival.projected.toFixed(2)), gap: Number((l.projected - rival.projected).toFixed(2)) };
  };
  return {
    total: best.total,
    unfilled: best.unfilled,
    starters: best.lineup.map(l => ({
      slot: l.slot, playerId: l.player?.playerId ?? null, name: l.player?.name ?? null,
      position: l.player?.position ?? null, team: l.player?.team ?? null,
      projected: l.player ? Number(l.projected.toFixed(2)) : null,
      injury: l.player?.injury ?? null,
      closeCall: closeCallFor(l),
    })),
    bench: bench.map(p => ({ ...p, projected: Number(p.projected.toFixed(2)) })),
    unprojected,
  };
})();

// Injured reserve plan.
//
// Haven Hill has one IR slot outside the 16-man limit. Any player can go
// there, injured or not, and a player on IR cannot start. That makes the slot
// a free roster spot whenever it is empty: park someone who is not playing
// this week and a pickup costs $5 and no cut.
//
// One suggestion at most, in this order:
//   swap      the man on IR is healthy and someone on the active roster is
//             ruled out: trade places, no roster change otherwise.
//   activate  the man on IR is healthy, nobody needs the slot, AND he would
//             start this week over someone in the lineup. A healthy player
//             parked there on purpose (see stash) is otherwise left alone, so
//             the page does not nag every week about a deliberate choice.
//   place     the slot is empty and an active player is ruled out: move him
//             there. Long-term designations (IR, PUP) first, then Out, the
//             more valuable player first, since he is the one worth keeping.
//   open      the slot is empty and nobody is hurt: say so, because the
//             owner can still park a player there to add without a drop.
//   stash     set by the pickup list below, not here: the slot is open, a
//             pickup is worth $5, and a healthy player who will not start
//             this week is named to park on IR instead of being cut.
//             Chris's rule, 2026-12-12: the slot is strategic, not only for
//             injuries.
// "Healthy" means no injury designation and a projection this week.
const irPlan = (() => {
  if (!irLimit) return null;
  const projById = new Map((projection?.players ?? []).map(p => [String(p.playerId), p]));
  const rowById = new Map(playerRows.map(p => [String(p.playerId), p]));
  const describe = id => {
    const row = rowById.get(String(id));
    const pr = projById.get(String(id));
    return {
      playerId: id,
      name: row?.name ?? players.get(String(id))?.name ?? String(id),
      position: row?.position ?? null,
      team: row?.standardTeam ?? row?.team ?? null,
      injury: injuryOf(id),
      projected: pr ? Number(pr.projected.toFixed(2)) : null,
      seasonPerWeek: row?.consistency?.perWeek ?? null,
    };
  };
  const occupants = myRoster.injuredReserve.map(e => describe(e.playerId));
  const open = Math.max(0, irLimit - occupants.length);
  const healthy = o => !o.injury && (o.projected ?? 0) > 0;
  const onIr = new Set(occupants.map(o => String(o.playerId)));
  const longTerm = new Set(['IR', 'PUP']);
  const ruledOut = myRoster.active
    .map(e => describe(e.playerId))
    .filter(p => !onIr.has(String(p.playerId)) && p.injury?.out)
    .sort((a, b) => (longTerm.has(b.injury.status) - longTerm.has(a.injury.status))
      || ((b.seasonPerWeek ?? 0) - (a.seasonPerWeek ?? 0)));

  // Would this healthy IR player start over someone in this week's lineup?
  const wouldStart = o => {
    const starters = lineupThisWeek?.starters ?? [];
    const names = new Set((config.roster?.starters ?? [])
      .filter(sl => (sl.eligible ?? []).includes(o.position)).map(sl => sl.slot_name));
    return starters.some(st => names.has(st.slot) && (st.projected ?? 0) < (o.projected ?? 0));
  };
  let suggestion = null;
  const back = occupants.find(healthy);
  if (back && ruledOut.length) suggestion = { action: 'swap', activate: back, place: ruledOut[0] };
  else if (back && wouldStart(back)) suggestion = { action: 'activate', activate: back };
  else if (open && ruledOut.length) suggestion = { action: 'place', place: ruledOut[0] };
  else if (open) suggestion = { action: 'open' };
  return { slots: irLimit, open, occupants, suggestion };
})();

// Pickup lists for the phone page, one per spending setting.
//
// Haven Hill charges $5 a pickup. How much that should hold the owner back is
// a matter of taste, not arithmetic, so the page carries a 1-to-5 dial and the
// owner sets it himself (Chris's call, 2026-12-13: neither he nor Will minds
// the fee much). Each setting is a pair of point bars plus a cap on how many
// pickups to show:
//   startBar  how much a free agent must out-project the starter he would
//             replace this week
//   depthBar  how much he must out-project the weakest player already
//             rostered at his position, for a bench upgrade that does not
//             start this week
// Setting 3 reproduces the board's own bars (the 2-point noise band, and
// twice that for depth). Below 3 the bars drop under the noise band, which
// means acting on near coin flips; that is the owner's choice to make.
//
// All five lists are worked out here so the page only picks one: it computes
// nothing (the rule for this tool: if a figure needs calculating, the builder
// calculates it).
//
// Rules within every list:
//   - A ruled-out free agent is never listed.
//   - One pickup per lineup spot replaced, and one bench pickup per position.
//     The board lists every running back who beats the same fill-in;
//     recommending five of them for one swap is five fees for one spot.
//   - No drop is suggested (Chris, 2026-12-06): the numbers cannot see injury
//     insurance or the cost of handing a rival a starter before the playoffs.
//     The first pickup can use the IR slot instead, see the stash below.
const SPEND_LEVELS = [
  { level: 1, label: 'Spend freely', startBar: 0.5, depthBar: 1.5, max: 5 },
  { level: 2, label: 'Loose',        startBar: 1,   depthBar: 2.5, max: 4 },
  { level: 3, label: 'Balanced',     startBar: 2,   depthBar: 4,   max: 3 },
  { level: 4, label: 'Careful',      startBar: 3,   depthBar: 6,   max: 2 },
  { level: 5, label: 'Conservative', startBar: 4,   depthBar: 8,   max: 1 },
];
const SPEND_DEFAULT = config.in_season?.waivers?.spend_level_default ?? 2;

// The weakest player rostered at each position, by this week's projection.
// That is the man a bench pickup would move ahead of.
const weakestAt = (() => {
  const m = new Map();
  for (const p of [...(lineupThisWeek?.starters ?? []).filter(s => s.playerId), ...(lineupThisWeek?.bench ?? [])]) {
    const cur = m.get(p.position);
    if (!cur || p.projected < cur.projected) m.set(p.position, { name: p.name, projected: p.projected });
  }
  return m;
})();

// Haven Hill's waiver runs for the coming week. Claims are processed twice a
// week and nowhere else: 24 hours before the week's first kickoff (the
// Wednesday evening before Thursday night) and Saturday at 1:00 pm Eastern.
// There are no free-agent adds in between (Chris, 2026-12-14). Pickup advice
// is only actionable while one of these is still ahead, so the page and the
// alerts are told which is next.
const waiverRuns = (() => {
  let firstKick = null;
  try {
    const sched = JSON.parse(readFileSync(join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, 'nflSchedule.json'), 'utf8'));
    const ms = sched?.nflSchedule?.matchup;
    const ks = (Array.isArray(ms) ? ms : ms ? [ms] : []).map(m => Number(m.kickoff) * 1000).filter(Boolean);
    if (ks.length) firstKick = Math.min(...ks);
  } catch { /* no schedule for the week yet */ }
  if (!firstKick) return null;
  // Saturday 1:00 pm in New York, in the same week: the first Saturday after
  // the first kickoff. The UTC offset is looked up for that date so daylight
  // time is handled.
  const nyParts = d => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(d).map(p => [p.type, p.value]));
  let sat = new Date(firstKick);
  for (let i = 0; i < 7 && nyParts(sat).weekday !== 'Sat'; i++) sat = new Date(sat.getTime() + 86400000);
  const { year, month, day } = nyParts(sat);
  const offsetFor = d => {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' }).formatToParts(d).find(p => p.type === 'timeZoneName')?.value ?? 'GMT-5';
    return Number(name.replace('GMT', '') || 0);
  };
  const guess = new Date(`${year}-${month}-${day}T13:00:00Z`);
  const saturday = new Date(guess.getTime() - offsetFor(guess) * 3600000).getTime();
  const runs = [
    { day: 'Wednesday', at: new Date(firstKick - 86400000).toISOString() },
    { day: 'Saturday', at: new Date(saturday).toISOString() },
  ];
  const now = Date.now();
  const next = runs.find(r => new Date(r.at).getTime() > now) ?? null;
  return { runs, next };
})();

// Kickoff per NFL team for the week ahead (epoch ms), so the page can show
// each player's game day and time. Read from the same MFL schedule the
// lineup check uses; empty if the schedule isn't posted yet.
const kickoffByTeam = (() => {
  const out = {};
  try {
    const sched = JSON.parse(readFileSync(join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, 'nflSchedule.json'), 'utf8'));
    const ms = sched?.nflSchedule?.matchup;
    for (const m of (Array.isArray(ms) ? ms : ms ? [ms] : [])) {
      const k = Number(m.kickoff) * 1000;
      if (!k) continue;
      for (const t of (Array.isArray(m.team) ? m.team : [m.team])) if (t?.id) out[standardTeam(t.id)] = k;
    }
  } catch { /* no schedule yet */ }
  return out;
})();

// Locked games (Chris, 2026-12-25). A pickup only arrives at the next waiver
// run, and MFL locks each player at his own kickoff. So for THIS week:
//   - a free agent whose game kicks off before that run cannot be started;
//   - a rostered player whose game kicks off before that run cannot be
//     swapped: a starter keeps his slot, a bench player cannot come in.
// Found when the page told the Gonculators to add Jake Bates for Ka'imi
// Fairbairn after Fairbairn had already played on Thursday night. With no
// waiver run left this week, no pickup can help this week at all; bench adds
// for later weeks are still judged as usual.
const pickupCutoff = waiverRuns?.next ? Date.parse(waiverRuns.next.at) : null;
const teamOfPlayer = id => {
  const row = players.get(String(id));
  return row ? standardTeam(row.team) : null;
};
const lockedForPickup = id => {
  if (pickupCutoff == null) return true;
  const k = kickoffByTeam[teamOfPlayer(id)];
  return k != null && k <= pickupCutoff;
};
const lockedStarterIds = new Set((lineupThisWeek?.starters ?? [])
  .filter(s => s.playerId && lockedForPickup(s.playerId)).map(s => String(s.playerId)));
// The starting slots still open to change once the locked starters keep theirs.
const openSlots = (() => {
  const slots = (config.roster?.starters ?? []).map(sl => ({ ...sl, min_per_position: sl.min_per_position ? { ...sl.min_per_position } : undefined }));
  for (const st of lineupThisWeek?.starters ?? []) {
    if (!st.playerId || !lockedStarterIds.has(String(st.playerId))) continue;
    const sl = slots.find(x => x.slot_name === st.slot || String(st.slot).startsWith(`${x.slot_name} (`));
    if (!sl) continue;
    sl.count = Math.max(0, (sl.count ?? 1) - 1);
    const m = String(st.slot).match(/\((\w+)\)$/);
    if (m && sl.min_per_position?.[m[1]]) sl.min_per_position[m[1]]--;
  }
  return slots.filter(sl => (sl.count ?? 1) > 0);
})();
// Gain to this week's lineup from one free agent, respecting locks. Null when
// he could not be started this week.
const lockAwareGain = (pool, cand) => {
  if (lockedForPickup(cand.playerId)) return null;
  const free = pool.filter(p => !lockedForPickup(p.playerId));
  const base = optimalLineup(free, openSlots);
  const withHim = optimalLineup([...free, cand], openSlots);
  const before = new Set(base.lineup.filter(l => l.player).map(l => String(l.player.playerId)));
  const after = new Set(withHim.lineup.filter(l => l.player).map(l => String(l.player.playerId)));
  const droppedId = [...before].find(id => !after.has(id));
  return { gain: withHim.total - base.total, dropped: droppedId ? free.find(p => String(p.playerId) === droppedId) : null };
};

// What a free agent adds to this week's BEST lineup, solved whole. Comparing
// position by position misses the flex: a running back who does not beat the
// starting RB can still move him to flex and push out the weakest receiver.
// Found 2026-12-16 with Sean Tucker, who the position-by-position margin
// filed as a bench add while he was actually +2.6 to the lineup. The man who
// drops out of the lineup is the one he "replaces".
const lineupPool = lineupThisWeek
  ? [...lineupThisWeek.starters.filter(s => s.playerId), ...lineupThisWeek.bench]
      .map(p => ({ playerId: String(p.playerId), name: p.name, position: p.position, projected: p.projected }))
  : [];
const lineupGainCache = new Map();
const lineupGain = c => {
  if (!lineupThisWeek || c.projected == null) return null;
  if (lineupGainCache.has(c.playerId)) return lineupGainCache.get(c.playerId);
  const me = { playerId: String(c.playerId), name: c.name, position: c.position, projected: c.projected };
  const r = lockAwareGain(lineupPool, me) ?? { gain: null, dropped: null, late: true };
  lineupGainCache.set(c.playerId, r);
  return r;
};

const pickupsAt = ({ startBar, depthBar, max }) => {
  if (!waivers?.board) return { pickups: [], stash: null };
  const qualifies = c => {
    if (injuryOf(c.playerId)?.out) return null;
    // Only a truly empty starting slot skips the bar: there the comparison is
    // against zero. Covering a bye is NOT that case when someone is already
    // filling in; the pickup must beat the fill-in like any other upgrade.
    // (The Nov. 24 bye-coverage flaw, which the board's 'gap' route would
    // otherwise reintroduce here.)
    const g = lineupGain(c);
    if (!g?.late) {
      if (c.fillsEmptySlot) return 'gap';
      if (g ? g.gain > startBar : (c.margin > startBar && c.displaces)) return 'start';
    }
    const floor = weakestAt.get(c.position);
    if (floor && c.projected - floor.projected > depthBar) return 'bench';
    return null;
  };
  const keyOf = (c, how) => how === 'bench' ? `bench:${c.position}` : (lineupGain(c)?.dropped?.name ?? c.displaces?.name ?? `slot:${c.position}`);
  const scored = waivers.board
    .map(c => ({ c, how: qualifies(c) }))
    .filter(x => x.how)
    .sort((a, b) =>
      (a.how === 'gap' ? 0 : 1) - (b.how === 'gap' ? 0 : 1)
      || (a.how === 'bench' ? 1 : 0) - (b.how === 'bench' ? 1 : 0)
      || (lineupGain(b.c)?.gain ?? b.c.margin) - (lineupGain(a.c)?.gain ?? a.c.margin)
      || b.c.projected - a.c.projected);
  const used = new Set();
  const out = [];
  let stash = null;
  // The IR room goes to the first pickup that is not a kicker or defence. A
  // defence-for-defence swap is a straight swap; nobody keeps a spare
  // defence, so parking the old one on IR would waste the slot.
  let irUsed = false;
  for (const { c, how } of scored) {
    if (out.length >= max) break;
    const key = keyOf(c, how);
    if (used.has(key)) continue;
    used.add(key);
    const alternatives = scored
      .filter(o => o.c !== c && keyOf(o.c, o.how) === key)
      .slice(0, 2).map(o => ({ name: o.c.name, team: o.c.team, projected: Number(o.c.projected.toFixed(2)) }));

    // The first pickup can use an open IR slot instead of a cut.
    const viaIr = !irUsed && !['K', 'DEF'].includes(c.position) && ['place', 'open'].includes(irPlan?.suggestion?.action);
    if (viaIr) irUsed = true;
    // Strategic stash (Chris, 2026-12-12): with the slot open and nobody
    // hurt, park a healthy player who will not start this week instead of
    // cutting anyone. First choice is the starter this pickup bumps, who
    // would sit anyway; failing that, the lowest-projected bench player.
    let room = null;
    if (viaIr && irPlan.suggestion.action === 'place') {
      room = { action: 'place', player: irPlan.suggestion.place, healthy: false };
    } else if (viaIr) {
      const bench = lineupThisWeek?.bench ?? [];
      const droppedName = lineupGain(c)?.dropped?.name ?? c.displaces?.name;
      const bumped = how === 'start' && droppedName
        ? (lineupThisWeek?.starters ?? []).find(st => st.name === droppedName) : null;
      const pick = bumped?.playerId ? bumped : [...bench].sort((a, b) => a.projected - b.projected)[0];
      if (pick) {
        stash = {
          action: 'stash',
          place: { playerId: pick.playerId, name: pick.name, position: pick.position, team: pick.team, projected: pick.projected, injury: pick.injury ?? null },
          bumpedFromLineup: Boolean(bumped?.playerId),
          forPickup: c.name,
        };
        room = { action: 'stash', player: stash.place, healthy: true };
      } else {
        room = { action: 'open', player: null, healthy: true };
      }
    }
    const floor = weakestAt.get(c.position);
    out.push({
      how,
      roomVia: room,
      add: { playerId: c.playerId, name: c.name, position: c.position, team: c.team, projected: Number(c.projected.toFixed(2)), injury: injuryOf(c.playerId) },
      replaces: how === 'bench'
        ? (floor ? { name: floor.name, projected: Number(floor.projected.toFixed(2)) } : null)
        : (lineupGain(c)?.dropped
            ? { name: lineupGain(c).dropped.name, projected: Number(lineupGain(c).dropped.projected.toFixed(2)) }
            : c.displaces ? { name: c.displaces.name, projected: Number(c.displaces.projected.toFixed(2)) } : null),
      // For a starter: what the whole lineup gains. For a bench add: how far he
      // projects above the weakest player at his position.
      gain: Number((how === 'bench' && floor ? c.projected - floor.projected : (lineupGain(c)?.gain ?? c.margin)).toFixed(2)),
      reshuffle: how === 'start' && lineupGain(c)?.dropped && lineupGain(c).dropped.position !== c.position,
      coversBye: (c.coversBye ?? []).map(b => b.week),
      alternatives,
    });
  }
  return { pickups: out, stash };
};

const spendLevels = SPEND_LEVELS.map(l => ({ ...l, ...pickupsAt(l) }));
const pickupsThisWeek = spendLevels.find(l => l.level === SPEND_DEFAULT)?.pickups ?? [];

// Pickups ranked over the next three weeks: for the Gonculators in December,
// the fantasy playoffs.
//
// The weekly board asks who helps this Sunday. In the playoffs the better
// question is who helps across the weeks that are left: a defence with two
// soft matchups beats one with a single good one, and a player on bye in the
// semifinal is worth less than his week-15 number says.
//
// fetch_sleeper.mjs saves Sleeper's projections for each of these weeks into
// that week's folder. Each week is scored under Haven Hill's rules exactly as
// the coming week is. A free agent's value in a week is how much he would add
// to the BEST lineup that week (his points over the man he would push out,
// zero if he would not start), so byes, injuries and lineup fit are all
// counted without special cases. The weeks are added up.
//
// Injury designations are only known for the coming week. A player marked
// IR or PUP is treated as out for the whole horizon; Out, Doubtful and
// Questionable only for the coming week.
//
// The spending dial applies per week of value: at setting 2 a pickup has to
// add more than 1 point a week on average across the horizon.
const HORIZON = 3;
const lastWeek = (config.in_season?.schedule?.regular_season_weeks ?? 14) + (config.in_season?.schedule?.playoff_weeks ?? 3);
const outlookWeeks = Array.from({ length: HORIZON }, (_, i) => nextWeek + i).filter(w => w <= lastWeek);
const playoffOutlook = (() => {
  if (!projection || !waivers?.allFreeAgentIds?.length || outlookWeeks.length < 2) return null;
  const paramsPath = join(root, 'data', 'current_season', 'bonus_model_params.json');
  const bonusParams = existsSync(paramsPath) ? JSON.parse(readFileSync(paramsPath, 'utf8')) : null;
  const longTerm = new Set(['IR', 'PUP']);
  const onIr = new Set(reserved.map(r => String(r.playerId)));
  const weeks = [];
  for (const w of outlookWeeks) {
    let proj;
    if (w === nextWeek) proj = projection;
    else {
      const dir = join(weeksRoot, `wk${String(w).padStart(2, '0')}`, 'projections');
      const file = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.csv')).sort()[0] : null;
      if (!file) continue;
      try { proj = projectWeek({ csvText: withOverrides(readFileSync(join(dir, file), 'utf8'), w), playersDoc: ref.players.doc, config, bonusParams, vegas: null }); }
      catch (err) { warnings.push(`Week ${w} projections could not be read: ${err.message}`); continue; }
    }
    const pts = new Map(proj.players.map(p => [String(p.playerId), p.projected]));
    const plays = id => {
      const row = players.get(String(id));
      const team = row ? standardTeam(row.team) : null;
      if (team && byeWeeks[team] === w) return false;
      const inj = injuryOf(id);
      if (inj?.out && (w === nextWeek || longTerm.has(inj.status))) return false;
      return true;
    };
    const pool = myRoster.active
      .filter(r => !onIr.has(String(r.playerId)) && plays(r.playerId) && pts.has(String(r.playerId)))
      .map(r => {
        const pl = players.get(String(r.playerId));
        return { playerId: String(r.playerId), position: positionForLeague(pl?.mflPosition, config), projected: pts.get(String(r.playerId)) };
      }).filter(p => p.position);
    const base = optimalLineup(pool, config.roster?.starters ?? []).total;
    weeks.push({ week: w, pts, plays, pool, base });
  }
  if (weeks.length < 2) return null;

  const candidates = [];
  for (const id of waivers.allFreeAgentIds.map(String)) {
    const pl = players.get(id);
    const position = pl ? positionForLeague(pl.mflPosition, config) : null;
    if (!position) continue;
    const byWeek = weeks.map(W => {
      if (!W.pts.has(id) || !W.plays(id)) return { week: W.week, gain: 0, projected: null };
      const me = { playerId: id, position, projected: W.pts.get(id) };
      const gain = W.week === nextWeek
        ? (lockAwareGain(W.pool, me)?.gain ?? 0)
        : optimalLineup([...W.pool, me], config.roster?.starters ?? []).total - W.base;
      return { week: W.week, gain: Number(Math.max(0, gain).toFixed(2)), projected: Number(W.pts.get(id).toFixed(2)) };
    });
    const total = byWeek.reduce((a, b) => a + b.gain, 0);
    if (total <= 0) continue;
    candidates.push({
      playerId: id, name: pl?.name ?? id, position, team: pl ? standardTeam(pl.team) : null,
      injury: injuryOf(id), total: Number(total.toFixed(2)), byWeek,
    });
  }
  candidates.sort((a, b) => b.total - a.total);

  // Per spending setting: the average weekly gain must clear the setting's
  // start bar, one pickup per position (five running backs for one spot is
  // five fees), and the setting's cap on how many to show.
  const levels = SPEND_LEVELS.map(l => {
    const used = new Set();
    const list = [];
    for (const c of candidates) {
      if (list.length >= l.max) break;
      if (c.total / weeks.length <= l.startBar) continue;
      if (c.injury?.out && longTerm.has(c.injury.status)) continue;
      if (used.has(c.position)) continue;
      used.add(c.position);
      list.push(c);
    }
    return { level: l.level, pickups: list };
  });
  const first = weeks[0].week, last = weeks[weeks.length - 1].week;
  const regular = config.in_season?.schedule?.regular_season_weeks ?? 14;
  return {
    weeks: weeks.map(W => W.week),
    label: first > regular ? `Playoffs, weeks ${first} to ${last}` : `Weeks ${first} to ${last}`,
    levels,
  };
})();

// Lineup check: the lineup actually set in MFL against the recommended one.
//
// scripts/fetch_lineup.mjs saves the Gonculators' submitted starters for the
// coming week. Comparing them with the best lineup catches the costly
// mistakes: a player on bye or ruled out still in the lineup, or a clearly
// better player left on the bench.
//
// Rules:
//   - A player whose game has kicked off is locked in MFL, so he is left out
//     of the comparison on both sides. Advice to start someone who played on
//     Thursday is worse than none.
//   - A recommended change that the lineup itself calls a close call (within
//     the 2-point band) is not raised: either choice is fine.
//   - A starter who will score nothing (bye, ruled out, on IR) is always
//     raised, however small the swap.
const lineupCheck = (() => {
  if (!lineupThisWeek) return null;
  const path = join(root, 'data', 'current_season', 'live', `lineup-wk${String(nextWeek).padStart(2, '0')}.json`);
  if (!existsSync(path)) return { available: false, reason: 'not fetched' };
  let saved;
  try { saved = JSON.parse(readFileSync(path, 'utf8')); } catch { return { available: false, reason: 'unreadable' }; }
  if (!saved.found) return { available: false, reason: 'not posted', fetchedAt: saved.fetchedAt };

  // Kickoff time per NFL team this week, from the schedule MFL publishes.
  const kickoff = new Map();
  try {
    const sched = JSON.parse(readFileSync(join(weeksRoot, `wk${String(nextWeek).padStart(2, '0')}`, 'nflSchedule.json'), 'utf8'));
    const ms = sched?.nflSchedule?.matchup;
    for (const m of (Array.isArray(ms) ? ms : ms ? [ms] : [])) {
      const k = Number(m.kickoff) * 1000;
      for (const t of (Array.isArray(m.team) ? m.team : [m.team])) if (t?.id) kickoff.set(standardTeam(t.id), k);
    }
  } catch { /* no schedule: nothing is treated as locked */ }
  const now = Date.now();
  const rowById = new Map(playerRows.map(p => [String(p.playerId), p]));
  const projById = new Map((projection?.players ?? []).map(p => [String(p.playerId), p.projected]));
  const onIr = new Set(reserved.map(r => String(r.playerId)));
  const info = id => {
    const row = rowById.get(String(id));
    const team = row?.standardTeam ?? row?.team ?? null;
    const ko = team ? kickoff.get(team) : null;
    const injury = injuryOf(id);
    const onBye = team ? byeWeeks[team] === nextWeek : false;
    const zero = onBye || injury?.out || onIr.has(String(id));
    return {
      playerId: String(id),
      name: row?.name ?? players.get(String(id))?.name ?? String(id),
      position: row?.position ?? null,
      team,
      locked: ko != null && ko <= now,
      projected: zero ? 0 : Number((projById.get(String(id)) ?? 0).toFixed(2)),
      reason: onBye ? 'on bye' : onIr.has(String(id)) ? 'on IR' : injury?.out ? `ruled ${injury.status === 'Out' ? 'out' : injury.status}` : null,
    };
  };

  const recommended = new Set(lineupThisWeek.starters.filter(s => s.playerId).map(s => String(s.playerId)));
  const submitted = new Set(saved.starters.map(String));
  const closePairs = new Set(lineupThisWeek.starters
    .filter(s => s.closeCall).map(s => `${s.name}|${s.closeCall.name}`));

  const wrongIn = [...submitted].filter(id => !recommended.has(id)).map(info).filter(p => !p.locked);
  const missing = [...recommended].filter(id => !submitted.has(id)).map(info).filter(p => !p.locked);

  const changes = [];
  const pool = [...missing];
  for (const out of wrongIn.sort((a, b) => (b.reason ? 1 : 0) - (a.reason ? 1 : 0))) {
    // Prefer a replacement at the same position, then anyone left.
    let i = pool.findIndex(p => p.position === out.position);
    if (i < 0) i = 0;
    const inn = pool.splice(i, 1)[0] ?? null;
    if (inn && !out.reason && closePairs.has(`${inn.name}|${out.name}`)) continue;
    changes.push({ bench: out, start: inn, gain: Number(((inn?.projected ?? 0) - out.projected).toFixed(2)) });
  }
  for (const inn of pool) changes.push({ bench: null, start: inn, gain: inn.projected });

  const worthRaising = changes.filter(c => c.bench?.reason || c.gain >= 0.5);
  return {
    available: true,
    fetchedAt: saved.fetchedAt,
    lockedCount: [...submitted].map(info).filter(p => p.locked).length,
    changes: worthRaising,
    gain: Number(worthRaising.reduce((a, c) => a + c.gain, 0).toFixed(2)),
    ok: worthRaising.length === 0,
  };
})();

const thisWeek = {
  week: nextWeek,
  kickoffs: kickoffByTeam,
  lineupCheck,
  playoffOutlook,
  overrides: overridesApplied.filter(a => a.ok && a.week === nextWeek).map(a => ({ name: a.name, note: a.note })),
  waiverRuns,
  lineup: lineupThisWeek,
  pickups: pickupsThisWeek,
  spend: { defaultLevel: SPEND_DEFAULT, levels: spendLevels },
  ir: irPlan,
  divisionMoves,
  rosterLimit,
  rosterUsed: myRoster.active.length,
  rosterReserved: reserved,
  irLimit,
  taxiLimit,
  ready: projectionFiles.length > 0,
  projectionFiles,
  projectionSource: projection
    ? Object.fromEntries(Object.entries(projection.sets).map(([k, v]) => [k, v.chosen?.name ?? null]))
    : null,
  projections: projection ? projection.players : null,
  article: article ? {
    asOf: article.asOf, entries: article.entries.length, sections: article.sections,
    format: article.format ?? 'upgrades', scope: article.scope ?? 'shared',
    up: article.entries.filter(e => e.direction === 'up').length,
    down: article.entries.filter(e => e.direction === 'down').length,
  } : null,
  projectedUnmatched: projection ? projection.unmatched : null,
  waivers,
  byes,
  projectionDir: `data/current_season/weeks/wk${String(nextWeek).padStart(2, '0')}/projections/`,
  // Vegas comes free with the schedule even before any projection lands. But
  // MFL writes 0 for a spread it does not have yet, so an unposted week would
  // otherwise render as a table of thirty-two pick-ems sorted "favourites
  // first". vegasFromSchedule applies the whole-week test; null means the
  // books have not posted.
  scheduleLoaded: Boolean(upcomingSchedule),
  lineSource: lineSource.source,
  lineTotals: lineSource.hasTotals,
  lines: vegas
    ? [...vegas.entries()]
      .map(([team, r]) => ({ team, spread: r.spread, total: r.total ?? null }))
      .sort((a, b) => a.team.localeCompare(b.team))
    : null,
  // Positions with no projection source at all this week, as opposed to
  // individual players Footballguys left out. Dutch's Offensive Team is priced
  // off the Vegas line, so before the lines post the whole position is
  // unpriced and must not be reported as an injury.
  unpricedPositions: projection
    ? (() => {
      const priced = new Set(projection.players.map(p => p.position));
      return [...new Set(playerRows.map(p => p.position))].filter(pos => !priced.has(pos));
    })()
    : [],
  roster: playerRows.map(p => ({
    // The standard code, not MFL's. The opponent column already uses standard
    // codes, so leaving this as MFL's spelling put "LVR at LAC" and "SFO vs
    // MIA" in the same row as "LV" and "SF" elsewhere on the page.
    playerId: p.playerId, name: p.name, position: p.position, team: p.standardTeam ?? p.team,
    onBye: byeWeeks[p.standardTeam] === nextWeek,
    // From the chosen line source, not from MFL's schedule. Reading it off the
    // schedule was leaving every spread at zero even once real lines were
    // loaded, because MFL does not carry look-ahead numbers.
    //
    // p.team is already a standard code and so are the keys in vegas, which is
    // the point of standardTeam: MFL writes KCC where the line source writes
    // KC, and an unreconciled lookup here would miss silently on eight of the
    // thirty-two clubs.
    spread: vegas?.get(p.standardTeam ?? p.team)?.spread ?? null,
    gameTotal: vegas?.get(p.standardTeam ?? p.team)?.total ?? null,
    matchup: matchupFor(p.position, matchups.get(p.standardTeam ?? p.team)),
    seasonPerWeek: p.consistency.perWeek,
    floor: p.consistency.floor,
    value: p.consistency.value,
  })),
};

// ---------------------------------------------------------------------------

const out = {
  generated: new Date().toISOString(),
  hasMoneyModel,
  // The UI groups the player grid by position and formats every figure. Both
  // were hardcoded to Dutch, which dropped Haven Hill's tight ends off the
  // page entirely and printed its points as dollars. Ship the league's own
  // vocabulary instead of letting the view assume.
  positions: config.positions ?? [],
  pointUnit: config.scoring?.point_unit ?? 'points',
  league: {
    id: leagueId,
    name: league.name,
    divisionName: season.division_name ?? null,
    poolSize: season.pool_size ?? league.franchises.length,
    franchiseId: me.id,
    franchiseName: me.name,
    owner: me.owner,
  },
  season: seasonTotals,
  divisionSeason,
  weeks: weeks.map(({ _weekly, _schedule, _scores, ...rest }) => rest),
  strength: strength ? { season: strength, byWeek: weeklyStrength } : null,
  players: playerRows,
  thisWeek,
  warnings,
  notes,
};

const outPath = join(root, 'data', 'current_season', `season.${leagueId}.json`);
writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', 'utf8');

console.log(`Wrote ${outPath}`);
console.log(`  league      ${out.league.name} / ${out.league.divisionName}`);
console.log(`  reference   ${usingFallback ? 'data/mfl_samples (legacy fallback)' : `data/${leagueId}/reference`}`);
console.log(`  franchise   ${out.league.franchiseName} (${out.league.franchiseId})`);
console.log(`  weeks       ${weeks.length} found, ${seasonTotals.weeksScored} scored`);
console.log(`  players     ${playerRows.length}`);
console.log(hasMoneyModel
  ? `  season      $${seasonTotals.money}, ${seasonTotals.points} of ${seasonTotals.pointsPossible} standings points`
  : `  season      ${seasonTotals.record.w}-${seasonTotals.record.l}${seasonTotals.record.t ? `-${seasonTotals.record.t}` : ''}, no money model configured for this league`);
console.log(`  this week   wk${thisWeek.week}, projections ${thisWeek.ready ? 'ready' : 'NOT loaded'}`);
if (projection) {
  console.log(`  projected   ${projection.players.length} players from ${thisWeek.projectionSource.offense ?? '?'}` +
    `${projection.unmatched.length ? `, ${projection.unmatched.length} unmatched` : ''}`);
}
if (article) {
  const which = article.format === 'pickups' ? 'the Top Waiver Wire Pickups list'
    : article.format === 'upgrades-synced' ? `Upgrades and Downgrades synced to ${article.scope}`
    : 'the upgrades/downgrades list';
  const ups = article.entries.filter(e => e.direction === 'up').length;
  console.log(`  article     ${article.entries.length} entries (${ups} up, ${article.entries.length - ups} down) from ${which}, ${article.asOf ?? 'undated'}`);
}
if (rosterLimit) {
  const used = myRoster.active.length;
  console.log(`  roster      ${used} of ${rosterLimit}${used < rosterLimit ? `, ${rosterLimit - used} spot(s) free` : ', full: a claim now costs a player'}`
    + (reserved.length ? `  (+${reserved.length} on ${irLimit ? 'IR' : 'reserve'}, outside the limit)` : ''));
  if (reserved.length) {
    console.log(`              reserve: ${reserved.map(r => `${r.name} (${r.status})`).join(', ')}`
      + (irLimit ? `, ${reserved.length} of ${irLimit} IR slot(s) used` : ''));
  }
  // Over the limit even after setting IR aside is a real problem; over it only
  // because of IR never was.
  if (used > rosterLimit) console.log(`              OVER by ${used - rosterLimit} active player(s)`);
}
if (divisionMoves?.moves.length) {
  console.log(`  moves       ${divisionMoves.moves.length} franchise(s) changed since ${divisionMoves.since}`);
  for (const m of divisionMoves.moves.slice(0, 6)) {
    console.log(`              ${m.franchiseName.padEnd(22)} +${m.added.map(p => p.name).join(', ') || 'none'}`
      + `${m.dropped.length ? `   -${m.dropped.map(p => p.name).join(', ')}` : ''}`);
  }
}
if (waivers) {
  const nUp = waivers.board.filter(b => b.verdict === 'upgrade').length;
  const nClose = waivers.board.filter(b => b.verdict === 'close').length;
  const nArt = waivers.board.filter(b => b.verdict === 'article only').length;
  console.log(`  waivers     ${nUp} clear, ${nClose} too close to call, ${nArt} on the article alone` +
    ` (from ${waivers.considered} projected free agents, ${waivers.unit})`);
  if (waivers.unprojected.length) {
    console.log(`              not projected, likely out: ${waivers.unprojected.map(u => u.name).join(', ')}`);
  }
  const bud = waivers.budget;
  if (bud && !bud.unlimited) {
    console.log(`  pickups     ${bud.used} of ${bud.allowed} used, ${bud.remaining} left`
      + (bud.reserved ? `, ${bud.reserved} held for weeks ${config.in_season?.waivers?.reserve_from_week ?? 17}-${bud.weeksLeft + nextWeek - 1}` : '')
      + ` -> ${bud.spendable} to spend over ${bud.spendWeeks} week(s)`
      + (bud.exact ? '' : `  (counted from ${bud.countedFrom}; a floor, not a count)`));
    for (const m of (waivers.acquisitions ?? []).slice(-4)) {
      console.log(`              ${m.at ?? m.to}  + ${(m.added ?? []).join(', ') || '-'}`
        + ((m.dropped ?? []).length ? `   - ${m.dropped.join(', ')}` : ''));
    }
  }
  if (byes?.trouble?.length) {
    console.log(`  BYES AHEAD  ${byes.trouble.length} week(s) where the lineup drops more than ${byes.band}`);
    for (const w of byes.trouble.slice(0, 4)) {
      const who = w.onBye.map(p => `${p.name} (${p.position})`).join(', ');
      console.log(`              wk${String(w.week).padStart(2)}  -${w.loss.toFixed(3)}${w.unfilled.length ? `  UNFILLABLE: ${w.unfilled.join(', ')}` : ''}   out: ${who}`);
      for (const d of w.degraded.slice(0, 3)) {
        console.log(`                      ${d.slot} down ${d.drop}${d.was ? `  (out: ${d.was})` : ''}`);
      }
      const fixers = waivers.board
        .map(b => ({ b, c: b.coversBye?.find(c => c.week === w.week) }))
        .filter(x => x.c)
        .sort((a, b) => b.c.recovers - a.c.recovers);
      if (fixers.length) {
        console.log(`                      on this board: ${fixers.slice(0, 3).map(x => `${x.b.name} (${x.b.position}, recovers ${x.c.recovers})`).join('; ')}`);
      }
    }
  }
  const rec = waivers.recommendation;
  if (rec) {
    if (rec.mustCutFirst) console.log(`  CUT FIRST   ${rec.mustCutFirst} player(s) over the roster limit before any claim`);
    if (rec.take.length) {
      console.log(`  CLAIM       ${rec.cap != null ? `${rec.cap} this week` : 'worth making'}${rec.capReason ? ` (${rec.capReason})` : ''}`);
      for (const b of rec.take) {
        console.log(`              -> ${b.position.padEnd(4)} ${b.name.padEnd(22)} ${b.claim.route.padEnd(12)} ${b.claim.reasons[0]}`);
      }
      for (const b of rec.alsoWorthIt.slice(0, 3)) {
        console.log(`                 also clears: ${b.name} (${b.claim.route})`);
      }
    } else {
      console.log('  CLAIM       nothing this week clears the bar; the pickups keep their value');
    }
  }
  for (const b of waivers.board.slice(0, 5)) {
    // Three formats state conviction three ways: a rank, a bid, or graded
    // wording. Print whichever the source gave, not "#null".
    const size = !b.article ? null
      : b.article.bid ? `${b.article.bid.low}-${b.article.bid.high}%`
      : (b.article.magnitude ?? (b.article.rank != null ? `#${b.article.rank}` : null));
    const a = b.article ? ` [FBG ${b.article.direction}${size ? ` ${size}` : ''}]` : '';
    const v = b.claim ? ` {${b.claim.verdict}}` : '';
    console.log(`              ${b.verdict.padEnd(12)} ${b.position.padEnd(4)} ${b.name.padEnd(22)} vs ${b.wouldBeat ? b.wouldBeat.name : 'lineup'} ${b.margin >= 0 ? '+' : ''}${b.margin}${a}${v}`);
  }
  const drops = waivers.rosterFlags.filter(r => r.dropAdvised);
  if (drops.length) console.log(`              article advises dropping: ${drops.map(r => r.name).join(', ')}`);
}
if (strength) console.log(`  strength    ${strength.rows.filter(r => r.settled).length} of ${strength.rows.length} groups settled after ${strength.weeks} week(s)`);
for (const w of warnings) console.log(`  ! ${w}`);
for (const n of notes) console.log(`  . ${n}`);
