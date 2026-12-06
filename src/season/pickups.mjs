// How many waiver pickups are left, and whether this one is worth spending.
//
// WHY THIS EXISTS
//
// Dutch allows seven free agent pickups for the entire season. The board was
// reporting all seven as available every week, because it read the allowance
// out of the league config and never counted what had been used. That is the
// less interesting half of the problem.
//
// The interesting half is that a scarce pickup and an unlimited one are not
// the same decision, and the board was treating them identically. With seven
// claims and fifteen weeks, a player who beats your worst starter by a cent is
// not worth a claim, because spending it forecloses every better chance
// between now and December. Chris put it plainly: "we only get 7 pickups in
// Dutch so I want to make them count."
//
// So a claim has to clear one of three bars, and they are different bars:
//
//   1. A gap. A starting slot is empty, or a starter is on bye or out with no
//      cover behind him. The alternative is starting nobody, so a short-term
//      move is the right move and the season-long value of the player is
//      beside the point.
//
//   2. A weekly upgrade large enough to be worth the scarcity. The bar rises
//      as pickups per remaining week falls. One claim every three weeks should
//      not be spent on the first thing that clears the noise band.
//
//   3. A role change. The projections cannot see one: a back who just
//      inherited a backfield and a back about to lose one project the same for
//      Sunday. Footballguys can see it, and states a bid percentage that reads
//      as conviction. That is the route by which a player who does not improve
//      this week's lineup is still worth a claim.
//
// And one rule that is Chris's own, not derived from anything: hold a pickup
// back for weeks 17 and 18, when playoff teams rest starters and bad teams
// shut down the walking wounded. That is a reservation against a known future
// supply of talent, so it is subtracted from the budget rather than competing
// with it.

/**
 * Adds and drops over an ordered series of roster snapshots.
 *
 * MFL has no "what did this roster look like last Tuesday" export, and its
 * rosters export ignores the week parameter for membership: asking for week 2
 * and week 4 returns the same list. The only record of history is the
 * snapshots the fetcher archives before it overwrites, so this walks those in
 * time order and reports what changed between consecutive pairs.
 *
 * @param {Array<{label: string, at: Date|string|null, ids: string[]}>} snapshots
 *   in chronological order, oldest first
 * @returns {Array<{from, to, at, added: string[], dropped: string[]}>}
 */
export function acquisitionHistory(snapshots = []) {
  const out = [];
  for (let i = 1; i < snapshots.length; i++) {
    const before = new Set(snapshots[i - 1].ids.map(String));
    const after = snapshots[i].ids.map(String);
    const afterSet = new Set(after);
    const added = after.filter(id => !before.has(id));
    const dropped = [...before].filter(id => !afterSet.has(id));
    if (!added.length && !dropped.length) continue;
    out.push({
      from: snapshots[i - 1].label,
      to: snapshots[i].label,
      at: snapshots[i].at ?? null,
      added,
      dropped,
    });
  }
  return out;
}

/**
 * Pickups used, from the snapshot series.
 *
 * Counts adds, not transactions. A claim that adds one man and drops another
 * is one pickup, and a snapshot gap that shows two adds is two pickups even if
 * they happened on the same evening, because the league counts bodies
 * acquired.
 *
 * This is a floor, never a ceiling: an add and a drop of the same player
 * entirely between two snapshots is invisible here. The transaction log is
 * authoritative when it has been fetched; see pickupsFromTransactions.
 */
export function pickupsFromSnapshots(snapshots = []) {
  return acquisitionHistory(snapshots).reduce((n, m) => n + m.added.length, 0);
}

// MFL's transaction types. Only these put a player on the roster by claim. A
// trade is not a pickup, LOAD_ROSTERS is the draft, IR is a status change, and
// the LOCK/UNLOCK/AUTO_PROCESS rows are league machinery with no franchise.
const CLAIM_TYPES = new Set(['WAIVER', 'FREE_AGENT', 'BBID_WAIVER']);

/**
 * The player ids a transaction ADDED.
 *
 * MFL writes this two different ways in the same league file, and the first
 * version of this function guessed at one of them and silently returned zero
 * for a whole season:
 *
 *   WAIVER       { added: "16809,", dropped: "" }
 *   FREE_AGENT   { transaction: "10700,|17485," }     added | dropped
 *
 * The pipe is required before the second form is trusted. LOAD_ROSTERS writes
 * the entire drafted roster into that same `transaction` field as a bare comma
 * list with no pipe, so a parser that split on the comma alone would read a
 * 23-man draft as 23 waiver claims.
 */
function addedIds(t) {
  if (t?.added != null && String(t.added).trim()) {
    return [...String(t.added).matchAll(/\d{3,}/g)].map(m => m[0]);
  }
  const raw = String(t?.transaction ?? '');
  if (!raw.includes('|')) return [];
  return [...raw.split('|')[0].matchAll(/\d{3,}/g)].map(m => m[0]);
}

function droppedIds(t) {
  if (t?.dropped != null && String(t.dropped).trim()) {
    return [...String(t.dropped).matchAll(/\d{3,}/g)].map(m => m[0]);
  }
  const raw = String(t?.transaction ?? '');
  if (!raw.includes('|')) return [];
  return [...(raw.split('|')[1] ?? '').matchAll(/\d{3,}/g)].map(m => m[0]);
}

/**
 * Pickups used, from MFL's transaction log.
 *
 * The log is the authority: it sees claims the snapshot series cannot, because
 * it does not depend on a file having been archived at the right moment.
 *
 * Note there is no week field on these records, only a unix timestamp, so a
 * cut-off is expressed in time rather than in weeks.
 */
export function pickupsFromTransactions(doc, { franchiseId, since = null, until = null } = {}) {
  const raw = doc?.transactions?.transaction ?? doc?.transaction ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  const claims = [];
  for (const t of list) {
    if (!t) continue;
    if (franchiseId && String(t.franchise ?? '') !== String(franchiseId)) continue;
    if (!CLAIM_TYPES.has(String(t.type ?? '').toUpperCase())) continue;
    const ts = t.timestamp != null ? Number(t.timestamp) : null;
    if (since != null && ts != null && ts < since) continue;
    if (until != null && ts != null && ts > until) continue;
    const added = addedIds(t);
    if (!added.length) continue;
    claims.push({
      type: String(t.type).toUpperCase(),
      timestamp: ts,
      at: ts != null ? new Date(ts * 1000).toISOString().slice(0, 10) : null,
      added,
      dropped: droppedIds(t),
    });
  }
  claims.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  return { used: claims.reduce((n, c) => n + c.added.length, 0), claims };
}

/**
 * What is left, and how freely it can be spent.
 *
 * `spendable` is what may be used before the reserve window opens. `pace` is
 * spendable claims per remaining week and is the number that sets the bar: at
 * 1.0 a claim can be made every week and marginal upgrades are affordable, at
 * 0.2 one claim has to cover five weeks and only something substantial is
 * worth it.
 */
export function pickupBudget({
  allowed = null,
  used = 0,
  week = 1,
  endWeek = 18,
  reserveCount = 0,
  reserveFromWeek = null,
} = {}) {
  if (allowed == null) {
    return { unlimited: true, allowed: null, used, remaining: null, reserved: 0,
      spendable: null, weeksLeft: Math.max(0, endWeek - week + 1), pace: null, inReserveWindow: false };
  }
  const remaining = Math.max(0, allowed - used);
  const weeksLeft = Math.max(0, endWeek - week + 1);
  const inReserveWindow = reserveFromWeek != null && week >= reserveFromWeek;
  // Once the reserve window is open the reservation has served its purpose and
  // everything left is spendable. Holding a pickup past week 18 wastes it.
  const reserved = inReserveWindow ? 0 : Math.min(reserveCount, remaining);
  const spendable = Math.max(0, remaining - reserved);
  // Weeks in which a spendable claim could still be made. Before the reserve
  // window that is the weeks up to it, because claims after it come out of the
  // reserve instead.
  const spendWeeks = inReserveWindow || reserveFromWeek == null
    ? weeksLeft
    : Math.max(1, reserveFromWeek - week);
  return {
    unlimited: false, allowed, used, remaining, reserved, spendable,
    weeksLeft, spendWeeks, inReserveWindow,
    pace: spendWeeks > 0 ? spendable / spendWeeks : null,
  };
}

/**
 * The weekly margin a claim must clear to be worth one of a rationed supply.
 *
 * At a pace of one claim per week the bar is the noise band: anything
 * measurably better is worth taking, because passing costs nothing. As the
 * pace falls the bar rises in proportion, because passing now is the only way
 * to afford something better later.
 *
 * Deliberately linear. A fitted curve would imply a precision that seven
 * observations a season cannot support.
 */
export function requiredMargin(band, budget) {
  if (!budget || budget.unlimited) return band;
  if (!budget.spendable) return Infinity;
  const pace = budget.pace;
  if (!pace || pace <= 0) return Infinity;
  return band * Math.max(1, 1 / pace);
}

// Footballguys' own scale. Their week 4 list ran from 10-20% up to 20-40%, and
// the names they argued down from in the prose sit at their floor. Twenty is
// the line above which they are saying a role actually changed rather than
// that a player had a good Sunday. See article.mjs for how the score is built.
const DEFAULT_CONVICTION = 20;

/**
 * Should this claim be made?
 *
 * Returns a verdict and the reasons behind it, in the order they were checked,
 * so the board can show its working rather than a bare score.
 *
 * @param {object} c          a board candidate
 * @param {object} opts
 * @param {object} opts.budget          from pickupBudget
 * @param {number} opts.band            the league's noise band
 * @param {Set<string>} opts.gapPositions  positions with an actual hole this week
 * @param {number} opts.conviction      article score treated as a role change
 * @param {Map<string,number>} opts.positionFloor  worst projection rostered at each position
 * @param {number|null} opts.dropFloor  projection of the body that would be cut
 * @param {boolean} opts.rosterFull     every add forces a drop
 * @param {number} opts.depthMultiple   how many noise bands a bench swap must clear
 */
export function claimWorth(c, {
  budget, band, gapPositions = new Set(), conviction = DEFAULT_CONVICTION,
  positionFloor = null, dropFloor = null, rosterFull = false, depthMultiple = 2,
} = {}) {
  const reasons = [];
  const margin = Number(c?.margin ?? 0);
  const score = Number(c?.article?.score ?? 0);
  const bar = requiredMargin(band, budget);
  const fillsGap = Boolean(c?.fillsEmptySlot) || gapPositions.has(c?.position);

  // Route one. With nobody to start, the comparison is not against a starter,
  // it is against zero, and a rental is the correct answer.
  if (fillsGap) {
    reasons.push(c?.fillsEmptySlot
      ? 'fills an empty starting slot'
      : `covers a hole at ${c.position} this week`);
    if (budget && !budget.unlimited && budget.remaining === 0) {
      return { verdict: 'blocked', reasons: [...reasons, 'no pickups left for the season'], bar, fillsGap };
    }
    return { verdict: 'spend', route: 'gap', reasons, bar, fillsGap };
  }

  if (budget && !budget.unlimited && budget.remaining === 0) {
    return { verdict: 'blocked', reasons: ['no pickups left for the season'], bar, fillsGap };
  }

  // Route two. A weekly upgrade big enough to be worth the scarcity.
  if (margin > bar) {
    reasons.push(`beats the starter he replaces by more than the ${fmt(bar)} a claim is worth at this pace`);
    return { verdict: 'spend', route: 'weekly', reasons, bar, fillsGap };
  }

  // Route three. A role change the projection cannot see. Worth a claim even
  // when this Sunday's numbers say no, which is the whole reason the article
  // is in the tool.
  if (score >= conviction) {
    reasons.push(`Footballguys ${convictionPhrase(c.article)}`);
    if (budget && !budget.unlimited && budget.spendable === 0) {
      return { verdict: 'reserved', reasons: [...reasons, 'the last pickup is being held for weeks 17-18'], bar, fillsGap };
    }
    // On a roster with no spare place, a stash is not free: it costs a body
    // and, in Haven Hill, a fee. A player who would arrive already behind
    // everyone the roster has at his position cannot be used while the role
    // change plays out, so the future he is bought for never arrives. He only
    // has to beat the man at the bottom of his own depth chart, not clear the
    // depth bar, because the case for him is what happens later.
    if (rosterFull && positionFloor) {
      const floor = positionFloor.get(c.position);
      if (floor != null && Number.isFinite(c?.projected) && c.projected <= floor) {
        return {
          verdict: 'hold',
          reasons: [...reasons, `but he would arrive behind every ${c.position} already rostered, and there is no spare place to stash him`],
          bar, fillsGap,
        };
      }
    }
    return { verdict: 'spend', route: 'role change', reasons, bar, fillsGap };
  }

  // Route four. The bench swap, for a league with no claim limit and a fixed
  // roster. Haven Hill charges a fee per claim and holds the roster at sixteen,
  // so the real question is not whether the target beats a starter but whether
  // he beats the man who has to go to make room. Margin cannot answer that: it
  // measures against the weakest startER, and a candidate can be noise against
  // a starter while being a large upgrade over the worst body on the roster.
  //
  // The bar is a multiple of the noise band rather than the band itself,
  // because a swap that only just clears noise is not worth a fee, a roster
  // move and the risk of being wrong about which of the two is better.
  //
  // The comparison has to be within the position. An earlier version measured
  // every candidate against the cheapest body on the roster regardless of
  // position, which made a fourth kicker projecting nine points look like an
  // eight-point upgrade over a fifth running back projecting four. He is not:
  // the kicker slot is already filled and he would never play. A candidate is
  // only depth if he beats the worst man the roster already has at his own
  // position, because that is the man whose place in the order he takes.
  if (rosterFull && positionFloor && Number.isFinite(c?.projected)) {
    const floor = positionFloor.get(c.position);
    if (floor != null) {
      const over = c.projected - floor;
      if (over > band * depthMultiple) {
        reasons.push(`projects ${fmt(over)} above the worst ${c.position} on the roster`
          + (dropFloor != null ? `, and the body that goes projects ${fmt(dropFloor)}` : ''));
        return { verdict: 'spend', route: 'depth', reasons, bar, fillsGap, over };
      }
    }
  }

  // Everything else. Say which test it failed, because "no" and "no, but
  // barely" are different answers.
  if (margin > band) reasons.push(`only ${fmt(margin)} better, against a ${fmt(bar)} bar at this pace`);
  else if (margin > 0) reasons.push('inside the noise band');
  else reasons.push('does not improve this week\'s lineup');
  if (score > 0 && score < conviction) {
    const phrase = belowBarPhrase(c.article);
    if (phrase) reasons.push(phrase);
  }
  return { verdict: 'hold', reasons, bar, fillsGap };
}

/**
 * How the article states its conviction, in the article's own words.
 *
 * The three Footballguys formats say it differently and not all of them say it
 * with a number. The emailed list and the Pickups page always carry a bid
 * percentage. The league-synced export carries one only sometimes, and
 * otherwise grades the move in words ("outlook up massively"), which is the
 * normal case for a player somebody already owns.
 *
 * Reading `bid.low` unconditionally is what broke the week 5 build: Ollie
 * Gordon II is up massively with no percentage attached, which scores well
 * above the conviction bar and then had nothing to format.
 */
function convictionPhrase(a) {
  if (!a) return 'rate the move as significant';
  if (a.bid) {
    return `rate the role change at ${a.bid.low}-${a.bid.high}%`
      + (a.bid.caution ? ', though they temper it in the write-up' : '');
  }
  if (a.magnitude) return `have his outlook ${a.direction === 'down' ? 'down' : 'up'} ${a.magnitude}`;
  if (a.rank != null) return `rank him #${a.rank}`;
  return 'rate the move as significant';
}

/** The same thing for a listing that did NOT clear the bar. */
function belowBarPhrase(a) {
  if (!a) return null;
  if (a.bid) return `Footballguys list him but only at ${a.bid.low}-${a.bid.high}%`;
  if (a.magnitude) return `Footballguys have him only ${a.direction === 'down' ? 'down' : 'up'} ${a.magnitude}`;
  if (a.rank != null) return `Footballguys rank him #${a.rank}`;
  return 'Footballguys list him, but not strongly';
}

function fmt(n) {
  if (!Number.isFinite(n)) return 'any';
  return Math.abs(n) < 1 ? n.toFixed(3) : n.toFixed(2);
}
