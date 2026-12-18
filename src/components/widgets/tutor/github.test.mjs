// Run: node --test src/components/widgets/tutor/github.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GithubError,
  MAX_BYTES,
  buildMaterial,
  bytes,
  isReadable,
  loadRepo,
  outline,
  parseRepo,
  readFiles,
  suggested,
} from "./github.js";

// ---- a pretend GitHub ----

const reply = (status, body, h = {}) => ({
  ok: status < 400,
  status,
  headers: { get: k => h[k.toLowerCase()] ?? null },
  json: async () => {
    if (typeof body === "string") return JSON.parse(body);
    return body;
  },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

const INFO = {
  name: "app",
  owner: { login: "octo" },
  default_branch: "main",
  private: false,
  description: "An app.",
};
const TREE = {
  truncated: false,
  tree: [
    { type: "tree", path: "src" },
    { type: "blob", path: "README.md", size: 20 },
    { type: "blob", path: "src/x/a.js", size: 30 },
    { type: "blob", path: "src/x/logo.png", size: 9000 },
    { type: "blob", path: "my docs/été.md", size: 40 },
    { type: "blob", path: "img/logo.png", size: 9000 },
  ],
};

/**
 * octo/app, with the branches and tags given by full name. `routes` maps the
 * start of a path under the repo to a reply, checked before the built-in ones.
 */
function github({ heads = ["main"], tags = [], routes = {}, seen = [] } = {}) {
  return async (url, init) => {
    const path = url.replace("https://api.github.com/repos/octo/app", "");
    seen.push({ url, path, init });
    for (const [start, answer] of Object.entries(routes))
      if (path.startsWith(start))
        return typeof answer === "function" ? answer(path) : answer;
    if (path === "") return reply(200, INFO);
    const tree = path.match(/^\/git\/trees\/([^?]+)\?recursive=1$/);
    if (tree) {
      const ref = decodeURIComponent(tree[1]);
      return heads.includes(ref) || tags.includes(ref)
        ? reply(200, TREE)
        : reply(404, { message: "Not Found" });
    }
    const refs = path.match(/^\/git\/matching-refs\/(heads|tags)\/([^?]+)\?/);
    if (refs) {
      const start = decodeURIComponent(refs[2]);
      const page = Number(new URL(url).searchParams.get("page") || 1);
      const all = (refs[1] === "heads" ? heads : tags)
        .filter(n => n.startsWith(start))
        .map(n => ({ ref: `refs/${refs[1]}/${n}` }));
      return reply(200, all.slice((page - 1) * 100, page * 100));
    }
    if (path.startsWith("/contents/"))
      return reply(200, `text of ${decodeURIComponent(path.split("?")[0])}\n`);
    return reply(500, {});
  };
}

const fails = (promise, kind, message) =>
  assert.rejects(promise, e => {
    assert.ok(e instanceof GithubError, `not a GithubError: ${e}`);
    assert.equal(e.kind, kind);
    if (message instanceof RegExp) assert.match(e.message, message);
    else if (message !== undefined) assert.equal(e.message, message);
    return true;
  });

const REPO = { owner: "octo", repo: "app", ref: "main" };

// ---- 1. branch names with a slash ----

test("a branch with a slash in its name is told apart from the folder", async () => {
  const seen = [];
  const fetch = github({
    heads: ["main", "claude/socratic", "claude/socratic-tutor-lab", "claudex"],
    seen,
  });
  const repo = await loadRepo(
    "https://github.com/octo/app/tree/claude/socratic-tutor-lab/src/x",
    { fetch }
  );
  assert.equal(repo.ref, "claude/socratic-tutor-lab");
  assert.equal(repo.dir, "src/x");
  assert.deepEqual(
    repo.files.map(f => f.path),
    ["src/x/a.js"]
  );
  assert.deepEqual(
    seen.map(r => r.path),
    [
      "",
      "/git/trees/claude?recursive=1",
      "/git/matching-refs/heads/claude?per_page=100&page=1",
      "/git/trees/claude%2Fsocratic-tutor-lab?recursive=1",
    ]
  );
});

test("the longest branch that starts the link wins, and may be all of it", async () => {
  const fetch = github({ heads: ["a/b", "a/b/src", "a/bb", "a/b/src/x/y"] });
  const deep = await loadRepo("octo/app/tree/a/b/src/src/x", { fetch });
  assert.equal(deep.ref, "a/b/src");
  assert.equal(deep.dir, "src/x");
  const whole = await loadRepo("octo/app/tree/a/b", { fetch });
  assert.equal(whole.ref, "a/b");
  assert.equal(whole.dir, "");
  assert.equal(whole.files.length, 3);
});

test("a plain branch costs no extra requests", async () => {
  const seen = [];
  const repo = await loadRepo("octo/app/tree/main/src/x", {
    fetch: github({ seen }),
  });
  assert.equal(repo.ref, "main");
  assert.equal(repo.dir, "src/x");
  assert.equal(seen.length, 2);
});

test("a tag with a slash is found when no branch matches", async () => {
  const seen = [];
  const fetch = github({ tags: ["release/1.0"], seen });
  const repo = await loadRepo("octo/app/tree/release/1.0/src", { fetch });
  assert.equal(repo.ref, "release/1.0");
  assert.equal(repo.dir, "src");
  assert.ok(seen.some(r => r.path.startsWith("/git/matching-refs/heads/")));
  assert.ok(seen.some(r => r.path.startsWith("/git/matching-refs/tags/")));
});

test("a branch wins over a tag, and a missing refs list counts as empty", async () => {
  const both = await loadRepo("octo/app/tree/v/1/src", {
    fetch: github({ heads: ["v/1"], tags: ["v/1/src"] }),
  });
  assert.equal(both.ref, "v/1");
  const tagOnly = await loadRepo("octo/app/tree/v/1/src", {
    fetch: github({
      tags: ["v/1"],
      routes: { "/git/matching-refs/heads/": reply(404, {}) },
    }),
  });
  assert.equal(tagOnly.ref, "v/1");
  assert.equal(tagOnly.dir, "src");
});

test("more than a page of matching branches is read through", async () => {
  const heads = Array.from({ length: 230 }, (_, i) => `bot/job-${i}`);
  heads.push("bot/zz/last");
  const seen = [];
  const repo = await loadRepo("octo/app/tree/bot/zz/last/src", {
    fetch: github({ heads, seen }),
  });
  assert.equal(repo.ref, "bot/zz/last");
  assert.equal(seen.filter(r => r.path.includes("matching-refs")).length, 3);
});

test("no such branch or tag says so, and doesn't blame the repo", async () => {
  const fetch = github({ heads: ["main", "claude/other"] });
  await fails(
    loadRepo("octo/app/tree/claude/nope/src", { fetch }),
    "missing",
    "There is no branch or tag named claude in octo/app."
  );
  await fails(
    loadRepo("octo/app/tree/nope", { fetch, token: "t" }),
    "missing",
    "There is no branch or tag named nope in octo/app."
  );
  // Other trouble while looking the branch up is passed on as it is.
  await fails(
    loadRepo("octo/app/tree/a/b", {
      fetch: github({
        routes: { "/git/matching-refs/": reply(401, {}) },
      }),
    }),
    "auth",
    /didn't accept that token/
  );
});

// ---- 2. an empty repo ----

test("a repo with no commits says so", async () => {
  const fetch = github({
    routes: {
      "/git/trees/": reply(409, { message: "Git Repository is empty." }),
    },
  });
  await fails(
    loadRepo("octo/app", { fetch }),
    "missing",
    "That repo has no commits yet."
  );
});

// ---- 3. what GitHub's refusals mean ----

const refused = (status, body, headers) =>
  loadRepo("octo/app", {
    fetch: github({ routes: { "": reply(status, body, headers) } }),
  });

test("a missing repo and a bad token keep their wording", async () => {
  const gone = github({ routes: { "": reply(404, { message: "Not Found" }) } });
  await fails(
    loadRepo("octo/app", { fetch: gone }),
    "missing",
    /private, add a token/
  );
  await fails(
    loadRepo("octo/app", { fetch: gone, token: "t" }),
    "missing",
    "GitHub has no such repo, or the token can't read it."
  );
  await fails(refused(401, {}), "auth", /didn't accept that token/);
});

test("each kind of rate limit is a limit, with the wait when GitHub gives one", async () => {
  await fails(
    refused(403, { message: "x" }, { "retry-after": "30" }),
    "limit",
    /try again in 30 seconds\.$/
  );
  await fails(
    refused(429, {}, { "retry-after": "600" }),
    "limit",
    /try again in about 10 minutes\.$/
  );
  await fails(
    refused(403, {}, { "x-ratelimit-remaining": "0" }),
    "limit",
    /without a token is used up for this hour/
  );
  await fails(
    refused(429, {}, { "x-ratelimit-remaining": "0" }),
    "limit",
    /used up/
  );
  await fails(
    refused(403, {
      message: "You have exceeded a secondary rate limit. Please wait.",
    }),
    "limit",
    /used up/
  );
  await fails(
    refused(429, { message: "API rate limit exceeded for 1.2.3.4." }),
    "limit",
    /used up/
  );
  // The reset time stands in when there is no retry-after.
  const reset = String(Math.floor(Date.now() / 1000) + 30 * 60);
  await fails(
    refused(
      403,
      {},
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }
    ),
    "limit",
    /try again in about 30 minutes\.$/
  );
  // A date instead of a number of seconds.
  const date = new Date(Date.now() + 20_000).toUTCString();
  await fails(
    refused(403, {}, { "retry-after": date }),
    "limit",
    /try again in \d+ seconds\.$/
  );
});

test("a limit with a token doesn't suggest adding one", async () => {
  const fetch = github({
    routes: { "": reply(403, {}, { "retry-after": "1" }) },
  });
  await fails(
    loadRepo("octo/app", { fetch, token: "t" }),
    "limit",
    "GitHub's request limit is used up for now. Try again in 1 second."
  );
  const plain = github({
    routes: { "": reply(403, {}, { "x-ratelimit-remaining": "0" }) },
  });
  await fails(
    loadRepo("octo/app", { fetch: plain, token: "t" }),
    "limit",
    "GitHub's request limit is used up for now. Try again in a while."
  );
});

test("a token not authorised for single sign-on says so", async () => {
  await fails(
    refused(
      403,
      { message: "Resource protected by organization SAML enforcement." },
      { "x-github-sso": "required; url=https://github.com/orgs/x/sso" }
    ),
    "auth",
    "This token needs to be authorised for the organisation's single sign-on."
  );
});

test("any other 403 passes on what GitHub said, or says it was refused", async () => {
  await fails(
    refused(
      403,
      { message: "Resource not accessible by personal access token" },
      { "x-ratelimit-remaining": "58" }
    ),
    "auth",
    "Resource not accessible by personal access token"
  );
  await fails(refused(403, {}), "auth", "GitHub refused that request (403).");
  await fails(
    refused(403, "<html>blocked</html>"),
    "auth",
    "GitHub refused that request (403)."
  );
});

test("other failures are named by their status, and no answer is a network error", async () => {
  await fails(refused(500, {}), "other", "GitHub answered 500.");
  await fails(
    loadRepo("octo/app", {
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
    }),
    "network",
    "Couldn't reach GitHub."
  );
});

test("a 200 that isn't JSON is a GithubError, not a SyntaxError", async () => {
  await fails(
    refused(200, "<html>Sign in to your network</html>"),
    "other",
    /couldn't be read/
  );
  await fails(
    loadRepo("octo/app", {
      fetch: github({ routes: { "/git/trees/": reply(200, "oops") } }),
    }),
    "other",
    /couldn't be read/
  );
});

test("a tree that comes back without a list is an empty repo listing", async () => {
  const repo = await loadRepo("octo/app", {
    fetch: github({ routes: { "/git/trees/": reply(200, {}) } }),
  });
  assert.deepEqual(repo.files, []);
  assert.equal(repo.cut, false);
});

// ---- 4. stopping ----

// A fetch that never answers until its signal fires, as the real one does.
function hanging(seen = []) {
  return (url, init) =>
    new Promise((_, reject) => {
      seen.push({ url, init });
      init.signal?.addEventListener("abort", () =>
        reject(new DOMException("This operation was aborted", "AbortError"))
      );
    });
}

test("loadRepo stops when asked, and says Stopped rather than a network error", async () => {
  const stop = new AbortController();
  const seen = [];
  const going = loadRepo("octo/app", {
    fetch: hanging(seen),
    signal: stop.signal,
  });
  stop.abort();
  await fails(going, "aborted", "Stopped.");
  assert.equal(seen[0].init.signal, stop.signal);

  // Already stopped: nothing is sent at all.
  const none = [];
  await fails(
    loadRepo("octo/app", { fetch: hanging(none), signal: stop.signal }),
    "aborted",
    "Stopped."
  );
  assert.equal(none.length, 0);
});

test("loadRepo stops part-way, between the repo and its tree", async () => {
  const stop = new AbortController();
  const real = github();
  const fetch = (url, init) => {
    if (url.includes("/git/trees/")) {
      queueMicrotask(() => stop.abort());
      return hanging()(url, init);
    }
    return real(url, init);
  };
  await fails(
    loadRepo("octo/app", { fetch, signal: stop.signal }),
    "aborted",
    "Stopped."
  );
});

test("a stop while the body is still arriving is Stopped too", async () => {
  const stop = new AbortController();
  const fetch = async () => ({
    ...reply(200, INFO),
    json: async () => {
      stop.abort();
      throw new DOMException("aborted", "AbortError");
    },
  });
  await fails(
    loadRepo("octo/app", { fetch, signal: stop.signal }),
    "aborted",
    "Stopped."
  );
});

test("readFiles stops when asked, and asks for no more files", async () => {
  const stop = new AbortController();
  const seen = [];
  const paths = Array.from({ length: 12 }, (_, i) => `f${i}.txt`);
  const going = readFiles(REPO, paths, {
    fetch: hanging(seen),
    signal: stop.signal,
  });
  stop.abort();
  await fails(going, "aborted", "Stopped.");
  await new Promise(r => setTimeout(r, 5));
  assert.equal(seen.length, 5);
  assert.ok(seen.every(r => r.init.signal === stop.signal));
});

test("without a signal, fetch is given none", async () => {
  const seen = [];
  await loadRepo("octo/app", { fetch: github({ seen }) });
  assert.ok(seen.every(r => !("signal" in r.init)));
  assert.equal(seen[0].init.headers.Authorization, undefined);
});

// ---- 5. a file that isn't there ----

test("a file GitHub doesn't have is a missing file, not a missing repo", async () => {
  const fetch = github({
    routes: { "/contents/gone.md": reply(404, { message: "Not Found" }) },
  });
  await fails(
    readFiles(REPO, ["README.md", "gone.md"], { fetch }),
    "missing",
    "GitHub has no such file on this branch."
  );
  await fails(
    readFiles(REPO, ["gone.md"], { fetch, token: "t" }),
    "missing",
    "GitHub has no such file on this branch."
  );
});

test("readFiles keeps the order, encodes paths and the branch, and sends the token", async () => {
  const seen = [];
  const fetch = github({ seen });
  const read = await readFiles(
    { ...REPO, ref: "claude/lab" },
    ["src/a b.js", "README.md", "my docs/été.md"],
    { fetch, token: "good" }
  );
  assert.deepEqual(
    read.map(f => f.path),
    ["src/a b.js", "README.md", "my docs/été.md"]
  );
  assert.equal(read[0].text, "text of /contents/src/a b.js\n");
  assert.ok(
    seen.some(r => r.path === "/contents/src/a%20b.js?ref=claude%2Flab")
  );
  assert.ok(
    seen.every(r => r.init.headers.Authorization === "Bearer good"),
    "token on every request"
  );
  assert.equal(seen[0].init.headers.Accept, "application/vnd.github.raw+json");
  assert.deepEqual(await readFiles(REPO, [], { fetch }), []);
});

test("after one file fails, the rest aren't asked for", async () => {
  const seen = [];
  const paths = Array.from({ length: 30 }, (_, i) => `f${i}.txt`);
  const fetch = github({
    seen,
    routes: { "/contents/f0.txt": reply(404, {}) },
  });
  await fails(readFiles(REPO, paths, { fetch }), "missing");
  await new Promise(r => setTimeout(r, 5));
  assert.ok(seen.length <= 10, `${seen.length} requests`);
});

// ---- 6 and 7. folder links ----

test("a percent-encoded folder link is decoded", async () => {
  assert.deepEqual(
    parseRepo("https://github.com/octo/app/tree/main/my%20docs/%C3%A9t%C3%A9")
      .rest,
    ["main", "my docs", "été"]
  );
  // Not valid encoding: kept as it is.
  assert.deepEqual(parseRepo("octo/app/tree/main/100%/x").rest, [
    "main",
    "100%",
    "x",
  ]);
  const repo = await loadRepo(
    "https://github.com/octo/app/tree/main/my%20docs",
    { fetch: github() }
  );
  assert.equal(repo.dir, "my docs");
  assert.deepEqual(
    repo.files.map(f => f.path),
    ["my docs/été.md"]
  );
});

test("a link to one file gives that file", async () => {
  const repo = await loadRepo(
    "https://github.com/octo/app/blob/main/src/x/a.js#L3-L9",
    { fetch: github() }
  );
  assert.equal(repo.dir, "src/x/a.js");
  assert.deepEqual(repo.files, [{ path: "src/x/a.js", size: 30 }]);
});

test("a folder or file link with nothing readable under it says so", async () => {
  const fetch = github();
  await fails(
    loadRepo("octo/app/tree/main/nothere", { fetch }),
    "missing",
    "No readable files under nothere."
  );
  await fails(
    loadRepo("octo/app/tree/main/img", { fetch }),
    "missing",
    "No readable files under img."
  );
  await fails(
    loadRepo("octo/app/blob/main/src/x/logo.png", { fetch }),
    "missing",
    "No readable files under src/x/logo.png."
  );
  // A folder whose name only starts the same is not a match.
  await fails(
    loadRepo("octo/app/tree/main/sr", { fetch }),
    "missing",
    "No readable files under sr."
  );
  // The whole repo with nothing readable is still just an empty list.
  const empty = await loadRepo("octo/app", {
    fetch: github({
      routes: { "/git/trees/": reply(200, { tree: [] }) },
    }),
  });
  assert.deepEqual(empty.files, []);
});

test("loadRepo reports the repo as GitHub names it", async () => {
  const repo = await loadRepo("OCTO/App", {
    fetch: async (url, init) =>
      github()(url.replace("/repos/OCTO/App", "/repos/octo/app"), init),
  });
  assert.equal(repo.owner, "octo");
  assert.equal(repo.repo, "app");
  assert.equal(repo.ref, "main");
  assert.equal(repo.isPrivate, false);
  assert.equal(repo.description, "An app.");
  assert.deepEqual(
    repo.files.map(f => f.path),
    ["README.md", "src/x/a.js", "my docs/été.md"]
  );
  await fails(
    loadRepo("not a repo", { fetch: github() }),
    "other",
    /doesn't look like a repo/
  );
});

// ---- 8. what is worth reading ----

test("more binaries and build folders are skipped", () => {
  const skipped = [
    "model.onnx",
    "weights/best.pt",
    "weights/best.pth",
    "data/x.npy",
    "data/x.npz",
    "data/x.h5",
    "data/x.hdf5",
    "data/x.parquet",
    "release.tar",
    "docs/report.docx",
    "docs/slides.pptx",
    "docs/sheet.xlsx",
    "img/photo.heic",
    "img/PHOTO.HEIC",
    "audio/take.m4a",
    "img/logo.svgz",
    "src/Main.hi",
    "src/Main.dyn_hi",
    "src/Main.dyn_o",
    "src/Main.o",
    "bun.lockb",
    "dist-newstyle/build/x86_64/app.txt",
    "pkg/dist-newstyle/cache/plan.json",
    ".stack-work/install/x.txt",
    "sub/.stack-work/x.hs",
    "build/gen.hs",
    "node_modules/x/index.js",
    "logo.png",
    "yarn.lock",
    "app.min.js",
  ];
  for (const p of skipped) assert.equal(isReadable(p), false, p);
});

test("text stays readable, and a folder merely named like output does too", () => {
  const kept = [
    "results/run.csv",
    "notes.txt",
    "docs/index.html",
    "README.md",
    "src/ANN/Build/Common.hs",
    "src/Build/x.hs",
    "src/Dist/x.hs",
    "src/builder/x.hs",
    "rebuild/x.hs",
    "src/Out/x.hs",
    "my-dist-newstyle/x.hs",
    "stack-work/x.hs",
    "src/chi",
    "src/pt/model.py",
    "photo.heic.md",
    "logo.svg",
    "Main.hs",
    "a.hs-boot",
    "package.json",
  ];
  for (const p of kept) assert.equal(isReadable(p), true, p);
});

// ---- 9. what counts as a repo ----

test("parseRepo reads the forms a repo is written in", () => {
  const at = (owner, repo, rest = []) => ({ owner, repo, rest });
  const table = [
    ["octo/app", at("octo", "app")],
    ["  octo/app  ", at("octo", "app")],
    ["octo/app/", at("octo", "app")],
    ["octo/app.git", at("octo", "app")],
    ["github.com/octo/app", at("octo", "app")],
    ["www.github.com/octo/app", at("octo", "app")],
    ["https://github.com/octo/app", at("octo", "app")],
    ["http://github.com/octo/app/", at("octo", "app")],
    ["HTTPS://GitHub.com/octo/app", at("octo", "app")],
    ["https://github.com/octo/app.git", at("octo", "app")],
    ["https://github.com/octo/app?tab=readme-ov-file", at("octo", "app")],
    ["https://github.com/octo/app#readme", at("octo", "app")],
    ["https://github.com/octo/app/issues/3", at("octo", "app")],
    ["https://github.com/octo/app/pulls", at("octo", "app")],
    ["https://github.com/octo/app/tree/main", at("octo", "app", ["main"])],
    ["https://github.com/octo/app/tree/main/", at("octo", "app", ["main"])],
    [
      "https://github.com/octo/app/tree/main/src/x",
      at("octo", "app", ["main", "src", "x"]),
    ],
    [
      "https://github.com/octo/app/blob/main/src/a.js#L10",
      at("octo", "app", ["main", "src", "a.js"]),
    ],
    [
      "https://github.com/octo/app/tree/main//src",
      at("octo", "app", ["main", "src"]),
    ],
    ["https://github.com/octo/app/tree", at("octo", "app")],
    ["git@github.com:octo/app.git", at("octo", "app")],
    ["git@github.com:octo/app", at("octo", "app")],
    ["ssh://git@github.com/octo/app.git", at("octo", "app")],
    ["ssh://git@github.com:22/octo/app.git", at("octo", "app")],
    ["git://github.com/octo/app.git", at("octo", "app")],
    ["https://user@github.com/octo/app", at("octo", "app")],
    ["https://user:secret@github.com/octo/app.git", at("octo", "app")],
    ["<https://github.com/octo/app>", at("octo", "app")],
    ["`octo/app`", at("octo", "app")],
    ["<octo/app>", at("octo", "app")],
    ["https://github.com/octo/app.", at("octo", "app")],
    ["octo/app.", at("octo", "app")],
    ["octo/app.git.", at("octo", "app")],
    ["octo/my.repo", at("octo", "my.repo")],
    ["octo/.github", at("octo", ".github")],
    ["octo/andli28.github.io", at("octo", "andli28.github.io")],
    ["my-org_1/app_2-x", at("my-org_1", "app_2-x")],
    ["octo/login", at("octo", "login")],
    [
      "https://github.com/octo/app/tree/v1.0/.",
      at("octo", "app", ["v1.0", "."]),
    ],

    ["", null],
    [null, null],
    [undefined, null],
    ["   ", null],
    ["octo", null],
    ["octo/", null],
    ["/app", null],
    ["https://github.com/octo", null],
    ["https://github.com/", null],
    ["gitlab.com/octo/app", null],
    ["https://gitlab.com/octo/app", null],
    ["bitbucket.org/octo/app", null],
    ["https://gist.github.com/octo/abc123", null],
    ["https://raw.githubusercontent.com/octo/app/main/a.js", null],
    ["https://api.github.com/repos/octo/app", null],
    ["git@gitlab.com:octo/app.git", null],
    ["ssh://git@gitlab.com/octo/app.git", null],
    ["https://github.com.evil.com/octo/app", null],
    ["https://evil.com/github.com/octo/app", null],
    ["orgs/octo/repositories", null],
    ["https://github.com/orgs/octo/repositories", null],
    ["https://github.com/settings/tokens", null],
    ["https://github.com/marketplace/actions", null],
    ["https://github.com/features/copilot", null],
    ["https://github.com/topics/haskell", null],
    ["https://github.com/explore/email", null],
    ["https://github.com/sponsors/octo", null],
    ["https://github.com/about/careers", null],
    ["https://github.com/pricing/calculator", null],
    ["https://github.com/login/oauth", null],
    ["https://github.com/Settings/profile", null],
    ["octo/.", null],
    ["octo/..", null],
    ["octo/...", null],
    ["./app", null],
    ["../app", null],
    ["octo/.git", null],
    ["octo/app name", null],
    ["oc to/app", null],
    ["see octo/app", null],
    ["octo/app:main", null],
    ["octo\\app", null],
    ["<>", null],
    ["``", null],
  ];
  for (const [input, want] of table)
    assert.deepEqual(parseRepo(input), want, String(input));
});

// ---- 10. the file ticked to begin with ----

test("the README at the top is suggested, whatever its extension", () => {
  const f = (...paths) => paths.map(path => ({ path, size: 1 }));
  assert.deepEqual(suggested(f("a.js", "README.md")), ["README.md"]);
  assert.deepEqual(suggested(f("README.org")), ["README.org"]);
  assert.deepEqual(suggested(f("Readme.adoc")), ["Readme.adoc"]);
  assert.deepEqual(suggested(f("README")), ["README"]);
  assert.deepEqual(suggested(f("readme.markdown")), ["readme.markdown"]);
  assert.deepEqual(suggested(f("README.rst", "README.md")), ["README.rst"]);
  assert.deepEqual(suggested(f("docs/README.md", "src/a.js")), []);
  assert.deepEqual(suggested(f("READMEs.md", "README-old", "readme.d/x")), []);
  assert.deepEqual(suggested(f("NOTREADME.md", "README.md.bak/x")), []);
  assert.deepEqual(suggested([]), []);
});

// ---- 11. the outline ----

const list = (n, path, size = 1000) =>
  Array.from({ length: n }, (_, i) => ({ path: path(i), size }));
const linesOf = text => (text ? text.split("\n") : []);
const folds = text => linesOf(text).filter(l => l.endsWith(", folded)"));

test("a small list is one line a file, unchanged", () => {
  assert.equal(
    outline([
      { path: "README.md", size: 20 },
      { path: "src/a b.js", size: 30 },
    ]),
    "README.md (20 B)\nsrc/a b.js (30 B)"
  );
  assert.equal(outline([]), "");
  assert.equal(outline([{ path: "a.txt", size: 0 }]), "a.txt (0 B)");
  assert.equal(outline([{ path: "a.txt" }]), "a.txt (0 B)");
});

test("a full data folder is folded so the source still shows", () => {
  const files = [
    ...list(50, i => `results/run${i}.csv`),
    { path: "src/Main.hs", size: 2000 },
    { path: "src/Lib.hs", size: 3000 },
  ];
  const text = outline(files, 10);
  assert.equal(
    text,
    "src/Main.hs (2 KB)\nsrc/Lib.hs (3 KB)\nresults/ (50 files, 50 KB, folded)"
  );
  // More than 20 files of data in one folder fold even when all would fit.
  assert.equal(outline(files, 100), text);
  assert.equal(outline(files), text);
});

test("twenty data files in a folder stay, twenty-one fold; source never folds for bulk", () => {
  assert.equal(linesOf(outline(list(20, i => `results/r${i}.csv`))).length, 20);
  assert.equal(
    outline(list(21, i => `results/r${i}.csv`)),
    "results/ (21 files, 21 KB, folded)"
  );
  assert.equal(linesOf(outline(list(300, i => `src/M${i}.hs`))).length, 300);
  // Files at the top of the repo are never folded.
  assert.equal(linesOf(outline(list(50, i => `r${i}.csv`))).length, 50);
});

test("code under a top-level results or data folder counts as data", () => {
  for (const top of [
    "results",
    "data",
    "logs",
    "output",
    "outputs",
    "fixtures",
    "snapshots",
    "__snapshots__",
    "Results",
  ])
    assert.equal(
      outline(list(30, i => `${top}/probe${i}.hs`)),
      `${top}/ (30 files, 30 KB, folded)`,
      top
    );
  // Only at the top: src/data/*.hs is source like any other.
  assert.equal(linesOf(outline(list(30, i => `src/data/M${i}.hs`))).length, 30);
});

test("the 5,004-file repo keeps its source and docs and stays within the cap", () => {
  const files = [];
  for (let i = 0; i < 2000; i++)
    for (let j = 0; j < (i % 2 ? 3 : 2); j++)
      files.push({
        path: `aaa/pkg${String(i).padStart(4, "0")}/f${j}.txt`,
        size: 100,
      });
  for (const path of [
    "README.md",
    "src/Main.hs",
    "src/Lib.hs",
    "zdocs/report.md",
  ])
    files.push({ path, size: 5000 });
  assert.equal(files.length, 5004);
  for (const order of [
    files,
    [...files].sort((a, b) => (a.path < b.path ? -1 : 1)),
    [...files].reverse(),
  ]) {
    const lines = linesOf(outline(order));
    assert.ok(lines.length <= 400, `${lines.length} lines`);
    for (const want of [
      "README.md (5 KB)",
      "src/Main.hs (5 KB)",
      "src/Lib.hs (5 KB)",
      "zdocs/report.md (5 KB)",
      "aaa/ (5000 files, 500 KB, folded)",
    ])
      assert.ok(lines.includes(want), want);
    assert.equal(lines.length, 5);
    assert.ok(!lines.some(l => l.startsWith("(and ")));
  }
});

test("data is folded before source: 300 source files all keep their lines", () => {
  const files = [
    ...list(300, i => `src/Mod${i}.hs`),
    ...list(150, i => `results/run${i}.txt`),
  ];
  const lines = linesOf(outline(files, 400));
  assert.deepEqual(folds(lines.join("\n")), [
    "results/ (150 files, 150 KB, folded)",
  ]);
  assert.equal(lines.length, 301);
  for (let i = 0; i < 300; i++)
    assert.ok(lines.includes(`src/Mod${i}.hs (1 KB)`), `src/Mod${i}.hs`);
});

test("small data folders fold before any source when over the cap", () => {
  // No folder is bulky, so nothing folds until the cap forces it.
  const files = [
    ...list(15, i => `src/M${i}.hs`),
    ...list(10, i => `notes/a/n${i}.txt`),
    ...list(12, i => `notes/b/n${i}.txt`),
    ...list(5, i => `lib/L${i}.hs`),
  ];
  assert.equal(linesOf(outline(files, 100)).length, 42);
  // Over by a little: the fullest data folder alone goes.
  assert.deepEqual(folds(outline(files, 40)), [
    "notes/b/ (12 files, 12 KB, folded)",
  ]);
  assert.deepEqual(folds(outline(files, 30)), [
    "notes/a/ (10 files, 10 KB, folded)",
    "notes/b/ (12 files, 12 KB, folded)",
  ]);
  // Both folded and still over: notes/ itself before any source.
  assert.deepEqual(folds(outline(files, 21)), [
    "notes/ (22 files, 22 KB, folded)",
  ]);
  // Then source, fullest first.
  assert.deepEqual(folds(outline(files, 20)), [
    "src/ (15 files, 15 KB, folded)",
    "notes/ (22 files, 22 KB, folded)",
  ]);
  assert.deepEqual(linesOf(outline(files, 3)), [
    "src/ (15 files, 15 KB, folded)",
    "notes/ (22 files, 22 KB, folded)",
    "lib/ (5 files, 5 KB, folded)",
  ]);
});

test("a folded folder counts everything beneath it, nested folders too", () => {
  const files = [
    { path: "README.md", size: 10 },
    ...list(30, i => `out/a/x${i}.csv`, 1000),
    ...list(40, i => `out/a/deep/er/y${i}.csv`, 2000),
    ...list(5, i => `out/b/z${i}.csv`, 3000),
    { path: "out/top.csv", size: 500 },
    { path: "src/Main.hs", size: 7 },
  ];
  // Under the cap: only a bulky folder with nothing spread out beneath it
  // goes, where its first file was.
  assert.deepEqual(linesOf(outline(files)), [
    "README.md (10 B)",
    ...list(30, i => `out/a/x${i}.csv`).map(f => `${f.path} (1 KB)`),
    "out/a/deep/er/ (40 files, 80 KB, folded)",
    ...list(5, i => `out/b/z${i}.csv`).map(f => `${f.path} (3 KB)`),
    "out/top.csv (500 B)",
    "src/Main.hs (7 B)",
  ]);
  // Over it: the whole of out/ becomes one line with every file counted.
  assert.deepEqual(linesOf(outline(files, 4)), [
    "README.md (10 B)",
    "out/ (76 files, 126 KB, folded)",
    "src/Main.hs (7 B)",
  ]);
});

test("a folder with a folded folder and files of its own folds once it must", () => {
  const files = [
    ...list(3, i => `pkg/data/d${i}.csv`),
    ...list(3, i => `pkg/more/d${i}.csv`),
    { path: "pkg/note.txt", size: 1000 },
    { path: "main.py", size: 1 },
  ];
  assert.equal(linesOf(outline(files, 8)).length, 8);
  assert.deepEqual(linesOf(outline(files, 6)), [
    "pkg/data/ (3 files, 3 KB, folded)",
    ...list(3, i => `pkg/more/d${i}.csv`).map(f => `${f.path} (1 KB)`),
    "pkg/note.txt (1 KB)",
    "main.py (1 B)",
  ]);
  assert.deepEqual(linesOf(outline(files, 2)), [
    "pkg/ (7 files, 7 KB, folded)",
    "main.py (1 B)",
  ]);
});

test("folders of one file each fold into their parent, and a lone file keeps its name", () => {
  // 500 folders with one file each: no folder saves a line alone.
  const files = [
    ...list(500, i => `runs/r${i}/out.txt`),
    { path: "src/Main.hs", size: 1 },
    { path: "docs/only/guide.md", size: 2000 },
  ];
  assert.deepEqual(linesOf(outline(files)), [
    "runs/ (500 files, 500 KB, folded)",
    "src/Main.hs (1 B)",
    "docs/only/guide.md (2 KB)",
  ]);
  // A chain of folders down to one folded folder shows the deepest name.
  const chain = [
    ...list(30, i => `a/b/c/x${i}.csv`),
    ...list(450, i => `m${i}.py`, 1),
  ];
  const lines = linesOf(outline(chain));
  assert.equal(lines[0], "a/b/c/ (30 files, 30 KB, folded)");
  assert.equal(lines.at(-1), "(and 51 more lines)");
  assert.equal(lines.length, 401);
});

test("the cap is never passed by more than the one closing line", () => {
  const cases = [
    list(1000, i => `f${i}.txt`),
    list(1000, i => `f${i}.hs`),
    [...list(600, i => `f${i}.txt`), ...list(600, i => `d${i % 7}/g${i}.hs`)],
    list(3000, i => `a${i % 50}/b${i % 13}/c${i % 3}/f${i}.rs`),
    list(900, i => `d${i}/f.txt`),
    list(900, i => `d${i}/e/f.hs`),
  ];
  for (const files of cases)
    for (const max of [1, 2, 7, 50, 400]) {
      const lines = linesOf(outline(files, max));
      const closing = lines.filter(l => /^\(and \d+ more lines\)$/.test(l));
      assert.ok(closing.length <= 1);
      assert.ok(lines.length - closing.length <= max, `${lines.length}`);
      if (closing.length) assert.equal(lines.at(-1), closing[0]);
    }
  // The closing line says how many were dropped.
  const flat = linesOf(outline(list(1000, i => `f${i}.txt`)));
  assert.equal(flat.length, 401);
  assert.equal(flat.at(-1), "(and 600 more lines)");
  // It is the last resort: anything that can fold does so first.
  const mixed = linesOf(
    outline([...list(300, i => `lib/m${i}.py`), ...list(500, i => `f${i}.py`)])
  );
  assert.equal(mixed[0], "lib/ (300 files, 300 KB, folded)");
  assert.equal(mixed.at(-1), "(and 101 more lines)");
  // Folders of one file can't save a line, so the files keep their names.
  const nested = linesOf(outline(list(900, i => `d${i}/e/f.hs`)));
  assert.equal(nested.length, 401);
  assert.equal(nested[0], "d0/e/f.hs (1 KB)");
  assert.equal(nested.at(-1), "(and 500 more lines)");
});

test("every file is accounted for in the lines, whatever the shape", () => {
  let seed = 7;
  const rand = n => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const exts = ["hs", "txt", "csv", "md", "json", "py"];
  for (let round = 0; round < 30; round++) {
    const files = [];
    const count = 20 + rand(1500);
    for (let i = 0; i < count; i++) {
      const depth = rand(5);
      const parts = [];
      for (let d = 0; d < depth; d++) parts.push(`d${rand(4)}`);
      parts.push(`f${i}.${exts[rand(exts.length)]}`);
      files.push({ path: parts.join("/"), size: rand(5000) });
    }
    const max = 5 + rand(400);
    const lines = linesOf(outline(files, max));
    let covered = 0;
    let cutOff = 0;
    const seen = new Set();
    for (const line of lines) {
      assert.ok(!seen.has(line), `twice: ${line}`);
      seen.add(line);
      const fold = line.match(/^(.+)\/ \((\d+) files, .+, folded\)$/);
      const more = line.match(/^\(and (\d+) more lines\)$/);
      if (fold) {
        const inside = files.filter(f => f.path.startsWith(`${fold[1]}/`));
        assert.equal(Number(fold[2]), inside.length, line);
        assert.ok(inside.length > 1, line);
        covered += inside.length;
      } else if (more) cutOff = Number(more[1]);
      else covered += 1;
    }
    assert.ok(lines.length <= max + 1);
    if (cutOff) assert.equal(lines.length, max + 1);
    else assert.equal(covered, files.length, `round ${round}`);
  }
});

test("20,000 files are outlined quickly", () => {
  const files = [];
  for (let i = 0; i < 20_000; i++) {
    const a = i % 40;
    const b = (i * 7) % 61;
    const ext = a < 10 ? "hs" : a < 20 ? "txt" : "csv";
    files.push({
      path:
        i % 9 === 0
          ? `pkg${a}/f${i}.${ext}`
          : `pkg${a}/sub${b}/deep${i % 3}/f${i}.${ext}`,
      size: i,
    });
  }
  outline(files.slice(0, 2000)); // warm up
  const start = performance.now();
  const lines = linesOf(outline(files));
  const took = performance.now() - start;
  assert.ok(lines.length <= 400, `${lines.length} lines`);
  assert.ok(took < 200, `${took.toFixed(0)} ms`);

  // And the worst shape for a rescanning rule: thousands of tiny folders.
  const tiny = list(20_000, i => `all/p${i >> 1}/f${i}.txt`, 10);
  const begun = performance.now();
  assert.equal(outline(tiny), "all/ (20000 files, 200 KB, folded)");
  const tinyTook = performance.now() - begun;
  assert.ok(tinyTook < 200, `${tinyTook.toFixed(0)} ms`);
});

// ---- the rest still works ----

test("the material names the repo, lists it and gives the files", () => {
  const repo = {
    ...REPO,
    dir: "src",
    description: "An app.",
    files: [
      { path: "README.md", size: 20 },
      { path: "src/a.js", size: 1400 },
    ],
  };
  const text = buildMaterial(repo, [{ path: "src/a.js", text: "let a;\n\n" }]);
  assert.match(text, /^GitHub repository octo\/app, branch main, folder src\./);
  assert.match(
    text,
    /Files in the repo:\nREADME\.md \(20 B\)\nsrc\/a\.js \(1 KB\)/
  );
  assert.match(text, /===== src\/a\.js =====\nlet a;$/);
  assert.equal(bytes(840), "840 B");
  assert.equal(bytes(12_300), "12 KB");
  assert.equal(bytes(1_400_000), "1.4 MB");
  assert.equal(MAX_BYTES, 120_000);
  const e = new GithubError("x");
  assert.equal(e.kind, "other");
  assert.ok(e instanceof Error);
});

test("a big folder of source in a language the list doesn't know stays spread out", () => {
  const files = [
    { path: "pubspec.yaml", size: 10 },
    ...Array.from({ length: 30 }, (_, i) => ({
      path: `lib/w${i}.dart`,
      size: 100,
    })),
  ];
  assert.equal(outline(files).split("\n").length, 31);
});
