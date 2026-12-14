// Pull this week's player projections from Sleeper's free public API and save
// them in the same CSV layout the Footballguys download uses, so the rest of
// the pipeline (scoring under Haven Hill's rules, the lineup, the waiver
// board) runs unchanged.
//
//   node scripts/fetch_sleeper.mjs              the week ahead, worked out from disk
//   node scripts/fetch_sleeper.mjs --week 14    a specific week
//   node scripts/fetch_sleeper.mjs --dry-run    print the URL, touch nothing
//
// WHY SLEEPER. The original tool reads Footballguys, which is a paid
// subscription and a manual download. Sleeper's projections are free, need no
// key, and come as full stat lines (yards, touchdowns, completions, points
// allowed) rather than a single points number. That last part is what matters:
// Haven Hill's scoring is unusual, and the value of this tool is rescoring
// every stat line under the league's own rules rather than trusting anybody's
// generic fantasy points.
//
// WHY CONVERT TO THE FOOTBALLGUYS CSV rather than teach the builder a second
// format. projections.mjs and its tests are already pinned against that layout,
// and the builder finds the file by its header. One small adapter here keeps
// every downstream module untouched.
//
// POLITENESS. One request per run. Sleeper asks callers to stay well under
// 1000 calls a minute; a daily job is nowhere near that.

import { writeFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// The Footballguys header, in their order. Columns Sleeper has no equivalent
// for (IDP, first downs) are written as 0; nothing in Haven Hill scores them.
export const CSV_COLUMNS = [
  'id', 'name', 'pos', 'team', 'set-id', 'set-userid', 'set-name', 'ssn-gms', 'ssn-ssn',
  'pass-2pt', 'pass-att', 'pass-cmp', 'pass-1d', 'pass-int', 'pass-sck', 'pass-td', 'pass-yds',
  'rush-2pt', 'rush-car', 'rush-1d', 'rush-td', 'rush-yds',
  'rec-2pt', 'rec-1d', 'rec-rec', 'rec-tgt', 'rec-td', 'rec-yds',
  'fum-lost',
  'kck-xpa', 'kck-xpc', 'kck-xpm', 'kck-fga', 'kck-fgc', 'kck-fgm',
  'tmd-2pr', 'tmd-blk', 'tmd-fmf', 'tmd-fmr', 'tmd-int', 'tmd-pa', 'tmd-sck', 'tmd-saf', 'tmd-td', 'tmd-ya',
  'pr-td', 'pr-yds', 'kr-td', 'kr-yds',
];

export const SET_NAME = 'Sleeper Projections';
const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
const POS_CODE = { QB: 'qb', RB: 'rb', WR: 'wr', TE: 'te', K: 'pk', DEF: 'td' };

const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * One Sleeper projection record -> one CSV row object, or null when the record
 * carries no real projection (Sleeper pads the list with ADP-only entries for
 * players not expected to play, and those must not read as a projected zero).
 */
export function rowFromSleeper(rec) {
  const pos = rec?.player?.position ?? null;
  if (!POS_CODE[pos]) return null;
  const s = rec.stats ?? {};
  // A real projection has a points figure. ADP-only padding has only adp keys.
  if (!['pts_ppr', 'pts_std', 'pts_half_ppr'].some(k => k in s)) return null;

  const team = rec.team ?? rec.player?.team ?? 'FA';
  // Sleeper names a defence like a player ("Buffalo" + "Bills"). Defences are
  // matched by team code alone downstream, so the fallback is only cosmetic,
  // but it does show on the waiver board when Sleeper leaves the name out.
  const name = `${rec.player?.first_name ?? ''} ${rec.player?.last_name ?? ''}`.trim()
    || (pos === 'DEF' ? `${team} Defense` : `Sleeper ${rec.player_id}`);

  const fga = n(s.fga);
  const fgm = n(s.fgm);
  const row = Object.fromEntries(CSV_COLUMNS.map(c => [c, 0]));
  Object.assign(row, {
    id: `slp${rec.player_id}`,
    name,
    pos: POS_CODE[pos],
    team,
    'set-id': 'sleeper',
    'set-userid': 'sleeper',
    'set-name': SET_NAME,
    'ssn-gms': n(s.gp) || 1,
    'ssn-ssn': 0,

    'pass-2pt': n(s.pass_2pt),
    'pass-att': n(s.pass_att),
    'pass-cmp': n(s.pass_cmp),
    'pass-int': n(s.pass_int),
    'pass-sck': n(s.pass_sack),
    'pass-td': n(s.pass_td),
    'pass-yds': n(s.pass_yd),

    'rush-2pt': n(s.rush_2pt),
    'rush-car': n(s.rush_att),
    'rush-td': n(s.rush_td),
    'rush-yds': n(s.rush_yd),

    'rec-2pt': n(s.rec_2pt),
    'rec-rec': n(s.rec),
    'rec-tgt': n(s.rec_tgt),
    'rec-td': n(s.rec_td),
    'rec-yds': n(s.rec_yd),

    'fum-lost': n(s.fum_lost),

    // Footballguys' kicking columns are attempted / converted / missed.
    'kck-xpa': n(s.xpa),
    'kck-xpc': n(s.xpm),
    'kck-xpm': n(s.xpmiss) || Math.max(0, n(s.xpa) - n(s.xpm)),
    'kck-fga': fga,
    'kck-fgc': fgm,
    'kck-fgm': Math.max(0, fga - fgm),

    // Team defence. Sleeper splits defensive and special-teams touchdowns;
    // Haven Hill pays a defensive touchdown either way, so they are combined.
    'tmd-blk': n(s.blk_kick),
    'tmd-fmf': n(s.ff),
    'tmd-fmr': n(s.fum_rec),
    'tmd-int': n(s.int),
    'tmd-pa': n(s.pts_allow),
    'tmd-sck': n(s.sack),
    'tmd-saf': n(s.safe),
    'tmd-td': n(s.def_td) + n(s.st_td),
    'tmd-ya': n(s.yds_allow),

    'pr-td': n(s.pr_td),
    'pr-yds': n(s.pr_yd),
    'kr-td': n(s.kr_td),
    'kr-yds': n(s.kr_yd),
  });
  return row;
}

const csvCell = v => {
  const t = String(v ?? '');
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

export function toCsv(rows) {
  return [CSV_COLUMNS.join(','), ...rows.map(r => CSV_COLUMNS.map(c => csvCell(r[c])).join(','))].join('\n') + '\n';
}

/**
 * The injury report riding along in the same response. Sleeper attaches each
 * player's current designation (Questionable, Doubtful, Out, IR, ...) to the
 * player object, so this costs no extra request. Players with no designation
 * are left out; a missing entry means healthy, not unknown.
 *
 * Kept even for players with no projection: a man ruled out is exactly the
 * one Sleeper may stop projecting, and the page needs to say why he vanished.
 */
export function injuriesFromSleeper(records) {
  const out = [];
  for (const rec of Array.isArray(records) ? records : []) {
    const p = rec?.player ?? {};
    if (!p.injury_status || !POS_CODE[p.position]) continue;
    out.push({
      sleeperId: String(rec.player_id),
      name: `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim(),
      pos: POS_CODE[p.position],
      team: rec.team ?? p.team ?? null,
      status: String(p.injury_status),
      bodyPart: p.injury_body_part ?? null,
    });
  }
  return out;
}

/**
 * Turn the API response into CSV text, with a sanity check. A response that is
 * not a list, or that projects too few players to be a real week, is refused
 * so a bad day at Sleeper never replaces a good file already on disk.
 */
export function convert(records, { minPlayers = 150 } = {}) {
  if (!Array.isArray(records)) throw new Error('Sleeper did not return a list of projections.');
  const rows = records.map(rowFromSleeper).filter(Boolean);
  const byPos = Object.fromEntries(Object.values(POS_CODE).map(p => [p, 0]));
  for (const r of rows) byPos[r.pos]++;
  if (rows.length < minPlayers) {
    throw new Error(`Only ${rows.length} projected players came back; refusing to overwrite. (${JSON.stringify(byPos)})`);
  }
  return { csv: toCsv(rows), count: rows.length, byPos };
}

// ---------------------------------------------------------------------------
// The week ahead, worked out the same way the builder does: one past the
// highest week folder holding this league's scored results.
// ---------------------------------------------------------------------------

function weekAheadFromDisk(leagueId) {
  const weeksRoot = join(root, 'data', 'current_season', 'weeks');
  if (!existsSync(weeksRoot)) return 1;
  const scored = readdirSync(weeksRoot)
    .filter(d => /^wk\d+$/.test(d))
    .map(d => Number(d.slice(2)))
    .filter(w => existsSync(join(weeksRoot, `wk${String(w).padStart(2, '0')}`, leagueId, 'weeklyResults.json')))
    .sort((a, b) => b - a);
  return (scored[0] ?? 0) + 1;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const argv = process.argv;
  const wi = argv.indexOf('--week');
  const config = JSON.parse(readFileSync(join(root, 'leagues', 'haven_hill.json'), 'utf8'));
  const season = config.in_season?.mfl?.season ?? new Date().getFullYear();
  const week = wi >= 0 ? Number(argv[wi + 1]) : weekAheadFromDisk('haven_hill');
  const lastWeek = (config.in_season?.schedule?.regular_season_weeks ?? 14) + (config.in_season?.schedule?.playoff_weeks ?? 3);
  if (week > lastWeek) {
    console.log(`Week ${week} is past the end of the Haven Hill season (${lastWeek}). Nothing to fetch.`);
    process.exit(0);
  }

  // The week ahead plus the two after it (the fantasy playoffs in December),
  // for the multi-week pickup ranking. One request per week. The injury
  // report is only meaningful for the week ahead, so only that week saves one.
  // A failure on a later week is reported and skipped; the week ahead is the
  // one that must succeed.
  const horizon = Array.from({ length: 3 }, (_, i) => week + i).filter(w => w <= lastWeek);
  const qs = POSITIONS.map(p => `position%5B%5D=${p}`).join('&');
  const urlFor = w => `https://api.sleeper.app/projections/nfl/${season}/${w}?season_type=regular&${qs}`;
  if (argv.includes('--dry-run')) { horizon.forEach(w => console.log(urlFor(w))); process.exit(0); }

  for (const w of horizon) {
    const isAhead = w === week;
    try {
      const res = await fetch(urlFor(w), { headers: { 'User-Agent': `gonculators-ff/1.0${process.env.CONTACT_EMAIL ? ` (${process.env.CONTACT_EMAIL})` : ''}` } });
      if (!res.ok) throw new Error(`Sleeper answered HTTP ${res.status}`);
      const records = await res.json();
      const { csv, count, byPos } = convert(records);
      const wk = `wk${String(w).padStart(2, '0')}`;
      const dir = join(root, 'data', 'current_season', 'weeks', wk, 'projections');
      mkdirSync(dir, { recursive: true });
      // Written beside the target first and renamed, so a crash mid-write
      // never leaves a half file for the builder to read.
      const target = join(dir, `sleeper-${wk}.csv`);
      writeFileSync(`${target}.tmp`, csv, 'utf8');
      renameSync(`${target}.tmp`, target);
      console.log(`Week ${w}: ${count} projected players from Sleeper ${JSON.stringify(byPos)} -> ${target.slice(root.length + 1)}`);
      if (isAhead) {
        // Written on every run, even when empty, so a player who has come off
        // the report loses his label instead of keeping yesterday's.
        const injuries = injuriesFromSleeper(records);
        const injPath = join(dir, '..', 'injuries.json');
        writeFileSync(`${injPath}.tmp`, JSON.stringify({ source: 'sleeper', fetchedAt: new Date().toISOString(), week: w, players: injuries }, null, 1), 'utf8');
        renameSync(`${injPath}.tmp`, injPath);
        console.log(`Week ${w}: ${injuries.length} players on the injury report`);
      }
    } catch (err) {
      if (isAhead) { console.error(`Week ${w}: ${err.message}`); process.exit(1); }
      console.warn(`Week ${w}: skipped (${err.message})`);
    }
  }
}
