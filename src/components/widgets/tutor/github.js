// Reading a GitHub repo from the browser, to teach from its files.
// Public repos need nothing; a private one needs the reader's own token.

const API = "https://api.github.com";

/** The most file text one session takes, in bytes: about 30k tokens. */
export const MAX_BYTES = 120_000;
/** How many paths of the file tree the tutor is shown. */
const MAX_OUTLINE = 400;

export class GithubError extends Error {
  constructor(message, kind = "other") {
    super(message);
    /** "auth" | "missing" | "limit" | "network" | "other" */
    this.kind = kind;
  }
}

/**
 * Read "owner/repo", a github.com link or a clone address. A link to a
 * folder or file also gives `rest`: the branch, then the path under it.
 * Returns null if it isn't a repo.
 */
export function parseRepo(input) {
  let text = String(input ?? "").trim();
  if (!text) return null;
  text = text
    .replace(/^git@github\.com:/i, "")
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  const [owner, name, kind, ...rest] = text.split("/");
  const repo = name?.replace(/\.git$/i, "");
  const ok = /^[\w.-]+$/;
  if (!owner || !repo || !ok.test(owner) || !ok.test(repo)) return null;
  return {
    owner,
    repo,
    rest: kind === "tree" || kind === "blob" ? rest : [],
  };
}

// Files that are no use to read: binaries, lockfiles, build output.
const SKIP_EXT =
  /\.(png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|wav|ogg|flac|exe|dll|so|dylib|bin|o|a|class|pyc|wasm|map|lock|snap|sqlite|db|eventlog|log|psd|ai|sketch|fig)$/i;
const SKIP_NAME =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|Cargo\.lock|poetry\.lock|go\.sum|\.DS_Store)$/;
const SKIP_DIR =
  /(^|\/)(node_modules|vendor|dist|build|out|target|\.git|\.next|\.astro|__pycache__|\.venv|venv|coverage)\//;
const MINIFIED = /\.min\.(js|css)$/i;

export const isReadable = path =>
  !SKIP_EXT.test(path) &&
  !SKIP_NAME.test(path) &&
  !SKIP_DIR.test(path) &&
  !MINIFIED.test(path);

async function call(path, { token, fetch, raw = false }) {
  const headers = {
    Accept: raw
      ? "application/vnd.github.raw+json"
      : "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(API + path, { headers });
  } catch {
    throw new GithubError("Couldn't reach GitHub.", "network");
  }
  if (res.ok) return raw ? res.text() : res.json();

  if (res.status === 401)
    throw new GithubError("GitHub didn't accept that token.", "auth");
  const spent = res.headers.get("x-ratelimit-remaining") === "0";
  if (res.status === 429 || (res.status === 403 && spent))
    throw new GithubError(
      token
        ? "GitHub's request limit is used up for now. Try again in a while."
        : "GitHub's request limit for visitors without a token is used up for this hour. Add a token, or try again later.",
      "limit"
    );
  if (res.status === 404 || res.status === 403)
    throw new GithubError(
      token
        ? "GitHub has no such repo, or the token can't read it."
        : "GitHub has no such public repo. If it's private, add a token.",
      "missing"
    );
  throw new GithubError(`GitHub answered ${res.status}.`);
}

/**
 * Look a repo up and list the files worth reading.
 * Returns { owner, repo, ref, dir, isPrivate, description, files, cut },
 * where files are { path, size } and `cut` says GitHub shortened the list.
 */
export async function loadRepo(
  input,
  { token = "", fetch = globalThis.fetch } = {}
) {
  const at = parseRepo(input);
  if (!at)
    throw new GithubError(
      "That doesn't look like a repo. Use owner/name or a github.com link."
    );
  const base = `/repos/${at.owner}/${at.repo}`;
  const info = await call(base, { token, fetch });
  // In a link, the branch comes first and the folder after it.
  const ref = at.rest[0] || info.default_branch;
  const dir = at.rest.slice(1).join("/");
  const tree = await call(
    `${base}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    { token, fetch }
  );
  const under = dir ? `${dir}/` : "";
  const files = (tree.tree || [])
    .filter(
      f =>
        f.type === "blob" &&
        isReadable(f.path) &&
        (!dir || f.path === dir || f.path.startsWith(under))
    )
    .map(f => ({ path: f.path, size: f.size || 0 }));
  return {
    owner: info.owner?.login || at.owner,
    repo: info.name || at.repo,
    ref,
    dir,
    isPrivate: Boolean(info.private),
    description: info.description || "",
    files,
    cut: Boolean(tree.truncated),
  };
}

/** The files to tick to begin with: the README at the top, if there is one. */
export const suggested = files =>
  files
    .filter(f => /^readme(\.(md|mdx|rst|txt))?$/i.test(f.path))
    .slice(0, 1)
    .map(f => f.path);

/** Fetch the text of the picked files, a few at a time, in the order given. */
export async function readFiles(
  repo,
  paths,
  { token = "", fetch = globalThis.fetch } = {}
) {
  const out = new Array(paths.length);
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const i = next++;
      const path = paths[i].split("/").map(encodeURIComponent).join("/");
      const text = await call(
        `/repos/${repo.owner}/${repo.repo}/contents/${path}?ref=${encodeURIComponent(repo.ref)}`,
        { token, fetch, raw: true }
      );
      out[i] = { path: paths[i], text };
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, paths.length) }, worker));
  return out;
}

/**
 * The repo's files as lines for the tutor, each with its size. A repo with
 * more files than fit has its fullest folders folded to one line each,
 * biggest first, so that the source isn't crowded out by a results folder.
 */
export function outline(files, max = MAX_OUTLINE) {
  const dirOf = p => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const byDir = new Map();
  for (const f of files) {
    const d = dirOf(f.path);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(f);
  }
  const folded = new Set();
  let count = files.length;
  const fullest = [...byDir.entries()]
    .filter(([d, list]) => d && list.length > 3)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [d, list] of fullest) {
    if (count <= max) break;
    folded.add(d);
    count -= list.length - 1;
  }
  const lines = [];
  const done = new Set();
  for (const f of files) {
    const d = dirOf(f.path);
    if (!folded.has(d)) lines.push(`${f.path} (${bytes(f.size)})`);
    else if (!done.has(d)) {
      done.add(d);
      const list = byDir.get(d);
      const size = list.reduce((n, x) => n + x.size, 0);
      lines.push(`${d}/ (${list.length} files, ${bytes(size)}, folded)`);
    }
  }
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
