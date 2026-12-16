// Phone alerts, through Pushover (https://pushover.net) and, if configured,
// ntfy (https://ntfy.sh).
//
// Pushover is the main channel. ntfy came first, but its iPhone app often
// shows messages only when opened, with no notification (a known issue in
// ntfy's own docs; confirmed on Chris's phone 2026-12-16), which defeats the
// point of a game-day alert. Pushover is a $4.99 one-time purchase per
// platform and delivers reliably. ntfy stays as an optional second channel.
//
//   PUSHOVER_TOKEN=... PUSHOVER_USER=... node scripts/send_alerts.mjs
//   NTFY_TOPIC=... node scripts/send_alerts.mjs       either or both
//   node scripts/send_alerts.mjs --dry-run            print what would be sent
//
// PUSHOVER_USER can be a delivery group key, so one send reaches Will, his
// grandfather and Chris.
//
// Two alerts, each sent once per distinct situation, never repeated on every
// run (the job runs several times a day):
//
//   1. "Fix your lineup": the lineup set in MFL differs from the recommended
//      one in a way the page would flag (a starter on bye or ruled out, or a
//      clearly better player on the bench). Sent again only if the set of
//      fixes changes, for example when a new player is ruled out on Sunday.
//   2. "Pickup worth $5": the default spending setting (2) lists a pickup AND
//      a waiver run is still ahead this week. Haven Hill processes claims only
//      Wednesday evening (24 hours before the first kickoff) and Saturday at
//      1:00 pm; nothing can be added in between, so after Saturday's run a
//      pickup alert would be advice that cannot be acted on.
//      Each phone can set its own dial, but the alert has to pick one, so it
//      uses the league file's default. Sent again only if the names change.
//
// What has been sent is remembered in data/current_season/live/alert_state.json,
// which the workflow commits with the rest of the data.
//
// The Pushover token and key, and the ntfy topic name, live in repository
// secrets and never in a file.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/** Work out which alerts are due. Pure, so it can be tested without a network. */
export function alertsDue(season, state = {}, { defaultLevel = 2, pageUrl = '' } = {}) {
  const tw = season?.thisWeek ?? {};
  const out = [];
  const next = { ...state };

  // 1. Lineup.
  const C = tw.lineupCheck;
  if (C?.available && !C.ok && C.changes?.length) {
    const key = `${tw.week}:` + C.changes
      .map(c => `${c.bench?.name ?? '-'}>${c.start?.name ?? '-'}`).sort().join('|');
    if (key !== state.lineupKey) {
      const lines = C.changes.map(c => c.bench && c.start
        ? `Bench ${c.bench.name}${c.bench.reason ? ` (${c.bench.reason})` : ''}, start ${c.start.name}`
        : c.bench ? `Bench ${c.bench.name}${c.bench.reason ? ` (${c.bench.reason})` : ''}`
        : `Start ${c.start.name}`);
      out.push({
        kind: 'lineup',
        title: `Fix your week ${tw.week} lineup`,
        body: `${lines.join('\n')}\n\nAbout ${C.gain.toFixed(1)} points at stake. Change it in MFL before kickoff.`,
        priority: 'high', tags: 'rotating_light', click: pageUrl,
      });
      next.lineupKey = key;
    }
  } else if (C?.available && C.ok) {
    // Cleared: a future problem should alert again even if it looks the same.
    next.lineupKey = null;
  }

  // 2. Pickups at the default setting.
  const lvl = tw.spend?.levels?.find(l => l.level === defaultLevel);
  const runNext = tw.waiverRuns?.next ?? null;
  // No schedule information at all: do not guess, allow the alert.
  const runsKnown = Boolean(tw.waiverRuns);
  const picks = (runsKnown && !runNext) ? [] : (lvl?.pickups ?? []);
  if (picks.length) {
    const key = `${tw.week}:` + picks.map(p => p.add.name).sort().join('|');
    if (key !== state.pickupKey) {
      const lines = picks.map(p => {
        const room = p.roomVia?.player ? ` (make room: ${p.roomVia.healthy ? 'park' : 'move'} ${p.roomVia.player.name} on IR)` : '';
        const what = p.how === 'bench'
          ? `bench upgrade, about +${p.gain.toFixed(1)} over ${p.replaces?.name ?? 'your weakest player'}`
          : `about +${p.gain.toFixed(1)} to your lineup${p.replaces ? ` (${p.replaces.name} sits)` : ''}`;
        return `Add ${p.add.name}, ${p.add.position} ${p.add.team}: ${what}${room}`;
      });
      out.push({
        kind: 'pickup',
        title: `Waiver pickup worth $5 (week ${tw.week})`,
        body: lines.join('\n') + (runNext ? `\n\nNext waiver run: ${runNext.day} ${new Date(runNext.at).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })}.` : ''),
        priority: 'default', tags: 'football', click: pageUrl,
      });
      next.pickupKey = key;
    }
  } else {
    next.pickupKey = null;
  }
  return { alerts: out, state: next };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const dry = process.argv.includes('--dry-run');
  const topic = process.env.NTFY_TOPIC;
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const pageUrl = repo ? `https://${repo.split('/')[0]}.github.io/${repo.split('/')[1]}/` : '';
  const config = JSON.parse(readFileSync(join(root, 'leagues', 'haven_hill.json'), 'utf8'));
  const season = JSON.parse(readFileSync(join(root, 'data', 'current_season', 'season.haven_hill.json'), 'utf8'));
  const stateDir = join(root, 'data', 'current_season', 'live');
  const statePath = join(stateDir, 'alert_state.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};

  const { alerts, state: next } = alertsDue(season, state, {
    defaultLevel: config.in_season?.waivers?.spend_level_default ?? 2, pageUrl,
  });
  if (!alerts.length) { console.log('No new alerts.'); }
  if (dry) { for (const a of alerts) console.log(`--- ${a.title}\n${a.body}`); process.exit(0); }
  const pushover = process.env.PUSHOVER_TOKEN && process.env.PUSHOVER_USER
    ? { token: process.env.PUSHOVER_TOKEN, user: process.env.PUSHOVER_USER } : null;
  if (alerts.length && !pushover && !topic) { console.log('No alert channel is configured (PUSHOVER_TOKEN/PUSHOVER_USER or NTFY_TOPIC); alerts not sent.'); process.exit(0); }

  for (const a of alerts) {
    let delivered = false;
    if (pushover) {
      // Pushover priority 1 sounds even during the phone's quiet hours;
      // used for lineup problems only.
      const form = new URLSearchParams({
        token: pushover.token, user: pushover.user,
        title: a.title.slice(0, 250), message: a.body.slice(0, 1024),
        priority: a.priority === 'high' ? '1' : '0',
        ...(a.click ? { url: a.click, url_title: 'Open the Gonculators page' } : {}),
      });
      const res = await fetch('https://api.pushover.net/1/messages.json', { method: 'POST', body: form });
      if (res.ok) { delivered = true; console.log(`Sent via Pushover: ${a.title}`); }
      else console.error(`Pushover answered HTTP ${res.status} for "${a.title}": ${(await res.text()).slice(0, 200)}`);
    }
    if (topic) {
      // ntfy reads the title and options from headers, which must be plain
      // ASCII; the body can be anything.
      const ascii = v => String(v).replace(/[^\x20-\x7E]/g, '');
      const res = await fetch(`https://ntfy.sh/${topic}`, {
        method: 'POST',
        body: a.body,
        headers: { Title: ascii(a.title), Priority: a.priority, Tags: a.tags, ...(a.click ? { Click: a.click } : {}) },
      });
      if (res.ok) { delivered = true; console.log(`Sent via ntfy: ${a.title}`); }
      else console.error(`ntfy answered HTTP ${res.status} for "${a.title}"`);
    }
    // If no channel took it, stop without saving, so the next run tries again.
    if (!delivered) process.exit(1);
  }
  // Remember what was sent only after it was sent.
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify({ ...next, updatedAt: new Date().toISOString() }, null, 1));
}
