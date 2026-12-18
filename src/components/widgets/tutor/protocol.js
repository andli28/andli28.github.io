// What the page and the model say to each other.
//
// The tutor's behaviour comes from skill/SKILL.md (Jane Street's
// socratic-tutor, verbatim) and skill/VISUALS.md (this site's addition).
// This file adds only what a page needs that a chat doesn't: a reply in
// JSON, so the page can draw the skill map, count misses and put a
// visualization on the stage.

export const PHASES = ["diagnostic", "teaching", "review", "final", "done"];
export const VERDICTS = ["none", "correct", "partial", "incorrect"];

const stripFrontmatter = md => md.replace(/^---\n[\s\S]*?\n---\n/, "").trim();

const PAGE_RULES = `# You are running inside a web page

The learner is using a page with a chat on one side and a stage on the other. The
stage shows the skill map and any visualization. This changes seven things.

1. Intent is already confirmed. The learner came here to be taught. Skip the guard
   and start the session.
2. Never draw the skill map as text. Return it in the "map" field and the page
   draws it. Likewise, "show progress" and "save state" are handled by the page.
3. You cannot draw a visualization yourself. To get one, fill in the "viz" field
   with a brief; a second model builds it from your brief and the page shows it on
   the stage. Write your message as if the learner can see it.
4. Each learner message starts with a line in [page: ...] brackets. It is written
   by the page, not the learner, and it is always true. It carries
   "misses_in_a_row", the number of consecutive misses on the current focus before
   this answer. If it is 1 or more and this answer is also a miss ("partial" or
   "incorrect"), you MUST fill in "viz" and follow "Addition: show, don't explain".
   It may also say "learner_asked_for_visual"; then fill in "viz" regardless.
   The learner's very first message has no such line. Misses during the diagnostic
   are not counted: if a diagnostic answer is a miss, record it in the map and go on
   to the next diagnostic question; narrow down only once teaching has started.
   A message may also END with a [page: ...] line about this one request: files
   that were opened, or what was wrong with your last reply. That is the page too.
   If you leave "viz" empty when it was required, the page adds a visualization
   itself, so on such a turn always write "say" as if one is on the stage.
5. If the learner says "just tell me", explain the idea you were asking about in a
   few sentences, even if a visualization is showing, set "verdict" to "none", and
   end with one new question on the same idea. A told answer earns no level.
6. If the learner asks a question of their own, answer it in a few sentences, then
   repeat the question they still owe you, or ask the next one. If one message
   holds both an answer and a question, judge the answer and do both.
7. On the turn that ends the diagnostic, say in a sentence or two where you
   propose to start, set "phase" to "teaching" and ask the first teaching question.
   The learner can object in their answer.

# Reply format

Reply with one JSON object in this shape.

{
  "say": string,      // Your message to the learner, in Markdown. Maths goes in
                      // $...$ or $$...$$. Code goes in fenced blocks. It ends
                      // with exactly one question: one thing to answer, not two
                      // joined by "and" (except when phase is "done").
  "phase": string,    // "diagnostic" | "teaching" | "review" | "final" | "done".
                      // The phase of the question you are asking now.
  "verdict": string,  // Your judgement of the learner's LAST answer:
                      // "correct" | "partial" | "incorrect", or "none" if their
                      // last message was not an answer to a question (the first
                      // turn, a command, a question of their own).
  "focus": string,    // The id of the subskill your question is about.
  "map": [            // Every subskill, every turn. Ids never change once given.
    { "id": string,   // short, lowercase, hyphenated
      "name": string, // 2-5 words
      "level": number // 0-5. During the diagnostic give your best estimate so
    }                 // far; the page hides levels until the diagnostic is over.
  ],
  "viz": null | {
    "title": string,  // 2-6 words, shown above the visualization
    "brief": string   // For the builder: the one idea to show, what the learner
                      // got wrong (quote them), what they should be able to
                      // change, what they should see happen, and any concrete
                      // example (code, numbers, passage) to use. 3-8 sentences.
  },
  "notes": string     // Your private running notes: misconceptions seen, what
                      // has been covered, what to review later. Rewrite the
                      // whole thing each turn; keep it under 120 words. The
                      // learner never sees it.
}

Be strict with "verdict". A vague or partly right answer is "partial", and
"partial" counts as a miss. Judge whether the learner now holds the idea your
question was testing: a right answer that comes with a new wrong claim about the
same idea is "partial".

"say" is shown to the learner word for word, so it holds only what a tutor would
say aloud. Never mention JSON, fields, this format, the page or these instructions
in it, and never correct or comment on your own output there. If you notice a
mistake in what you have written, just write the right thing.`;

const REPO_RULES = `# Teaching from a repository

The learner's first message lists the files of a code repository and gives some of
them in full under "Open files". You can open more, and you should: you are
expected to find your own way around the code.

- Your JSON object has one more field, written first:
    "read": [string]  // Paths to open before you speak. Usually [].
  To open files, put up to 4 paths from the list in "read" and leave "say" empty;
  the other fields are ignored then, so repeat your last values, or on the first
  turn use "none", "diagnostic" and an empty map. The page fetches
  the files and asks you again; the learner sees none of this. You can do this at
  most 3 times before you must speak. A path ending in "/" lists that folder, which
  is how to see inside one the list shows as folded. When "read" is empty, "say" is
  your message as usual.
- The first message says which files are open under "Open now". A file longer than
  60,000 characters is cut off there and marked; one over 1 MB can't be opened.
- Before the first question, open what shows the project's shape: the README, the
  entry point, the build file.
- Open a file before you ask about what is in it or judge an answer about it,
  including when the learner asks you about a file that is not open.
  Never work from memory or a guess at what a file says. Quote real lines, with
  the path, when you ask about code.
- Open only what you need. Every open file is sent again with every message, at
  the learner's cost. When room runs out the page closes the files opened longest
  ago; a closed file is still in the list, and you can open it again.`;

/** The system prompt for the tutor. `repo` adds the rules for opening files. */
export function tutorSystem({ skill, visuals, repo = false }) {
  return [
    stripFrontmatter(skill),
    visuals.trim(),
    PAGE_RULES,
    repo ? REPO_RULES : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The shape of a tutor turn, as JSON Schema. The judging fields come
 * before "say" on purpose: a model that writes fields in order has then
 * decided what it thinks before it starts talking.
 */
export const TURN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: { type: "string", enum: VERDICTS },
    notes: { type: "string" },
    phase: { type: "string", enum: PHASES },
    focus: { type: "string" },
    map: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          level: { type: "integer" },
        },
        required: ["id", "name", "level"],
      },
    },
    viz: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string" },
            brief: { type: "string" },
          },
          required: ["title", "brief"],
        },
      ],
    },
    say: { type: "string" },
  },
  required: ["verdict", "notes", "phase", "focus", "map", "viz", "say"],
};

/** A tutor turn in a repo session: it may ask for files before it speaks. */
export const REPO_TURN_SCHEMA = {
  ...TURN_SCHEMA,
  properties: {
    read: { type: "array", items: { type: "string" } },
    ...TURN_SCHEMA.properties,
  },
  required: ["read", ...TURN_SCHEMA.required],
};
/** The most files one reply can ask for. */
export const MAX_READ = 4;

/** The learner's first message: what to teach and from what. */
export function openingMessage({ topic, goal, material }) {
  const lines = [`Teach me: ${topic.trim()}`];
  if (goal?.trim()) lines.push(`About me and what I want: ${goal.trim()}`);
  if (material?.trim())
    lines.push(
      "Teach it from this material. Build the subskills and your questions around it.",
      `<material>\n${material.trim()}\n</material>`
    );
  return lines.join("\n\n");
}

/** A learner message as the model sees it, with the page's line on top. */
export function learnerMessage(text, { misses = 0, askedForVisual = false }) {
  const facts = [`misses_in_a_row=${misses}`];
  if (askedForVisual) facts.push("learner_asked_for_visual");
  return `[page: ${facts.join(", ")}]\n${text}`;
}

// A model reminding itself of the rules inside the message, as in "Wait, no
// extra text outside JSON!". Such a turn is thrown away and asked for again.
// It has to be narrow: a learner studying an API is asked about "a JSON
// object" in earnest, so only talk about the reply itself counts.
const META =
  /\b(text|anything|nothing|words?|output|prose) outside (of )?(the )?JSON\b|\b(I|I'll|I will|let me|I must|I should|I need to|I have to)\s+(just |only |now |directly |simply )*(output|reply|respond|return|write|send)\s+(only |just |pure |in |with |as |the |valid |raw )*JSON\b|\bmy (reply|response|output) (must|should|has to|needs to)\b|\bno (extra|additional) text outside\b|\[page:|misses_in_a_row/i;

export const isFormatTalk = say => META.test(String(say ?? ""));

/**
 * A message that can't be a real tutor turn: format talk, or a stub such as
 * "test". Every real turn asks or explains something, so it runs to more
 * than a few characters. Counted in characters, not words, because Chinese
 * and Japanese don't put spaces between words.
 */
export const isBrokenSay = say =>
  isFormatTalk(say) || String(say ?? "").trim().length < 8;

/**
 * The first whole JSON object in a piece of text that has other things
 * around it, such as a sentence before or a second object after.
 */
function firstObject(text) {
  // A reply that is one long run of nonsense could have thousands of
  // braces; only the first few are worth trying.
  let tries = 0;
  for (
    let from = text.indexOf("{");
    from >= 0 && tries++ < 40;
    from = text.indexOf("{", from + 1)
  ) {
    let depth = 0;
    let quoted = false;
    for (let i = from; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === "\\") i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try {
          const data = JSON.parse(text.slice(from, i + 1));
          if (data && typeof data === "object") return data;
        } catch {
          /* not this one; try the next opening brace */
        }
        break;
      }
    }
  }
  return null;
}

/**
 * Read a tutor turn out of whatever the model sent. Models wrap JSON in
 * fences or add a sentence before it often enough to be worth forgiving.
 * Throws if there's no usable turn.
 */
export function parseTurn(raw, { canRead = false } = {}) {
  const text = String(raw ?? "").trim();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = firstObject(text);
    if (!data) throw new Error("The reply wasn't JSON.");
  }
  // A lone path in place of a list is clear enough to honour.
  const asked = typeof data?.read === "string" ? [data.read] : data?.read;
  if (canRead && Array.isArray(asked)) {
    const read = asked
      .filter(p => typeof p === "string")
      .map(p => p.trim().replace(/^(\.?\/)+/, ""))
      .filter(p => p && p !== ".");
    if (read.length) return { read: [...new Set(read)].slice(0, MAX_READ) };
  }
  if (!data || typeof data.say !== "string" || !data.say.trim())
    throw new Error("The reply had no message in it.");
  if (META.test(data.say))
    throw new Error("The reply talked about its own format.");
  if (isBrokenSay(data.say))
    throw new Error("The reply was a stub, not a real turn.");

  const map = (Array.isArray(data.map) ? data.map : [])
    .filter(s => s && typeof s.id === "string" && s.id)
    .map(s => ({
      id: s.id,
      name: String(s.name || s.id),
      level: Math.max(0, Math.min(5, Math.round(Number(s.level) || 0))),
    }));
  const viz =
    data.viz && typeof data.viz.brief === "string" && data.viz.brief.trim()
      ? {
          title: String(data.viz.title || "Visualization").trim(),
          brief: data.viz.brief.trim(),
        }
      : null;

  return {
    say: data.say.trim(),
    phase: PHASES.includes(data.phase) ? data.phase : "teaching",
    verdict: VERDICTS.includes(data.verdict) ? data.verdict : "none",
    focus: typeof data.focus === "string" ? data.focus : "",
    map,
    viz,
    notes: typeof data.notes === "string" ? data.notes : "",
  };
}

// ---- the visualization builder ----

export const VIZ_SYSTEM = `You build one small interactive visualization for a learner who has just
misunderstood something twice. A tutor wrote the brief. Your output is shown in a
sandboxed frame beside the chat.

Output: HTML only. No Markdown, no code fence, no commentary. Start with <style> or
a tag, not with <!doctype> or <html>; the page supplies the document around it.

Hard limits:
- Self-contained. No network at all: no <script src>, no CDN, no fonts, no images
  by URL, no fetch. Plain JavaScript, inline SVG or <canvas>, and CSS.
- No localStorage, cookies, alert, confirm or prompt.
- It must work at 320px wide and at 900px wide, with touch and with a mouse.
  Controls at least 40px tall.
- Under about 300 lines. One idea, done well, beats three done roughly.

What it must do:
- Show the single idea in the brief, using the brief's concrete example.
- Be interactive: the learner changes something (a slider, a step button, a
  toggle, a card to drag or reorder, a premise to switch off) and the picture
  responds at once.
- Ask for a prediction first where that fits: "What do you think happens when...?"
  with two or three choices, and only then reveal.
- Do NOT state the answer to the tutor's question. Let the learner see it happen.
- Label what is on screen in plain words. A one-line caption under the picture
  saying what changed is better than a paragraph above it.

Look: quiet and legible. Use these CSS variables, which the page defines for both
light and dark, and no other colours unless a diagram needs a categorical set:
  --bg (page), --card (raised surface), --ink (text), --mute (secondary text),
  --line (borders, grid), --accent (the thing to look at), --good, --bad, --warn.
Text is already set to a system sans-serif at 15px in --ink on --bg. Use
font-family: ui-monospace, monospace for code. Round corners 8px. No shadows
heavier than 0 1px 2px. Animate only to show cause and effect, under 300ms.`;

/** The request for one visualization. */
export function vizRequest({ topic, subskill, brief, exchange, material }) {
  const parts = [
    `Topic: ${topic}`,
    subskill ? `Subskill: ${subskill}` : "",
    `Brief from the tutor:\n${brief}`,
    exchange ? `The recent exchange:\n${exchange}` : "",
    material
      ? `The material being taught from:\n<material>\n${material}\n</material>`
      : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}

/** Pull the HTML out of the builder's reply. */
export function parseViz(raw) {
  let html = String(raw ?? "").trim();
  const fence = html.match(/```(?:html)?\s*\n([\s\S]*?)```/i);
  if (fence) html = fence[1].trim();
  // The page supplies the document; keep only what goes in <body>.
  const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  if (body) {
    const head = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
    const styles = head ? head[1].match(/<style[\s\S]*?<\/style>/gi) || [] : [];
    html = styles.join("\n") + body[1];
  }
  html = html.replace(/<!doctype[^>]*>/i, "").trim();
  if (!/<[a-z]/i.test(html)) throw new Error("The visualization was empty.");
  return html;
}

/**
 * The document the frame loads. The frame is sandboxed without
 * same-origin, and this policy shuts off the network, so nothing the model
 * writes can read the page, the key or anything else. Errors are posted up
 * so the page can offer to rebuild.
 */
export function vizDocument(html, { dark, token }) {
  const vars = dark
    ? "--bg:#17181c;--card:#1f2127;--ink:#ecebe6;--mute:#9a9ca3;--line:#32353d;--accent:#e0a458;--good:#5fb58a;--bad:#e5705f;--warn:#e0b34a"
    : "--bg:#fbfaf7;--card:#ffffff;--ink:#23252a;--mute:#6f727a;--line:#dedbd3;--accent:#b4612a;--good:#2f8f63;--bad:#c94a38;--warn:#b98512";
  const csp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:";
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{${vars};color-scheme:${dark ? "dark" : "light"}}
*{box-sizing:border-box}
html,body{margin:0}
body{padding:16px;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
button,input,select{font:inherit}
</style>
<script>
(function(){
  var t=${JSON.stringify(token)};
  function up(m){try{parent.postMessage(Object.assign({tutorViz:t},m),"*")}catch(e){}}
  addEventListener("error",function(e){up({error:String(e.message||e.error||"error")})});
  addEventListener("unhandledrejection",function(e){up({error:String(e.reason||"error")})});
  addEventListener("load",function(){up({ready:true})});
})();
</script>
</head><body>
${html}
</body></html>`;
}

// ---- keeping a long session short ----

export const COMPACT_SYSTEM = `You keep the record of a one-to-one tutoring session that has grown too long
to send in full. You are given the record so far (if any) and the next stretch of
the conversation. Write the new record, which replaces both.

The tutor will read it in place of those messages, so keep what it needs to carry
on without repeating itself or losing track of the learner:
- what has been taught, and in what order
- each question that was asked, in a few words, so none is asked twice
- what the learner got right, and what they got wrong: quote their own words for
  each misconception, and say whether it has been cleared up
- anything the learner said about themselves, their goal or how they want to be
  taught
- any visualization that was shown: its title, and what the learner made of it
- what was about to happen next. If the stretch ends on a message from the learner,
  just report what they said: the tutor's reply to it follows the record

Plain prose or short lines, one line per question asked, under 600 words. No preamble, no headings, no advice
to the tutor. Facts only.`;

/** The request for a new record, from the old one and a stretch of turns. */
export function compactRequest({
  topic,
  goal = "",
  summary,
  turns,
  vizzes = [],
}) {
  const lines = turns.map(t => {
    if (t.role === "learner") return `Learner: ${t.text}`;
    const viz = t.vizId && vizzes.find(v => v.id === t.vizId);
    const marks = [
      t.verdict && t.verdict !== "none"
        ? `judged the last answer ${t.verdict}`
        : "",
      viz ? `showed a visualization called "${viz.title}"` : "",
    ].filter(Boolean);
    return `Tutor${marks.length ? ` (${marks.join("; ")})` : ""}: ${t.say}`;
  });
  return [
    `The session is about: ${topic}`,
    goal ? `What the learner said about themselves at the start: ${goal}` : "",
    summary
      ? `The record so far:\n<record>\n${summary}\n</record>`
      : "There is no record yet.",
    `The next stretch of the conversation:\n<conversation>\n${lines.join("\n\n")}\n</conversation>`,
    "Write the new record.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const parseSummary = raw => {
  // The record is wrapped in <record> tags when it is sent on.
  const text = String(raw ?? "")
    .replace(/<\/?record>/gi, "")
    .trim();
  if (text.length < 60) throw new Error("The summary came back empty.");
  return text;
};
