#!/usr/bin/env node
/*
 * build-fixtures.mjs — static fixtures-rebuild mechanism (EVE-761, Option C).
 *
 * Reads data/fixtures.json (single source of truth) and rewrites the block
 * between `<!-- FIXTURES:<id> START -->` and `<!-- FIXTURES:<id> END -->`
 * markers in each registered target page from the data.
 *
 * Behaviour:
 *  - Filter: keep rows whose `date` (ISO "YYYY-MM-DD") is today (UTC) or later;
 *    drop past fixtures. Rows with `date: null` always render (like the ticker).
 *  - Sort ascending by date; undated rows sort last (stable).
 *  - Output is REAL static HTML — no JS execution required to read the dates.
 *    (This is the whole point: GPTBot / ClaudeBot / PerplexityBot / CCBot must
 *    read the fixtures without running scripts.)
 *  - No-op cleanly: if a rendered block is unchanged, the file is left untouched
 *    (no write, no empty commit).
 *  - A list may declare additional marker-wired regions in `extras` (e.g. a
 *    section heading whose wording states the fixture count). These are rendered
 *    from the same selected rows so hand-written prose cannot drift out of sync
 *    with the cards when a fixture drops off.
 *  - Zero-row guard: a list that selects NO rows aborts the run before writing
 *    anything, unless the list declares an `empty` state. See ZERO-ROW GUARD
 *    below for why an undeclared empty list is a hard failure.
 *  - Empty state: a list with an `empty` entry renders a panel in place of the
 *    cards when no row is current, so a hub with nothing dated to sell still
 *    reads as deliberate. `empty` is either one sentence, or an object with an
 *    intro, a list of labelled items and a closing sentence (the rugby hub's
 *    record of what Eventra has arranged). Cards return by themselves as soon as
 *    a current row is added to data/fixtures.json.
 *  - Played-page pass: after the lists, data/played.json applies the approved
 *    played-fixture treatment to INDIVIDUAL event pages on the date the event
 *    becomes past. Hub cards drop themselves via the date filter above, but that
 *    never touched a page's own meta tags or on-page copy, so a dropped fixture
 *    kept a share card that still sold it (EVE-858, EVE-860). This pass closes
 *    that gap on the same daily cron. It is a strict no-op before `playedFrom`
 *    and idempotent after it. See PLAYED-PAGE PASS below.
 *
 * Adding a new list later (e.g. homepage ticker, Nations page) is just: add its
 * rows under a new key in data/fixtures.json, add a marker pair to the target
 * page, and register it in LISTS below with its own row renderer.
 *
 * Usage:
 *   node scripts/build-fixtures.mjs          # rewrite files in place
 *   node scripts/build-fixtures.mjs --check  # exit 1 if any file would change (CI/dry-run)
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DATA_FILE = join(ROOT, 'data', 'fixtures.json');
const PLAYED_FILE = join(ROOT, 'data', 'played.json');

const CHECK_ONLY = process.argv.includes('--check');

// Today in UTC as YYYY-MM-DD. String comparison is valid for ISO dates.
const TODAY = new Date().toISOString().slice(0, 10);

// ---- Renderers ------------------------------------------------------------

// rugby-hub: event-card markup as it exists in experiences/rugby/index.html.
// Reproduces the committed markup byte-for-byte (classes, indentation, entity
// forms, committed image src/alt). Image paths are referenced verbatim from the
// data — never swapped, replaced, or added (image-lock rule).
function renderRugbyHubCard(row) {
  const lines = [];
  lines.push(`        <!-- ${row.comment} -->`);
  lines.push(`        <a href="${row.href}" class="event-card">`);
  lines.push(`          <div class="event-card-image">`);
  if (row.imageComment) {
    lines.push(`            <!-- ${row.imageComment} -->`);
  }
  lines.push(`            <img`);
  lines.push(`              src="${row.imgSrc}"`);
  lines.push(`              alt="${row.imgAlt}"`);
  lines.push(`              loading="lazy"`);
  lines.push(`            >`);
  lines.push(`            <div class="event-date-badge">${row.badge}</div>`);
  lines.push(`          </div>`);
  lines.push(`          <div class="event-card-body">`);
  lines.push(`            <p class="event-category">${row.category}</p>`);
  lines.push(`            <h3 class="event-title">${row.title}</h3>`);
  lines.push(`            <p class="event-venue">${row.venue}</p>`);
  lines.push(`            <p class="event-teaser">${row.teaser}</p>`);
  lines.push(`            <span class="btn btn-primary btn-sm">${row.cta}</span>`);
  lines.push(`          </div>`);
  lines.push(`        </a>`);
  return lines.join('\n');
}

// Number words, so the generated heading keeps the page's editorial voice
// ("Three rugby experiences.") rather than switching to a numeral.
const NUMBER_WORDS = [
  'Zero', 'One', 'Two', 'Three', 'Four', 'Five',
  'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
];

function numberWord(n) {
  return NUMBER_WORDS[n] ?? String(n);
}

// rugby-hub heading: the section title states how many experiences are listed.
// It is generated from the same selected rows as the cards, because the date
// filter changes that count whenever a fixture drops off the page.
// Singular matters here: the filter genuinely reaches one row, and "One rugby
// experiences." would sit on the live page for as long as it does. With no
// current row the heading introduces the empty-state panel instead of a count.
function renderRugbyHubHeading(rows) {
  if (rows.length === 0) {
    return `<h2 class="section-title">Where rugby has taken us.</h2>`;
  }
  const noun = rows.length === 1 ? 'experience' : 'experiences';
  return `<h2 class="section-title">${numberWord(rows.length)} rugby ${noun}.</h2>`;
}

// rugby-hub eyebrow: names the season while fixtures are listed, and the record
// panel when none is.
function renderRugbyHubEyebrow(rows) {
  if (rows.length === 0) {
    return `<p class="eyebrow">Rugby with Eventra</p>`;
  }
  return `<p class="eyebrow">2026 &ndash; 2027 Season</p>`;
}

// experiences-hub sub: the section's count sentence, generated from the same rows
// as the cards so it cannot drift when a fixture drops off.
function renderExperiencesHubSub(rows) {
  if (rows.length === 0) {
    return `<p class="section-sub">Each experience is built around access that general tickets cannot provide.</p>`;
  }
  const noun = rows.length === 1 ? 'experience' : 'experiences';
  return `<p class="section-sub">${numberWord(rows.length)} curated ${noun} across sport. Each one built around access that general tickets cannot provide.</p>`;
}

// Empty state: what a list shows when no row is current, in a wrapper that
// spans the whole card grid. A plain sentence renders as that sentence and the
// enquiry button. An object may add an intro and a grid of labelled items above
// the closing sentence.
function renderEmptyState(list) {
  const state = typeof list.empty === 'string' ? { closing: list.empty } : list.empty;
  const i = list.indent;
  const lines = [`${i}<div class="fixtures-empty">`];
  if (state.intro) {
    lines.push(`${i}  <p>${state.intro}</p>`);
  }
  if (state.items) {
    lines.push(`${i}  <div class="record-grid">`);
    for (const item of state.items) {
      lines.push(`${i}    <div class="record-item">`);
      lines.push(`${i}      <p class="record-label">${item.label}</p>`);
      lines.push(`${i}      <p class="record-text">${item.text}</p>`);
      lines.push(`${i}    </div>`);
    }
    lines.push(`${i}  </div>`);
  }
  lines.push(`${i}  <p>${state.closing}</p>`);
  lines.push(`${i}  <a href="/enquire/" class="btn btn-primary">Enquire Now</a>`);
  lines.push(`${i}</div>`);
  return lines.join('\n');
}

// ---- Registry -------------------------------------------------------------
// One entry per marker-wired list. `indent` is the leading whitespace used for
// the generated-by comment and the END marker line so the block sits neatly in
// its container.
const LISTS = [
  {
    id: 'rugby-hub',
    file: join(ROOT, 'experiences', 'rugby', 'index.html'),
    indent: '        ',
    render: renderRugbyHubCard,
    empty: {
      intro: 'Eventra has arranged rugby hospitality in South Africa and around the world. Some of what we have done so far.',
      items: [
        { label: 'Paris, 2023', text: 'In the stands at the Stade de France for South Africa against France.' },
        { label: 'Dublin, November 2025', text: 'A hosted group travelled with Springbok Frans Malherbe for Ireland against South Africa.' },
        { label: 'South Africa, 2026', text: 'Suites and tickets for rugby&rsquo;s greatest rivalry, the Springboks against the All Blacks.' },
        { label: 'Twickenham, November 2026', text: 'A group at Allianz Stadium for the Nations Championship Finals Weekend.' },
      ],
      closing: 'If there is a rugby match or tour you would like to be at, speak to us and we will help you arrange it.',
    },
    // Marker-wired regions outside the card block that are derived from the
    // same rows. `inline: true` means the replacement sits between the markers
    // on one line, with no added newlines or indentation.
    extras: [
      { id: 'rugby-hub-eyebrow', render: renderRugbyHubEyebrow, inline: true },
      { id: 'rugby-hub-heading', render: renderRugbyHubHeading, inline: true },
    ],
  },
  {
    id: 'experiences-hub',
    file: join(ROOT, 'experiences', 'index.html'),
    indent: '        ',
    render: renderRugbyHubCard,
    empty: 'No dated experiences are listed at the moment. Browse by sport below, or tell us what you have in mind.',
    extras: [
      { id: 'experiences-hub-sub', render: renderExperiencesHubSub, inline: true },
    ],
  },
];

// ---- PLAYED-PAGE PASS -----------------------------------------------------
// The list pass above drops a past fixture's CARD from the hubs. It does not
// touch the event page itself, which stays live at 200 with its own meta
// description, og:description, JSON-LD description and on-page CTA all still
// selling in the present tense. Social unfurls read those meta tags directly,
// so a played page keeps selling even after every hub card has gone — and
// `noindex` does not stop an unfurl.
//
// Each entry in data/played.json names one event page, the first date on which
// the event is past (`playedFrom`), and a list of literal find/replace edits.
//
// Two properties make this safe to land long before the date:
//   - Strict no-op while TODAY < playedFrom. Registering a future event changes
//     no rendered byte, so the entry can be reviewed and shipped in advance
//     instead of racing the lapse date.
//   - Idempotent once applied: an edit whose `replace` text is already present
//     is skipped, so the daily cron does not churn the file.
//
// An edit that matches NEITHER `find` nor `replace`, or whose `find` is not
// unique, is a hard error. That means the page has been edited away from what
// the entry was written against, and silently guessing which span was meant is
// how you corrupt a live page. Failing keeps the last-good content and surfaces
// through the workflow's documented signal (GitHub emails the repo owner).
function applyPlayedEdits(entry) {
  const file = join(ROOT, entry.file);
  const src = readFileSync(file, 'utf8');
  let next = src;
  let applied = 0;
  let already = 0;
  let skipped = 0;

  for (const edit of entry.edits) {
    const label = edit.note ? `"${edit.note}"` : `find ${JSON.stringify(edit.find.slice(0, 40))}`;
    if (next.includes(edit.replace)) {
      already += 1;
      continue;
    }
    const hits = next.split(edit.find).length - 1;
    // `optional` is ONLY for a surface that legitimately does not exist on every
    // branch, where "absent" is a real state rather than drift. sitemap.xml is
    // the live case: main carries a <lastmod> on all 76 URLs, staging on 9, so
    // the same edit must be a clean skip on one branch and a real edit on the
    // other. It stays strict about ambiguity — >1 match is still a hard error —
    // and it narrows the blind spot to "find absent AND replace absent".
    if (hits === 0 && edit.optional) {
      skipped += 1;
      continue;
    }
    if (hits !== 1) {
      throw new Error(
        `[played] ${entry.id}: edit ${label} matched ${hits} times in ${entry.file} ` +
          `(need exactly 1), and its replacement is not present either. The page has ` +
          `drifted from data/played.json — re-derive this entry's find text from the file.`
      );
    }
    next = next.replace(edit.find, edit.replace);
    applied += 1;
  }

  return { file, src, next, applied, already, skipped };
}

function processPlayed(entries) {
  const results = [];
  for (const entry of entries) {
    if (TODAY < entry.playedFrom) {
      results.push({ id: entry.id, state: 'not yet played', changed: false, detail: `plays until ${entry.playedFrom}` });
      continue;
    }
    const { file, src, next, applied, already, skipped } = applyPlayedEdits(entry);
    const skipNote = skipped ? `, ${skipped} not on this branch` : '';
    if (next === src) {
      results.push({ id: entry.id, state: 'already treated', changed: false, detail: `${already} edits in place${skipNote}` });
      continue;
    }
    if (!CHECK_ONLY) {
      writeFileSync(file, next, 'utf8');
    }
    results.push({
      id: entry.id,
      state: CHECK_ONLY ? 'WOULD TREAT' : 'treated',
      changed: true,
      detail: `${applied} applied, ${already} already in place${skipNote}`,
    });
  }
  return results;
}

// ---- Engine ---------------------------------------------------------------

function selectRows(rows) {
  const kept = rows.filter((r) => r.date == null || r.date >= TODAY);
  // Stable ascending sort by date; undated (null) rows sort last.
  return kept
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const da = a.r.date == null ? '9999-12-31' : a.r.date;
      const db = b.r.date == null ? '9999-12-31' : b.r.date;
      if (da < db) return -1;
      if (da > db) return 1;
      return a.i - b.i;
    })
    .map((x) => x.r);
}

function buildBlock(list, rows) {
  const cards = rows.length ? rows.map(list.render).join('\n\n') : renderEmptyState(list);
  const genComment =
    `${list.indent}<!-- Auto-generated from /data/fixtures.json by scripts/build-fixtures.mjs. Do not hand-edit cards between the FIXTURES markers. -->`;
  // Leading newline after START marker, generated-by note, blank line, cards,
  // blank line, then indent so the END marker keeps its own indentation.
  return `\n${genComment}\n\n${cards}\n\n${list.indent}`;
}

// Replace whatever sits between the START/END markers for `markerId`.
function replaceRegion(src, markerId, file, replacement) {
  const startMarker = `<!-- FIXTURES:${markerId} START -->`;
  const endMarker = `<!-- FIXTURES:${markerId} END -->`;

  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1) {
    throw new Error(
      `Markers for "${markerId}" not found in ${file} (need ${startMarker} … ${endMarker})`
    );
  }
  if (endIdx < startIdx) {
    throw new Error(`END marker precedes START marker for "${markerId}" in ${file}`);
  }

  return src.slice(0, startIdx + startMarker.length) + replacement + src.slice(endIdx);
}

function processList(list, data) {
  const rows = data[list.id];
  if (!Array.isArray(rows)) {
    throw new Error(`No rows for list "${list.id}" in ${DATA_FILE}`);
  }
  const src = readFileSync(list.file, 'utf8');
  const selected = selectRows(rows);

  // ---- ZERO-ROW GUARD ----
  // Every row has passed its date, so the block would render as an empty grid.
  // Abort BEFORE writing: publishing an empty "N rugby experiences" section is
  // worse than not rebuilding at all, and it would happen silently — no error,
  // no failure email — which is the exact failure mode this mechanism exists to
  // prevent. Failing here surfaces it through the workflow's documented signal
  // (GitHub emails the repo owner on workflow failure) while the page keeps its
  // last-good content. Fix by adding the next season's fixtures to
  // data/fixtures.json. A list that declares an `empty` state is exempt: it
  // renders that panel, which is a deliberate page and not an empty grid.
  if (selected.length === 0 && !list.empty) {
    throw new Error(
      `List "${list.id}" selected 0 of ${rows.length} rows — every fixture is in the past ` +
        `(today is ${TODAY} UTC). Refusing to publish an empty block in ${list.file}. ` +
        `Add upcoming fixtures to ${DATA_FILE}.`
    );
  }

  let next = replaceRegion(src, list.id, list.file, buildBlock(list, selected));

  for (const extra of list.extras ?? []) {
    const rendered = extra.render(selected);
    next = replaceRegion(
      next,
      extra.id,
      list.file,
      extra.inline ? rendered : `\n${list.indent}${rendered}\n${list.indent}`
    );
  }

  if (next === src) {
    return { id: list.id, file: list.file, changed: false, count: selected.length };
  }
  if (!CHECK_ONLY) {
    writeFileSync(list.file, next, 'utf8');
  }
  return { id: list.id, file: list.file, changed: true, count: selected.length };
}

function main() {
  const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
  let anyChanged = false;
  for (const list of LISTS) {
    const res = processList(list, data);
    anyChanged = anyChanged || res.changed;
    const state = res.changed ? (CHECK_ONLY ? 'WOULD CHANGE' : 'updated') : 'unchanged';
    console.log(`[fixtures] ${res.id}: ${state} (${res.count} rows) -> ${res.file}`);
  }
  // Played-page pass runs AFTER the lists so that a drifted event page cannot
  // stop a hub card from dropping on the same day.
  const played = JSON.parse(readFileSync(PLAYED_FILE, 'utf8')).pages ?? [];
  for (const res of processPlayed(played)) {
    anyChanged = anyChanged || res.changed;
    console.log(`[played] ${res.id}: ${res.state} (${res.detail})`);
  }

  if (CHECK_ONLY && anyChanged) {
    console.error('[build] --check: files are out of date; run: node scripts/build-fixtures.mjs');
    process.exit(1);
  }
}

main();
