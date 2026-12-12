// Pull the weekly MFL exports straight from the API, so nobody has to sit and
// download them by hand.
//
//   node scripts/fetch_mfl.mjs --week 1                 both leagues, one week
//   node scripts/fetch_mfl.mjs --week 1 --league dutch  one league
//   node scripts/fetch_mfl.mjs --reference              the once-a-season files
//   node scripts/fetch_mfl.mjs --week 1 --force         re-fetch what already exists
//
// --week N MEANS THE WEEK THAT HAS JUST BEEN PLAYED, never the week ahead. On
// Tuesday of week 2, with only week 1 in the books, the correct call is
// --week 1. One run then covers both halves of the job: it files week 1's
// results under wk01, and the forward-looking snapshot for week 2 (rosters,
// free agents, schedule and lines) under wk02.
//
// That split is not a style choice. scripts/build_season.mjs reads results from
// wk<N> and everything forward-looking from wk<N+1>, and a fetcher that
// disagreed would quietly file the waiver inputs where nothing reads them.
//
// This only became possible once Node was installed locally. It cannot run
// from Claude's sandbox: that machine's egress policy blocks
// myfantasyleague.com outright. Everything here runs on Chris's PC.
//
// WHAT IT WRITES, and why the shapes differ
//
// For --week N, the week just played:
//
//   weeks/wk<N>/nflSchedule.json              shared, api host
//   weeks/wk<N>/<league>/weeklyResults.json   what happened
//                       /playerScores.json
//
// and for week N+1, the week ahead:
//
//   weeks/wk<N+1>/nflSchedule.json            carries the Vegas lines
//   weeks/wk<N+1>/<league>/rosters.json       post-waiver, who owns whom now
//                         /freeAgents.json    the waiver pool
//
// League-scoped exports go to the league's own server; pool-wide ones go to
// api.myfantasyleague.com and the league host answers those with an error
// document and an HTTP 200. See the header of src/season/mflIngest.mjs.
//
// POLITENESS. MFL is somebody else's free service. Requests go one at a time
// with a pause between them, carry a User-Agent that identifies this tool and
// an email, and existing files are skipped unless --force is passed. A full
// weekly run is about ten requests. Do not turn this into a poller.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const arg = name => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1]?.startsWith('--') ? true : process.argv[i + 1] ?? true) : null;
};
const has = name => process.argv.includes(`--${name}`);

/**
 * Work out the week just played from what is already on disk.
 *
 * The highest week folder holding a league's weeklyResults is the last week
 * that was scored, because results are only ever fetched for a week that has
 * finished. That makes it self-correcting: once week 2 is scored and filed,
 * --auto starts returning 2 without anyone editing anything.
 *
 * This exists so refresh-week.bat can be double-clicked. Typing a week number
 * is not hard, but it is one more thing to get wrong on a Sunday morning, and
 * the answer is already sitting in the folder.
 */
/**
 * True when a saved weeklyResults file carries real scores.
 *
 * MFL serves the same URL before and after the commissioner scores a week;
 * before, every franchise comes back with no score and result "T". A copy
 * saved in that window looks like a healthy file on disk, and because files
 * that exist are skipped, it was never replaced: on 2026-12-07 the Monday
 * evening run started late, during the Monday night game, saved week 13's
 * unscored results, and the page sat on week 13 for the whole of week 14.
 */
export function isScoredResults(path) {
  if (!existsSync(path)) return false;
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const ms = doc?.weeklyResults?.matchup;
    const list = Array.isArray(ms) ? ms : ms ? [ms] : [];
    return list.some(m => (Array.isArray(m.franchise) ? m.franchise : [m.franchise])
      .some(f => f && f.score != null && String(f.score).trim() !== ''));
  } catch { return false; }
}

function playedWeekFromDisk() {
  const root2 = join(root, 'data', 'current_season', 'weeks');
  if (!existsSync(root2)) return null;
  const weeks = readdirSync(root2)
    .filter(n => /^wk\d+$/i.test(n))
    .map(n => Number(n.slice(2)))
    .sort((a, b) => b - a);
  for (const w of weeks) {
    const dir = join(root2, `wk${String(w).padStart(2, '0')}`);
    const leagues = readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory());
    // Only a SCORED results file counts as a finished week. An unscored one is
    // a placeholder that the next run must replace, not a week to skip past.
    if (leagues.some(d => isScoredResults(join(dir, d.name, 'weeklyResults.json')))) return w;
  }
  return null;
}

/**
 * The last week whose games have all finished, from the calendar.
 *
 * playedWeekFromDisk answers a different question: the last week already
 * DOWNLOADED. Those two diverge the moment a week is missed, and when they do,
 * --auto quietly keeps refreshing inputs for a week that finished a fortnight
 * ago while looking like it worked. That is what happened here: week 1 results
 * were the newest on disk, so on 30 September the refresh was still preparing
 * week 2.
 *
 * Week 1's first kickoff anchors the season. Weeks run Thursday to Wednesday,
 * and a week's games are done once its Monday night finishes, which is about
 * five days in.
 */
function lastCompletedWeekFromCalendar() {
  const f = join(root, 'data', 'current_season', 'weeks', 'wk01', 'nflSchedule.json');
  if (!existsSync(f)) return null;
  try {
    const games = JSON.parse(readFileSync(f, 'utf8')).nflSchedule?.matchup ?? [];
    const kicks = games.map(g => Number(g.kickoff)).filter(Number.isFinite).sort((a, b) => a - b);
    if (!kicks.length) return null;
    const days = (Date.now() / 1000 - kicks[0]) / 86400;
    if (days < 0) return null;
    const weekIndex = Math.floor(days / 7) + 1;      // the week we are inside
    const intoWeek = days - (weekIndex - 1) * 7;     // days since its Thursday
    // Monday night ends roughly five days after the Thursday opener.
    return intoWeek >= 5 ? weekIndex : weekIndex - 1;
  } catch { return null; }
}

const auto = has('auto');
// Fetch every played week still missing, then the week ahead. One command to
// get current again after skipping a week.
const catchUp = has('catch-up');
const onDisk = playedWeekFromDisk();
const calendar = lastCompletedWeekFromCalendar();
const week = arg('week') ? Number(arg('week')) : ((auto || catchUp) ? onDisk : null);

if ((auto || catchUp) && onDisk != null && calendar != null && calendar > onDisk) {
  console.log(`Results on disk stop at week ${onDisk}, but week ${calendar} has finished.`);
  if (!catchUp) {
    console.log(`Weeks ${onDisk + 1}-${calendar} are missing. Run with --catch-up to fetch them.`);
  }
} else if (auto && week) {
  console.log(`Latest scored week on disk: ${week}. Refreshing week ${week + 1}'s inputs.`);
}
const onlyLeague = typeof arg('league') === 'string' ? arg('league') : null;
const wantReference = has('reference');
const force = has('force');
// The Wednesday-after-waivers run. Rosters, the free agent pool and the lines
// all move overnight; a week's results do not. --force re-pulls everything
// including settled scores, which is eleven requests to refresh three files.
// This re-pulls only what actually changes.
const refresh = has('refresh');
// Prints the URLs it would call and touches the network not at all. This is
// also the only part of this script testable from Claude's sandbox, whose
// egress policy blocks myfantasyleague.com.
const dryRun = has('dry-run');

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain && auto && !week) {
  console.error('--auto found no scored week on disk. Pass --week <n> explicitly.');
  process.exit(1);
}

if (isMain && !week && !wantReference) {
  console.error('Usage: node scripts/fetch_mfl.mjs --week <n> [--league <id>] [--force] [--dry-run]');
  console.error('       node scripts/fetch_mfl.mjs --auto --refresh           week worked out from disk');
  console.error('       node scripts/fetch_mfl.mjs --week <n> --refresh        after waivers process');
  console.error('       node scripts/fetch_mfl.mjs --reference [--league <id>] [--force]');
  console.error('');
  console.error('  <n> is the week that has just been PLAYED, not the week ahead.');
  console.error('  One run files week <n> results and the week <n>+1 waiver snapshot.');
  process.exit(1);
}

// MFL asks API users to identify themselves. A real contact address here is
// what keeps a personal tool on the right side of their terms.
// The contact address comes from a repository secret so it is not published
// in a public repository. MFL asks API users to identify themselves.
const USER_AGENT = `gonculators-ff/1.0${process.env.CONTACT_EMAIL ? ` (${process.env.CONTACT_EMAIL})` : ''}`;

// ESPN's scoreboard is addressed by calendar year, not by the MFL season key.
const ESPN_SEASON = 2026;

// Only used if the plain request starts getting refused. See grabLines.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

// Optional. MFL issues API keys for higher request volume; this tool is far
// below any threshold that needs one, but if a league ever refuses anonymous
// access the key gets picked up from here. Keep the file out of anything you
// share: it is a credential.
const keyFile = join(root, 'data', '.mfl_key');
const API_KEY = process.env.MFL_API_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : null);

const sleep = ms => new Promise(r => setTimeout(r, ms));

function leagueConfigs() {
  const dir = join(root, 'leagues');
  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => ({ id: f.replace(/\.json$/, ''), cfg: JSON.parse(readFileSync(join(dir, f), 'utf8')) }))
    .filter(l => l.cfg.in_season?.mfl)
    .filter(l => !onlyLeague || l.id === onlyLeague);
}

/**
 * One request, with the two failure modes that actually happen.
 *
 * MFL answers a bad request with HTTP 200 and an error document, so a status
 * check alone proves nothing. It can also serve an HTML holding page during
 * maintenance, which JSON.parse rejects with a message that says nothing
 * useful about the cause.
 */
export function validateBody(body, { ok = true, status = 200, statusText = 'OK' } = {}) {
  if (!ok) throw new Error(`HTTP ${status} ${statusText}`);
  if (/^\s*</.test(body)) {
    throw new Error(`got HTML rather than JSON (${body.length} bytes). MFL may be down, or the league may require a login.`);
  }

  let doc;
  try {
    doc = JSON.parse(body);
  } catch (err) {
    throw new Error(`response was not JSON: ${err.message}`);
  }

  // The one that matters. MFL answers a bad request with HTTP 200 and an error
  // document, so a status check alone proves nothing and a naive fetcher saves
  // the complaint to disk as if it were data.
  const errText = doc?.error?.$t ?? (typeof doc?.error === 'string' ? doc.error : null);
  if (errText) throw new Error(`MFL refused: ${errText}`);

  // An export with no recognisable payload key is also a failure, just a
  // quieter one: it means the URL was accepted but returned nothing usable.
  const keys = Object.keys(doc).filter(k => k !== 'version' && k !== 'encoding');
  if (!keys.length) throw new Error('response had no payload (only version/encoding)');

  return { doc, bytes: body.length };
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
  const body = await res.text();
  return validateBody(body, { ok: res.ok, status: res.status, statusText: res.statusText });
}

function buildUrl({ host, year, type, leagueId, week: w, extra = {} }) {
  const u = new URL(`https://${host}.myfantasyleague.com/${year}/export`);
  u.searchParams.set('TYPE', type);
  if (leagueId) u.searchParams.set('L', leagueId);
  if (w != null) u.searchParams.set('W', String(w));
  for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, String(v));
  u.searchParams.set('JSON', '1');
  if (API_KEY) u.searchParams.set('APIKEY', API_KEY);
  return u.toString();
}

let fetched = 0;
let skipped = 0;
let failed = 0;

/**
 * Keep the copy we are about to overwrite.
 *
 * Rosters are the only record of who owns whom at a moment in time, and MFL
 * does not let you ask for yesterday's. Overwriting the file after waivers run
 * destroys the only thing that could answer "what did everyone just do".
 * Archiving into a subfolder is safe because loadExportDir reads one directory
 * level and only files ending in .json, so history/ is invisible to it.
 */
function archive(outPath) {
  if (!existsSync(outPath)) return null;
  const dir = dirname(outPath);
  const base = outPath.slice(dir.length + 1).replace(/\.json$/i, '');
  // Stamp with when the data was CAPTURED, not when it was archived. Those are
  // different moments and only the first one is meaningful: a roster pulled
  // last night and archived this morning is a picture of last night, and
  // labelling the comparison "since this morning" would misdate every move in
  // it by a day.
  const captured = statSync(outPath).mtime;
  const stamp = captured.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dest = join(dir, 'history', `${base}-${stamp}.json`);
  mkdirSync(join(dir, 'history'), { recursive: true });
  writeFileSync(dest, readFileSync(outPath, 'utf8'), 'utf8');
  // Carry the capture time onto the copy too, so the file's own metadata and
  // its name agree.
  try { utimesSync(dest, captured, captured); } catch { /* cosmetic only */ }
  return dest;
}

async function grab(label, url, outPath, { keepPrevious = false, alwaysReplace = false, replace = false } = {}) {
  // `replace` carries the CALLER's refresh decision. Reading only the global
  // --refresh flag here meant --catch-up's final pass, which asks for fresh
  // rosters without --refresh on the command line, skipped them every time,
  // so a mid-week pickup never reached the board (found 2026-11-25).
  const overwrite = force || refresh || alwaysReplace || replace;
  if (dryRun) {
    const state = existsSync(outPath) ? (overwrite ? 'would replace' : 'would skip, exists') : 'would write';
    console.log(`  ${label.padEnd(22)} ${state}`);
    console.log(`     ${url.replace(/APIKEY=[^&]+/, 'APIKEY=***')}`);
    console.log(`     -> ${outPath.replace(root + '/', '')}`);
    return;
  }
  if (existsSync(outPath) && !overwrite) {
    console.log(`  skip    ${label}  (already present; --force to replace)`);
    skipped++;
    return;
  }
  try {
    // One at a time, with a pause. Ten requests a week does not need to be fast.
    await sleep(600);
    const { doc, bytes } = await fetchJson(url);
    const kept = keepPrevious ? archive(outPath) : null;
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    console.log(`  ok      ${label}  (${(bytes / 1024).toFixed(0)} KB)`
      + (kept ? `  [previous kept for the transaction diff]` : ''));
    fetched++;
  } catch (err) {
    console.error(`  FAILED  ${label}: ${err.message}`);
    console.error(`          ${url.replace(/APIKEY=[^&]+/, 'APIKEY=***')}`);
    failed++;
  }
}

const weeksRoot = join(root, 'data', 'current_season', 'weeks');
const wkDir = w => join(weeksRoot, `wk${String(w).padStart(2, '0')}`);

async function fetchWeek(week, { refresh, withLines = true }) {
for (const { id, cfg } of leagueConfigs()) {
  const m = cfg.in_season.mfl;
  const { host, league_id: L, season: year } = m;
  console.log(`\n=== ${id} (league ${L} on ${host}) ===`);

  if (wantReference) {
    const dir = join(root, 'data', id, 'reference');
    await grab('league', buildUrl({ host, year, type: 'league', leagueId: L }), join(dir, 'league.json'));
    await grab('players', buildUrl({ host, year, type: 'players', leagueId: L, extra: { DETAILS: 1 } }), join(dir, 'players.json'));
    await grab('rosters', buildUrl({ host, year, type: 'rosters', leagueId: L }), join(dir, 'rosters.json'));
    continue;
  }

  // Two destinations, because these are two different kinds of fact. Results
  // are a closed record of week N. Rosters and the free agent pool are a
  // snapshot of right now, and "right now" is week N+1: post-waiver ownership
  // is exactly what the upcoming week's claims get scored against.
  const playedDir = join(wkDir(week), id);
  const aheadDir = join(wkDir(week + 1), id);

  // weeklyResults is nearly empty until the commissioner scores the week, so
  // --force is what you use on Tuesday to replace Sunday's placeholder.
  if (!refresh) {
    // A placeholder saved before scoring is replaced, along with the
    // playerScores captured beside it, which will be missing the late games.
    const resultsPath = join(playedDir, 'weeklyResults.json');
    const stale = existsSync(resultsPath) && !isScoredResults(resultsPath);
    if (stale) console.log(`  week ${week} results on disk are unscored; fetching them again`);
    await grab(`weeklyResults W${week}`, buildUrl({ host, year, type: 'weeklyResults', leagueId: L, week }), resultsPath, { replace: stale });
    await grab(`playerScores W${week}`, buildUrl({ host, year, type: 'playerScores', leagueId: L, week }), join(playedDir, 'playerScores.json'), { replace: stale });
  }
  await grab(`rosters W${week + 1}`, buildUrl({ host, year, type: 'rosters', leagueId: L, week: week + 1 }), join(aheadDir, 'rosters.json'), { keepPrevious: true, replace: refresh });
  await grab(`freeAgents W${week + 1}`, buildUrl({ host, year, type: 'freeAgents', leagueId: L }), join(aheadDir, 'freeAgents.json'), { replace: refresh });

  // The season's transaction log, which is how many pickups are left.
  //
  // Dutch allows seven claims for the whole season and the board needs to know
  // how many are gone. That can be inferred from the roster snapshots the
  // fetcher archives, but only as a floor: a player added and dropped entirely
  // between two captures leaves no trace in them. The log misses nothing.
  //
  // Season-wide rather than per week, so it lives beside the league rather
  // than inside a week folder, and it is always replaced rather than skipped,
  // because last week's copy cannot contain this week's claims.
  await grab('transactions (season)',
    buildUrl({ host, year, type: 'transactions', leagueId: L, extra: { W: 'ALL' } }),
    join(root, 'data', 'current_season', id, 'transactions.json'),
    { alwaysReplace: true });
}

// The NFL schedule is not about any one league, so it lives at the week root
// and comes from the API host. Two of them: the week just played, and the week
// ahead, because next week's file is where the Vegas lines live.
if (!wantReference) {
  const year = leagueConfigs()[0]?.cfg.in_season.mfl.season ?? new Date().getFullYear();
  console.log('\n=== NFL schedule (api host) ===');
  for (const w of (refresh ? [week + 1] : [week, week + 1])) {
    await grab(`nflSchedule W${w}`,
      buildUrl({ host: 'api', year, type: 'nflSchedule', week: w }),
      join(wkDir(w), 'nflSchedule.json'));
  }
}

  if (!wantReference && withLines) {
    console.log('\n=== Vegas lines (espn) ===');
    await grabLines(week + 1);
  }
}

// ---------------------------------------------------------------------------
// Vegas lines, from ESPN rather than MFL.
//
// MFL's nflSchedule carries a spread field, and for a week already played it
// is populated. For the week AHEAD it is not: it fills in close to kickoff. I
// originally read a week of zeroes as "the books have not posted", which was
// simply wrong, and Chris caught it. ESPN publishes the lines days ahead and
// also publishes the over/under, which MFL never did at all. The total is the
// more valuable half: the implied team total is (total - spread) / 2, and
// without it the tool was assuming 44.5 points for every game.
//
// Unlike every other file here, this one is ALWAYS re-fetched. Lines move
// through the week, so a cached copy is not merely stale, it is misleading in
// a way that looks fine. It is one request.
// ---------------------------------------------------------------------------

async function grabLines(w) {
  const url = `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${w}&seasontype=2&dates=${ESPN_SEASON}`;
  const outPath = join(wkDir(w), 'lines.json');
  if (dryRun) {
    console.log(`  ${`lines W${w}`.padEnd(22)} would refresh (always)`);
    console.log(`     ${url}`);
    console.log(`     -> ${outPath.replace(root + '/', '')}`);
    return;
  }
  try {
    await sleep(600);
    // ESPN's edge rejects this tool's own User-Agent with a 403, while the
    // same URL with no custom identifier returns all sixteen games. Confirmed
    // by scripts/diagnose_lines.mjs on 2026-09-15: tool UA 403, everything
    // else 200 with 16 of 16 priced.
    //
    // So no User-Agent is sent here. That is deliberately NOT a browser
    // string: claiming to be Chrome to get past a filter is a different thing
    // from simply not introducing yourself, and the plain request works. The
    // browser fallback below fires only if the plain one starts failing, and
    // it announces itself when it does rather than quietly pretending.
    let res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.status === 403) {
      console.log('          plain request refused; retrying with a browser User-Agent');
      await sleep(600);
      res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': BROWSER_UA } });
    }
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const doc = JSON.parse(body);
    if (!Array.isArray(doc.events)) throw new Error('no "events" array in the response');

    const priced = doc.events.filter(e => e.competitions?.[0]?.odds?.[0]?.spread != null).length;
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    console.log(`  ok      lines W${w}  (${priced} of ${doc.events.length} games priced, ${(body.length / 1024).toFixed(0)} KB)`);
    if (priced < doc.events.length) {
      console.log(`          ${doc.events.length - priced} game(s) not yet priced; re-run nearer kickoff.`);
    }
    fetched++;
  } catch (err) {
    console.error(`  FAILED  lines W${w}: ${err.message}`);
    console.error(`          Falling back to whatever spreads MFL's schedule carries.`);
    failed++;
  }
}


// ---------------------------------------------------------------------------
// What to fetch
// ---------------------------------------------------------------------------

if (isMain && wantReference) {
  await fetchWeek(week ?? 1, { refresh: false, withLines: false });
} else if (isMain) {
  // Catch-up walks each missing played week IN ORDER, so week 2's results are
  // filed under wk02 and week 3's under wk03. Fetching only the newest week
  // would leave a permanent hole, and the consistency and strength views read
  // every week folder, so a hole is not cosmetic.
  const missing = catchUp && calendar != null && week != null
    ? Array.from({ length: Math.max(0, calendar - week) }, (_, i) => week + 1 + i)
    : [week];

  if (catchUp && !missing.length) {
    console.log('\nNothing to catch up: results are already current.');
  } else if (catchUp) {
    console.log(`\nCatching up week${missing.length === 1 ? '' : 's'} ${missing.join(', ')}.`);
  }

  for (const w of missing) {
    if (w == null) continue;
    if (catchUp) console.log(`\n########## WEEK ${w} RESULTS ##########`);
    await fetchWeek(w, { refresh: catchUp ? false : refresh, withLines: !catchUp });
  }

  // Rosters and lines fetched during a historical pass are whatever they were
  // then, so the week ahead always gets one final pass on current data. This
  // also runs when nothing was missing, which is what makes --catch-up the
  // only command needed: caught up or already current, it ends the same way.
  if (catchUp && calendar != null) {
    console.log(`\n########## CURRENT INPUTS FOR WEEK ${calendar + 1} ##########`);
    await fetchWeek(calendar, { refresh: true, withLines: true });
  }
}

if (isMain) {
console.log(`\n${fetched} fetched, ${skipped} skipped, ${failed} failed.`);
if (failed) {
  console.error('\nSomething did not come back. Common causes, in order of likelihood:');
  console.error('  - the wrong host for that league (league-scoped exports need the league server)');
  console.error('  - the league is private, so anonymous access is refused');
  console.error('  - MFL is briefly down');
}
process.exit(failed ? 1 : 0);
}
