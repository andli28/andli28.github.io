// Reading a GitHub repo from the browser, to teach from its files.
// Public repos need nothing; a private one needs the reader's own token.

const API = "https://api.github.com";

/** The most file text one session takes, in bytes: about 30k tokens. */
export const MAX_BYTES = 120_000;
/** How many paths of the file tree the tutor is shown. */
const MAX_OUTLINE = 400;

export class GithubError extends Error {
  constructor(message, kind = "other", status = 0) {
    super(message);
    /** "auth" | "missing" | "limit" | "network" | "aborted" | "other" */
    this.kind = kind;
    /** The HTTP status GitHub answered with, or 0 if it never answered. */
    this.status = status;
  }
}

// Names GitHub keeps for parts of its own site, so they are never owners.
const RESERVED =
  /^(orgs|settings|marketplace|features|topics|explore|sponsors|about|pricing|login)$/i;

const decoded = part => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/**
 * Read "owner/repo", a github.com link or a clone address. A link to a
 * folder or file also gives `rest`: the branch, then the path under it
 * (a branch with a slash in its name takes more than one piece, which
 * loadRepo works out). Returns null if it isn't a repo.
 */
export function parseRepo(input) {
  let text = String(input ?? "")
    .trim()
    .replace(/^[<`\s]+|[>`\s]+$/g, "");
  if (!text) return null;
  text = text
    .replace(/^git@github\.com:/i, "")
    .replace(/^ssh:\/\/git@github\.com(:\d+)?\//i, "")
    .replace(/^git:\/\/github\.com\//i, "")
    .replace(/^(https?:\/\/)?([^/@\s]+@)?(www\.)?github\.com\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  const [owner, name, kind, ...rest] = text.split("/");
  if (!owner || !name || name === "." || name === "..") return null;
  const repo = name.replace(/\.$/, "").replace(/\.git$/i, "");
  // An owner has no dot: with one, it is some other site's address.
  if (!/^[\w-]+$/.test(owner) || RESERVED.test(owner)) return null;
  if (!/^[\w.-]+$/.test(repo) || repo === "." || repo === "..") return null;
  return {
    owner,
    repo,
    rest:
      kind === "tree" || kind === "blob"
        ? rest.filter(Boolean).map(decoded)
        : [],
  };
}

// Files that are no use to read: binaries, lockfiles, build output.
const SKIP_EXT =
  /\.(png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|svgz|pdf|docx|pptx|xlsx|zip|tar|gz|tgz|bz2|xz|7z|rar|jar|war|woff2?|ttf|otf|eot|mp[34]|m4a|mov|avi|webm|wav|ogg|flac|exe|dll|so|dylib|bin|o|a|hi|dyn_hi|dyn_o|class|pyc|wasm|map|lock|lockb|snap|sqlite|db|eventlog|log|psd|ai|sketch|fig|onnx|pt|pth|npy|npz|h5|hdf5|parquet)$/i;
const SKIP_NAME =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|Cargo\.lock|poetry\.lock|go\.sum|\.DS_Store)$/;
// Exact, lower-case folder names only: src/ANN/Build/ is source, not output.
const SKIP_DIR =
  /(^|\/)(node_modules|vendor|dist|dist-newstyle|\.stack-work|build|out|target|\.git|\.next|\.astro|__pycache__|\.venv|venv|coverage)\//;
const MINIFIED = /\.min\.(js|css)$/i;

export const isReadable = path =>
  !SKIP_EXT.test(path) &&
  !SKIP_NAME.test(path) &&
  !SKIP_DIR.test(path) &&
  !MINIFIED.test(path);

const stopped = () => new GithubError("Stopped.", "aborted");

/** "30 seconds", "about 5 minutes", or "" when GitHub doesn't say. */
function waitFor(res) {
  const after = res.headers.get("retry-after");
  let secs = NaN;
  if (after) {
    secs = Number(after);
    if (!Number.isFinite(secs)) secs = (Date.parse(after) - Date.now()) / 1000;
  } else if (res.headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (reset) secs = reset - Date.now() / 1000;
  }
  if (!Number.isFinite(secs)) return "";
  secs = Math.max(1, Math.ceil(secs));
  if (secs < 90) return `${secs} second${secs === 1 ? "" : "s"}`;
  const mins = Math.round(secs / 60);
  if (mins < 90) return `about ${mins} minutes`;
  return `about ${Math.round(mins / 60)} hours`;
}

/**
 * One request to GitHub. `missing` is what to say for a 404 when the repo
 * itself is known to be there, so the miss is a branch or a file.
 */
async function call(path, { token, fetch, raw = false, signal, missing }) {
  if (signal?.aborted) throw stopped();
  const headers = {
    Accept: raw
      ? "application/vnd.github.raw+json"
      : "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(API + path, signal ? { headers, signal } : { headers });
  } catch (e) {
    if (signal?.aborted || e?.name === "AbortError") throw stopped();
    throw new GithubError("Couldn't reach GitHub.", "network");
  }
  const status = res.status;
  if (res.ok) {
    try {
      return await (raw ? res.text() : res.json());
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw stopped();
      throw new GithubError(
        raw
          ? "Couldn't reach GitHub."
          : "GitHub sent an answer that couldn't be read.",
        raw ? "network" : "other",
        status
      );
    }
  }

  if (status === 401)
    throw new GithubError("GitHub didn't accept that token.", "auth", status);
  if (status === 404)
    throw new GithubError(
      missing ||
        (token
          ? "GitHub has no such repo, or the token can't read it."
          : "GitHub has no such public repo. If it's private, add a token."),
      "missing",
      status
    );
  if (status === 409)
    throw new GithubError("That repo has no commits yet.", "missing", status);
  if (status === 403 || status === 429) {
    let said = "";
    try {
      const body = await res.json();
      if (typeof body?.message === "string") said = body.message.trim();
    } catch {
      if (signal?.aborted) throw stopped();
    }
    const limited =
      status === 429 ||
      res.headers.get("retry-after") ||
      res.headers.get("x-ratelimit-remaining") === "0" ||
      /rate limit/i.test(said);
    if (limited) {
      const wait = waitFor(res);
      let message;
      if (token)
        message = wait
          ? `GitHub's request limit is used up for now. Try again in ${wait}.`
          : "GitHub's request limit is used up for now. Try again in a while.";
      else
        message = wait
          ? `GitHub's request limit for visitors without a token is used up. Add a token, or try again in ${wait}.`
          : "GitHub's request limit for visitors without a token is used up for this hour. Add a token, or try again later.";
      throw new GithubError(message, "limit", status);
    }
    if (res.headers.get("x-github-sso"))
      throw new GithubError(
        "This token needs to be authorised for the organisation's single sign-on.",
        "auth",
        status
      );
    throw new GithubError(
      said || "GitHub refused that request (403).",
      "auth",
      status
    );
  }
  throw new GithubError(`GitHub answered ${status}.`, "other", status);
}

/**
 * The longest branch (or else tag) whose name is the start of `parts`, for a
 * link whose branch name has slashes in it. Returns "" if there is none.
 */
async function longestRef(base, parts, opts) {
  const whole = parts.join("/");
  const first = encodeURIComponent(parts[0]);
  for (const kind of ["heads", "tags"]) {
    const prefix = `refs/${kind}/`;
    let best = "";
    for (let page = 1; page <= 10; page++) {
      let refs;
      try {
        refs = await call(
          `${base}/git/matching-refs/${kind}/${first}?per_page=100&page=${page}`,
          opts
        );
      } catch (e) {
        if (e.status !== 404) throw e;
        refs = [];
      }
      if (!Array.isArray(refs)) break;
      for (const r of refs) {
        const ref = typeof r?.ref === "string" ? r.ref : "";
        if (!ref.startsWith(prefix)) continue;
        const name = ref.slice(prefix.length);
        if (
          name.length > best.length &&
          (whole === name || whole.startsWith(`${name}/`))
        )
          best = name;
      }
      if (refs.length < 100) break;
    }
    if (best) return best;
  }
  return "";
}

/**
 * Look a repo up and list the files worth reading.
 * Returns { owner, repo, ref, dir, isPrivate, description, files, cut },
 * where files are { path, size } and `cut` says GitHub shortened the list.
 */
export async function loadRepo(
  input,
  { token = "", fetch = globalThis.fetch, signal } = {}
) {
  const at = parseRepo(input);
  if (!at)
    throw new GithubError(
      "That doesn't look like a repo. Use owner/name or a github.com link."
    );
  const opts = { token, fetch, signal };
  const base = `/repos/${at.owner}/${at.repo}`;
  const info = await call(base, opts);
  const full = `${info.owner?.login || at.owner}/${info.name || at.repo}`;
  const noRef = name =>
    new GithubError(
      `There is no branch or tag named ${name} in ${full}.`,
      "missing",
      404
    );
  const treeOf = ref =>
    call(`${base}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
      ...opts,
      missing: noRef(ref).message,
    });

  // In a link, the branch comes first and the folder after it.
  let ref = at.rest[0] || info.default_branch;
  let dir = at.rest.slice(1).join("/");
  let tree;
  try {
    tree = await treeOf(ref);
  } catch (e) {
    if (e.status !== 404 || at.rest.length < 2) throw e;
    // The branch's own name may have slashes: claude/some-branch/src/x.
    const found = await longestRef(base, at.rest, opts);
    if (!found) throw noRef(at.rest[0]);
    ref = found;
    dir = at.rest.join("/").slice(found.length + 1);
    tree = await treeOf(ref);
  }
  const under = dir ? `${dir}/` : "";
  const files = (Array.isArray(tree?.tree) ? tree.tree : [])
    .filter(
      f =>
        f.type === "blob" &&
        isReadable(f.path) &&
        (!dir || f.path === dir || f.path.startsWith(under))
    )
    .map(f => ({ path: f.path, size: f.size || 0 }));
  if (dir && !files.length)
    throw new GithubError(`No readable files under ${dir}.`, "missing");
  return {
    owner: info.owner?.login || at.owner,
    repo: info.name || at.repo,
    ref,
    dir,
    isPrivate: Boolean(info.private),
    description: info.description || "",
    files,
    cut: Boolean(tree?.truncated),
  };
}

/** The files to tick to begin with: the README at the top, if there is one. */
export const suggested = files =>
  files
    .filter(f => /^readme(\.[\w-]+)?$/i.test(f.path))
    .slice(0, 1)
    .map(f => f.path);

/** Fetch the text of the picked files, a few at a time, in the order given. */
export async function readFiles(
  repo,
  paths,
  { token = "", fetch = globalThis.fetch, signal } = {}
) {
  const out = new Array(paths.length);
  let next = 0;
  let failed = false;
  async function worker() {
    while (next < paths.length && !failed) {
      const i = next++;
      const path = paths[i].split("/").map(encodeURIComponent).join("/");
      try {
        const text = await call(
          `/repos/${repo.owner}/${repo.repo}/contents/${path}?ref=${encodeURIComponent(repo.ref)}`,
          {
            token,
            fetch,
            signal,
            raw: true,
            missing: "GitHub has no such file on this branch.",
          }
        );
        out[i] = { path: paths[i], text };
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, paths.length) }, worker));
  return out;
}

// What counts as source or prose when choosing which folders to fold away.
const SOURCE_EXT =
  /\.(hs|lhs|hsc|py|ipynb|js|ts|tsx|jsx|mjs|cjs|go|rs|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|scala|ml|mli|ex|exs|erl|clj|lua|r|jl|sh|sql|md|mdx|rst|tex|cabal|toml|yaml|yml|astro|vue|svelte|css|scss|html)$/i;
// Top-level folders that hold output, whatever the files in them are called.
const DATA_TOP = new Set([
  "results",
  "data",
  "logs",
  "output",
  "outputs",
  "fixtures",
  "snapshots",
  "__snapshots__",
]);
/** An output folder with more files than this is folded even when all fits. */
const BULKY = 20;

// Files that are plainly data, whatever folder they are in.
const DATA_EXT =
  /\.(csv|tsv|txt|json|jsonl|ndjson|xml|dat|out|prof|hp|stats)$/i;
// Whether a path is inside one of the output folders. Only those, and
// folders of nothing but data files, are folded when everything would fit:
// files in a language the source list doesn't know are still somebody's
// source.
const inData = path => DATA_TOP.has(path.split("/")[0].toLowerCase());

function isSource(path) {
  if (path.includes("/") && inData(path)) return false;
  return SOURCE_EXT.test(path);
}

// Which folder to fold first: data before source, then those that save a
// line before those that only free their parent, then the fullest.
const before = (a, b) => a.rank - b.rank || b.lines - a.lines || a.seq - b.seq;

function heapPush(heap, item) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const up = (i - 1) >> 1;
    if (before(heap[up], item) <= 0) break;
    heap[i] = heap[up];
    i = up;
  }
  heap[i] = item;
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  const n = heap.length;
  if (n) {
    let i = 0;
    for (;;) {
      let kid = 2 * i + 1;
      if (kid >= n) break;
      if (kid + 1 < n && before(heap[kid + 1], heap[kid]) < 0) kid++;
      if (before(last, heap[kid]) <= 0) break;
      heap[i] = heap[kid];
      i = kid;
    }
    heap[i] = last;
  }
  return top;
}

/**
 * The repo's files as lines for the tutor, each with its size, in the order
 * given. Folders are folded to one line each, from the bottom up and fullest
 * first, until at most `max` lines are left: folders of data and output
 * first, and folders of source or docs only once no data is left to fold.
 * A data folder with more than 20 files of its own is folded regardless.
 */
export function outline(files, max = MAX_OUTLINE) {
  // Each folder: `lines` it shows now (its own files plus folded folders
  // right under it), `open` folders under it not yet folded, and totals
  // for everything beneath it.
  const dirs = new Map();
  const dirAt = path => {
    let d = dirs.get(path);
    if (d) return d;
    const cut = path.lastIndexOf("/");
    const up = path ? dirAt(cut < 0 ? "" : path.slice(0, cut)) : null;
    d = {
      path,
      up,
      kids: [],
      files: 0,
      lines: 0,
      open: 0,
      n: 0,
      size: 0,
      source: 0,
      plain: 0,
      folded: false,
      seq: dirs.size,
      rank: 0,
    };
    dirs.set(path, d);
    if (up) {
      up.kids.push(d);
      up.open++;
    }
    return d;
  };
  const home = files.map(f => {
    const cut = f.path.lastIndexOf("/");
    const d = dirAt(cut < 0 ? "" : f.path.slice(0, cut));
    d.files++;
    d.lines++;
    if (DATA_EXT.test(f.path)) d.plain++;
    const source = isSource(f.path) ? 1 : 0;
    const size = Number(f.size) || 0;
    for (let a = d; a; a = a.up) {
      a.n++;
      a.size += size;
      a.source += source;
    }
    return d;
  });

  let count = files.length;
  const heap = [];
  // A folder can be folded once nothing under it is still spread out.
  // Its key never changes after that, so a heap is enough.
  const ready = d => {
    if (!d.up) return;
    const data = d.source * 2 <= d.n;
    if (d.files > BULKY && (inData(d.path) || d.plain === d.files))
      return fold(d);
    d.rank = (data ? 0 : 2) + (d.lines > 1 ? 0 : 1);
    heapPush(heap, d);
  };
  function fold(d) {
    d.folded = true;
    count -= d.lines - 1;
    const up = d.up;
    up.lines++;
    if (--up.open === 0) ready(up);
  }
  for (const d of [...dirs.values()]) if (!d.kids.length) ready(d);
  while (count > max && heap.length) fold(heapPop(heap));

  // The line a file falls under: its outermost folded folder, if any. A
  // folded folder holding one thing shows that thing instead.
  const topOf = d => {
    if (d.top !== undefined) return d.top;
    const above = d.up ? topOf(d.up) : null;
    return (d.top = above || (d.folded ? d : null));
  };
  const shown = d => {
    while (d && d.lines === 1) d = d.files ? null : d.kids[0];
    return d;
  };
  const lines = [];
  const done = new Set();
  files.forEach((f, i) => {
    const top = topOf(home[i]);
    if (top && top.show === undefined) top.show = shown(top);
    const d = top?.show;
    if (!d) lines.push(`${f.path} (${bytes(Number(f.size) || 0)})`);
    else if (!done.has(d)) {
      done.add(d);
      lines.push(`${d.path}/ (${d.n} files, ${bytes(d.size)}, folded)`);
    }
  });
  // Output folders go last, so the source is what the tutor reads first.
  lines.sort((x, y) => inData(x) - inData(y));
  // Only when even folding can't make it fit: a root with too many files.
  const more = lines.length - max;
  return more > 0
    ? [...lines.slice(0, max), `(and ${more} more lines)`].join("\n")
    : lines.join("\n");
}

/**
 * The material handed to the tutor when the files are fixed up front: where
 * they come from, an outline of the whole repo so it knows what it hasn't
 * read, then each file.
 */
export function buildMaterial(repo, picked) {
  return [
    `GitHub repository ${repo.owner}/${repo.repo}, branch ${repo.ref}${repo.dir ? `, folder ${repo.dir}` : ""}.`,
    repo.description,
    `Only the files given in full below have been read. The rest are listed by path alone: don't guess at what they contain.`,
    `Files in the repo:\n${outline(repo.files)}`,
    ...picked.map(f => `===== ${f.path} =====\n${f.text.trimEnd()}`),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** "840 B", "12 KB", "1.4 MB" */
export function bytes(n) {
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${Math.round(n / 1000)} KB`;
  return `${(n / 1_000_000).toFixed(1)} MB`;
}
