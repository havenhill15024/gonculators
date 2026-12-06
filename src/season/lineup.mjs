// Best startable lineup from a set of projected players.
//
// This exists for the waiver board. The naive way to rank a free agent is to
// compare his projection against the worst starter at his position, but that
// gets flex slots wrong in both directions: it credits a fifth running back
// who would never crack the lineup, and it undercounts a tight end who would
// displace a receiver out of Haven Hill's FLEX. The honest number is the
// difference between the best lineup Chris can field with the player and the
// best lineup without him, so that is what gets computed.
//
// For finished weeks MFL publishes its own retrospective optimum and the tool
// uses that. This is the forward-looking counterpart, over projections.
//
// WHY A REAL MATCHING AND NOT A GREEDY PASS
//
// Assigning the best player to the most restrictive slot he fits happens to be
// optimal when the eligibility sets are nested, which these leagues' are
// today. That is a property of the current rules rather than of the problem,
// and it would stop being true the first time a slot like "RB/TE" appeared
// next to "WR/TE". A max-weight bipartite matching costs a few dozen lines and
// cannot be quietly invalidated by a rules change, so the tests check it
// against brute force rather than checking that the shortcut still holds.

/**
 * Turn a league's starter definition into one entry per startable spot.
 *
 * min_per_position is the wrinkle. Dutch starts five from RB/WR with at least
 * one of each, which is exactly equivalent to one RB-only spot, one WR-only
 * spot and three open ones, so it is rewritten that way rather than carried
 * through the matching as a side constraint.
 */
export function expandSlots(starters = []) {
  const slots = [];
  for (const slot of starters) {
    const eligible = slot.eligible ?? [];
    const mins = slot.min_per_position ?? {};
    let remaining = slot.count ?? 1;

    for (const [pos, n] of Object.entries(mins)) {
      for (let i = 0; i < n && remaining > 0; i++) {
        slots.push({ name: `${slot.slot_name} (${pos})`, eligible: [pos], required: true });
        remaining--;
      }
    }
    for (let i = 0; i < remaining; i++) {
      slots.push({ name: slot.slot_name, eligible: [...eligible], required: false });
    }
  }
  return slots;
}

/**
 * Max-weight bipartite matching, players to slots.
 *
 * Hungarian-style augmenting paths. Players are considered in descending value
 * so that an early exit leaves the most valuable ones placed, though the
 * result does not depend on the order.
 */
export function optimalLineup(players, starters) {
  const slots = expandSlots(starters);
  const pool = [...players]
    .filter(p => Number.isFinite(p.projected))
    .sort((a, b) => b.projected - a.projected);

  // slotOwner[i] is the index into pool of whoever holds slot i.
  const slotOwner = new Array(slots.length).fill(-1);

  const tryAssign = (playerIdx, seen) => {
    for (let s = 0; s < slots.length; s++) {
      if (seen[s]) continue;
      if (!slots[s].eligible.includes(pool[playerIdx].position)) continue;
      seen[s] = true;
      // Free slot, or its current holder can be shifted elsewhere.
      if (slotOwner[s] === -1 || tryAssign(slotOwner[s], seen)) {
        slotOwner[s] = playerIdx;
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < pool.length; i++) {
    tryAssign(i, new Array(slots.length).fill(false));
  }

  const lineup = [];
  let total = 0;
  slots.forEach((slot, s) => {
    const owner = slotOwner[s];
    if (owner === -1) { lineup.push({ slot: slot.name, eligible: slot.eligible, player: null, projected: 0 }); return; }
    const p = pool[owner];
    // Eligibility travels with the filled slot so a caller can ask "who is the
    // weakest starter this candidate could actually displace". Without it the
    // only available comparison is the whole-lineup total, which reads zero
    // for everyone who would not crack the lineup and so cannot tell a near
    // miss from a hopeless one.
    lineup.push({ slot: slot.name, eligible: slot.eligible, player: p, projected: p.projected });
    total += p.projected;
  });

  return { total: Number(total.toFixed(3)), lineup, unfilled: lineup.filter(l => !l.player).map(l => l.slot) };
}

/**
 * What adding one player would be worth: the gain to the best lineup.
 *
 * Returns the gain, whom he displaces, and whether he would start at all. A
 * gain of zero is a real and common answer, and it is the one that stops a
 * waiver board filling up with names who project well but would sit.
 */
export function lineupGain(roster, candidate, starters) {
  const before = optimalLineup(roster, starters);
  const after = optimalLineup([...roster, candidate], starters);

  const startsNow = after.lineup.some(l => l.player && l.player.playerId === candidate.playerId);
  const inBefore = new Set(before.lineup.filter(l => l.player).map(l => l.player.playerId));
  const inAfter = new Set(after.lineup.filter(l => l.player).map(l => l.player.playerId));
  const displaced = before.lineup
    .filter(l => l.player && !inAfter.has(l.player.playerId))
    .map(l => l.player);

  return {
    gain: Number((after.total - before.total).toFixed(3)),
    starts: startsNow,
    displaced: displaced[0] ?? null,
    before: before.total,
    after: after.total,
    // A slot nobody on the roster can fill is worth flagging on its own: it
    // means a zero is being started, and almost any warm body is an upgrade.
    fillsEmptySlot: before.unfilled.length > after.unfilled.length,
    _inBefore: inBefore,
  };
}
