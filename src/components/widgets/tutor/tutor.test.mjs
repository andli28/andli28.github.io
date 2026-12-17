// Run with: node --test src/components/widgets/tutor/tutor.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { toGeminiSchema } from "./providers/gemini.js";
import {
  TURN_SCHEMA,
  parseTurn,
  parseViz,
  tutorSystem,
  vizDocument,
} from "./protocol.js";
import {
  addLearner,
  addViz,
  applyTurn,
  contents,
  loadAll,
  newSession,
  overall,
  saveAll,
} from "./session.js";
import { renderMarkdown } from "./markdown.js";
import {
  activeKey,
  addKey,
  replaceKey,
  loadKeys,
  maskKey,
  removeKey,
  tryOrder,
  withKeys,
} from "./keys.js";

const MAP = [
  { id: "a", name: "Addresses", level: 2 },
  { id: "b", name: "Arithmetic", level: 1 },
];
const turn = over =>
  parseTurn(
    JSON.stringify({
      say: "What does this print?",
      phase: "teaching",
      verdict: "none",
      focus: "a",
      map: MAP,
      viz: null,
      notes: "",
      ...over,
    })
  );
const started = () => {
  const s = newSession({ topic: "C++ pointers" });
  addLearner(s, "");
  applyTurn(s, turn({ phase: "diagnostic" }));
  addLearner(s, "no idea");
  applyTurn(s, turn({ verdict: "incorrect" }));
  return s;
};

test("parseTurn forgives fences and clamps levels", () => {
  const t = parseTurn(
    'Sure:\n```json\n{"say":"What is it?","phase":"x","verdict":"y","focus":"a","map":[{"id":"a","name":"A","level":9}],"notes":""}\n```'
  );
  assert.equal(t.say, "What is it?");
  assert.equal(t.phase, "teaching");
  assert.equal(t.verdict, "none");
  assert.equal(t.map[0].level, 5);
  assert.equal(t.viz, null);
  assert.throws(() => parseTurn("not json"));
  assert.throws(() => parseTurn('{"say":""}'));
});

test("the opening message carries topic and material, later ones the count", () => {
  const s = newSession({ topic: "Kant", material: "Act only..." });
  addLearner(s, "");
  assert.match(s.turns[0].sent, /Teach me: Kant/);
  assert.match(s.turns[0].sent, /<material>\nAct only/);
  applyTurn(s, turn({}));
  addLearner(s, "because duty");
  assert.match(s.turns[2].sent, /^\[page: misses_in_a_row=0\]\nbecause duty$/);
  assert.deepEqual(
    contents(s).map(c => c.role),
    ["user", "assistant", "user"]
  );
});

test("misses in the diagnostic don't count", () => {
  const s = started();
  assert.equal(s.misses, 0);
});

test("two misses in a row force a visualization and reset the count", () => {
  const s = started();
  addLearner(s, "5?");
  let r = applyTurn(s, turn({ verdict: "incorrect" }));
  assert.equal(r.viz, null);
  assert.equal(s.misses, 1);
  assert.match(s.turns.at(-1).raw, /"viz":null/);
  addLearner(s, "6?");
  assert.match(s.turns.at(-1).sent, /misses_in_a_row=1/);
  r = applyTurn(s, turn({ verdict: "partial" }));
  assert.equal(r.viz.forced, true);
  assert.equal(r.viz.title, "Addresses");
  assert.equal(s.misses, 0);
  // the model is told a visualization was shown
  assert.match(s.turns.at(-1).raw, /"viz":\{"title":"Addresses"/);
});

test("the tutor's own visualization is used as is", () => {
  const s = started();
  addLearner(s, "5?");
  applyTurn(s, turn({ verdict: "incorrect" }));
  addLearner(s, "6?");
  const r = applyTurn(
    s,
    turn({ verdict: "incorrect", viz: { title: "Stack", brief: "Show it." } })
  );
  assert.deepEqual(r.viz, { title: "Stack", brief: "Show it.", forced: false });
});

test("a correct answer or a new focus clears the count", () => {
  let s = started();
  addLearner(s, "5?");
  applyTurn(s, turn({ verdict: "incorrect" }));
  addLearner(s, "7");
  applyTurn(s, turn({ verdict: "correct" }));
  assert.equal(s.misses, 0);

  s = started();
  addLearner(s, "5?");
  applyTurn(s, turn({ verdict: "incorrect", focus: "b" }));
  assert.equal(s.misses, 0);
});

test("asking for a visual gets one even if the tutor forgets", () => {
  const s = started();
  addLearner(s, "show me", { askedForVisual: true });
  assert.match(s.turns.at(-1).sent, /learner_asked_for_visual/);
  const r = applyTurn(s, turn({}));
  assert.equal(r.viz.forced, true);
});

test("level changes are reported once the diagnostic is over", () => {
  const s = started();
  addLearner(s, "7");
  const r = applyTurn(
    s,
    turn({
      verdict: "correct",
      map: [
        { id: "a", name: "Addresses", level: 3 },
        { id: "b", name: "Arithmetic", level: 1 },
      ],
    })
  );
  assert.deepEqual(r.changes, [{ id: "a", name: "Addresses", from: 2, to: 3 }]);
  assert.equal(overall(s.map), 40);
});

test("saving drops old visualizations when the browser is full", () => {
  const s = started();
  addViz(s, { title: "one", brief: "b" }).html = "x".repeat(500);
  const second = addViz(s, { title: "two", brief: "b" });
  second.html = "y".repeat(500);
  second.at += 1;
  const box = {};
  const storage = {
    getItem: k => box[k] ?? null,
    setItem(k, v) {
      if (v.length > 2400) throw new Error("full");
      box[k] = v;
    },
  };
  assert.equal(saveAll(storage, { sessions: [s], current: s.id }), true);
  const back = loadAll(storage);
  assert.equal(back.sessions[0].vizzes[0].html, "");
  assert.equal(back.sessions[0].vizzes[1].html.length, 500);
});

test("the system prompt holds the skill, the addition and the format", () => {
  const sys = tutorSystem({
    skill: "---\nname: x\n---\n# Socratic Tutor\nbody",
    visuals: "# Addition",
  });
  assert.ok(sys.startsWith("# Socratic Tutor"));
  assert.match(sys, /# Addition/);
  assert.match(sys, /misses_in_a_row/);
});

test("parseViz keeps the body and its styles", () => {
  assert.equal(parseViz("```html\n<div>hi</div>\n```"), "<div>hi</div>");
  assert.equal(
    parseViz(
      "<!doctype html><html><head><style>a{}</style></head><body><p>x</p></body></html>"
    ),
    "<style>a{}</style><p>x</p>"
  );
  assert.throws(() => parseViz("sorry, no"));
  const doc = vizDocument("<p>x</p>", { dark: true, token: "t1" });
  assert.match(doc, /default-src 'none'/);
  assert.match(doc, /<p>x<\/p>/);
});

test("markdown escapes, formats and leaves money alone", () => {
  assert.equal(
    renderMarkdown("<b>hi</b> **bold** and `a<b`"),
    "<p>&lt;b&gt;hi&lt;/b&gt; <strong>bold</strong> and <code>a&lt;b</code></p>"
  );
  assert.equal(
    renderMarkdown("- one\n- *two*\n\n1. x"),
    "<ul><li>one</li><li><em>two</em></li></ul><ol><li>x</li></ol>"
  );
  assert.equal(
    renderMarkdown("```cpp\nint *p = &x;\n```"),
    '<pre><code data-lang="cpp">int *p = &amp;x;</code></pre>'
  );
  const math = (t, d) => `<m d=${d}>${t}</m>`;
  assert.equal(
    renderMarkdown("so $x^2$ costs $5 and $10", math),
    "<p>so <m d=false>x^2</m> costs $5 and $10</p>"
  );
  assert.equal(
    renderMarkdown("$$\na+b\n$$", math),
    '<div class="st-math"><m d=true>a+b</m></div>'
  );
  assert.equal(renderMarkdown("snake_case_name"), "<p>snake_case_name</p>");
});

// ---- keys ----

const box = () => {
  const data = {};
  return {
    data,
    getItem: k => data[k] ?? null,
    setItem: (k, v) => (data[k] = v),
    removeItem: k => delete data[k],
  };
};
const quota = () => Object.assign(new Error("limit"), { kind: "quota" });

test("the old single key is carried over", () => {
  const storage = box();
  storage.setItem("tutor:key", "AAAA1111");
  storage.setItem("tutor:model", "gemini-x");
  const state = loadKeys(storage);
  assert.equal(state.keys.length, 1);
  assert.equal(state.keys[0].model, "gemini-x");
  assert.equal(activeKey(state).key, "AAAA1111");
  assert.equal(storage.getItem("tutor:key"), null);
  assert.equal(loadKeys(storage).keys.length, 1);
});

test("adding the same key twice updates it, removing moves the active key", () => {
  const state = loadKeys(box());
  const a = addKey(state, { key: " k-one ", model: "m" });
  addKey(state, { key: "k-one", label: "Personal" });
  const b = addKey(state, { key: "k-two", model: "m" });
  assert.equal(state.keys.length, 2);
  assert.equal(a.label, "Personal");
  assert.equal(b.label, "Key 2");
  assert.equal(maskKey(b.key), "…-two");
  removeKey(state, a.id);
  assert.equal(state.active, b.id);
});

test("a key out of quota hands over to the next, which becomes active", async () => {
  const state = loadKeys(box());
  const a = addKey(state, { key: "k-one", model: "m" });
  addKey(state, { key: "k-none" }); // no model chosen: never tried
  const c = addKey(state, { key: "k-three", model: "m" });
  const seen = [];
  const r = await withKeys(state, async e => {
    seen.push(e.key);
    if (e === a) throw quota();
    return "ok";
  });
  assert.deepEqual(seen, ["k-one", "k-three"]);
  assert.equal(r.value, "ok");
  assert.equal(r.skipped[0].entry, a);
  assert.equal(state.active, c.id);
  // next time it starts from the one that worked, and wraps round
  assert.deepEqual(
    tryOrder(state).map(k => k.key),
    ["k-three", "k-one"]
  );
});

test("other errors don't burn through the keys, and switching can be off", async () => {
  const state = loadKeys(box());
  addKey(state, { key: "k-one", model: "m" });
  addKey(state, { key: "k-two", model: "m" });
  let calls = 0;
  await assert.rejects(
    withKeys(state, async () => {
      calls++;
      throw Object.assign(new Error("offline"), { kind: "network" });
    }),
    /offline/
  );
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(
    withKeys(state, async () => {
      calls++;
      throw quota();
    }),
    e => e.tried === 2
  );
  assert.equal(calls, 2);

  state.auto = false;
  calls = 0;
  await assert.rejects(
    withKeys(state, async () => {
      calls++;
      throw quota();
    })
  );
  assert.equal(calls, 1);
});

test("keys carry a provider; the same key under two providers is two keys", () => {
  const storage = box();
  storage.setItem(
    "tutor:keys",
    JSON.stringify({ keys: [{ id: "a", label: "Old", key: "k", model: "m" }] })
  );
  const state = loadKeys(storage);
  assert.equal(state.keys[0].provider, "gemini");
  const c = addKey(state, {
    key: "sk-ant-1",
    provider: "anthropic",
    model: "m",
  });
  addKey(state, { key: "sk-ant-1", provider: "openai", model: "m" });
  assert.equal(c.provider, "anthropic");
  assert.equal(state.keys.length, 3);
});

test("a turn that talks about its own format is thrown out", () => {
  const say = s =>
    JSON.stringify({
      say: s,
      phase: "teaching",
      verdict: "none",
      focus: "a",
      map: [],
      notes: "",
    });
  assert.throws(() =>
    parseTurn(say("Wait—no extra text outside JSON! Let's fix that!"))
  );
  assert.throws(() => parseTurn(say("[page: misses_in_a_row=1] What is x?")));
  // a lesson about JSON itself is fine
  assert.equal(
    parseTurn(say("In JSON, what separates a key from its value?")).verdict,
    "none"
  );
});

test("the turn schema converts to Gemini's dialect", () => {
  const g = toGeminiSchema(TURN_SCHEMA);
  assert.equal(g.type, "OBJECT");
  assert.equal(g.propertyOrdering.at(-1), "say");
  assert.equal(g.propertyOrdering[0], "verdict");
  assert.equal(g.properties.viz.nullable, true);
  assert.equal(g.properties.viz.type, "OBJECT");
  assert.equal(g.properties.map.items.properties.level.type, "INTEGER");
  assert.equal(g.properties.verdict.enum.length, 4);
  assert.equal("additionalProperties" in g, false);
});

test('a stub such as "test" is thrown out, a short real turn is kept', () => {
  const turn = say =>
    JSON.stringify({ verdict: "partial", phase: "teaching", map: [], say });
  assert.throws(() => parseTurn(turn("test")), /stub/);
  assert.throws(() => parseTurn(turn("  ok.  ")), /stub/);
  assert.equal(parseTurn(turn("Why is that?")).say, "Why is that?");
});

test("a refused key is flagged until it works or is replaced", async () => {
  const state = { keys: [], active: null, auto: true };
  const a = addKey(state, { key: "aaaa", model: "m", provider: "gemini" });
  const b = addKey(state, { key: "bbbb", model: "m", provider: "anthropic" });
  const refuse = Object.assign(new Error("no"), { kind: "key" });
  await withKeys(state, async e => {
    if (e === a) throw refuse;
    return "ok";
  });
  assert.equal(a.dead, true);
  assert.equal(b.dead, undefined);
  assert.equal(state.active, b.id);

  const same = replaceKey(state, {
    key: "cccc",
    model: "m2",
    provider: "gemini",
  });
  assert.equal(same, a);
  assert.equal(a.key, "cccc");
  assert.equal(a.dead, undefined);
  assert.equal(state.keys.length, 2);

  a.dead = true;
  state.active = a.id;
  await withKeys(state, async () => "ok");
  assert.equal(a.dead, undefined);
});
