// FETCH CANVAS ASSIGNMENTS
//
// Reads each section's Canvas COURSE calendar feed (.ics) and writes
// canvas-assignments.js, which the to-do calendar page loads.
//
// Feed URLs come from the CANVAS_FEEDS environment variable (a GitHub
// secret) or, when you run this on your own computer, from a file named
// canvas-feeds.json next to index.html. Either way the format is:
//
//   {
//     "0012": "https://webcourses.ucf.edu/feeds/calendars/course_XXXX.ics",
//     "0034": "https://webcourses.ucf.edu/feeds/calendars/course_YYYY.ics"
//   }
//
// The keys must match the ?section= values your page already uses.
// Use course feeds only. Never your personal user_... feed.
//
// Run it with:  node scripts/fetch-canvas.mjs

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = path.join(ROOT, "canvas-assignments.js");
const LOCAL_FEEDS = path.join(ROOT, "canvas-feeds.json");
const TIME_ZONE = "America/New_York";
const DESCRIPTION_WORDS = 30;


// FEED LIST

async function loadFeeds() {
  const fromSecret = (process.env.CANVAS_FEEDS || "").trim();

  if (fromSecret) {
    return JSON.parse(fromSecret);
  }

  if (existsSync(LOCAL_FEEDS)) {
    return JSON.parse(await readFile(LOCAL_FEEDS, "utf8"));
  }

  return {};
}


// ICS PARSING

// Long lines in .ics files continue on the next line after a space.
function unfold(text) {
  return text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "");
}

function unescapeText(value) {
  return value.replace(/\\([\\;,nN])/g, (_, character) =>
    character === "n" || character === "N" ? "\n" : character
  );
}

function parseEvents(ics) {
  const events = [];
  let current = null;

  for (const line of unfold(ics).split("\n")) {
    if (line === "BEGIN:VEVENT") {
      current = {};
      continue;
    }

    if (line === "END:VEVENT") {
      if (current) events.push(current);
      current = null;
      continue;
    }

    if (!current) continue;

    const colon = line.indexOf(":");
    if (colon === -1) continue;

    const name = line.slice(0, colon).split(";")[0].toUpperCase();
    current[name] = line.slice(colon + 1);
  }

  return events;
}


// FIELD CLEANUP

// Canvas writes 11:59 p.m. deadlines as a plain date and other
// deadlines as a UTC time; both become a YYYY-MM-DD date in Orlando time.
function toDueDate(value) {
  const match = (value || "").trim().match(
    /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/
  );

  if (!match) return null;

  const [, year, month, day, hour, minute, second, utc] = match;

  if (!hour || !utc) {
    return `${year}-${month}-${day}`;
  }

  const instant = new Date(Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second)
  ));

  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(instant);
}

// "Research Journal 1 [ENC1102-27Spring 0012]" -> "Research Journal 1"
function toTitle(summary) {
  return unescapeText(summary || "")
    .replace(/\s*\[[^\]]*\]\s*$/, "")
    .trim();
}

// The feed links to the Canvas calendar; rebuild a direct assignment link.
function toAssignmentLink(feedUrl, assignmentId) {
  try {
    const url = new URL(feedUrl);
    const course = url.searchParams.get("include_contexts")?.match(/^course_(\d+)$/);

    if (course) {
      return `${url.origin}/courses/${course[1]}/assignments/${assignmentId}`;
    }

    return url.href;
  } catch {
    return null;
  }
}

function toExcerpt(description) {
  const words = unescapeText(description || "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);

  if (words.length <= DESCRIPTION_WORDS) {
    return words.join(" ");
  }

  return words.slice(0, DESCRIPTION_WORDS).join(" ") + "…";
}

// The page puts these strings into HTML, so escape them here.
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}


// ONE FEED -> LIST OF ASSIGNMENTS

function toAssignments(ics) {
  const seen = new Set();

  return parseEvents(ics)
    .map(event => {
      // Assignments only: skips calendar events and per-student overrides.
      const id = (event.UID || "").match(/^event-assignment-(\d+)$/)?.[1];
      const due = toDueDate(event.DTSTART);

      if (!id || !due || seen.has(id)) return null;
      seen.add(id);

      const link = event.URL ? toAssignmentLink(unescapeText(event.URL), id) : null;

      return {
        id,
        title: escapeHtml(toTitle(event.SUMMARY)),
        due,
        description: escapeHtml(toExcerpt(event.DESCRIPTION)),
        ...(link ? { url: link } : {})
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.due.localeCompare(b.due) || a.title.localeCompare(b.title));
}

async function fetchFeed(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "enc1102-todo-calendar" }
  });

  if (!response.ok) {
    throw new Error(`Canvas answered HTTP ${response.status}`);
  }

  const text = await response.text();

  if (!text.includes("BEGIN:VCALENDAR")) {
    throw new Error("the response was not a calendar feed (is the course published?)");
  }

  return text;
}


// MAIN

const feeds = await loadFeeds();
const sections = Object.keys(feeds);
const result = {};
const failed = [];

if (sections.length === 0) {
  console.log("No feeds configured. The page will use the task list in index.html.");
}

for (const section of sections) {
  // Section names only in the log: the feed URLs are private links.
  try {
    result[section] = toAssignments(await fetchFeed(feeds[section]));
    console.log(`Section ${section}: ${result[section].length} assignments`);
  } catch (error) {
    failed.push(section);
    console.error(`Section ${section}: could not read the feed (${error.message})`);
  }
}

if (failed.length > 0) {
  // Stop without writing, so the last good version stays in place.
  console.error(`Nothing was updated because ${failed.length} feed(s) failed.`);
  process.exit(1);
}

await writeFile(
  OUTPUT,
  "// Generated by scripts/fetch-canvas.mjs from the Canvas course calendar feeds.\n" +
  "// Do not edit by hand: it is replaced every time the script runs.\n" +
  `// Last updated: ${new Date().toISOString()}\n\n` +
  `const canvasAssignments = ${JSON.stringify(result, null, 2)};\n`
);

console.log(`Wrote ${path.relative(ROOT, OUTPUT)}`);
