// What changed on everyone's roster, by comparing two snapshots.
//
// MFL has a transactions export, but it is not what this reads. Rosters are
// pulled every week anyway, and diffing two of them answers the question
// directly without another endpoint, another parser and another thing to keep
// working. It also degrades honestly: with no earlier snapshot there is simply
// nothing to report, rather than a half-populated list.
//
// The catch is that MFL will not sell you yesterday's roster. Once the file is
// overwritten the previous ownership is gone for good, which is why
// fetch_mfl.mjs archives the copy it is about to replace into history/ before
// writing. That archive is the only record that a claim happened.
//
// SCOPE. In Dutch the interesting moves are the seven other owners in Chris's
// division, because they are the only people competing for the same free agent
// pool. A claim in another division takes nothing away from him.

/**
 * @param {Map<string, Array<{playerId}>>} before  byFranchise from the older snapshot
 * @param {Map<string, Array<{playerId}>>} after   byFranchise from the newer one
 * @param {object} opts
 * @param {Set<string>|null} opts.franchises  limit to these franchise ids
 * @param {Map<string, object>} opts.players  id -> player, for names
 * @param {Function} opts.position           (player) -> league position
 * @returns {Array<{franchiseId, added: [], dropped: []}>}
 */
export function rosterDiff(before, after, { franchises = null, players = new Map(), position = null } = {}) {
  const out = [];
  if (!before || !after) return out;

  const describe = id => {
    const p = players.get(String(id));
    return {
      playerId: String(id),
      name: p?.name ?? String(id),
      position: p && position ? position(p) : (p?.position ?? null),
      team: p?.team ?? null,
    };
  };

  for (const [franchiseId, nowList] of after) {
    if (franchises && !franchises.has(franchiseId)) continue;
    const then = before.get(franchiseId);
    // A franchise absent from the older snapshot has not "added" its whole
    // roster; it simply was not captured. Reporting 23 signings would be worse
    // than reporting nothing.
    if (!then) continue;

    const thenIds = new Set(then.map(p => String(p.playerId)));
    const nowIds = new Set(nowList.map(p => String(p.playerId)));
    const added = [...nowIds].filter(id => !thenIds.has(id)).map(describe);
    const dropped = [...thenIds].filter(id => !nowIds.has(id)).map(describe);
    if (!added.length && !dropped.length) continue;
    out.push({ franchiseId, added, dropped });
  }
  return out;
}

/**
 * Attach owner names and sort so the most active franchises read first.
 */
export function describeMoves(diff, franchiseNames = new Map()) {
  return diff
    .map(d => ({
      ...d,
      franchiseName: franchiseNames.get(d.franchiseId) ?? d.franchiseId,
      moves: d.added.length + d.dropped.length,
    }))
    .sort((a, b) => b.moves - a.moves || a.franchiseName.localeCompare(b.franchiseName));
}

/**
 * Pick the snapshot to compare against: the most recent archived rosters file.
 *
 * Filenames carry an ISO-ish timestamp, so a plain sort puts the newest last.
 * Anything that is not a rosters archive is ignored rather than guessed at.
 */
export function latestSnapshot(fileNames = []) {
  const candidates = fileNames
    .filter(f => /^rosters-.*\.json$/i.test(f))
    .sort();
  return candidates.length ? candidates[candidates.length - 1] : null;
}
