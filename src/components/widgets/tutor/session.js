// A tutoring session as plain data, and the rules for moving it forward.
// No DOM and no network here, so it can be tested with node.

import { learnerMessage, openingMessage } from "./protocol.js";

export const LEVELS = [
  "unaware",
  "heard of it",
  "can follow along",
  "can do with help",
  "independent",
  "can teach it",
];
/** Misses in a row on one idea before a visualization is owed. */
export const MISSES_FOR_VISUAL = 2;
/** How many visualizations keep their HTML; older ones can be rebuilt. */
const KEPT_VISUALS = 6;
const KEY = "tutor:v1";

const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/** Open file text one session holds, in characters, before closing some. */
export const FILE_BUDGET = 150_000;
/** The most of one file that is opened. */
export const FILE_MAX = 60_000;
/** Conversation sent word for word, in characters, before it is summarised. */
export const TURN_BUDGET = 60_000;
/** Turns always kept word for word. */
const KEEP_TURNS = 8;
/** Fewer turns than this aren't worth a request to summarise. */
const MIN_CUT = 4;
/** A file bigger than this, in bytes, isn't fetched at all. */
export const FETCH_MAX = 1_000_000;

/**
 * `repo`, when given, is a repo the tutor may open files from:
 * { owner, repo, ref, dir, description, files: [{ path, size }], outline },
 * with `open`, the files to start with: [{ path, text }].
 */
export function newSession({ topic, goal = "", material = "", repo = null }) {
  const now = Date.now();
  const { open = [], ...where } = repo || {};
  const session = {
    id: uid(),
    topic: topic.trim(),
    goal: goal.trim(),
    material: material.trim(),
    created: now,
    updated: now,
    phase: "diagnostic",
    focus: "",
    map: [],
    notes: "",
    misses: 0,
    turns: [],
    vizzes: [],
    // A record of the turns before `compactedTo`, which are no longer sent.
    summary: "",
    compactedTo: 0,
  };
  if (repo) {
    session.repo = where;
    session.files = {};
    storeFiles(session, open);
  }
  return session;
}

/**
 * The conversation as the providers take it. The first message is put
 * together afresh each time: what to teach, the repo's file list and its
 * open files, and the record of any turns that are no longer sent. The
 * turns since then follow word for word. `pageNotes` are lines from the
 * page about this request, added to the last message.
 */
export function contents(session, pageNotes = []) {
  const from = session.compactedTo || 0;
  const first = [openingMessage(session)];
  if (session.repo) first.push(repoBlock(session));
  if (session.summary)
    first.push(
      "The session is long, so its earlier messages have been replaced by this record of them. Trust it, and carry on from where it leaves off without repeating what it covers.",
      `<record>\n${session.summary}\n</record>`
    );
  // The very first turn is the learner's "Teach me", which `first` replaces.
  const kept = session.turns.slice(from || 1);
  const out = [
    { role: "user", text: first.join("\n\n") },
    ...kept.map(t =>
      t.role === "learner"
        ? {
            role: "user",
            // Sessions from before this was rebuilt each time carry it.
            text:
              t.sent ??
              learnerMessage(t.text, {
                misses: t.misses ?? 0,
                askedForVisual: t.askedForVisual,
              }),
          }
        : { role: "assistant", text: t.raw }
    ),
  ];
  if (pageNotes.length) {
    const last = out[out.length - 1];
    last.text += `\n\n[page: ${pageNotes.join("; ")}]`;
  }
  return out;
}

function repoBlock(session) {
  const r = session.repo;
  const open = Object.entries(session.files || {});
  return [
    `Teach it from the GitHub repository ${r.owner}/${r.repo} (branch ${r.ref}${r.dir ? `, folder ${r.dir}` : ""}).${r.description ? ` ${r.description}` : ""}`,
    `Files in the repo:\n${r.outline}`,
    open.length
      ? `Open now: ${open.map(([path]) => path).join(", ")}\n\nOpen files:\n\n${open.map(([path, f]) => `===== ${path} =====\n${f.text}`).join("\n\n")}`
      : "No files are open yet.",
  ].join("\n\n");
}

// ---- files of a repo ----

/**
 * Sort the paths a tutor asked for into those to fetch and what to tell it
 * about the rest. A folder is answered from the file list, with no fetch.
 */
export function resolveRead(session, paths) {
  const all = session.repo?.files || [];
  const open = session.files || {};
  const fetch = [];
  const notes = [];
  const listed = [];
  const seen = new Set();
  for (const raw of paths) {
    const path = raw.replace(/\/+$/, "");
    if (seen.has(path)) continue;
    seen.add(path);
    const file = all.find(f => f.path === path);
    const under = all.filter(f => f.path.startsWith(`${path}/`));
    if (Object.hasOwn(open, path) || Object.hasOwn(open, `${path}/`))
      notes.push(`${path} is already open`);
    else if (file && file.size > FETCH_MAX)
      notes.push(
        `${path} is too big to open (${Math.round(file.size / 1000)} KB)`
      );
    else if (file) fetch.push(path);
    else if (under.length) {
      const shown = under.slice(0, 200);
      listed.push({
        path: `${path}/`,
        text:
          shown.map(f => f.path).join("\n") +
          (under.length > shown.length
            ? `\n(and ${under.length - shown.length} more)`
            : ""),
      });
    } else
      notes.push(
        `there is no file ${raw} in the list; use a path exactly as listed`
      );
  }
  return { fetch, notes, listed };
}

/**
 * Open files: keep their text, cut to size, and close the ones opened
 * longest ago if the session is over its budget. Returns the paths closed.
 */
export function storeFiles(session, files) {
  session.files ||= {};
  const now = Date.now();
  files.forEach((f, i) => {
    const text = f.text.trimEnd();
    session.files[f.path] = {
      text:
        text.length > FILE_MAX
          ? `${text.slice(0, FILE_MAX)}\n[cut here: the file is ${text.length} characters long and only the first ${FILE_MAX} are shown]`
          : text,
      at: now + i / 1000,
    };
  });
  const fresh = new Set(files.map(f => f.path));
  const size = () =>
    Object.values(session.files).reduce((n, f) => n + f.text.length, 0);
  const closed = [];
  // Older files go first; if the new ones alone are too much, the last of
  // those go too, so a session never stays over its budget.
  const entries = Object.entries(session.files);
  const order = [
    ...entries
      .filter(([path]) => !fresh.has(path))
      .sort((a, b) => a[1].at - b[1].at),
    ...entries
      .filter(([path]) => fresh.has(path))
      .sort((a, b) => b[1].at - a[1].at),
  ];
  while (size() > FILE_BUDGET && order.length) {
    const [path] = order.shift();
    delete session.files[path];
    closed.push(path);
  }
  return closed;
}

// ---- keeping a long session short ----

const sentSize = t => (t.role === "learner" ? t.text : t.raw).length;

/**
 * Where to cut a session that has outgrown its budget: the turns before the
 * returned index are to be summarised. 0 if there's nothing to do. The cut
 * falls just before a tutor turn, so what's kept still alternates.
 */
export function compactionCut(session, budget = TURN_BUDGET) {
  const from = session.compactedTo || 0;
  const live = session.turns.slice(from);
  if (live.reduce((n, t) => n + sentSize(t), 0) <= budget) return 0;
  let cut = Math.max(0, session.turns.length - KEEP_TURNS);
  while (cut < session.turns.length && session.turns[cut].role !== "tutor")
    cut++;
  // When the kept turns alone are over budget there is little left to cut;
  // don't spend a request on summarising a turn or two each time.
  return cut - from >= MIN_CUT && cut < session.turns.length ? cut : 0;
}

export function applyCompaction(session, cut, summary) {
  session.summary = summary;
  session.compactedTo = cut;
}

/** Record what the learner said, along with the page's line for the model. */
export function addLearner(session, text, { askedForVisual = false } = {}) {
  // `misses` is kept so the page's line can be written again each request.
  session.turns.push({
    role: "learner",
    text,
    misses: session.misses,
    askedForVisual,
  });
  session.updated = Date.now();
}

/** Take back the learner's last message, after a failed request. */
export function dropLastLearner(session) {
  const last = session.turns[session.turns.length - 1];
  if (last?.role === "learner") session.turns.pop();
}

const isMiss = v => v === "partial" || v === "incorrect";
const counts = phase => phase === "teaching" || phase === "review";

/**
 * Apply a parsed tutor turn. Returns what the page should react to:
 * `changes` (levels that moved) and `viz` (a visualization to build, with
 * `forced` set when the page is asking for it because the tutor didn't).
 */
export function applyTurn(session, turn) {
  const before = session.turns[session.turns.length - 1];
  const prev = { phase: session.phase, focus: session.focus };
  const hadQuestion = session.turns.some(t => t.role === "tutor");

  if (turn.verdict === "correct") session.misses = 0;
  else if (hadQuestion && counts(prev.phase) && isMiss(turn.verdict))
    session.misses += 1;

  let viz = turn.viz ? { ...turn.viz, forced: false } : null;
  if (!viz && session.misses >= MISSES_FOR_VISUAL) {
    const sub = session.map.find(s => s.id === prev.focus);
    viz = {
      title: sub ? sub.name : "A closer look",
      brief:
        "The learner has missed this idea twice in a row. Show the idea behind " +
        "the tutor's last two questions so that the learner can see for " +
        "themselves why their answers do not hold.",
      forced: true,
    };
  }
  if (before?.askedForVisual && !viz)
    viz = {
      title: "A closer look",
      brief:
        "The learner asked to see this. Show the idea behind the tutor's " +
        "current question without giving its answer away.",
      forced: true,
    };
  // A visualization, or a change of subject, starts the count again.
  if (viz || (turn.focus && turn.focus !== prev.focus)) session.misses = 0;

  const changes = [];
  if (turn.map.length) {
    const shown = prev.phase !== "diagnostic" && turn.phase !== "diagnostic";
    if (shown)
      for (const s of turn.map) {
        const old = session.map.find(o => o.id === s.id);
        if (old && old.level !== s.level)
          changes.push({
            id: s.id,
            name: s.name,
            from: old.level,
            to: s.level,
          });
      }
    session.map = turn.map;
  }
  session.phase = turn.phase;
  if (turn.focus) session.focus = turn.focus;
  session.notes = turn.notes;

  const entry = {
    role: "tutor",
    say: turn.say,
    verdict: turn.verdict,
    phase: turn.phase,
    focus: turn.focus,
    changes,
    // What goes back to the model as its own earlier reply.
    raw: JSON.stringify({
      ...(session.repo ? { read: [] } : {}),
      ...turn,
      viz: viz ? stripForced(viz) : null,
    }),
  };
  session.turns.push(entry);
  session.updated = Date.now();
  return { changes, viz, entry };
}

const stripForced = ({ title, brief }) => ({ title, brief });

/** Attach a visualization (built or still to build) to the last tutor turn. */
export function addViz(session, { title, brief }) {
  const viz = { id: uid(), title, brief, html: "", at: Date.now() };
  session.vizzes.push(viz);
  const last = [...session.turns].reverse().find(t => t.role === "tutor");
  if (last) last.vizId = viz.id;
  const withHtml = session.vizzes.filter(v => v.html);
  for (const old of withHtml.slice(0, -KEPT_VISUALS)) old.html = "";
  return viz;
}

/** The last few messages, for the visualization builder. */
export function recentExchange(session, n = 6) {
  return session.turns
    .slice(-n)
    .map(t => (t.role === "learner" ? `Learner: ${t.text}` : `Tutor: ${t.say}`))
    .join("\n\n");
}

/** Overall progress, 0-100. */
export function overall(map) {
  if (!map.length) return 0;
  return Math.round(
    (map.reduce((sum, s) => sum + s.level, 0) / (map.length * 5)) * 100
  );
}

// ---- keeping sessions in the browser ----

const isFull = e =>
  e?.name === "QuotaExceededError" ||
  e?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
  e?.code === 22 ||
  e?.code === 1014;

export function loadAll(storage) {
  try {
    const data = JSON.parse(storage.getItem(KEY) || "null");
    return {
      sessions: Array.isArray(data?.sessions) ? data.sessions : [],
      current: data?.current || null,
    };
  } catch {
    return { sessions: [], current: null };
  }
}

/**
 * Save everything. If the browser is out of room, drop what can be had
 * again until it fits: the HTML of the oldest visualizations, then open
 * files.
 */
export function saveAll(storage, state) {
  // The session on screen gives things up last.
  const age = s => (s.id === state.current ? Infinity : s.updated || 0);
  for (;;) {
    try {
      storage.setItem(KEY, JSON.stringify(state));
      return true;
    } catch (e) {
      // Only a full store is worth shedding for; if storage is switched
      // off, throwing things away would lose them and save nothing.
      if (!isFull(e)) return false;
      const heavy = state.sessions
        .flatMap(s => (s.vizzes || []).map(v => ({ v, age: age(s) })))
        .filter(x => x.v.html)
        .sort((a, b) => a.age - b.age || a.v.at - b.v.at)[0];
      if (heavy) {
        heavy.v.html = "";
        continue;
      }
      // Next, the open files of the session touched longest ago: the tutor
      // can open them again.
      // The session on screen keeps its files: the tutor is reading them.
      const full = state.sessions
        .filter(
          s => s.id !== state.current && s.files && Object.keys(s.files).length
        )
        .sort((a, b) => age(a) - age(b))[0];
      if (full) {
        full.files = {};
        continue;
      }
      // Last, write the session on screen without its files. It keeps
      // them in memory, so the tutor goes on reading; after a reload it
      // opens them again.
      try {
        storage.setItem(
          KEY,
          JSON.stringify({
            ...state,
            sessions: state.sessions.map(s =>
              s.id === state.current ? { ...s, files: {} } : s
            ),
          })
        );
        return true;
      } catch {
        return false;
      }
    }
  }
}
