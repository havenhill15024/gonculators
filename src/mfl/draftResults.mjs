// MFL live draft: parse the draft-results feed and map MFL players onto the
// tool's player pool.
//
// Source of the feed (MFL FAQ 935, "Can I write a live draft client...")::
//
//   http://<host>.myfantasyleague.com/fflnetdynamic<year>/league_<L>_draft_results.xml
//
// MFL's own guidance, worth restating because it drives the design:
//   - Poll it about every 5 seconds. These static files do NOT count against
//     the API rate limits, whereas export?TYPE=draftResults does and "will
//     likely not be able to keep up".
//   - <host> must be the league's real server (www45 for Haven Hill). Unlike
//     the regular API there is no redirect.
//   - A companion league_<L>_draft_status.xml carries rejection reasons and
//     may 404 before the draft starts.
//
// PARSER CAUTION. As of writing, no real capture of this file exists: the
// dynamic files only exist while a draft is running, and a request for a past
// season returns 404. The parser is therefore written to be tolerant about
// element and attribute naming rather than assuming one exact shape, and the
// bridge has a capture mode (scripts/mfl_bridge.mjs --capture) so a real file
// from an MFL mock draft can be saved and used to pin these tests. Until that
// happens, treat the field mapping as informed by the documented export format
// rather than verified.

// ---------------------------------------------------------------------------
// Minimal XML scanning
//
// The feed is a small, flat, machine-generated document, so a tag scanner is
// adequate and avoids pulling a DOM parser into a zero-dependency project.
// It is not a general XML parser and is not used on untrusted input.
// ---------------------------------------------------------------------------

const ATTR_RE = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&'); // last, so &amp;lt; survives correctly
}

/** Parse the attributes of a single tag body into a plain object. */
export function parseAttrs(tagBody) {
  const out = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(tagBody)) !== null) {
    out[m[1].toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? '');
  }
  return out;
}

/**
 * Every element in the document whose tag name matches `name`
 * (case-insensitive), as attribute objects. Handles self-closing and paired
 * tags; we only ever need attributes, never text content.
 */
export function findElements(xml, name) {
  const re = new RegExp(`<${name}\\b([^>]*?)/?>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(String(xml ?? ''))) !== null) out.push(parseAttrs(m[1]));
  return out;
}

const num = v => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ---------------------------------------------------------------------------
// Feed parsing
// ---------------------------------------------------------------------------

/**
 * Parse the live draft-results feed.
 *
 * MFL zero-pads round and pick ("01"), and franchise ids are 4-digit strings
 * ("0001"). Both are preserved as given AND normalized to integers, because
 * the franchise string is the join key back to MFL while the integers are what
 * the draft math needs.
 *
 * @param {string} xml
 * @param {{teams?: number}} opts teams is used to compute overall pick numbers
 * @returns {{
 *   picks: Array<{round, pick, overall, franchiseId, mflPlayerId, timestamp}>,
 *   status: string|null,        // draft status as reported by the feed
 *   currentRound: number|null,
 *   currentPick: number|null,
 *   unit: string|null,
 *   raw: {unitAttrs: object|null, pickCount: number},
 * }}
 */
export function parseDraftResultsXml(xml, opts = {}) {
  const teams = opts.teams ?? null;

  // The wrapper element is <draftUnit> in the export format. Accept the
  // document element's attributes too, since the dynamic file may hoist
  // status onto the root.
  const units = findElements(xml, 'draftUnit');
  const roots = findElements(xml, 'draftResults');
  const unitAttrs = units[0] ?? roots[0] ?? null;

  const rawPicks = findElements(xml, 'draftPick');

  const picks = rawPicks
    .map(a => {
      const round = num(a.round);
      const pick = num(a.pick);
      // MFL uses "player" in the export format. Accept a couple of plausible
      // aliases so a naming difference in the dynamic file doesn't silently
      // produce picks with no player.
      const mflPlayerId = a.player ?? a.player_id ?? a.playerid ?? null;
      return {
        round,
        pick,
        overall: (teams && round && pick) ? (round - 1) * teams + pick : null,
        franchiseId: a.franchise ?? a.franchise_id ?? null,
        mflPlayerId: mflPlayerId === '' ? null : mflPlayerId,
        timestamp: num(a.timestamp),
        status: a.status ?? null,
      };
    })
    // A draft in progress publishes placeholder rows for picks not yet made.
    // Those carry no player and must not be treated as selections.
    .filter(p => p.mflPlayerId != null && p.mflPlayerId !== '' && p.mflPlayerId !== '0000')
    .sort((a, b) => {
      if (a.round !== b.round) return (a.round ?? 0) - (b.round ?? 0);
      return (a.pick ?? 0) - (b.pick ?? 0);
    });

  return {
    picks,
    status: unitAttrs?.status ?? unitAttrs?.draftstatus ?? null,
    currentRound: num(unitAttrs?.currentround ?? unitAttrs?.round),
    currentPick: num(unitAttrs?.currentpick ?? unitAttrs?.pick),
    unit: unitAttrs?.unit ?? null,
    raw: { unitAttrs, pickCount: rawPicks.length },
  };
}

/**
 * Parse the companion draft_status.xml. Shape is undocumented beyond "various
 * status messages - for example, if a draft pick did not go through, why it
 * was not allowed", so this returns any message-ish text it can find rather
 * than pretending to know the schema.
 */
export function parseDraftStatusXml(xml) {
  if (!xml) return { messages: [] };
  const messages = [];
  for (const tag of ['message', 'error', 'status']) {
    for (const a of findElements(xml, tag)) {
      const text = a.message ?? a.text ?? a.description ?? a.reason ?? null;
      if (text) messages.push({ tag, text, attrs: a });
    }
  }
  // Fall back to element text content when the message isn't an attribute.
  if (messages.length === 0) {
    const re = /<(message|error|status)\b[^>]*>([^<]+)<\/\1>/gi;
    let m;
    while ((m = re.exec(String(xml))) !== null) {
      messages.push({ tag: m[1].toLowerCase(), text: decodeEntities(m[2]).trim(), attrs: {} });
    }
  }
  return { messages };
}

// ---------------------------------------------------------------------------
// Player database
// ---------------------------------------------------------------------------

// MFL position codes differ from the config's. Noted during the 2026-07-07 MFL
// reconciliation: MFL uses PK for kicker and Def for defense.
export const MFL_POSITION_TO_CONFIG = {
  QB: 'QB', RB: 'RB', WR: 'WR', TE: 'TE',
  PK: 'K', K: 'K',
  DEF: 'DEF', DF: 'DEF', 'DEF/ST': 'DEF',
};

export function mflPositionToConfig(pos) {
  if (!pos) return null;
  const key = String(pos).trim().toUpperCase();
  return MFL_POSITION_TO_CONFIG[key] ?? key;
}

/**
 * Parse export?TYPE=players&DETAILS=1 (JSON form). DETAILS=1 is what makes
 * this worth doing: MFL documents it as returning "player IDs from other
 * sources", so if a Footballguys id is present the mapping is exact and no
 * name matching is needed at all.
 *
 * @param {object|string} json parsed object or JSON text
 * @returns {Array<{mflId, name, position, team, altIds: object}>}
 */
export function parsePlayersJson(json) {
  const doc = typeof json === 'string' ? JSON.parse(json) : json;
  const list = doc?.players?.player ?? doc?.player ?? [];
  const arr = Array.isArray(list) ? list : [list];
  return arr.filter(Boolean).map(p => {
    // Anything that looks like a foreign id is kept, lowercased, so a source
    // we don't anticipate today is still available later.
    const altIds = {};
    for (const [k, v] of Object.entries(p)) {
      const key = k.toLowerCase();
      if (key === 'id' || key === 'name' || key === 'position' || key === 'team') continue;
      if (/_id$|^fg|footballguys|sportradar|rotowire|stats|espn|fleaflicker|sleeper|nfl/.test(key)) {
        altIds[key] = String(v);
      }
    }
    return {
      mflId: String(p.id ?? ''),
      // MFL stores names "Last, First"; normalize to "First Last" so it can be
      // matched against every other source in the project.
      name: mflNameToNatural(p.name ?? ''),
      rawName: String(p.name ?? ''),
      position: mflPositionToConfig(p.position),
      team: String(p.team ?? '').toUpperCase(),
      altIds,
    };
  });
}

/** "Chase, Ja'Marr" -> "Ja'Marr Chase". Team defenses have no comma. */
export function mflNameToNatural(name) {
  const s = String(name ?? '').trim();
  const i = s.indexOf(',');
  if (i < 0) return s;
  const last = s.slice(0, i).trim();
  const first = s.slice(i + 1).trim();
  return first ? `${first} ${last}` : last;
}

/**
 * Build both directions of the player id map between the tool's pool and MFL.
 *
 * Strategy, in order of trust:
 *   1. A shared foreign id (Footballguys) present in MFL's DETAILS=1 payload.
 *   2. buildAdpMatcher from league_adp.mjs, which already handles diacritics,
 *      first-name variants, and ambiguity guards, and is the same matcher the
 *      ADP join uses.
 *
 * Anything unmatched is reported, never guessed. On draft day an unmatched
 * player must fail loudly: a wrong id would draft the wrong human.
 *
 * @param {Array} pool scored players ({player: {id, name, position, team}})
 * @param {Array} mflPlayers output of parsePlayersJson
 * @param {{matcherFactory: Function, aliases?: Array}} deps
 *        matcherFactory is buildAdpMatcher, injected to keep this module free
 *        of a hard dependency on the ADP engine.
 * @returns {{
 *   toMfl: Map<string,string>,     // pool player id -> mfl id
 *   fromMfl: Map<string,string>,   // mfl id -> pool player id
 *   matched: Array, unmatched: Array, byMethod: object,
 * }}
 */
export function buildPlayerIdMap(pool, mflPlayers, deps = {}) {
  const { matcherFactory, aliases = [] } = deps;

  // Index MFL players by any foreign id they expose.
  const byForeignId = new Map();
  for (const m of mflPlayers) {
    for (const [k, v] of Object.entries(m.altIds ?? {})) {
      if (!v) continue;
      byForeignId.set(`${k}:${String(v).toLowerCase()}`, m);
    }
  }

  // The ADP matcher expects entries shaped like the FantasyPros rows.
  const asAdpEntries = new Map(
    mflPlayers.map(m => [normalizeForKey(m.name), {
      player_name: m.name, position: m.position, nfl_team: m.team, __mfl: m,
    }])
  );
  const match = matcherFactory ? matcherFactory(asAdpEntries, { aliases }) : null;

  const toMfl = new Map();
  const fromMfl = new Map();
  const matched = [];
  const unmatched = [];
  const byMethod = {};

  for (const s of pool) {
    const p = s.player ?? s;
    let hit = null;
    let method = null;

    // 1. Foreign id. The Footballguys CSV id (e.g. "WalkKe01") would appear in
    //    an MFL alt id field if MFL carries that source.
    for (const [k, v] of Object.entries(p.source_ids ?? {})) {
      const found = byForeignId.get(`${k}:${String(v).toLowerCase()}`);
      if (found) { hit = found; method = `foreign_id:${k}`; break; }
    }
    if (!hit && p.id) {
      for (const key of ['fgid', 'fg_id', 'footballguys_id']) {
        const found = byForeignId.get(`${key}:${String(p.id).toLowerCase()}`);
        if (found) { hit = found; method = `foreign_id:${key}`; break; }
      }
    }

    // 2. Name matching.
    if (!hit && match) {
      const r = match({ name: p.name, position: p.position, team: p.team });
      if (r) { hit = r.entry.__mfl; method = `name:${r.matchType}`; }
    }

    if (hit) {
      toMfl.set(p.id, hit.mflId);
      fromMfl.set(hit.mflId, p.id);
      matched.push({ poolId: p.id, mflId: hit.mflId, name: p.name, mflName: hit.name, method });
      byMethod[method] = (byMethod[method] ?? 0) + 1;
    } else {
      unmatched.push({ poolId: p.id, name: p.name, position: p.position, team: p.team });
    }
  }

  return { toMfl, fromMfl, matched, unmatched, byMethod };
}

// Local copy of the normalization used as the matcher's key, kept in sync with
// league_adp.normalizeName. Duplicated rather than imported so this module has
// no hard dependency on the ADP engine (matcherFactory is injected).
function normalizeForKey(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.'`,]/g, '')
    .replace(/\s+(jr|sr|ii|iii|iv|v)$/i, '')
    .trim();
}

/**
 * Turn parsed feed picks into the tool's terms: pool player ids and 0-indexed
 * team indices.
 *
 * @param {Array} feedPicks from parseDraftResultsXml
 * @param {Map} fromMfl mfl id -> pool player id
 * @param {Map|object} franchiseToTeamIndex "0001" -> 0
 * @returns {{picks: Array, problems: Array}}
 */
export function resolveFeedPicks(feedPicks, fromMfl, franchiseToTeamIndex) {
  const lookupTeam = f => (franchiseToTeamIndex instanceof Map
    ? franchiseToTeamIndex.get(f)
    : franchiseToTeamIndex?.[f]);

  const picks = [];
  const problems = [];
  for (const fp of feedPicks) {
    const playerId = fromMfl.get(String(fp.mflPlayerId));
    const teamIndex = lookupTeam(fp.franchiseId);
    if (playerId == null) {
      problems.push({ ...fp, problem: `No pool player for MFL id ${fp.mflPlayerId}` });
      continue;
    }
    if (teamIndex == null) {
      problems.push({ ...fp, problem: `No team index for franchise ${fp.franchiseId}` });
      continue;
    }
    picks.push({
      pickNumber: fp.overall,
      round: fp.round,
      pick: fp.pick,
      teamIndex,
      playerId,
      timestamp: fp.timestamp,
    });
  }
  return { picks, problems };
}

/**
 * Build the live_draft submission parameters for one pick.
 *
 * MFL requires ROUND and PICK and, per FAQ 935, added that in 2019 precisely
 * because client programs drifted out of sync. They cannot be used to change
 * any pick other than the current one, so the caller must read the current
 * round/pick from the feed immediately before submitting.
 *
 * Returns params only; the network call belongs to the bridge, which holds
 * the session cookie.
 */
export function buildLiveDraftParams({ leagueId, mflPlayerId, round, pick, franchiseId = null }) {
  if (!leagueId) throw new Error('buildLiveDraftParams: leagueId is required');
  if (!mflPlayerId) throw new Error('buildLiveDraftParams: mflPlayerId is required');
  if (!Number.isInteger(round) || round < 1) throw new Error(`buildLiveDraftParams: bad round ${round}`);
  if (!Number.isInteger(pick) || pick < 1) throw new Error(`buildLiveDraftParams: bad pick ${pick}`);

  const params = {
    L: String(leagueId),
    CMD: 'DRAFT',
    PLAYER_PICK: String(mflPlayerId),
    ROUND: String(round),
    PICK: String(pick),
    JSON: '1',
  };
  // Commissioner picking on behalf of a franchise. MFL treats this as
  // validation only; it does not reassign who owns the pick.
  if (franchiseId) params.FRANCHISE_PICK = String(franchiseId);
  return params;
}
