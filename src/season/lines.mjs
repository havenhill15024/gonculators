// Vegas lines, from ESPN's public scoreboard API.
//
// WHY THIS EXISTS, AND WHAT I GOT WRONG BEFORE
//
// The tool originally took its lines from MFL's nflSchedule export, which
// carries a `spread` field per team. On the Tuesday of week 2 every spread in
// that export read zero, and I concluded the sportsbooks had not posted yet
// and wrote that into the code and the interface. That was wrong. Chris said
// the lines were plainly available, and he was right.
//
// What the evidence actually showed, once I looked: the week 1 export had all
// 32 spreads populated, while the week 2 export pulled the same afternoon,
// with kickoff two days out, had none. MFL does not carry look-ahead lines. It
// populates them close to kickoff. That is a limitation of one feed, and I had
// turned it into a claim about the betting market.
//
// So the lines come from ESPN instead, which publishes them days ahead and,
// unlike MFL, also publishes the OVER/UNDER. That second field matters more
// than the first: the implied team total is (total - spread) / 2, and without
// a real total the tool was assuming 44.5 for every game. This replaces an
// assumption with a number.
//
// MFL remains the fallback. Late in the week it does populate, and a tool that
// cannot run when one external service is unreachable is worse than one that
// degrades.
//
// Endpoint (public, no key):
//   https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard
//     ?week=<n>&seasontype=2&dates=<year>
//
// Shape, confirmed against the live week 2 response:
//   events[].competitions[].competitors[]  -> team.abbreviation, homeAway
//   events[].competitions[].odds[0]        -> details, spread, overUnder
//
// `spread` is from the HOME team's perspective: negative means the home side
// is favoured. Verified on four games where `details` names the favourite
// independently (DET at BUF, details "BUF -3.5", spread -3.5; PHI at TEN,
// details "PHI -7", spread 7.0).

// ESPN's abbreviations match the ones used everywhere else in this tool, with
// one exception. Washington is WSH to ESPN and WAS to Footballguys, the bye
// chart and this codebase. Left unmapped that is a silent failure of exactly
// the kind the team-code work already caught once: the lookup misses, the
// team reads as having no line, and nobody notices.
export const ESPN_TEAM_OVERRIDES = {
  WSH: 'WAS',
};

// The 32 codes this tool considers canonical, taken from the bye chart.
export const CANONICAL_TEAMS = new Set([
  'ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET',
  'GB', 'HOU', 'IND', 'JAX', 'KC', 'LAC', 'LAR', 'LV', 'MIA', 'MIN', 'NE',
  'NO', 'NYG', 'NYJ', 'PHI', 'PIT', 'SEA', 'SF', 'TB', 'TEN', 'WAS',
]);

export function espnTeam(abbr) {
  const up = String(abbr ?? '').trim().toUpperCase();
  return ESPN_TEAM_OVERRIDES[up] ?? up;
}

/**
 * Turn an ESPN scoreboard response into a line per team.
 *
 * @returns {{week: number|null, lines: Map<string,{spread,total,isHome,opponent}>,
 *            gamesWithoutOdds: string[], unknownTeams: string[], provider: string|null}}
 */
export function parseEspnScoreboard(json) {
  const events = json?.events;
  if (!Array.isArray(events)) {
    throw new Error('parseEspnScoreboard: no "events" array; not an ESPN scoreboard response?');
  }

  const lines = new Map();
  const gamesWithoutOdds = [];
  const unknownTeams = new Set();
  const disagreements = [];
  let provider = null;

  for (const ev of events) {
    const comp = ev?.competitions?.[0];
    if (!comp) continue;

    const competitors = comp.competitors ?? [];
    const home = competitors.find(c => c.homeAway === 'home');
    const away = competitors.find(c => c.homeAway === 'away');
    if (!home || !away) continue;

    const homeTeam = espnTeam(home.team?.abbreviation);
    const awayTeam = espnTeam(away.team?.abbreviation);
    for (const t of [homeTeam, awayTeam]) if (!CANONICAL_TEAMS.has(t)) unknownTeams.add(t);

    // A game can legitimately have no odds yet, and an empty array is not an
    // error. It is reported so the caller can say which games are missing
    // rather than quietly pricing them at zero.
    const odds = comp.odds?.[0];
    if (!odds || odds.spread == null) {
      gamesWithoutOdds.push(`${awayTeam} at ${homeTeam}`);
      continue;
    }
    provider ??= odds.provider?.name ?? null;

    const homeSpread = Number(odds.spread);
    const total = odds.overUnder == null ? null : Number(odds.overUnder);
    if (!Number.isFinite(homeSpread)) { gamesWithoutOdds.push(`${awayTeam} at ${homeTeam}`); continue; }

    // Cross-check the number against the string that names the favourite. A
    // sign flip at the source would otherwise turn every away favourite into
    // an underdog with nothing looking broken.
    if (detailsAgree(odds.details, homeTeam, homeSpread) === false) {
      disagreements.push(`${awayTeam} at ${homeTeam}: details "${odds.details}" but spread ${homeSpread}`);
    }

    lines.set(homeTeam, { spread: homeSpread, total, isHome: true, opponent: awayTeam });
    lines.set(awayTeam, { spread: -homeSpread, total, isHome: false, opponent: homeTeam });
  }

  return {
    week: json?.week?.number ?? null,
    lines,
    gamesWithoutOdds,
    unknownTeams: [...unknownTeams],
    disagreements,
    provider,
  };
}

/**
 * Cross-check the numeric spread against the `details` string, which names the
 * favourite independently ("BUF -3.5").
 *
 * This is not paranoia for its own sake. If ESPN ever flipped the sign
 * convention, every favourite in the tool would silently become an underdog,
 * offensive-team values would invert, and nothing would look broken. The two
 * fields disagreeing is the only cheap way to notice.
 */
export function detailsAgree(details, homeTeam, homeSpread) {
  const s = String(details ?? '').trim();
  if (!s) return null;
  if (/^even$|^pk$/i.test(s)) return homeSpread === 0;
  const m = s.match(/^([A-Z]{2,4})\s+([+-]?\d+(?:\.\d+)?)$/i);
  if (!m) return null;
  const favourite = espnTeam(m[1]);
  const line = Number(m[2]);
  const expected = favourite === homeTeam ? line : -line;
  return Math.abs(expected - homeSpread) < 1e-9;
}

/**
 * The shape projectWeek wants: team -> { spread, total }.
 */
export function vegasFromLines(parsed) {
  if (!parsed?.lines?.size) return null;
  return new Map([...parsed.lines].map(([team, r]) => [team, { spread: r.spread, total: r.total }]));
}
