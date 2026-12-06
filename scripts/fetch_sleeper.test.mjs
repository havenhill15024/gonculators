// Run: node scripts/fetch_sleeper.test.mjs
import assert from 'node:assert/strict';
import { rowFromSleeper, convert, CSV_COLUMNS, SET_NAME } from './fetch_sleeper.mjs';
import { parseProjectionCsv, statsFromRow } from '../src/season/projections.mjs';

const qb = { player_id: '4984', team: 'BUF', player: { first_name: 'Josh', last_name: 'Allen', position: 'QB', team: 'BUF' },
  stats: { pts_ppr: 24.1, gp: 1, pass_att: 33, pass_cmp: 22, pass_yd: 245, pass_td: 1.9, pass_int: 0.6, pass_sack: 2.1, rush_att: 7, rush_yd: 38, rush_td: 0.6, fum_lost: 0.2 } };
const k = { player_id: '7839', team: 'KC', player: { first_name: 'Harrison', last_name: 'Butker', position: 'K' },
  stats: { pts_ppr: 8.4, fga: 2.1, fgm: 1.8, xpa: 2.9, xpm: 2.8 } };
const def = { player_id: 'DAL', team: 'DAL', player: { first_name: 'Dallas', last_name: 'Cowboys', position: 'DEF' },
  stats: { pts_ppr: 6, pts_allow: 22.5, yds_allow: 331, sack: 2.4, int: 0.8, fum_rec: 0.6, def_td: 0.1, st_td: 0.05, safe: 0.02 } };
const padding = { player_id: '1', player: { first_name: 'A', last_name: 'B', position: 'WR' }, stats: { adp_dd_ppr: 250 } };

// 1. Stat mapping lands in the columns statsFromRow reads.
const s = statsFromRow(Object.fromEntries(Object.entries(rowFromSleeper(qb)).map(([c, v]) => [c, String(v)])));
assert.equal(s.passing_yards, 245);
assert.equal(s.passing_completions, 22);
assert.equal(s.rushing_yards, 38);
assert.ok(Math.abs(s.passing_completion_pct - 66.667) < 0.01);

// 2. Kicking: made/attempted/missed in Footballguys' order.
const kr = rowFromSleeper(k);
assert.equal(kr.pos, 'pk');
assert.equal(kr['kck-fgc'], 1.8);
assert.ok(Math.abs(kr['kck-fgm'] - 0.3) < 1e-9);

// 3. Defence: team code kept, defensive and special-teams TDs combined.
const dr = rowFromSleeper(def);
assert.equal(dr.pos, 'td');
assert.equal(dr.team, 'DAL');
assert.equal(dr.name, 'Dallas Cowboys');
assert.ok(Math.abs(dr['tmd-td'] - 0.15) < 1e-9);
assert.equal(dr['tmd-ya'], 331);

// 4. ADP-only padding is dropped, not read as a projected zero.
assert.equal(rowFromSleeper(padding), null);

// 5. A thin response is refused rather than overwriting a good file.
assert.throws(() => convert([qb, k, def]), /refusing to overwrite/);

// 6. The CSV round-trips through the builder's own parser, header and all.
const many = Array.from({ length: 200 }, (_, i) => ({ ...qb, player_id: String(i) }));
const { csv, count } = convert([...many, padding]);
assert.equal(count, 200);
const rows = parseProjectionCsv(csv);
assert.equal(rows.length, 200);
assert.equal(rows[0]['set-name'], SET_NAME);
assert.deepEqual(Object.keys(rows[0]), CSV_COLUMNS);

console.log('fetch_sleeper: 6 checks passed');

// 7. Injury report: designated players only, no-projection players kept.
import { injuriesFromSleeper } from './fetch_sleeper.mjs';
const hurt = { ...qb, player: { ...qb.player, injury_status: 'Questionable', injury_body_part: 'Ankle' } };
const ruledOut = { ...padding, team: 'DAL', player: { ...padding.player, injury_status: 'Out', injury_body_part: 'Knee' } };
const inj = injuriesFromSleeper([qb, hurt, ruledOut, k]);
assert.equal(inj.length, 2);
assert.deepEqual(inj.map(i => i.status), ['Questionable', 'Out']);
assert.equal(inj[0].bodyPart, 'Ankle');
assert.equal(inj[1].pos, 'wr');
console.log('fetch_sleeper: injury checks passed');
