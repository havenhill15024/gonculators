// Run: node scripts/send_alerts.test.mjs
import assert from 'node:assert/strict';
import { alertsDue } from './send_alerts.mjs';

const fix = { available: true, ok: false, gain: 14.1, changes: [
  { bench: { name: 'Jordan Love', reason: null }, start: { name: 'Jared Goff' }, gain: 14.1 },
] };
const pick = { level: 2, pickups: [{ add: { name: 'Devin Singletary', position: 'RB', team: 'NYG' }, gain: 4.8,
  replaces: { name: 'Kaelon Black' }, roomVia: { player: { name: 'Kaelon Black' }, healthy: true } }] };
const season = (lineupCheck, pickups = []) => ({ thisWeek: { week: 15, lineupCheck, spend: { levels: [{ level: 2, pickups }] } } });

// 1. A lineup problem and a pickup each alert once.
let r = alertsDue(season(fix, pick.pickups), {});
assert.deepEqual(r.alerts.map(a => a.kind), ['lineup', 'pickup']);
assert.match(r.alerts[0].body, /Bench Jordan Love, start Jared Goff/);
assert.match(r.alerts[1].body, /park Kaelon Black on IR/);

// 2. The next run with nothing changed sends nothing.
const r2 = alertsDue(season(fix, pick.pickups), r.state);
assert.equal(r2.alerts.length, 0);

// 3. A new problem on Sunday alerts again.
const worse = { ...fix, changes: [...fix.changes, { bench: { name: 'Drake London', reason: 'ruled out' }, start: { name: 'Malik Nabers' }, gain: 12 }] };
const r3 = alertsDue(season(worse, pick.pickups), r2.state);
assert.deepEqual(r3.alerts.map(a => a.kind), ['lineup']);

// 4. Once fixed, the memory clears so the same problem later alerts again.
const r4 = alertsDue(season({ available: true, ok: true, changes: [] }, pick.pickups), r3.state);
assert.equal(r4.alerts.length, 0);
assert.equal(r4.state.lineupKey, null);
assert.equal(alertsDue(season(fix, pick.pickups), r4.state).alerts.length, 1);

// 5. No lineup posted, no pickups: silence.
assert.equal(alertsDue(season({ available: false, reason: 'not posted' }), {}).alerts.length, 0);

console.log('send_alerts: 5 checks passed');

// 6. After the week's last waiver run, pickups do not alert; lineups still do.
{
  const closed = { thisWeek: { week: 15, lineupCheck: fix, waiverRuns: { runs: [], next: null }, spend: { levels: [{ level: 2, pickups: pick.pickups }] } } };
  assert.deepEqual(alertsDue(closed, {}).alerts.map(a => a.kind), ['lineup']);
  const open = { thisWeek: { ...closed.thisWeek, waiverRuns: { runs: [], next: { day: 'Saturday', at: '2026-12-19T18:00:00.000Z' } } } };
  const a = alertsDue(open, {}).alerts.find(x => x.kind === 'pickup');
  assert.match(a.body, /Next waiver run: Saturday 1:00 PM/);
  console.log('send_alerts: waiver-window checks passed');
}
