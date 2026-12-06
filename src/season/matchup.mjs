// Who each player faces this week, and how good that defence is against him.
//
// A projection already contains a matchup opinion, but it is buried: two backs
// projected the same look identical even when one faces the stingiest run
// defence in the league and the other faces the leakiest. Putting the opponent
// and its rank next to the number lets Chris see WHY a projection is what it
// is, and argue with it.
//
// WHERE THE RANKS COME FROM
//
// MFL's nflSchedule export already carries four ranks per team, for all 32
// teams: passOffenseRank, rushOffenseRank, passDefenseRank, rushDefenseRank.
// That file is already pulled every week, so this needs no new source, no
// scraping and nothing else to keep working.
//
// DIRECTION, WHICH IS THE PART THAT MATTERS
//
// Rank 1 is the BEST defence, not the worst. Checked against nfl.com's 2026
// passing-defence table rather than assumed: Pittsburgh had allowed 143
// passing yards and MFL ranks them 2nd; Green Bay 151 and 4th; Detroit 410 and
// 29th. So a low number is a hard matchup and a high number is a soft one,
// which is the opposite of how it reads at a glance and exactly the sort of
// thing that would have been shipped backwards.
//
// WHICH RANK APPLIES
//
//   QB  -> opponent's pass defence
//   WR  -> opponent's pass defence   (NFL.com publishes no separate
//                                     receiving-defence table; pass defence is
//                                     the same measure)
//   RB  -> opponent's rush defence
//
// Kickers, team defences and offensive teams are left alone. There is no
// coherent "defence against kickers", and the offensive team is already priced
// off the Vegas line, which is a better matchup signal than any rank.

export const RANK_FOR_POSITION = {
  QB: 'passDefenseRank',
  WR: 'passDefenseRank',
  TE: 'passDefenseRank',
  RB: 'rushDefenseRank',
};

const num = v => {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : null;
};

/**
 * Opponent and defensive ranks per team, from a raw nflSchedule document.
 *
 * Deliberately reads the RAW export rather than parseNflScheduleJson's output,
 * because that parser keeps only what the scoring needs and drops the rank
 * fields. Widening it would mean every caller carrying data it does not use.
 *
 * @returns {Map<string, {opponent, isHome, passDefenseRank, rushDefenseRank,
 *                        passOffenseRank, rushOffenseRank}>}
 */
export function parseMatchups(json, { standardTeam = t => t } = {}) {
  const S = json?.nflSchedule;
  if (!S) throw new Error('parseMatchups: no "nflSchedule" key; wrong export TYPE?');

  const out = new Map();
  const games = Array.isArray(S.matchup) ? S.matchup : [S.matchup].filter(Boolean);

  for (const g of games) {
    const teams = Array.isArray(g.team) ? g.team : [g.team].filter(Boolean);
    if (teams.length !== 2) continue;
    const [a, b] = teams;
    for (const [me, them] of [[a, b], [b, a]]) {
      const code = standardTeam(String(me.id ?? '').toUpperCase());
      out.set(code, {
        opponent: standardTeam(String(them.id ?? '').toUpperCase()),
        isHome: me.isHome === '1' || me.isHome === 1,
        // The ranks belong to the OPPONENT, because that is the defence this
        // player faces. Storing them against the player's own team is the
        // mistake this shape is designed to prevent: by the time it reaches the
        // table there is nothing to reveal a swap.
        passDefenseRank: num(them.passDefenseRank),
        rushDefenseRank: num(them.rushDefenseRank),
        passOffenseRank: num(them.passOffenseRank),
        rushOffenseRank: num(them.rushOffenseRank),
      });
    }
  }
  return out;
}

/**
 * The one rank that bears on this player, with a plain reading of it.
 *
 * `favourable` is the judgement and `rank` is the raw number, kept separate so
 * the table can colour by one and print the other. Nothing is inverted for
 * display: a 29th-ranked pass defence is shown as 29th and coloured as the
 * good news it is.
 */
export function matchupFor(position, entry, { teams = 32 } = {}) {
  if (!entry) return null;
  const key = RANK_FOR_POSITION[position];
  if (!key) return { opponent: entry.opponent, isHome: entry.isHome, rank: null, against: null, favourable: null };
  const rank = entry[key];
  return {
    opponent: entry.opponent,
    isHome: entry.isHome,
    rank,
    against: key === 'passDefenseRank' ? 'pass' : 'rush',
    // Split into thirds. The bottom third of defences is a soft matchup, the
    // top third a hard one, and the middle is not worth colouring.
    favourable: rank == null ? null
      : rank > (teams * 2) / 3 ? 'good'
        : rank <= teams / 3 ? 'bad' : 'neutral',
  };
}
