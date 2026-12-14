// Fetch the lineup the Gonculators have actually set in MFL for the coming
// week, so the page can compare it with the recommended one.
//
//   node scripts/fetch_lineup.mjs              the week ahead, worked out from disk
//   node scripts/fetch_lineup.mjs --week 15    a specific week
//
// WHERE IT COMES FROM. MFL's weeklyResults export lists, for a week in
// progress or about to start, each franchise's `starters` and `nonstarters`
// as comma-separated player ids. Confirmed 2026-12-14 against week 14. For a
// week whose matchups have not been set yet (week 15 on the same day), the
// export lists franchises with no lineup at all; that is saved as
// found:false, and the page simply says the lineup is not posted yet.
//
// WHY A SEPARATE FILE, OUTSIDE THE WEEK FOLDERS. The builder recognises MFL
// exports by their top-level key, so a raw weeklyResults document for an
// unplayed week dropped into wk15/ would be read as that week's results. Only
// the two id lists are kept, in data/current_season/live/.

import { writeFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const asArray = v => (Array.isArray(v) ? v : v == null ? [] : [v]);
const ids = s => String(s ?? '').split(',').map(x => x.trim()).filter(Boolean);

/** Pull one franchise's lineup out of a weeklyResults document. */
export function lineupFromResults(doc, franchiseId) {
  const wr = doc?.weeklyResults;
  if (!wr) throw new Error('No weeklyResults in the response.');
  // Regular weeks nest franchises inside matchups; an unscheduled week lists
  // them flat. Read both.
  const franchises = [
    ...asArray(wr.matchup).flatMap(m => asArray(m.franchise)),
    ...asArray(wr.franchise),
  ];
  const f = franchises.find(x => String(x?.id) === String(franchiseId));
  const starters = ids(f?.starters);
  const opponent = (() => {
    for (const m of asArray(wr.matchup)) {
      const fs = asArray(m.franchise);
      if (fs.some(x => String(x.id) === String(franchiseId))) return fs.find(x => String(x.id) !== String(franchiseId))?.id ?? null;
    }
    return null;
  })();
  return {
    week: Number(wr.week) || null,
    found: starters.length > 0,
    starters,
    nonstarters: ids(f?.nonstarters),
    opponentId: opponent,
  };
}

function weekAheadFromDisk(leagueId) {
  const weeksRoot = join(root, 'data', 'current_season', 'weeks');
  if (!existsSync(weeksRoot)) return 1;
  const scored = readdirSync(weeksRoot)
    .filter(d => /^wk\d+$/.test(d)).map(d => Number(d.slice(2)))
    .filter(w => {
      const p = join(weeksRoot, `wk${String(w).padStart(2, '0')}`, leagueId, 'weeklyResults.json');
      if (!existsSync(p)) return false;
      try {
        const doc = JSON.parse(readFileSync(p, 'utf8'));
        return asArray(doc?.weeklyResults?.matchup).some(m => asArray(m.franchise).some(f => f?.score != null && String(f.score).trim() !== ''));
      } catch { return false; }
    })
    .sort((a, b) => b - a);
  return (scored[0] ?? 0) + 1;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const config = JSON.parse(readFileSync(join(root, 'leagues', 'haven_hill.json'), 'utf8'));
  const mfl = config.in_season?.mfl ?? {};
  const wi = process.argv.indexOf('--week');
  const week = wi >= 0 ? Number(process.argv[wi + 1]) : weekAheadFromDisk('haven_hill');
  const url = `https://${mfl.host}.myfantasyleague.com/${mfl.season}/export?TYPE=weeklyResults&L=${mfl.league_id}&W=${week}&JSON=1`;
  const res = await fetch(url, { headers: { 'User-Agent': `gonculators-ff/1.0${process.env.CONTACT_EMAIL ? ` (${process.env.CONTACT_EMAIL})` : ''}` } });
  if (!res.ok) { console.error(`MFL answered HTTP ${res.status}`); process.exit(1); }
  const doc = await res.json();
  // MFL reports errors as HTTP 200 with an error envelope.
  if (doc?.error) { console.error(`MFL error: ${JSON.stringify(doc.error)}`); process.exit(1); }
  const lineup = { fetchedAt: new Date().toISOString(), requestedWeek: week, ...lineupFromResults(doc, mfl.franchise_id) };
  const dir = join(root, 'data', 'current_season', 'live');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `lineup-wk${String(week).padStart(2, '0')}.json`);
  writeFileSync(`${target}.tmp`, JSON.stringify(lineup, null, 1), 'utf8');
  renameSync(`${target}.tmp`, target);
  console.log(lineup.found
    ? `Week ${week}: lineup found, ${lineup.starters.length} starters`
    : `Week ${week}: MFL has no lineup posted for franchise ${mfl.franchise_id} yet`);
}
