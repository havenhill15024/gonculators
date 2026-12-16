// Hand corrections to projections, for news the projection source has not
// caught up with yet.
//
// Added 2026-12-16 when Bucky Irving posted what read as a retirement
// announcement on Wednesday morning, hours before the Wednesday-evening
// waiver run. Sleeper still had him as Tampa's lead back and Sean Tucker at
// two carries, so the page could not see that Tucker was the pickup of the
// week. Waiver claims only process twice a week, so waiting for the source to
// catch up can mean missing the player entirely.
//
// The file is data/projection_overrides.json:
//
//   { "players": [
//       { "name": "Bucky Irving", "team": "TB", "weeks": [15, 16, 17],
//         "zero": true, "reason": "..." },
//       { "name": "Sean Tucker", "team": "TB", "weeks": [15, 16, 17],
//         "copyFrom": "Bucky Irving", "scale": 0.85, "reason": "..." } ] }
//
//   zero      every stat set to 0 for those weeks (he will not play)
//   copyFrom  take another player's projected stat line (as the source had
//             it before any override) and scale it; for a backup inheriting
//             a starter's role
//   scale     multiplier on the player's own line, or on the copied line
//
// An entry only applies to the weeks it lists, so it expires by itself.
// Overrides edit the stat line, never the points, so Haven Hill's scoring
// rules still do all the scoring.

import { existsSync, readFileSync } from 'node:fs';
import { parseProjectionCsv } from './projections.mjs';

const STAT_PREFIXES = ['pass-', 'rush-', 'rec-', 'fum-', 'kck-', 'tmd-', 'pr-', 'kr-'];
const isStat = col => STAT_PREFIXES.some(p => col.startsWith(p));
const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');

export function loadOverrides(path) {
  if (!existsSync(path)) return [];
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(doc?.players) ? doc.players : [];
}

/**
 * Apply overrides for one week to projection CSV text. Returns the new text
 * and a log of what changed (for the build output and the page).
 */
export function applyOverrides(csvText, week, overrides) {
  const active = overrides.filter(o => (o.weeks ?? []).map(Number).includes(Number(week)));
  if (!active.length) return { csvText, applied: [] };
  const rows = parseProjectionCsv(csvText);
  if (!rows.length) return { csvText, applied: [] };
  const header = Object.keys(rows[0]);
  const find = (name, team) => rows.filter(r => norm(r.name) === norm(name) && (!team || norm(r.team) === norm(team)));
  // Copies read the ORIGINAL line, so the order of entries does not matter.
  const original = new Map(rows.map(r => [r, { ...r }]));
  const applied = [];
  for (const o of active) {
    const targets = find(o.name, o.team);
    if (!targets.length) { applied.push({ name: o.name, week, ok: false, note: 'not found in projections' }); continue; }
    const scale = Number.isFinite(Number(o.scale)) ? Number(o.scale) : 1;
    for (const r of targets) {
      if (o.zero) {
        for (const c of header) if (isStat(c)) r[c] = '0';
      } else {
        const src = o.copyFrom ? find(o.copyFrom, o.team)[0] : r;
        if (!src) { applied.push({ name: o.name, week, ok: false, note: `copyFrom ${o.copyFrom} not found` }); continue; }
        const base = original.get(src) ?? src;
        for (const c of header) if (isStat(c)) r[c] = String((Number(base[c]) || 0) * scale);
      }
      applied.push({ name: o.name, week, ok: true, note: o.reason ?? '' });
    }
  }
  const cell = v => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const text = [header.join(','), ...rows.map(r => header.map(c => cell(r[c])).join(','))].join('\n') + '\n';
  return { csvText: text, applied };
}
