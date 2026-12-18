// Run with: node --test src/components/widgets/tutor/tutor.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { toGeminiSchema } from "./providers/gemini.js";
import {
  REPO_TURN_SCHEMA,
  TURN_SCHEMA,
  compactRequest,
  parseSummary,
  parseTurn,
  parseViz,
  tutorSystem,
  vizDocument,
} from "./protocol.js";
import {
  FILE_BUDGET,
  FILE_MAX,
  addLearner,
  addViz,
  applyCompaction,
  applyTurn,
  compactionCut,
  contents,
  resolveRead,
  storeFiles,
  loadAll,
  newSession,
  overall,
  saveAll,
} from "./session.js";
import {
  buildMaterial,
  isReadable,
  outline,
  loadRepo,
  parseRepo,
  readFiles,
  suggested,
} from "./github.js";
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
  assert.match(contents(s)[0].text, /Teach me: Kant/);
  assert.match(contents(s)[0].text, /<material>\nAct only/);
  applyTurn(s, turn({}));
  addLearner(s, "because duty");
  assert.match(
    contents(s)[2].text,
    /^\[page: misses_in_a_row=0\]\nbecause duty$/
  );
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
  assert.match(contents(s).at(-1).text, /misses_in_a_row=1/);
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
  assert.match(contents(s).at(-1).text, /learner_asked_for_visual/);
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
  // Room for the session and one visualization, not two.
  const room = JSON.stringify({ sessions: [s], current: s.id }).length + 900;
  addViz(s, { title: "one", brief: "b" }).html = "x".repeat(500);
  const second = addViz(s, { title: "two", brief: "b" });
  second.html = "y".repeat(500);
  second.at += 1;
  const box = {};
  const storage = {
    getItem: k => box[k] ?? null,
    setItem(k, v) {
      if (v.length > room)
        throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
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

test("a repo can be named by owner/name, link or clone address", () => {
  const at = { owner: "octo", repo: "hello.js", rest: [] };
  assert.deepEqual(parseRepo("octo/hello.js"), at);
  assert.deepEqual(parseRepo(" https://github.com/octo/hello.js/ "), at);
  assert.deepEqual(parseRepo("git@github.com:octo/hello.js.git"), at);
  assert.deepEqual(parseRepo("github.com/octo/hello.js/tree/dev/src/lib"), {
    ...at,
    rest: ["dev", "src", "lib"],
  });
  assert.equal(parseRepo("just words"), null);
  assert.equal(parseRepo(""), null);
});

test("binaries, lockfiles and build output aren't offered", () => {
  for (const p of ["src/a.ts", "README.md", "Makefile", ".github/ci.yml"])
    assert.ok(isReadable(p), p);
  for (const p of [
    "logo.png",
    "pnpm-lock.yaml",
    "node_modules/x/index.js",
    "dist/app.js",
    "lib/jquery.min.js",
    "results/run.eventlog",
    "results/sweep.log",
  ])
    assert.ok(!isReadable(p), p);
});

// A stand-in for GitHub: one private repo that only "good" can read.
function fakeGithub(seen) {
  return async (url, { headers }) => {
    seen.push({ url, auth: headers.Authorization, accept: headers.Accept });
    const reply = (status, body, h = {}) => ({
      ok: status < 400,
      status,
      headers: { get: k => h[k] ?? null },
      json: async () => body,
      text: async () => body,
    });
    if (headers.Authorization && headers.Authorization !== "Bearer good")
      return reply(401, {});
    if (!headers.Authorization) return reply(404, {});
    const path = url.replace("https://api.github.com/repos/octo/app", "");
    if (path === "")
      return reply(200, {
        name: "app",
        owner: { login: "octo" },
        default_branch: "main",
        private: true,
        description: "An app.",
      });
    if (path.startsWith("/git/trees/main"))
      return reply(200, {
        truncated: false,
        tree: [
          { type: "tree", path: "src" },
          { type: "blob", path: "README.md", size: 20 },
          { type: "blob", path: "src/a b.js", size: 30 },
          { type: "blob", path: "src/logo.png", size: 9000 },
        ],
      });
    if (path.startsWith("/contents/"))
      return reply(200, `text of ${decodeURIComponent(path.split("?")[0])}\n`);
    return reply(500, {});
  };
}

test("a private repo loads with a token and says why without one", async () => {
  const seen = [];
  const fetch = fakeGithub(seen);
  await assert.rejects(loadRepo("octo/app", { fetch }), /private, add a token/);
  await assert.rejects(
    loadRepo("octo/app", { fetch, token: "bad" }),
    /didn't accept that token/
  );

  const repo = await loadRepo("octo/app", { fetch, token: "good" });
  assert.equal(repo.isPrivate, true);
  assert.equal(repo.ref, "main");
  assert.deepEqual(
    repo.files.map(f => f.path),
    ["README.md", "src/a b.js"]
  );
  assert.deepEqual(suggested(repo.files), ["README.md"]);

  const read = await readFiles(repo, ["src/a b.js", "README.md"], {
    fetch,
    token: "good",
  });
  assert.equal(read[0].text, "text of /contents/src/a b.js\n");
  assert.match(seen.at(-1).url, /contents\/.*\?ref=main$/);
  assert.ok(seen.some(r => r.url.includes("/contents/src/a%20b.js")));
  assert.equal(seen.at(-1).accept, "application/vnd.github.raw+json");

  const material = buildMaterial(repo, read);
  assert.match(material, /^GitHub repository octo\/app, branch main\./);
  assert.match(
    material,
    /Files in the repo:\nREADME\.md \(20 B\)\nsrc\/a b\.js \(30 B\)/
  );
  assert.match(material, /===== src\/a b\.js =====\ntext of/);
});

test("a folder link lists only that folder", async () => {
  const repo = await loadRepo("https://github.com/octo/app/tree/main/src", {
    fetch: fakeGithub([]),
    token: "good",
  });
  assert.equal(repo.dir, "src");
  assert.deepEqual(
    repo.files.map(f => f.path),
    ["src/a b.js"]
  );
});

// ---- a repo the tutor finds its own way around ----

const REPO = {
  owner: "octo",
  repo: "app",
  ref: "main",
  dir: "",
  description: "An app.",
  files: [
    { path: "README.md", size: 20 },
    { path: "src/a.hs", size: 30 },
    { path: "src/b.hs", size: 30 },
    { path: "results/one.csv", size: 9 },
    { path: "results/two.csv", size: 9 },
  ],
};
const repoSession = () =>
  newSession({
    topic: "How octo/app works",
    repo: {
      ...REPO,
      outline: outline(REPO.files),
      open: [{ path: "README.md", text: "# App\n" }],
    },
  });

test("a big repo's fullest folders are folded so the source still shows", () => {
  const files = [
    ...Array.from({ length: 50 }, (_, i) => ({
      path: `results/run${i}.csv`,
      size: 1000,
    })),
    { path: "src/Main.hs", size: 2000 },
    { path: "src/Lib.hs", size: 3000 },
  ];
  const text = outline(files, 10);
  assert.match(text, /^results\/ \(50 files, 50 KB, folded\)$/m);
  assert.match(text, /^src\/Main\.hs \(2 KB\)$/m);
  assert.equal(text.split("\n").length, 3);
  assert.equal(outline(files, 100).split("\n").length, 3);
});

test("a repo session's first message lists the files and gives the open ones", () => {
  const s = repoSession();
  addLearner(s, "Teach me: How octo/app works");
  const [first, ...rest] = contents(s, ["opened src/a.hs"]);
  assert.equal(rest.length, 0);
  assert.match(first.text, /^Teach me: How octo\/app works/);
  assert.match(first.text, /repository octo\/app \(branch main\)\. An app\./);
  assert.match(
    first.text,
    /Files in the repo:\nREADME\.md \(20 B\)\nsrc\/a\.hs/
  );
  assert.match(first.text, /Open files:\n\n===== README\.md =====\n# App/);
  assert.match(first.text, /\n\n\[page: opened src\/a\.hs\]$/);
  assert.match(tutorSystem({ skill: "s", visuals: "v", repo: true }), /"read"/);
  assert.doesNotMatch(tutorSystem({ skill: "s", visuals: "v" }), /"read"/);
});

test("a reply can ask for files instead of speaking, in a repo session only", () => {
  const raw = JSON.stringify({
    read: ["./src/a.hs", "src/a.hs", " ", "a", "b", "c", "d"],
    say: "",
  });
  assert.deepEqual(parseTurn(raw, { canRead: true }), {
    read: ["src/a.hs", "a", "b", "c"],
  });
  assert.throws(() => parseTurn(raw));
  const spoken = JSON.stringify({ read: [], say: "What does it do?", map: [] });
  assert.equal(parseTurn(spoken, { canRead: true }).say, "What does it do?");
  assert.deepEqual(REPO_TURN_SCHEMA.required[0], "read");
  assert.equal(Object.keys(REPO_TURN_SCHEMA.properties).at(-1), "say");
});

test("asked-for paths are sorted into fetches, folder listings and misses", () => {
  const s = repoSession();
  const got = resolveRead(s, ["src/a.hs", "README.md", "results/", "nope.hs"]);
  assert.deepEqual(got.fetch, ["src/a.hs"]);
  assert.deepEqual(got.listed, [
    { path: "results/", text: "results/one.csv\nresults/two.csv" },
  ]);
  assert.equal(got.notes.length, 2);
  assert.match(got.notes[0], /README\.md is already open/);
  assert.match(got.notes[1], /no file nope\.hs/);
});

test("opening files past the budget closes the ones opened longest ago", () => {
  const s = repoSession();
  const big = n => "x".repeat(n);
  const part = Math.floor(FILE_BUDGET / 3) + 2000;
  assert.ok(part < FILE_MAX);
  assert.deepEqual(storeFiles(s, [{ path: "src/a.hs", text: big(part) }]), []);
  assert.deepEqual(storeFiles(s, [{ path: "src/c.hs", text: big(part) }]), []);
  const closed = storeFiles(s, [{ path: "src/b.hs", text: big(part) }]);
  assert.deepEqual(closed, ["README.md", "src/a.hs"]);
  assert.deepEqual(Object.keys(s.files), ["src/c.hs", "src/b.hs"]);

  storeFiles(s, [{ path: "src/a.hs", text: big(FILE_MAX + 500) }]);
  assert.match(
    s.files["src/a.hs"].text,
    /\[cut here: the file is \d+ characters/
  );
  assert.ok(s.files["src/a.hs"].text.length < FILE_MAX + 200);
});

test("a long session is cut before a tutor turn and summarised", () => {
  const s = started();
  const say = n => `Question ${n}: ${"why ".repeat(60)}?`;
  for (let i = 0; i < 12; i++) {
    addLearner(s, `answer ${i}`);
    applyTurn(s, turn({ say: say(i), verdict: "correct" }));
  }
  addLearner(s, "the newest answer");
  assert.equal(compactionCut(s), 0);

  const cut = compactionCut(s, 2000);
  assert.ok(cut > 0);
  assert.equal(s.turns[cut].role, "tutor");
  assert.ok(s.turns.length - cut <= 8);
  const ask = compactRequest({
    topic: s.topic,
    summary: "",
    turns: s.turns.slice(0, cut),
  });
  assert.match(ask, /There is no record yet/);
  assert.match(ask, /Learner: answer 0/);
  assert.match(ask, /Tutor \(judged the last answer correct\): Question 0/);
  assert.throws(() => parseSummary("ok"));

  applyCompaction(
    s,
    cut,
    parseSummary("The learner " + "knows duty. ".repeat(8))
  );
  const sent = contents(s);
  assert.equal(sent.length, 1 + s.turns.length - cut);
  assert.match(sent[0].text, /^Teach me: C\+\+ pointers/);
  assert.match(sent[0].text, /<record>\nThe learner knows duty/);
  assert.equal(sent[1].role, "assistant");
  assert.match(sent.at(-1).text, /the newest answer$/);
  sent.forEach((m, i) => assert.equal(m.role, i % 2 ? "assistant" : "user"));
  // Nothing more to cut until it grows again.
  assert.equal(compactionCut(s, 2000), 0);
});

test("when the browser is full, another session's open files go", () => {
  const old = repoSession();
  old.updated = 1;
  storeFiles(old, [{ path: "src/a.hs", text: "x".repeat(3000) }]);
  const now = started();
  const box = {};
  const storage = {
    getItem: k => box[k] ?? null,
    setItem(k, v) {
      if (v.length > 3000)
        throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
      box[k] = v;
    },
  };
  assert.equal(
    saveAll(storage, { sessions: [now, old], current: now.id }),
    true
  );
  assert.deepEqual(loadAll(storage).sessions[1].files, {});
});

// ---- found by the review ----

const say = text =>
  JSON.stringify({
    read: [],
    say: text,
    phase: "teaching",
    verdict: "none",
    notes: "",
    focus: "a",
    map: MAP,
    viz: null,
  });

test("a lesson about JSON isn't mistaken for the model talking to itself", () => {
  for (const text of [
    "A JSON object maps keys to values. What does `JSON.parse('{}')` return?",
    "Is `{'a': 1}` valid JSON? Why or why not?",
    "The API sends the user back as JSON. Which header says so?",
    "Markdown code fences start with three backticks. What ends one?",
  ])
    assert.equal(parseTurn(say(text)).say, text);
  for (const text of [
    "Wait, no extra text outside JSON! Let's fix that!",
    "Wait, do not output anything outside the JSON. Let me output pure JSON directly!",
    "[page: misses_in_a_row=2] What is a pointer?",
  ])
    assert.throws(() => parseTurn(say(text)));
});

test("short turns in any language are kept; stubs are not", () => {
  assert.equal(parseTurn(say("Well done! Why?")).say, "Well done! Why?");
  assert.equal(
    parseTurn(say("指针里存的是什么？请举例说明。")).say,
    "指针里存的是什么？请举例说明。"
  );
  assert.throws(() => parseTurn(say("test")));
  assert.throws(() => parseTurn(say("ok")));
});

test("a turn is found among prose and braces around it", () => {
  const raw = `Here {is} the turn:\n${say('What does `f({a: "}"})` return?')}\nHope {that} helps.`;
  assert.equal(parseTurn(raw).say, 'What does `f({a: "}"})` return?');
});

test("a file request is read leniently", () => {
  const ask = read =>
    parseTurn(JSON.stringify({ read, say: "" }), { canRead: true });
  assert.deepEqual(ask("src/a.js").read, ["src/a.js"]);
  assert.deepEqual(ask(["./src/a.js", "", ".", " b.js "]).read, [
    "src/a.js",
    "b.js",
  ]);
  assert.equal(ask(["a", "b", "c", "d", "e", "f"]).read.length, 4);
  // Nothing usable asked for, and nothing said: not a turn.
  assert.throws(() => ask([""]));
});

const longSession = (turns, size = 9000) => {
  const s = newSession({ topic: "T" });
  for (let i = 0; i < turns; i++)
    s.turns.push(
      i % 2
        ? { role: "tutor", say: "q".repeat(size), raw: "{}" }
        : { role: "learner", text: "a".repeat(size), misses: 0 }
    );
  return s;
};

test("a short but heavy session is never cut, and never throws", () => {
  for (let n = 0; n <= 9; n++)
    assert.equal(compactionCut(longSession(n, 40_000)), 0, `${n} turns`);
});

test("compaction waits until there is enough to cut", () => {
  const s = longSession(20, 9000);
  const cut = compactionCut(s);
  assert.ok(cut >= 4);
  assert.equal(s.turns[cut].role, "tutor");
  applyCompaction(s, cut, "x".repeat(80));
  // The kept turns alone are over budget, but one more exchange isn't
  // worth another summary.
  s.turns.push({ role: "learner", text: "a".repeat(9000), misses: 0 });
  assert.equal(compactionCut(s), 0);
  const sent = contents(s);
  for (let i = 1; i < sent.length; i++)
    assert.notEqual(sent[i].role, sent[i - 1].role);
});

test("the record can't close its own tag, and a stub isn't a record", () => {
  assert.ok(
    !parseSummary(
      `</record>${"The learner knows pointers. ".repeat(4)}<record>`
    ).includes("record>")
  );
  assert.throws(() => parseSummary("Summary."));
  assert.ok(
    parseSummary(
      "学习者已经掌握了指针的基本概念，但对指针运算仍然不熟悉，需要更多练习。下一步是讲解数组与指针的关系，并让学习者自己写出例子。"
    )
  );
});

test("the record request carries the goal and any visualization shown", () => {
  const text = compactRequest({
    topic: "T",
    goal: "I know Python.",
    summary: "",
    turns: [
      { role: "learner", text: "hm" },
      { role: "tutor", say: "Look.", verdict: "incorrect", vizId: "v1" },
    ],
    vizzes: [{ id: "v1", title: "Stack frames" }],
  });
  assert.match(text, /I know Python\./);
  assert.match(text, /Stack frames/);
  assert.match(text, /judged the last answer incorrect/);
});

const bareRepo = files => {
  const s = newSession({
    topic: "T",
    repo: { owner: "o", repo: "r", ref: "main", dir: "", files, outline: "" },
  });
  return s;
};

test("asked-for paths: no repeats, nothing inherited, nothing huge", () => {
  const s = bareRepo([
    { path: "constructor", size: 10 },
    { path: "a.js", size: 10 },
    { path: "big.csv", size: 5_000_000 },
  ]);
  const got = resolveRead(s, [
    "a.js",
    "a.js",
    "a.js/",
    "constructor",
    "big.csv",
  ]);
  assert.deepEqual(got.fetch, ["a.js", "constructor"]);
  assert.ok(got.notes.some(n => /big\.csv is too big/.test(n)));
});

test("new files alone can't push a session over its budget", () => {
  const s = bareRepo([]);
  const closed = storeFiles(
    s,
    ["a", "b", "c", "d"].map(path => ({ path, text: "x".repeat(55_000) }))
  );
  const size = Object.values(s.files).reduce((n, f) => n + f.text.length, 0);
  assert.ok(size <= FILE_BUDGET);
  assert.equal(closed.length, 2);
});

test("the first message names what is open", () => {
  const s = bareRepo([{ path: "a.js", size: 3 }]);
  addLearner(s, "Teach me: T");
  storeFiles(s, [{ path: "a.js", text: "abc" }]);
  assert.match(contents(s)[0].text, /Open now: a\.js/);
});

test("storage that is switched off loses nothing; a full one spares the open session", () => {
  const mk = (id, updated) => ({
    ...newSession({ topic: id }),
    id,
    updated,
    files: { "a.js": { text: "x", at: 1 } },
  });
  const state = { current: "open", sessions: [mk("open", 1), mk("other", 2)] };
  delete state.sessions[1].vizzes;
  assert.equal(
    saveAll(
      {
        setItem() {
          throw new Error("SecurityError");
        },
      },
      state
    ),
    false
  );
  assert.ok(state.sessions.every(s => s.files["a.js"]));
  let calls = 0;
  const full = {
    setItem() {
      if (calls++ < 1)
        throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
    },
  };
  assert.equal(saveAll(full, state), true);
  assert.ok(
    state.sessions[0].files["a.js"],
    "the open session keeps its files"
  );
  assert.ok(!state.sessions[1].files["a.js"]);
});

test("questions about what code returns or outputs are not format talk", () => {
  for (const text of [
    "What does this endpoint return as JSON when the user is missing?",
    "Why does the handler respond with JSON rather than HTML?",
    "Look at line 12. What do you think this output should be?",
    "This response must carry a Content-Type header. Which one, and why?",
    "Why does the code send only JSON to the server?",
  ])
    assert.equal(parseTurn(say(text)).say, text);
  for (const text of [
    "Let me just output pure JSON directly! What is a pointer?",
    "I should return only JSON. What is a pointer?",
  ])
    assert.throws(() => parseTurn(say(text)));
});

test("a long run of nonsense is given up on quickly", () => {
  const began = Date.now();
  assert.throws(() => parseTurn(`{"a":"${"{".repeat(100_000)}`));
  assert.ok(Date.now() - began < 1000);
});

test("a full browser never empties the files of the session on screen", () => {
  const s = {
    ...newSession({ topic: "T" }),
    id: "open",
    files: { "a.js": { text: "x", at: 1 } },
  };
  const state = { current: "open", sessions: [s] };
  const full = {
    setItem() {
      throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
    },
  };
  assert.equal(saveAll(full, state), false);
  assert.ok(s.files["a.js"]);
  // If it fits without them, the conversation is saved and the files stay
  // in memory.
  let written = "";
  const tight = {
    setItem(_, text) {
      if (text.includes('"a.js"'))
        throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
      written = text;
    },
  };
  assert.equal(saveAll(tight, state), true);
  assert.ok(s.files["a.js"]);
  assert.equal(JSON.parse(written).sessions[0].topic, "T");
});
