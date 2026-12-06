// Footballguys' weekly Upgrades / Downgrades / Waiver Wire Wonders list.
//
// WHY THIS IS IN THE TOOL AT ALL
//
// The waiver board was built on one week's projections and a hard filter: a
// player made the list only if he improved the projected starting lineup. That
// produced a board with one name on it and a $0.005 gain, which Chris read
// correctly as the tool having nothing useful to say.
//
// Two things were wrong with it. The first is precision theatre. Jacory
// Croskey-Merritt projects $0.145 against MarShawn Lloyd's $0.149, and the
// board reported "no upgrade" on four tenths of a cent, when week 1 running
// backs actually ranged from $0.00 to $1.00. A difference that small is noise
// dressed as a decision.
//
// The second is that a one-week projection cannot see a role change. A back
// who just took over a backfield and a back who is about to lose one project
// almost identically for the Sunday in front of them, and differ enormously
// over the rest of the season. That information exists, it is in the article
// Chris already downloads every week, and the tool was ignoring it.
//
// So this parses that list and treats it as a second, independent opinion:
// Footballguys' own analysts ranking who is rising and who is falling, with a
// suggested blind-bid percentage that doubles as a strength of conviction.
// It does not override the projections. It sits beside them, and the places
// where the two disagree are the interesting ones.
//
// FORMAT
//
// Section headers read "<Position> Upgrades" or "<Position> Downgrades".
// Entries read "12. RB Aaron Jones Sr. MIN" with an optional trailing
// "(waiver wire: 3-5%)" or "(waiver wire: DROP FOR 7-15% OR HIGHER)". The
// tight end downgrades in the week 2 email carried no numbering at all, so the
// rank prefix has to be optional or a whole section vanishes.

const POSITION_SECTIONS = {
  quarterback: 'QB',
  'running back': 'RB',
  'wide receiver': 'WR',
  'tight end': 'TE',
};

const ENTRY = /^(?:(\d+)\.\s*)?(QB|RB|WR|TE|PK|K|DEF)\s+(.+?)\s+([A-Z]{2,3})\s*(?:\((.*?)\))?\s*$/;

// THE SECOND FORMAT
//
// Footballguys publishes two weekly waiver documents and they do not share a
// grammar. The Monday email is the ranked upgrades/downgrades list above. The
// separate "Top Waiver Wire Pickups" piece is a handful of names, each with a
// heading and a bid line:
//
//     Keenan Allen (WR-IND)
//     Bid Recommendation: 20-40% of Annual FAAB Budget
//     <a paragraph of reasoning>
//
// It carries no ranks and no downgrades, so everything in it points one way.
// It is shorter than the email and more selective, which makes it the better
// of the two for a league where pickups are rationed rather than bid on.
// THE THIRD FORMAT, AND THE BEST OF THEM
//
// Footballguys' Upgrades and Downgrades page, synced to an actual league. It
// is better input than either of the others for two reasons.
//
// First it grades the move rather than ranking it: "outlook up massively"
// through "outlook down massively", five steps each way, which survives being
// read out of order in a way a numbered list does not.
//
// Second it is league-aware. The same 87 players appear in the Dutch and the
// Haven Hill export, but the bid recommendation differs between them, and it
// names the owner. C.J. Stroud carries "bid: 15-30%" in the Dutch file and no
// bid in the Haven Hill one, where he is rostered. The bid tracks availability
// closely without being strictly gated on it (in Chris's week 5 Dutch file,
// 35 of 40 free agents carry one and so do 6 of 47 rostered players), so it is
// read as a price rather than as evidence of who is free. Either way the two
// files are not duplicates and must not be merged; each league reads its own.
//
//     QB C.J. Stroud HOU  outlook up considerably, bid: 15-30% Rostered by: Free
//     Agent
//      outlook up considerably, bid: 15-30%
//     The Texans are 0-4, but Stroud isn't the reason why...
//
// Three things about the layout. The header repeats its own outlook on the
// next line, and the two can disagree: the header truncates, so a bid that
// appears only on the repeat line is still real. "Rostered by: Free Agent"
// wraps across the line break. And an icon glyph from the site's font sits
// between the team and the word "outlook".
const UPGRADE_HEAD = /^(QB|RB|WR|TE|PK|K|DEF)\s+(.+?)\s+([A-Z]{2,3})\s+outlook\s+(up|down)\s+(massively|considerably|reasonably|a little|very slightly)\b/i;
const UPGRADE_ANY = /outlook\s+(?:up|down)\s+(?:massively|considerably|reasonably|a little|very slightly)/i;

// Fitted, not invented. Across the 102 entries in Chris's week 5 pair that
// carry BOTH a magnitude and a bid, these are the mean bid midpoints:
//
//     massively      n=2    37.5
//     considerably   n=14   26.2
//     reasonably     n=11   15.0   (exactly 15.0 in all eleven)
//     a little       n=50    8.9
//     very slightly  n=25    2.3
//
// So an entry with no bid still lands on the same scale as one that has a
// bid, and `role_change_conviction` (20) keeps meaning the same thing: the
// top two steps clear it and the rest do not. A rostered player never carries
// a bid, because he cannot be claimed, which is exactly when this is needed.
export const MAGNITUDE_SCORE = {
  massively: 37.5,
  considerably: 26.2,
  reasonably: 15,
  'a little': 8.9,
  'very slightly': 2.3,
};

/** Strip the site's icon glyphs and squash the layout's runs of spaces. */
function tidy(line) {
  return String(line ?? '').replace(/[-]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Parse the league-synced Upgrades and Downgrades export.
 *
 * @returns entries in the shared shape, plus `magnitude`, `rosteredBy` and
 *   `free`. Ownership is reported rather than acted on: the free agent export
 *   remains the authority on who is available, and the two disagreeing is
 *   worth seeing rather than silently resolving.
 */
export function parseUpgradesArticle(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(tidy);
  const entries = [];

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(UPGRADE_HEAD);
    if (!m) continue;
    const [, pos, name, team, dir, magnitude] = m;

    // The repeat line carries the full text where the header was truncated,
    // and the wrapped half of "Rostered by: Free Agent" sits there too.
    const next = lines[i + 1] && !UPGRADE_HEAD.test(lines[i + 1]) ? lines[i + 1] : '';
    const joined = `${lines[i]} ${next}`;

    const bid = parseBid(lines[i]) ?? parseBid(next);
    // The owner name runs to the end of the line, which means it also picks up
    // whatever page furniture the PDF wrapped onto it: the site URL, a "N/17"
    // page number, the "Help" widget. Trim those off rather than filing an
    // owner called "Mad Bashers https://www.footballguys.com/... 2/17".
    const owner = joined.match(/Rostered by:\s*(.+?)(?:\s*outlook\b|$)/i)?.[1]
      ?.replace(/https?:\/\/\S*/gi, '')
      .replace(/\b\d{1,3}\/\d{1,3}\b/g, '')
      .replace(/\bHelp\b\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim() || null;

    entries.push({
      position: pos.toUpperCase() === 'PK' ? 'K' : pos.toUpperCase(),
      name: name.trim(),
      team: team.trim(),
      direction: dir.toLowerCase() === 'up' ? 'up' : 'down',
      magnitude: magnitude.toLowerCase(),
      rank: null,
      bid,
      rosteredBy: owner,
      free: owner != null && /^free agent$/i.test(owner),
      raw: lines[i],
    });
  }

  return {
    entries,
    sections: entries.length ? ['Upgrades and Downgrades (league-synced)'] : [],
    format: 'upgrades-synced',
  };
}

const PICKUP_HEAD = /^(.+?)\s*\((QB|RB|WR|TE|PK|K|DEF)\s*[-‐-―]\s*([A-Z]{2,3})\)\s*$/;
const PICKUP_BID = /^bid\s+recommendation:\s*(.+)$/i;

// Bloom routinely names a bid range and then spends the paragraph talking you
// down from it. Those sentences are the real recommendation, so they are worth
// catching, but only from wording explicit enough to be unambiguous. Anything
// vaguer would be me inferring a price the analyst did not name.
const CAUTION = /let someone else overpay|don'?t go overboard|don'?t break the bank|isn'?t worth a big|not worth a big|don'?t spend (?:big|much)/i;

/**
 * Parse the "Top Waiver Wire Pickups" article.
 *
 * Entries come back in the same shape as the email parser's so that callers
 * cannot tell which document they were handed.
 *
 * `rank` is position in the article. Bloom leads with the most valuable add
 * and the bid recommendations descend accordingly, so the ordering is real
 * information rather than an artefact of layout.
 */
export function parsePickupsArticle(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(l => l.trim());
  const entries = [];

  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(PICKUP_HEAD);
    if (!head) continue;
    const [, name, pos, team] = head;
    // A heading only counts once its bid line turns up. The PDF repeats the
    // last heading of a page at the top of the next one, and that orphan copy
    // has page furniture after it rather than a bid, so this drops it.
    let bidLine = null;
    for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
      if (!lines[j]) continue;
      const b = lines[j].match(PICKUP_BID);
      if (b) { bidLine = b[1]; break; }
      if (PICKUP_HEAD.test(lines[j])) break;
    }
    if (bidLine == null) continue;

    // The reasoning runs to the next heading. It is where the caveats live.
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (PICKUP_HEAD.test(lines[j]) && lines[j] !== lines[i]) break;
      body.push(lines[j]);
    }
    const prose = body.join(' ');

    const bid = parseBid(bidLine);
    if (bid && CAUTION.test(prose)) bid.caution = true;

    entries.push({
      position: pos === 'PK' ? 'K' : pos,
      name: name.trim(),
      team: team.trim(),
      direction: 'up',
      rank: entries.length + 1,
      bid,
      raw: `${lines[i]} — ${bidLine}`,
    });
  }

  return { entries, sections: entries.length ? ['Top Waiver Wire Pickups'] : [], format: 'pickups' };
}

/**
 * Pull the blind-bid guidance apart.
 *
 * "7-15%" is what the analysts think the player is worth as a share of a
 * bidding budget, which is the most direct statement of conviction in the
 * whole document. "DROP FOR 7-15% OR HIGHER" is the same scale pointed the
 * other way: it names the price at which they would cut him.
 */
export function parseBid(note) {
  const s = String(note ?? '');
  if (!s) return null;
  const m = s.match(/(\d+)\s*-\s*(\d+)\s*%/);
  if (!m) return null;
  return {
    low: Number(m[1]),
    high: Number(m[2]),
    isDropAdvice: /drop\s+for/i.test(s),
  };
}

/**
 * When the article was written, in whatever form the document states it.
 *
 * The email carries "current as of:" and a full timestamp. The web article
 * carries a byline date. Both matter: an article read against the wrong week's
 * roster is worse than no article, and the date is the only way to notice.
 */
export function articleDate(text) {
  const s = String(text ?? '');
  return s.match(/current as of:\s*\n?(.+)/i)?.[1]?.trim()
    ?? s.match(/^(\w+day,\s+\w+\s+\d+,\s+\d{4}.*)$/m)?.[1]?.trim()
    ?? s.match(/published\s+(\d{2}\/\d{2}\/\d{4})/i)?.[1]?.trim()
    // The league-synced export is a web page printed to PDF, so its only date
    // is the browser's print header.
    ?? s.match(/^\s*(\d{1,2}\/\d{1,2}\/\d{2}),\s*\d{1,2}:\d{2}\s*[AP]M/mi)?.[1]?.trim()
    ?? null;
}

/**
 * @returns {{entries: Array, sections: string[], asOf: string|null}}
 *   entries: { position, name, team, direction, rank, bid, raw }
 */
export function parseWaiverArticle(text) {
  // Which of the two documents is this? The bid line is the giveaway and it is
  // structural, so this does not depend on the title surviving extraction.
  // The league-synced export is checked first because it also contains bid
  // lines, in a different shape, and would otherwise be read as the other one.
  const outlookLines = (String(text ?? '').match(/outlook\s+(?:up|down)\s+(?:massively|considerably|reasonably|a little|very slightly)/gi) ?? []).length;
  if (outlookLines >= 2) {
    const up = parseUpgradesArticle(text);
    if (up.entries.length) return { ...up, asOf: articleDate(text) };
  }

  const bidLines = (String(text ?? '').match(/^\s*bid\s+recommendation:/gim) ?? []).length;
  if (bidLines >= 2) {
    const picks = parsePickupsArticle(text);
    if (picks.entries.length) return { ...picks, asOf: articleDate(text) };
  }

  const lines = String(text ?? '').split(/\r?\n/);
  const entries = [];
  const sections = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Page furniture from the emailed PDF: URLs, the Gmail header, page
    // numbers. None of it can match an entry, but skipping it early keeps the
    // section state from being clobbered by a stray "Tight End" in a footer.
    if (/^https?:\/\//.test(line) || /^\d+\/\d+$/.test(line)) continue;

    const header = line.toLowerCase().match(/^(quarterback|running back|wide receiver|tight end)\s+(upgrades|downgrades)/);
    if (header) {
      current = { position: POSITION_SECTIONS[header[1]], direction: header[2] === 'upgrades' ? 'up' : 'down' };
      sections.push(`${current.position} ${current.direction}`);
      continue;
    }
    if (!current) continue;

    const m = line.match(ENTRY);
    if (!m) continue;
    const [, rank, pos, name, team, note] = m;
    // The position written on the line wins over the section it sits under.
    // They agree in practice, but trusting the line means a stray entry in the
    // wrong section is recorded as what it says it is.
    entries.push({
      position: pos === 'PK' ? 'K' : pos,
      name: name.trim(),
      team: team.trim(),
      direction: current.direction,
      rank: rank ? Number(rank) : null,
      bid: parseBid(note),
      raw: line,
    });
  }

  return { entries, sections, asOf: articleDate(text), format: 'upgrades' };
}

/**
 * Index the entries for lookup by normalised name.
 *
 * Keyed on name alone rather than name and team on purpose: the article names
 * a player's NEW club when he has just moved, which is exactly the case where
 * his outlook changed and the entry matters most. Team is kept on the record
 * so a caller can notice the difference.
 */
export function indexArticle(parsed, normalize) {
  const byName = new Map();
  for (const e of parsed.entries) {
    const key = normalize(e.name);
    // A player can appear once only; if he somehow appears twice, the earlier
    // (higher-ranked) entry stands rather than being silently replaced.
    if (!byName.has(key)) byName.set(key, e);
  }
  return byName;
}

/**
 * A single signed number expressing what the article thinks of a player, for
 * ranking alongside a projection.
 *
 * Upgrades are positive, downgrades negative. Magnitude comes first from the
 * blind-bid percentage, because that is the analysts stating a price. Where
 * there is no bid the rank within the section stands in, decaying so that
 * being second on a list counts for much more than being fifteenth.
 *
 * The scale is deliberately arbitrary and NOT in dollars. It is a sort key and
 * a talking point, never something to add to a projection.
 */
export function articleScore(entry) {
  if (!entry) return 0;
  const sign = entry.direction === 'up' ? 1 : -1;
  if (entry.bid) {
    // A bid range the analyst then argues against in prose is worth its floor
    // rather than its middle. Using the low end keeps the number his, instead
    // of applying some discount of my own invention.
    const mid = entry.bid.caution
      ? entry.bid.low
      : (entry.bid.low + entry.bid.high) / 2;
    // "DROP FOR 7-15% OR HIGHER" is advice to cut, so it is negative however
    // large the number, and a high number there means more conviction to cut.
    return entry.bid.isDropAdvice ? -mid : sign * mid;
  }
  // No bid. For the league-synced export that is the normal case for a player
  // somebody already owns, and the graded wording still says how big the move
  // is, on the scale fitted in MAGNITUDE_SCORE.
  if (entry.magnitude && MAGNITUDE_SCORE[entry.magnitude] != null) {
    return sign * MAGNITUDE_SCORE[entry.magnitude];
  }
  if (entry.rank != null) return sign * Math.max(1, 12 - entry.rank);
  return sign * 4;
}
