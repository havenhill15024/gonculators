// Ranked waiver board, one league at a time.
//
// Every claim is scored inside its own league, on its own merits. Chris holds
// several players in both leagues because he drafted them deliberately in
// both, so cross-league overlap is not a risk factor here and carries no
// bonus or penalty either way.
//
// WHAT A CLAIM IS WORTH
//
// Not the player's projection. The projection of a fourth-string running back
// is a number, but it is not worth anything if he would never start. What the
// board ranks on is the gain to Chris's best startable lineup: the difference
// between the best eleven he can field with the player and the best he can
// field without him. A name that projects well and would still sit scores
// zero, and drops off the board, which is the whole point.
//
// A SHAPE WORTH KNOWING ABOUT
//
// Dutch runs its free agent pool per division, not per league. All 64 owners
// draft from the same player universe, so the same player can be rostered in
// six divisions and sitting free in Chris's. That means his waiver competition
// is the seven other owners in the Dutch division, and the pool to read is
// DIVISION01 rather than the whole league. Reading the league-wide list would
// show players who are not actually available to him.

import { lineupGain, optimalLineup, expandSlots } from './lineup.mjs';

/**
 * Pull the available player ids out of a freeAgents export.
 *
 * MFL returns leagueUnit as an object for a single-unit league and an array of
 * them for a divisional one, which is the sort of difference that silently
 * yields an empty board rather than an error.
 */
export function parseFreeAgentsJson(json, { unit = null } = {}) {
  const doc = json?.freeAgents ?? json;
  const raw = doc?.leagueUnit;
  if (!raw) throw new Error('parseFreeAgentsJson: no "freeAgents" key; wrong export TYPE?');
  const units = Array.isArray(raw) ? raw : [raw];

  const wanted = unit
    ? units.filter(u => String(u.unit ?? '').toUpperCase() === String(unit).toUpperCase())
    : units;

  if (unit && !wanted.length) {
    throw new Error(`parseFreeAgentsJson: no unit "${unit}"; file has [${units.map(u => u.unit).join(', ')}]`);
  }

  const ids = new Set();
  const statuses = new Map();
  for (const u of wanted) {
    const list = u.player == null ? [] : (Array.isArray(u.player) ? u.player : [u.player]);
    for (const p of list) {
      const id = String(p.id ?? '');
      if (!id) continue;
      ids.add(id);
      if (p.status) statuses.set(id, String(p.status));
    }
  }
  return { ids, statuses, units: units.map(u => u.unit) };
}

/**
 * Which franchise's division to read, from the league export.
 */
export function divisionOf(leagueDoc, franchiseId) {
  const franchises = leagueDoc?.league?.franchises?.franchise ?? [];
  const list = Array.isArray(franchises) ? franchises : [franchises];
  const me = list.find(f => String(f.id) === String(franchiseId));
  const division = me?.division;
  return division == null || division === '' ? null : String(division).padStart(2, '0');
}

/**
 * The free agent unit this league actually has.
 *
 * Division membership does not decide this and it would be a trap to assume it
 * does: Haven Hill puts every franchise in a named division ("Gold") but keeps
 * one league-wide pool, while Dutch gives each of its eight divisions a
 * separate one. So the file is asked what units it contains, and the
 * division only breaks the tie when there is a choice to make.
 */
export function chooseFreeAgentUnit(units, division) {
  const have = units.map(u => String(u ?? '').toUpperCase());
  if (have.includes('LEAGUE')) return 'LEAGUE';
  if (division != null) {
    const want = `DIVISION${division}`;
    if (have.includes(want)) return want;
  }
  if (have.length === 1) return have[0];
  throw new Error(`chooseFreeAgentUnit: cannot pick among [${have.join(', ')}] for division ${division ?? 'none'}`);
}

/**
 * Convenience: resolve the unit straight from a league export and a freeAgents
 * export together.
 */
export function freeAgentUnitFor(leagueDoc, franchiseId, freeAgentsDoc) {
  const units = parseFreeAgentsJson(freeAgentsDoc).units;
  return chooseFreeAgentUnit(units, divisionOf(leagueDoc, franchiseId));
}

/**
 * Rank the available players by what they would add to the starting lineup.
 *
 * @param {object[]} projections  scored players from projectWeek
 * @param {Set<string>} freeAgentIds
 * @param {string[]} rosterIds    Chris's current roster
 * @param {object} config         the league config, for its starter slots
 */
export function waiverBoard({
  projections, freeAgentIds, roster, config, limit = 25, byeWeeks = null, week = null,
  articleIndex = null, articleScore = null, normalize = null,
}) {
  // How much projected gain counts as a real difference.
  //
  // The board used to require gain > 0 and nothing else, which quietly turned
  // a rounding difference into a verdict: Jacory Croskey-Merritt projected
  // $0.145 against MarShawn Lloyd's $0.149, and the answer came back "no
  // upgrade available" on four tenths of a cent. Week 1 running backs actually
  // ranged from $0.00 to $1.00, so a gap that size carries no information at
  // all.
  //
  // Anything inside this band is reported as too close to call rather than
  // decided, which is the honest description of two projections that differ by
  // less than their own noise.
  const band = config?.in_season?.projection?.waiver_close_band
    ?? (config?.scoring?.point_unit === 'usd' ? 0.05 : 2);
  const art = (id, name) => {
    if (!articleIndex || !normalize) return null;
    const e = articleIndex.get(normalize(name));
    if (!e) return null;
    // Carry the fields all three article formats can supply, not just the
    // ones the emailed list had. The league-synced export states conviction as
    // graded wording with no percentage, and dropping `magnitude` here left
    // the board unable to say why it had recommended anything.
    return {
      direction: e.direction, rank: e.rank, team: e.team,
      bid: e.bid, magnitude: e.magnitude ?? null,
      rosteredBy: e.rosteredBy ?? null, free: e.free ?? null,
      score: articleScore ? articleScore(e) : 0,
    };
  };
  const byId = new Map(projections.map(p => [String(p.playerId), p]));
  const onRoster = new Set(roster.map(p => String(p.playerId)));

  // A rostered player with no projection still occupies his slot, at zero.
  // Dropping him instead would leave the slot empty, and an empty slot makes
  // every free agent who can fill it look like a free upgrade. That is how a
  // board ends up recommending a waiver claim to replace a player who is
  // perfectly fine and merely unprojected.
  const lineupPool = roster.map(p => {
    const proj = byId.get(String(p.playerId));
    return {
      ...p,
      // Either source may carry the name: the roster export has it for
      // everyone, the projections only for players Footballguys covers.
      name: p.name ?? proj?.name ?? p.playerId,
      team: p.team ?? proj?.team ?? null,
      projected: proj?.projected ?? 0,
    };
  });

  const current = optimalLineup(lineupPool, config.roster.starters);

  /**
   * The weakest current starter a candidate at this position could displace,
   * and how far short of him the candidate falls.
   *
   * This is the comparison that makes a near miss legible. Lineup gain is zero
   * for everyone who would not start, so it cannot separate Jacory
   * Croskey-Merritt, four tenths of a cent behind the man in the lineup, from a
   * third-string back who is nowhere near. The margin against the man he would
   * have to beat can.
   */
  const weakestReplaceable = position => {
    const eligible = current.lineup.filter(l => (l.eligible ?? []).includes(position));
    if (!eligible.length) return null;
    return eligible.reduce((lo, l) => (l.projected < lo.projected ? l : lo));
  };

  const candidates = [];
  for (const id of freeAgentIds) {
    if (onRoster.has(id)) continue;
    const p = byId.get(String(id));
    if (!p) continue; // unprojected: no basis to rank him, so he is not ranked
    // A player on bye next week contributes nothing that week whatever his
    // projection says.
    if (byeWeeks && week != null && byeWeeks[p.team] === week) continue;

    const g = lineupGain(lineupPool, p, config.roster.starters);
    const a = art(p.playerId, p.name);
    // Keep anything that improves the lineup, anything inside the noise band,
    // and anything the article flags as rising even if this week's projection
    // does not like him. That last case is the one a pure projection cannot
    // see: a back who just inherited a backfield and a back about to lose one
    // project almost identically for the Sunday in front of them.
    const weakest = weakestReplaceable(p.position);
    // Distance from the man he would have to beat, which stays meaningful for
    // players who would not start. Falls back to the lineup gain where the
    // position has no startable slot at all.
    const margin = weakest ? Number((p.projected - weakest.projected).toFixed(3)) : g.gain;
    const worthShowing = g.gain > 0 || margin > -band || (a && a.direction === 'up');
    if (!worthShowing) continue;
    candidates.push({
      playerId: p.playerId,
      name: p.name,
      position: p.position,
      team: p.team,
      projected: p.projected,
      gain: g.gain,
      starts: g.starts,
      fillsEmptySlot: g.fillsEmptySlot,
      // Three bands rather than a yes/no. "close" means the two projections
      // differ by less than the noise between them.
      margin,
      wouldBeat: weakest?.player ? { name: weakest.player.name, slot: weakest.slot, projected: weakest.projected } : null,
      verdict: g.gain > band ? 'upgrade' : (margin > -band ? 'close' : 'article only'),
      article: a,
      displaces: g.displaced
        ? { name: g.displaced.name, position: g.displaced.position, projected: g.displaced.projected }
        : null,
    });
  }

  // Clear upgrades first, then everything else by what the article thinks,
  // then by projected gain. Sorting the tail by gain alone would bury the
  // #1-ranked back behind a string of players who beat him by a cent.
  const rank = { upgrade: 0, close: 1, 'article only': 2 };
  candidates.sort((a, b) =>
    rank[a.verdict] - rank[b.verdict]
    || (b.article?.score ?? 0) - (a.article?.score ?? 0)
    || b.margin - a.margin
    || b.projected - a.projected);

  // Best available by position, whether or not it is an upgrade.
  //
  // An empty board is a real answer, and on a strong roster it is the usual
  // one. But "nothing to do" and "I did not look" read identically, so the top
  // of each position goes out alongside it with the gap to the man who would
  // have to come out. That also makes the board useful the moment an injury
  // changes the picture, without waiting for a rebuild.
  const bestAvailable = {};
  for (const id of freeAgentIds) {
    if (onRoster.has(String(id))) continue;
    const p = byId.get(String(id));
    if (!p) continue;
    if (byeWeeks && week != null && byeWeeks[p.team] === week) continue;
    (bestAvailable[p.position] ??= []).push(p);
  }
  for (const pos of Object.keys(bestAvailable)) {
    bestAvailable[pos] = bestAvailable[pos]
      .sort((a, b) => b.projected - a.projected)
      .slice(0, 3)
      .map(p => {
        const g = lineupGain(lineupPool, p, config.roster.starters);
        return {
          playerId: p.playerId, name: p.name, team: p.team, projected: p.projected,
          gain: g.gain, starts: g.starts,
          displaces: g.displaced ? { name: g.displaced.name, projected: g.displaced.projected } : null,
        };
      });
  }

  // Two different reasons a rostered player can have no projection, and
  // telling Chris the wrong one is worse than telling him nothing.
  //
  // Footballguys leaves a player out of the file when he is not expected to
  // play, so for a position they cover, an absent row means injured,
  // suspended or inactive. That is worth acting on, because he sits in the
  // lineup at zero and a zero starter is the most expensive thing on a roster.
  //
  // But a whole position can be unpriced instead. Dutch starts an Offensive
  // Team, which nobody projects as a stat line and which this tool prices off
  // the Vegas line, so before the lines are posted every team reads as absent.
  // Calling the Ravens "likely out" on a Tuesday would be nonsense. If NO
  // player at a position has a projection, the position is unpriced rather
  // than the entire league being injured.
  const pricedPositions = new Set(projections.map(p => p.position));
  const missing = lineupPool.filter(p => !byId.has(String(p.playerId)));
  const unpricedPositions = [...new Set(missing.map(p => p.position))]
    .filter(pos => !pricedPositions.has(pos));
  const unpriced = new Set(unpricedPositions);

  const unprojected = missing
    .filter(p => !unpriced.has(p.position))
    .map(p => ({ playerId: p.playerId, name: p.name, position: p.position }));

  // ---------------------------------------------------------------------
  // The drop side
  //
  // A claim costs a roster spot, and in Dutch it costs something scarcer than
  // that: one of seven pickups for the whole season. So the board is only half
  // an answer without naming who comes off, and "who comes off" is not simply
  // the lowest projection.
  //
  // What makes a player droppable here is the combination of three things.
  // He is not in the lineup and is not close to it. He has no ceiling, meaning
  // he is unlikely to post the kind of week that wins one. And he is surplus:
  // Chris starts one kicker, so his third kicker produces nothing most weeks
  // however good the projection, while his seventh receiver is the seventh of
  // seven at a position where only one starts.
  //
  // Depth still counts for something, which is why surplus is measured against
  // the slots a position actually fills rather than against the roster. The
  // first backup at a single-slot position is real bye and injury cover; the
  // second is close to dead weight.
  // ---------------------------------------------------------------------
  const slotsFor = position => expandSlots(config.roster.starters)
    .filter(sl => (sl.eligible ?? []).includes(position)).length;

  const byPosition = new Map();
  for (const p of lineupPool) {
    if (!byPosition.has(p.position)) byPosition.set(p.position, []);
    byPosition.get(p.position).push(p);
  }
  for (const list of byPosition.values()) list.sort((a, b) => b.projected - a.projected);

  const startingIds = new Set(current.lineup.filter(l => l.player).map(l => l.player.playerId));

  const ordinal = n => {
    const r = n % 100;
    if (r >= 11 && r <= 13) return `${n}th`;
    return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
  };

  const dropCandidates = lineupPool
    .filter(p => !startingIds.has(p.playerId))
    // A player with no projection is OUT this week, which is a different fact
    // from being worthless, and the two must not be conflated. Brock Bowers is
    // a top-five tight end who did not play; ranking him as the most droppable
    // man on the roster because his projection is zero would be the tool
    // confidently giving away the best asset on the bench. Those players are
    // reported separately in `unprojected` and left for Chris to judge.
    .filter(p => byId.has(String(p.playerId)))
    .map(p => {
      const peers = byPosition.get(p.position) ?? [];
      const depth = peers.findIndex(x => x.playerId === p.playerId) + 1; // 1 = best at the position
      const slots = Math.max(1, slotsFor(p.position));
      // How many bodies deep he is beyond what the position can start. The
      // first man past that is cover; the second is surplus.
      const surplus = Math.max(0, depth - slots);
      const proj = byId.get(String(p.playerId));
      const weakest = weakestReplaceable(p.position);
      const behind = weakest ? Number((weakest.projected - p.projected).toFixed(3)) : 0;
      const a = art(p.playerId, p.name);
      const ceiling = proj?.outlook?.spike ?? 0;

      // Deliberately a rank, not a score in dollars. It orders candidates; it
      // does not pretend to price them.
      let reason = [];
      if (a?.bid?.isDropAdvice) reason.push('article says cut');
      // How far he is falling, in whatever terms the article used. The
      // emailed list ranks, the synced export grades in words, and printing a
      // rank the source never supplied reads as "falling (#null)".
      else if (a?.direction === 'down') {
        const how = a.magnitude ?? (a.rank != null ? `#${a.rank}` : null);
        reason.push(how ? `article has him falling ${a.magnitude ? a.magnitude : `(${how})`}` : 'article has him falling');
      }
      if (surplus >= 2) reason.push(`${ordinal(depth)} of ${peers.length} at a position that starts ${slots}`);
      else if (surplus === 1) reason.push('first man past the starting slots');
      if (ceiling > 0 && ceiling < 0.05) reason.push('almost no chance of a big week');

      return {
        playerId: p.playerId, name: p.name, position: p.position,
        projected: p.projected, depth, slots, surplus, behind,
        ceiling, article: a, dropAdvised: Boolean(a?.bid?.isDropAdvice),
        reason,
        // Surplus dominates, then the article, then ceiling, then projection.
        // A high projection at a position that starts one player is not a
        // reason to keep a third body.
        _rank: (surplus * 100) + (a?.direction === 'down' ? 40 : 0) + (a?.bid?.isDropAdvice ? 40 : 0)
          + (1 - ceiling) * 20 - p.projected,
      };
    })
    .sort((a, b) => b._rank - a._rank)
    .map(({ _rank, ...rest }) => rest);

  // What the article says about players Chris already owns. A board that only
  // looks outward misses half the decision: a claim needs someone to drop, and
  // the list naming his own players as falling is where that comes from.
  const rosterFlags = lineupPool
    .map(p => ({ p, a: art(p.playerId, p.name) }))
    .filter(x => x.a)
    .map(({ p, a }) => ({
      playerId: p.playerId, name: p.name, position: p.position,
      projected: p.projected, article: a,
      // The article explicitly pricing a cut is different from merely ranking
      // him as falling, and is the only signal here that names a roster spot.
      dropAdvised: Boolean(a.bid?.isDropAdvice),
    }))
    .sort((a, b) => a.article.score - b.article.score);

  // Truncating the ranked board hides exactly the players it exists to find.
  //
  // The sort puts "article only" below every "close" candidate, which is right:
  // a man the projections like is a better bet than a man only Footballguys
  // likes. But Dutch's pool contains a dozen defenses whose projections differ
  // by tenths of a cent, and they filled the board and pushed the article's own
  // picks off the end of it. Keenan Allen, first name in the week 4 list, was
  // candidate twenty-one.
  //
  // So the cut is on the ranked list, and anyone the article names is added
  // back. The board runs slightly long in the weeks when that happens, which is
  // a smaller cost than silently dropping the second opinion.
  return {
    currentTotal: current.total,
    unfilled: current.unfilled,
    considered: [...freeAgentIds].filter(id => byId.has(String(id)) && !onRoster.has(String(id))).length,
    poolSize: freeAgentIds.size,
    closeBand: band,
    board: boardWithArticle(candidates, limit),
    dropCandidates: dropCandidates.slice(0, 10),
    // Dutch allows seven pickups for the whole season, which makes each one
    // expensive enough to be worth counting.
    pickupsAllowed: config?.in_season?.waivers?.pickups_per_season ?? null,
    rosterFlags,
    bestAvailable,
    unprojected,
    unpricedPositions,
    // Whoever is currently penciled in to start for nothing, excluding anyone
    // whose position simply has no price yet.
    zeroStarters: current.lineup
      .filter(l => l.player && l.projected === 0 && !unpriced.has(l.player.position))
      .map(l => ({ slot: l.slot, name: l.player.name, position: l.player.position })),
  };
}

/**
 * The top `limit` candidates, plus every candidate the article names.
 *
 * Order is preserved: the ranked head first, then the rescued names in their
 * own ranked order, so nothing jumps the queue by being written about.
 */
export function boardWithArticle(candidates, limit) {
  const head = candidates.slice(0, limit);
  const seen = new Set(head.map(c => c.playerId));
  const rescued = candidates.slice(limit).filter(c => c.article && !seen.has(c.playerId));
  return [...head, ...rescued];
}
