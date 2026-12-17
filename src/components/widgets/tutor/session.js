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

export function newSession({ topic, goal = "", material = "" }) {
  const now = Date.now();
  return {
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
  };
}

/** The conversation in the shape Gemini wants. */
export function contents(session) {
  return session.turns.map(t =>
    t.role === "learner"
      ? { role: "user", parts: [{ text: t.sent }] }
      : { role: "model", parts: [{ text: t.raw }] }
  );
}

/** Record what the learner said, along with the page's line for the model. */
export function addLearner(session, text, { askedForVisual = false } = {}) {
  const first = session.turns.length === 0;
  const sent = first
    ? openingMessage(session)
    : learnerMessage(text, { misses: session.misses, askedForVisual });
  session.turns.push({ role: "learner", text, sent, askedForVisual });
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
    raw: JSON.stringify({ ...turn, viz: viz ? stripForced(viz) : null }),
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
 * Save everything. If the browser is out of room, drop the HTML of the
 * oldest visualizations (they can be rebuilt) until it fits.
 */
export function saveAll(storage, state) {
  for (;;) {
    try {
      storage.setItem(KEY, JSON.stringify(state));
      return true;
    } catch {
      const heavy = state.sessions
        .flatMap(s => s.vizzes)
        .filter(v => v.html)
        .sort((a, b) => a.at - b.at)[0];
      if (!heavy) return false;
      heavy.html = "";
    }
  }
}
