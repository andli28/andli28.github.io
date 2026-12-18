// The Tutor page: a chat on one side, a stage on the other. The stage
// holds the skill map and whatever visualization the tutor last asked for.

import skill from "./skill/SKILL.md?raw";
import visuals from "./skill/VISUALS.md?raw";
import { ApiError, PROVIDERS, provider } from "./providers/index.js";
import {
  activeKey,
  addKey,
  loadKeys,
  maskKey,
  removeKey,
  replaceKey,
  saveKeys,
  tryOrder,
  withKeys,
} from "./keys.js";
import {
  MAX_BYTES,
  buildMaterial,
  bytes,
  loadRepo,
  outline,
  readFiles,
  suggested,
} from "./github.js";
import { renderMarkdown } from "./markdown.js";
import {
  COMPACT_SYSTEM,
  REPO_TURN_SCHEMA,
  TURN_SCHEMA,
  VIZ_SYSTEM,
  compactRequest,
  isBrokenSay,
  parseSummary,
  parseTurn,
  parseViz,
  tutorSystem,
  vizDocument,
  vizRequest,
} from "./protocol.js";
import {
  LEVELS,
  addLearner,
  addViz,
  applyCompaction,
  applyTurn,
  compactionCut,
  contents,
  dropLastLearner,
  loadAll,
  newSession,
  resolveRead,
  storeFiles,
  overall,
  recentExchange,
  saveAll,
} from "./session.js";

const SYSTEM = tutorSystem({ skill, visuals });
const REPO_SYSTEM = tutorSystem({ skill, visuals, repo: true });
/** How many times one reply may go back for more files. */
const READ_ROUNDS = 3;
const TARGET = 4;

const STARTERS = [
  { topic: "Backpropagation", goal: "I know calculus and basic Python." },
  { topic: "C++ pointers and ownership", goal: "" },
  { topic: "Kant's categorical imperative", goal: "" },
  {
    topic: "Narrative structure and storytelling",
    goal: "I want to write better short stories. Make me write.",
  },
  {
    topic: "Corporate rizz",
    goal: "Charisma at work: presence in meetings, persuading up, small talk, saying no well. Make me practise real lines.",
  },
  {
    topic: "Gaining more agency",
    goal: "Being high-agency: noticing what I could change, deciding, and acting without waiting for permission. Use real situations from my life.",
  },
];
const PHASE = {
  diagnostic: "Finding your level",
  teaching: "Teaching",
  review: "Review",
  final: "Final assessment",
  done: "Complete",
};
const VERDICT = { correct: "Right", partial: "Partly", incorrect: "Not yet" };
const QUICK = [
  { label: "Show me", text: "Show me.", visual: true },
  { label: "Just tell me", text: "Just tell me." },
  { label: "Easier", text: "Easier." },
  { label: "Harder", text: "Harder." },
];

/** h("div.a.b", { onclick }, child, ...) */
function h(spec, attrs, ...kids) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat())
    if (kid != null && kid !== false)
      el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}

const ago = t => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
};
const isDark = () =>
  document.documentElement.getAttribute("data-theme") === "dark";

export function mountTutor(root) {
  if (root.dataset.mounted) return;
  root.dataset.mounted = "1";
  root.textContent = "";

  const store = loadAll(localStorage);
  // Before the page learned to reject them, a reply could be the model
  // talking to itself about the format. Drop one left at the end of a
  // session, so the tutor can be asked again.
  for (const s of store.sessions) {
    const end = s.turns[s.turns.length - 1];
    if (end?.role === "tutor" && isBrokenSay(end.say)) s.turns.pop();
  }
  let session = store.sessions.find(s => s.id === store.current) || null;
  let busy = false;
  let working = ""; // what is happening while the learner waits
  let abort = null;
  let failure = null; // { message, retry }
  let tab = "map"; // stage: "map" | "viz"
  let view = "chat"; // narrow screens: "chat" | "stage"
  // which visualization is on the stage
  let vizAt = session ? session.vizzes.length - 1 : -1;
  const building = new Map(); // viz id -> "building" | error message
  let katex = null;

  const keys = loadKeys(localStorage);
  const ready = () => tryOrder(keys).length > 0;
  let notice = ""; // a line under the chat: a change of key, a file that wouldn't open
  let noticeAction = null; // { label, run }: a button beside it
  let unsaved = false; // the browser's storage is full
  const say = (text = "", action = null) => {
    notice = text;
    noticeAction = action;
  };
  const save = () => {
    store.current = session?.id || null;
    unsaved = !saveAll(localStorage, store);
  };
  const math = (tex, display) =>
    katex
      ? katex.renderToString(tex, { displayMode: display, throwOnError: false })
      : h("code", null, tex).outerHTML;
  async function needMath(text) {
    if (katex || !/\$/.test(text)) return;
    try {
      katex = (await import("katex")).default;
    } catch {
      /* maths stays as code */
    }
  }

  // ---- settings ----

  const dialog = h("dialog.st-dialog");
  // One card per provider. A provider with a key shows its model picker;
  // one without shows where to paste a key. The reader picks which one
  // teaches them.
  function openSettings(then) {
    const lists = new Map(); // key id -> models, or an error message
    const notes = new Map(); // provider id -> a line under its key field
    const list = h("ul.st-provs");
    const persist = () => saveKeys(localStorage, keys);
    const keyOf = p => keys.keys.find(k => k.provider === p.id);
    const refused = (p, e) =>
      e.kind === "key" ? `${p.company} didn't accept that key.` : explain(e);

    async function fetchModels(entry) {
      const p = provider(entry.provider);
      // The key can be replaced while its check is on the way; an answer
      // about the old key says nothing about the new one.
      const asked = entry.key;
      try {
        const models = await p.listModels(asked);
        if (entry.key !== asked) return;
        lists.set(entry.id, models);
        if (entry.dead || !models.some(m => m.id === entry.model)) {
          delete entry.dead;
          if (!models.some(m => m.id === entry.model))
            entry.model = models[0]?.id || "";
          persist();
        }
      } catch (e) {
        if (entry.key !== asked) return;
        lists.set(entry.id, refused(p, e));
        // A key already known to be dead, refused again: the card is
        // right as it stands, and redrawing it could swallow a tap on its
        // Replace button.
        if (e.kind === "key" && entry.dead) return;
        if (e.kind === "key") {
          entry.dead = true;
          persist();
        }
      }
      // Closed and opened again since: that dialog has its own cards, and
      // this answer mustn't draw the old ones over them.
      if (dialog.open && list.isConnected) draw();
    }

    // The paste fields are made once, so a redraw doesn't wipe what's typed.
    const fields = new Map(
      PROVIDERS.map(p => [
        p.id,
        h("input.st-input", {
          type: "password",
          placeholder: `Paste your key (${p.keyHint})`,
          autocomplete: "off",
          spellcheck: false,
          "aria-label": `${p.name} API key`,
        }),
      ])
    );

    const forms = new Map(
      PROVIDERS.map(p => {
        const button = h("button.st-btn", { type: "submit" });
        const form = h(
          "form.st-prov-add",
          {
            onsubmit: e => {
              e.preventDefault();
              addFor(p);
            },
          },
          fields.get(p.id),
          button
        );
        return [p.id, { form, button }];
      })
    );

    async function addFor(p) {
      const field = fields.get(p.id);
      const value = field.value.trim();
      if (!value) return field.focus();
      if (notes.get(p.id) === "Checking…") return;
      notes.set(p.id, "Checking…");
      draw();
      try {
        const models = await p.listModels(value);
        if (!models.length)
          notes.set(p.id, "That key works, but it has no chat models.");
        else {
          const entry = replaceKey(keys, {
            key: value,
            model: models[0].id,
            provider: p.id,
          });
          lists.set(entry.id, models);
          persist();
          field.value = "";
          notes.delete(p.id);
        }
      } catch (e) {
        notes.set(p.id, refused(p, e));
      }
      draw();
    }

    function card(p) {
      const entry = keyOf(p);
      const head = h(
        "div.st-prov-head",
        null,
        h("strong", null, p.name),
        p.company === p.name ? null : h("span", null, p.company)
      );
      // The form is made once and moved from card to card: a tap that
      // lands while the cards are being redrawn still reaches it.
      const { form, button } = forms.get(p.id);
      button.textContent = entry ? "Replace" : "Add";
      button.disabled = notes.get(p.id) === "Checking…";
      const remove = entry
        ? h(
            "button.st-link",
            {
              type: "button",
              onclick: () => {
                removeKey(keys, entry.id);
                persist();
                draw();
              },
            },
            "Remove"
          )
        : null;
      const getKey = h(
        "a",
        { href: p.keyUrl, target: "_blank", rel: "noopener" },
        `Get a key from ${p.company}`
      );
      if (entry?.dead)
        return h(
          "li.st-prov.st-dead",
          null,
          head,
          h(
            "p.st-prov-bad",
            null,
            notes.get(p.id) ||
              `${p.company} no longer accepts your key (${maskKey(entry.key)}). Paste a new one.`
          ),
          form,
          h("p.st-prov-note", null, getKey, remove)
        );
      if (!entry) {
        return h(
          "li.st-prov",
          null,
          head,
          form,
          h(
            notes.has(p.id) && notes.get(p.id) !== "Checking…"
              ? "p.st-prov-note.st-prov-bad"
              : "p.st-prov-note",
            null,
            notes.get(p.id) || getKey
          )
        );
      }

      const models = lists.get(entry.id);
      const on = entry.id === keys.active;
      const use = () => {
        keys.active = entry.id;
        persist();
        draw();
      };
      return h(
        `li.st-prov.st-has${on ? ".st-on" : ""}`,
        null,
        h(
          "label.st-prov-pick",
          null,
          h("input", {
            type: "radio",
            name: "st-prov",
            checked: on,
            onchange: use,
          }),
          head,
          h("em", null, on ? "In use" : "Use")
        ),
        typeof models === "string"
          ? h("p.st-prov-bad", null, models)
          : h(
              "label.st-prov-model",
              null,
              "Model",
              h(
                "select.st-input",
                {
                  disabled: !models?.length,
                  onchange: e => {
                    entry.model = e.target.value;
                    persist();
                  },
                },
                models
                  ? models.map(m =>
                      h(
                        "option",
                        { value: m.id, selected: m.id === entry.model },
                        m.label
                      )
                    )
                  : h("option", null, "Loading…")
              )
            ),
        h(
          "p.st-prov-note",
          null,
          h("code", null, `Key ${maskKey(entry.key)}`),
          remove
        )
      );
    }

    function draw() {
      // Redrawing moves the key fields, which drops the cursor out of one
      // being typed in; put it back.
      const at = document.activeElement;
      list.replaceChildren(...PROVIDERS.map(card));
      if (at !== document.activeElement && list.contains(at)) at.focus();
      auto.parentElement.hidden = keys.keys.length < 2;
      done.textContent = then && !ready() ? "Cancel" : "Done";
    }

    const auto = h("input", {
      type: "checkbox",
      checked: keys.auto,
      onchange: e => {
        keys.auto = e.target.checked;
        persist();
      },
    });
    const done = h(
      "button.st-btn.st-primary",
      {
        type: "button",
        onclick: () => {
          dialog.close();
          render();
          if (ready()) then?.();
        },
      },
      "Done"
    );

    dialog.replaceChildren(
      h("h2", null, "Choose your model"),
      h(
        "p.st-hint",
        null,
        "The tutor runs on your own API key. Add one for any provider below. Keys stay in this browser and go only to that provider."
      ),
      list,
      h(
        "label.st-check",
        null,
        auto,
        "If one hits its limit, carry on with another"
      ),
      h("div.st-row", null, h("span.st-grow"), done)
    );
    draw();
    dialog.showModal();
    for (const entry of keys.keys) fetchModels(entry);
  }

  // ---- loading a repo ----

  const TOKEN_KEY = "tutor:github";
  const SHOWN = 300; // rows drawn at once; the filter reaches the rest
  const repoDialog = h("dialog.st-dialog.st-repo");
  // Find a repo, tick the files to learn from, and they become the material.
  function openRepo() {
    let repo = null;
    let picked = new Set();
    let filter = "";
    let loading = false;
    let problem = "";

    const where = h("input.st-input", {
      placeholder: "owner/name or a github.com link",
      autocomplete: "off",
      spellcheck: false,
      "aria-label": "Repository",
    });
    const token = h("input.st-input", {
      type: "password",
      value: localStorage.getItem(TOKEN_KEY) || "",
      placeholder: "Token (github_pat_…)",
      autocomplete: "off",
      spellcheck: false,
      "aria-label": "GitHub token",
    });
    const find = h("input.st-input", {
      type: "search",
      placeholder: "Filter files",
      "aria-label": "Filter files",
      oninput: e => {
        filter = e.target.value.trim().toLowerCase();
        drawFiles();
      },
    });
    const status = h("p.st-hint", { role: "status" });
    const files = h("ul.st-files");
    const total = h("p.st-repo-total");
    const load = h("button.st-btn", { type: "submit" }, "Load");
    const use = h("button.st-btn.st-primary", { type: "button" }, "Use repo");
    const browse = h("input", {
      type: "checkbox",
      checked: true,
      onchange: () => drawTotal(),
    });
    const body = h(
      "div.st-repo-body",
      { hidden: true },
      h(
        "label.st-check",
        null,
        browse,
        "Let the tutor open files itself as it needs them"
      ),
      find,
      files,
      total
    );
    const auth = () => token.value.trim();
    const size = () =>
      repo.files.reduce((n, f) => n + (picked.has(f.path) ? f.size : 0), 0);

    function drawTotal() {
      const n = size();
      const over = n > MAX_BYTES;
      const to = activeKey(keys)
        ? provider(activeKey(keys).provider).company
        : "your model provider";
      const count = `${picked.size} ${picked.size === 1 ? "file" : "files"}, ${bytes(n)}`;
      total.className = over ? "st-repo-total st-prov-bad" : "st-repo-total";
      total.textContent = over
        ? `${bytes(n)} ticked, over the ${bytes(MAX_BYTES)} a session starts with. Untick some.`
        : browse.checked
          ? `${picked.size ? `Starts with ${count}.` : "Starts with nothing open."} The tutor opens the rest when it needs them. What it opens goes to ${to} with every message.`
          : picked.size
            ? `${count} of ${bytes(MAX_BYTES)}. They go to ${to} with every message.`
            : "Tick the files to learn from.";
      use.textContent = loading
        ? "Fetching…"
        : browse.checked
          ? "Use repo"
          : "Use files";
      use.disabled = loading || over || (!picked.size && !browse.checked);
    }

    function drawFiles() {
      const match = repo.files.filter(
        f => !filter || f.path.toLowerCase().includes(filter)
      );
      files.replaceChildren(
        ...match.slice(0, SHOWN).map(f =>
          h(
            "li",
            null,
            h(
              "label",
              null,
              h("input", {
                type: "checkbox",
                checked: picked.has(f.path),
                onchange: e => {
                  if (e.target.checked) picked.add(f.path);
                  else picked.delete(f.path);
                  drawTotal();
                },
              }),
              h("span.st-file-path", null, f.path),
              h("span.st-file-size", null, bytes(f.size))
            )
          )
        ),
        ...(match.length > SHOWN
          ? [
              h(
                "li.st-files-more",
                null,
                `${match.length - SHOWN} more. Filter to find them.`
              ),
            ]
          : !match.length
            ? [h("li.st-files-more", null, "No files match.")]
            : [])
      );
      drawTotal();
    }

    function draw() {
      load.disabled = loading;
      load.textContent = loading && !repo ? "Loading…" : "Load";
      status.textContent = problem;
      status.className = problem ? "st-prov-bad" : "st-hint";
      body.hidden = !repo;
      if (repo) {
        if (!problem)
          status.textContent = `${repo.owner}/${repo.repo}${repo.isPrivate ? " (private)" : ""}, ${repo.files.length} readable files on ${repo.ref}.${repo.cut ? " The repo is too big for GitHub to list in full." : ""}`;
        drawFiles();
      } else use.disabled = true;
    }

    async function run(work) {
      loading = true;
      problem = "";
      draw();
      try {
        await work();
      } catch (e) {
        problem = e?.message || "Something went wrong.";
      }
      loading = false;
      if (repoDialog.open) draw();
    }

    const onLoad = e => {
      e.preventDefault();
      if (!where.value.trim()) return where.focus();
      repo = null;
      run(async () => {
        const found = await loadRepo(where.value, { token: auth() });
        // Keep the token only once GitHub has taken it. An empty field
        // leaves a saved one alone: loading a public repo shouldn't cost
        // the learner their token.
        if (auth()) localStorage.setItem(TOKEN_KEY, auth());
        picked = new Set(suggested(found.files));
        filter = find.value = "";
        repo = found;
      });
    };

    use.onclick = () =>
      run(async () => {
        const paths = repo.files.map(f => f.path).filter(p => picked.has(p));
        const read = await readFiles(repo, paths, { token: auth() });
        // Closed while fetching: the learner changed their mind.
        if (!repoDialog.open) return;
        if (browse.checked) {
          homeDraft.repo = {
            owner: repo.owner,
            repo: repo.repo,
            ref: repo.ref,
            dir: repo.dir,
            description: repo.description,
            files: repo.files,
            outline: outline(repo.files),
            open: read,
          };
        } else {
          homeDraft.repo = null;
          homeDraft.material = buildMaterial(repo, read);
        }
        if (!homeDraft.topic.trim())
          homeDraft.topic = `How ${repo.owner}/${repo.repo} works`;
        repoDialog.close();
        render();
      });

    repoDialog.replaceChildren(
      h("h2", null, "Load from GitHub"),
      h("form.st-prov-add", { onsubmit: onLoad }, where, load),
      h(
        "details.st-repo-token",
        { open: Boolean(auth()) },
        h("summary", null, "Private repo? Add a token"),
        token,
        h(
          "p.st-hint",
          null,
          "Use a fine-grained token limited to this repo, with read-only Contents access. It stays in this browser and goes only to GitHub. ",
          h(
            "a",
            {
              href: "https://github.com/settings/personal-access-tokens/new",
              target: "_blank",
              rel: "noopener",
            },
            "Create a token"
          )
        )
      ),
      status,
      body,
      h(
        "div.st-row",
        null,
        h("span.st-grow"),
        h(
          "button.st-btn",
          { type: "button", onclick: () => repoDialog.close() },
          "Cancel"
        ),
        use
      )
    );
    draw();
    repoDialog.showModal();
  }

  // Add or change the GitHub token from inside a session, for when a file
  // won't open.
  function openToken() {
    const field = h("input.st-input", {
      type: "password",
      value: localStorage.getItem(TOKEN_KEY) || "",
      placeholder: "Token (github_pat_…)",
      autocomplete: "off",
      spellcheck: false,
      "aria-label": "GitHub token",
    });
    repoDialog.replaceChildren(
      h("h2", null, "GitHub token"),
      h(
        "form.st-prov-add",
        {
          onsubmit: e => {
            e.preventDefault();
            const value = field.value.trim();
            if (value) localStorage.setItem(TOKEN_KEY, value);
            else localStorage.removeItem(TOKEN_KEY);
            say();
            repoDialog.close();
            render();
          },
        },
        field,
        h("button.st-btn.st-primary", { type: "submit" }, "Save")
      ),
      h(
        "p.st-hint",
        null,
        "A private repo needs a fine-grained token with read-only Contents access. It stays in this browser and goes only to GitHub. Leave the box empty to forget a saved one. ",
        h(
          "a",
          {
            href: "https://github.com/settings/personal-access-tokens/new",
            target: "_blank",
            rel: "noopener",
          },
          "Create a token"
        )
      ),
      h(
        "div.st-row",
        null,
        h("span.st-grow"),
        h(
          "button.st-btn",
          { type: "button", onclick: () => repoDialog.close() },
          "Cancel"
        )
      )
    );
    repoDialog.showModal();
  }

  // ---- talking to the model ----

  function explain(e) {
    if (!(e instanceof ApiError)) return e?.message || "Something went wrong.";
    const many = e.tried > 1;
    if (e.kind === "key")
      return many
        ? "None of your keys could be used. Check them under Model."
        : "The key in use was refused. Check it under Model.";
    if (e.kind === "quota")
      return many
        ? "All your keys have hit their limits. Wait a little, or add another provider."
        : "This key has hit its rate limit or quota. Wait a little, pick another model, or add another provider.";
    return e.message;
  }

  // One request, on the key in use, moving to the next key if it has run
  // out.
  async function request(args) {
    let result;
    try {
      result = await withKeys(keys, e =>
        provider(e.provider).generate({ ...args, key: e.key, model: e.model })
      );
    } finally {
      // Which key is in use, and which were refused, may have changed.
      saveKeys(localStorage, keys);
    }
    const { value, entry, skipped } = result;
    if (skipped.length) {
      const why = skipped
        .map(
          x =>
            `${provider(x.entry.provider).name} ${x.kind === "quota" ? "hit its limit" : "was refused"}`
        )
        .join(", ");
      say(`${why}. Now using ${provider(entry.provider).name}.`);
    }
    return value;
  }

  // The learner can leave for the topic list, or another session, while a
  // reply is on its way. Everything here works on the session it started
  // with ("owner"), and only touches the screen if that one is still open.
  async function reply() {
    if (busy) return;
    const owner = session;
    const mine = new AbortController();
    const shown = () => owner === session;
    const status = text => {
      if (!shown() || abort !== mine) return;
      working = text;
      render();
    };
    busy = true;
    failure = null;
    abort = mine;
    render();
    try {
      const repo = Boolean(owner.repo);
      await compactIfLong(owner, mine.signal, status);
      let turn;
      let notes = [];
      const opened = [];
      // One reply that can't be used is asked for again, once.
      let again = "";
      for (let round = 0, bad = 0; ;) {
        // After a few rounds of opening files, the tutor has to speak.
        const last = round >= READ_ROUNDS;
        const raw = await request({
          system: repo ? REPO_SYSTEM : SYSTEM,
          turns: contents(owner, [
            ...notes,
            ...(last
              ? [
                  "no more files can be opened for this reply: speak to the learner now",
                ]
              : []),
            // Asked a second time, say what was wrong with the first.
            ...(again
              ? [
                  `your last reply could not be used (${again}): send the JSON object alone, with your message to the learner in "say"`,
                ]
              : []),
          ]),
          schema: repo ? REPO_TURN_SCHEMA : TURN_SCHEMA,
          signal: mine.signal,
        });
        let got;
        try {
          got = parseTurn(raw, { canRead: repo && !last });
          again = "";
        } catch (e) {
          // On the last round a request for more files reads as an empty
          // message; say what it really was.
          let reading = false;
          if (last)
            try {
              reading = Boolean(parseTurn(raw, { canRead: true }).read);
            } catch {
              /* not a request for files either */
            }
          if (bad++)
            throw reading
              ? new Error(
                  "The tutor kept opening files instead of answering. Try again."
                )
              : e;
          again = reading
            ? "it asked for files, and no more can be opened"
            : String(e?.message || "it could not be read")
                .replace(/\.$/, "")
                .toLowerCase();
          continue;
        }
        if (!got.read) {
          turn = got;
          break;
        }
        round++;
        const went = await openFiles(owner, got.read, mine.signal, status);
        notes = [...notes, ...went.notes];
        opened.push(...went.opened);
        if (went.trouble && shown())
          say(went.trouble.text, went.trouble.action);
        // What was fetched is kept even if the reply never comes.
        save();
      }
      await needMath(turn.say);
      // Loading the maths can't be interrupted; if the learner stopped or
      // left meanwhile, this reply is no longer wanted.
      if (mine.signal.aborted)
        throw new ApiError("Stopped.", { kind: "aborted" });
      const result = applyTurn(owner, turn);
      if (opened.length) result.entry.opened = [...new Set(opened)];
      if (result.viz) {
        const viz = addViz(owner, result.viz);
        if (shown()) {
          vizAt = owner.vizzes.length - 1;
          tab = "viz";
        }
        buildViz(viz, undefined, owner);
      }
    } catch (e) {
      if (e?.kind !== "aborted") {
        if (shown()) failure = { message: explain(e), retry: reply };
      } else if (shown()) {
        // Stopped: give the learner their words back to edit.
        const last = owner.turns[owner.turns.length - 1];
        if (owner.turns.length > 1 && last?.role === "learner") {
          dropLastLearner(owner);
          draft = last.text;
        }
      }
    }
    // A newer reply, or the way out to the topic list, owns these by now.
    if (abort === mine) {
      busy = false;
      working = "";
      abort = null;
    }
    save();
    render();
  }

  // Once the conversation is long, swap its older part for a record of it.
  // If that fails the session simply carries on at full length.
  async function compactIfLong(owner, signal, status) {
    try {
      const cut = compactionCut(owner);
      if (!cut) return;
      status("Tidying up a long conversation");
      const raw = await request({
        system: COMPACT_SYSTEM,
        turns: [
          {
            role: "user",
            text: compactRequest({
              topic: owner.topic,
              goal: owner.goal,
              summary: owner.summary,
              turns: owner.turns.slice(owner.compactedTo || 0, cut),
              vizzes: owner.vizzes,
            }),
          },
        ],
        signal,
      });
      applyCompaction(owner, cut, parseSummary(raw));
      save();
    } catch (e) {
      if (e?.kind === "aborted") throw e;
    }
    status("");
  }

  // Fetch the files the tutor asked for. Returns what to tell it, the
  // paths that are now open, and what to tell the learner if any failed.
  async function openFiles(owner, paths, signal, status) {
    const { fetch, notes, listed } = resolveRead(owner, paths);
    const got = [...listed];
    let trouble = null;
    if (fetch.length) {
      status(`Reading ${fetch.map(p => p.split("/").pop()).join(", ")}`);
      const token = localStorage.getItem(TOKEN_KEY) || "";
      const results = await Promise.allSettled(
        fetch.map(p => readFiles(owner.repo, [p], { token, signal }))
      );
      const failed = [];
      results.forEach((r, i) => {
        if (r.status === "fulfilled") return got.push(r.value[0]);
        if (r.reason?.kind === "aborted" || signal.aborted)
          throw new ApiError("Stopped.", { kind: "aborted" });
        notes.push(`could not open ${fetch[i]}`);
        failed.push({ path: fetch[i], e: r.reason });
      });
      if (failed.length) {
        const why = [
          ...new Set(
            failed.map(f => f.e?.message || "It couldn't be fetched.")
          ),
        ];
        // A private repo answers "no such file" when the token is missing
        // or has lapsed, so offer the way to fix that.
        const token = failed.some(f => ["auth", "missing"].includes(f.e?.kind));
        trouble = {
          text: `Couldn't open ${failed.map(f => f.path).join(", ")}. ${why.join(" ")}${token ? " If the repo is private, check the token." : ""}`,
          action: token ? { label: "GitHub token", run: openToken } : null,
        };
      }
    }
    const closed = storeFiles(owner, got);
    // A new file can itself be closed again, when the new ones alone are
    // more than there is room for.
    const kept = got.map(f => f.path).filter(p => !closed.includes(p));
    if (kept.length) notes.push(`opened ${kept.join(", ")}`);
    if (closed.length) notes.push(`closed to make room: ${closed.join(", ")}`);
    // The line stays up while the tutor reads what was fetched.
    return { notes, opened: kept, trouble };
  }

  async function buildViz(viz, bug, owner = session) {
    building.set(viz.id, "building");
    render();
    const sub = owner.map.find(s => s.id === owner.focus);
    const ask = vizRequest({
      topic: owner.topic,
      subskill: sub?.name,
      brief: viz.brief,
      exchange: recentExchange(owner),
      material: owner.material,
    });
    try {
      const raw = await request({
        system: VIZ_SYSTEM,
        turns: [
          {
            role: "user",
            text: bug
              ? `${ask}\n\nYour last attempt failed in the browser with: ${bug}\nBuild it again, more simply, and make sure it runs.`
              : ask,
          },
        ],
      });

      viz.html = parseViz(raw);
      viz.retried = Boolean(bug);
      building.delete(viz.id);
    } catch (e) {
      building.set(viz.id, explain(e));
    }
    save();
    render();
  }

  // A visualization that throws gets one automatic rebuild.
  window.addEventListener("message", e => {
    const data = e.data;
    if (!data || typeof data.tutorViz !== "string" || !data.error) return;
    const viz = session?.vizzes.find(v => v.id === data.tutorViz);
    if (!viz || building.has(viz.id)) return;
    if (viz.retried) {
      viz.broken = String(data.error).slice(0, 200);
      render();
    } else buildViz(viz, String(data.error).slice(0, 300));
  });

  function send(text, { visual = false } = {}) {
    if (busy || !text.trim()) return;
    if (!ready()) return openSettings(() => send(text, { visual }));
    // A message the tutor never answered is replaced by this one, so the
    // conversation still takes turns. The opening message has to stay.
    const last = session.turns[session.turns.length - 1];
    if (last?.role === "learner") {
      if (session.turns.length < 2) return;
      dropLastLearner(session);
    }
    say();
    addLearner(session, text.trim(), { askedForVisual: visual });
    draft = "";
    stick = true;
    save();
    reply();
  }

  function start({ topic, goal, material, repo }) {
    if (!topic.trim()) return;
    if (!ready())
      return openSettings(() => start({ topic, goal, material, repo }));
    session = newSession({ topic, goal, material, repo });
    store.sessions.unshift(session);
    tab = "map";
    view = "chat";
    vizAt = -1;
    draft = "";
    say();
    addLearner(session, `Teach me: ${session.topic}`);
    save();
    reply();
  }

  // ---- drawing ----

  let draft = "";
  let stick = true; // keep the chat scrolled to the end
  let homeDraft = { topic: "", goal: "", material: "" };

  // The page's skeleton is built once. A frame reloads whenever it is
  // taken out of the document, and the learner's place in a visualization
  // has to survive the next message, so the frame's host never moves.
  const homeEl = h("div.st-home");
  const headHost = h("header.st-head");
  const chatHost = h("section.st-chat", { "aria-label": "Conversation" });
  const tabsHost = h("div.st-tabs", { role: "tablist" });
  const topHost = h("div.st-stage-top");
  const frameHost = h("div.st-frame-host", { hidden: true });
  const stageEl = h(
    "section.st-stage",
    { "aria-label": "Skill map and visualizations" },
    tabsHost,
    topHost,
    frameHost
  );
  const sessionEl = h(
    "div.st-session",
    null,
    headHost,
    h("div.st-panes", null, chatHost, stageEl)
  );
  root.append(homeEl, sessionEl, dialog, repoDialog);

  function render() {
    const keep = document.activeElement?.dataset?.keep;
    homeEl.hidden = Boolean(session);
    sessionEl.hidden = !session;
    if (session) renderSession();
    else {
      homeEl.replaceChildren(...renderHome());
      frameHost.replaceChildren();
      frameHost.hidden = true;
      framed = "";
    }
    if (keep) root.querySelector(`[data-keep="${keep}"]`)?.focus();
    const log = root.querySelector(".st-log");
    if (log && stick) log.scrollTop = log.scrollHeight;
  }

  function settingsButton() {
    const dead = keys.keys.some(k => k.dead);
    return h(
      `button.st-btn.st-quiet${dead ? ".st-warn" : ""}`,
      {
        type: "button",
        title: dead ? "A key has stopped working" : null,
        onclick: () => openSettings(),
      },
      activeKey(keys) ? provider(activeKey(keys).provider).name : "Add key"
    );
  }

  function renderHome() {
    const topic = h("input.st-input.st-topic", {
      value: homeDraft.topic,
      placeholder: "Anything: a concept, a paper, a function, an argument",
      "aria-label": "What do you want to learn?",
      "data-keep": "topic",
      oninput: e => (homeDraft.topic = e.target.value),
    });
    const goal = h("input.st-input", {
      value: homeDraft.goal,
      placeholder:
        "Optional: what you already know, and what you want out of it",
      "aria-label": "About you",
      "data-keep": "goal",
      oninput: e => (homeDraft.goal = e.target.value),
    });
    const material = h("textarea.st-input", {
      value: homeDraft.material,
      rows: 5,
      placeholder: "Optional: paste the code, passage or notes to learn from",
      "aria-label": "Material",
      "data-keep": "material",
      oninput: e => (homeDraft.material = e.target.value),
    });
    const form = h(
      "form.st-new",
      {
        onsubmit: e => {
          e.preventDefault();
          const d = homeDraft;
          homeDraft = { topic: "", goal: "", material: "" };
          start(d);
        },
      },
      h("h2.st-title", null, "What do you want to learn?"),
      topic,
      goal,
      h(
        "details.st-material",
        { open: Boolean(homeDraft.material || homeDraft.repo) },
        h("summary", null, "Learn from something specific"),
        homeDraft.repo &&
          h(
            "p.st-repo-chip",
            null,
            h(
              "span",
              null,
              `The tutor will read from ${homeDraft.repo.owner}/${homeDraft.repo.repo}, opening files as it needs them.`
            ),
            h(
              "button.st-link",
              {
                type: "button",
                onclick: () => {
                  homeDraft.repo = null;
                  render();
                },
              },
              "Remove"
            )
          ),
        material,
        h(
          "button.st-btn",
          { type: "button", onclick: openRepo },
          "Load files from a GitHub repo"
        )
      ),
      h(
        "div.st-row",
        null,
        h(
          "div.st-chips",
          null,
          STARTERS.map(s =>
            h(
              "button.st-chip",
              {
                type: "button",
                onclick: () => {
                  homeDraft = { ...homeDraft, ...s };
                  render();
                  root.querySelector(".st-topic")?.focus();
                },
              },
              s.topic
            )
          )
        )
      ),
      h(
        "div.st-row",
        null,
        h(
          "p.st-hint.st-grow",
          null,
          "It starts with a few questions to find your level, then teaches by asking. Miss an idea twice and it builds you something to play with."
        ),
        h("button.st-btn.st-primary", { type: "submit" }, "Start")
      )
    );

    const past = store.sessions.length
      ? h(
          "section.st-past",
          null,
          h("h3", null, "Pick up where you left off"),
          h(
            "ul",
            null,
            store.sessions.map(s => {
              const placed = s.phase !== "diagnostic";
              return h(
                "li",
                null,
                h(
                  "button.st-past-open",
                  {
                    type: "button",
                    onclick: () => {
                      session = s;
                      say();
                      draft = "";
                      tab = "map";
                      view = "chat";
                      vizAt = s.vizzes.length - 1;
                      stick = true;
                      save();
                      needMath(s.turns.map(t => t.say || "").join("")).then(
                        render
                      );
                    },
                  },
                  h("span.st-past-topic", null, s.topic),
                  h(
                    "span.st-past-meta",
                    null,
                    placed ? `${overall(s.map)}%` : "placing",
                    " · ",
                    ago(s.updated)
                  )
                ),
                h(
                  "button.st-btn.st-quiet.st-del",
                  {
                    type: "button",
                    "aria-label": `Delete ${s.topic}`,
                    onclick: e => {
                      if (e.currentTarget.dataset.sure) {
                        store.sessions = store.sessions.filter(x => x !== s);
                        save();
                        render();
                      } else {
                        e.currentTarget.dataset.sure = "1";
                        e.currentTarget.textContent = "Delete?";
                      }
                    },
                  },
                  "×"
                )
              );
            })
          )
        )
      : null;

    return [
      h("header.st-head", null, h("span.st-grow"), settingsButton()),
      h("div.st-home-body", null, form, past),
    ];
  }

  function renderSession() {
    const s = session;
    headHost.replaceChildren(
      h(
        "div.st-head-title",
        null,
        h("strong", null, s.topic),
        h("span.st-phase", null, PHASE[s.phase] || "")
      ),
      h("span.st-grow"),
      h(
        "div.st-switch",
        { role: "tablist", "aria-label": "View" },
        ["chat", "stage"].map(v =>
          h(
            "button",
            {
              type: "button",
              role: "tab",
              "aria-selected": String(view === v),
              onclick: () => {
                view = v;
                render();
              },
            },
            v === "chat" ? "Chat" : "Map"
          )
        )
      ),
      h(
        "button.st-btn.st-quiet",
        {
          type: "button",
          onclick: () => {
            // Whatever was on its way is dropped; the session keeps the
            // learner's last message and offers to ask again.
            abort?.abort();
            abort = null;
            busy = false;
            working = "";
            session = null;
            failure = null;
            say();
            save();
            render();
          },
        },
        "Topics"
      ),
      settingsButton()
    );
    sessionEl.className = `st-session st-view-${view}`;
    chatHost.replaceChildren(...renderChat(s));
    renderStage(s);
  }

  const grow = el => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };
  const box = h("textarea.st-box", {
    rows: 1,
    "aria-label": "Your answer",
    "data-keep": "box",
    oninput: e => {
      draft = e.target.value;
      grow(e.target);
    },
    onkeydown: e => {
      const touch = matchMedia("(pointer: coarse)").matches;
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !touch) {
        e.preventDefault();
        send(draft);
      }
    },
  });

  function renderChat(s) {
    const items = [];
    for (const t of s.turns) {
      if (t.role === "learner") {
        items.push(h("div.st-msg.st-me", null, t.text));
        continue;
      }
      const viz = t.vizId && s.vizzes.find(v => v.id === t.vizId);
      const state = viz && building.get(viz.id);
      items.push(
        h(
          "div.st-msg.st-tutor",
          null,
          VERDICT[t.verdict] &&
            h(`span.st-verdict.st-${t.verdict}`, null, VERDICT[t.verdict]),
          t.opened?.length &&
            h("div.st-opened", null, `Read ${t.opened.join(", ")}`),
          h("div.st-say", { html: renderMarkdown(t.say, math) }),
          t.changes?.map(c =>
            h(
              `div.st-change.${c.to > c.from ? "st-up" : "st-down"}`,
              null,
              `${c.name}: ${c.from} → ${c.to}`,
              h("span", null, LEVELS[c.to])
            )
          ),
          viz &&
            h(
              "button.st-vizchip",
              {
                type: "button",
                onclick: () => {
                  vizAt = s.vizzes.indexOf(viz);
                  tab = "viz";
                  view = "stage";
                  render();
                },
              },
              h("span.st-vizchip-mark", { "aria-hidden": "true" }),
              h(
                "span",
                null,
                h("strong", null, viz.title),
                h(
                  "em",
                  null,
                  state === "building"
                    ? "Building…"
                    : state
                      ? "Couldn't build it"
                      : "Open the visualization"
                )
              )
            )
        )
      );
    }
    if (busy)
      items.push(
        h(
          "div.st-msg.st-tutor.st-wait",
          { role: "status" },
          h("span.st-dots", { "aria-hidden": "true" }, h("i"), h("i"), h("i")),
          working
            ? h("span.st-working", null, working)
            : h("span.sr-only", null, "The tutor is thinking")
        )
      );
    if (notice)
      items.push(
        h(
          "p.st-notice",
          { role: "status" },
          notice,
          noticeAction &&
            h(
              "button.st-btn.st-quiet",
              { type: "button", onclick: noticeAction.run },
              noticeAction.label
            )
        )
      );
    if (unsaved)
      items.push(
        h(
          "p.st-notice.st-prov-bad",
          { role: "status" },
          "This browser's storage is full, so this session isn't being saved. Delete an old session from Topics to make room."
        )
      );
    const last = s.turns[s.turns.length - 1];
    if (!busy && !failure && last?.role === "learner")
      items.push(
        h(
          "div.st-error.st-lost",
          { role: "status" },
          "The tutor's reply didn't arrive.",
          h("button.st-btn", { type: "button", onclick: reply }, "Ask again")
        )
      );
    if (failure)
      items.push(
        h(
          "div.st-error",
          { role: "alert" },
          failure.message,
          h(
            "button.st-btn",
            { type: "button", onclick: failure.retry },
            "Try again"
          )
        )
      );

    const log = h(
      "div.st-log",
      {
        onscroll: e => {
          const el = e.currentTarget;
          stick = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        },
      },
      h("div.st-log-in", null, items)
    );

    if (box.value !== draft) box.value = draft;
    box.placeholder =
      s.phase === "done" ? "Ask for more, or go deeper" : "Your answer";
    queueMicrotask(() => grow(box));

    const waiting = busy || Boolean(failure);
    const composer = h(
      "form.st-compose",
      {
        onsubmit: e => {
          e.preventDefault();
          send(draft);
        },
      },
      h(
        "div.st-quick",
        null,
        QUICK.map(q =>
          h(
            "button.st-chip",
            {
              type: "button",
              disabled: waiting || s.turns.length < 2,
              onclick: () => send(q.text, { visual: q.visual }),
            },
            q.label
          )
        )
      ),
      h(
        "div.st-compose-row",
        null,
        box,
        busy
          ? h(
              "button.st-btn",
              { type: "button", onclick: () => abort?.abort() },
              "Stop"
            )
          : h(
              "button.st-btn.st-primary",
              { type: "submit", disabled: Boolean(failure) },
              "Send"
            )
      )
    );
    return [log, composer];
  }

  function renderStage(s) {
    const hasViz = s.vizzes.length > 0;
    tabsHost.replaceChildren(
      ...[
        ["map", "Skill map"],
        ["viz", hasViz ? `Visuals (${s.vizzes.length})` : "Visuals"],
      ].map(([id, label]) =>
        h(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": String(tab === id),
            onclick: () => {
              tab = id;
              render();
            },
          },
          label
        )
      )
    );
    topHost.replaceChildren(tab === "map" ? renderMap(s) : renderViz(s));
    syncFrame(s);
  }

  // Load the current visualization into the frame, or leave the frame
  // alone if it is already showing it.
  let framed = "";
  function syncFrame(s) {
    const viz = s.vizzes[vizAt];
    const ready = viz?.html && !building.has(viz.id);
    const want = ready ? `${viz.id}:${viz.html.length}:${isDark()}` : "";
    if (want !== framed) {
      framed = want;
      frameHost.replaceChildren(
        ...(ready
          ? [
              h("iframe.st-frame", {
                title: viz.title,
                sandbox: "allow-scripts",
                referrerpolicy: "no-referrer",
                srcdoc: vizDocument(viz.html, {
                  dark: isDark(),
                  token: viz.id,
                }),
              }),
            ]
          : [])
      );
    }
    frameHost.hidden = !ready || tab !== "viz";
  }

  function renderMap(s) {
    if (!s.map.length)
      return h(
        "div.st-empty",
        null,
        "The skill map appears here once the tutor has broken the topic down."
      );
    const placing = s.phase === "diagnostic";
    const pct = overall(s.map);
    return h(
      "div.st-map",
      null,
      h(
        "div.st-overall",
        null,
        h("span", null, placing ? "Finding your level" : "Overall"),
        h(
          "div.st-meter",
          {
            role: "img",
            "aria-label": placing ? "Not placed yet" : `${pct} percent`,
          },
          h("i", { style: `width:${placing ? 0 : pct}%` })
        ),
        h("b", null, placing ? "" : `${pct}%`)
      ),
      h(
        "ul.st-skills",
        null,
        s.map.map(sub => {
          const here = sub.id === s.focus;
          return h(
            `li${here ? ".st-here" : ""}`,
            null,
            h(
              "div.st-skill-name",
              null,
              sub.name,
              here && h("span.st-focus", null, "current focus")
            ),
            h(
              "div.st-bar",
              {
                role: "img",
                "aria-label": placing
                  ? "Not placed yet"
                  : `Level ${sub.level} of 5, ${LEVELS[sub.level]}`,
              },
              [1, 2, 3, 4, 5].map(n =>
                h(
                  `i${!placing && n <= sub.level ? ".st-on" : ""}${n === TARGET ? ".st-target" : ""}`
                )
              )
            ),
            h(
              "div.st-skill-level",
              null,
              placing ? "placing…" : `${sub.level}/5 · ${LEVELS[sub.level]}`
            )
          );
        })
      ),
      h(
        "p.st-hint",
        null,
        `Levels are earned on two separate checks. The course ends when every row reaches ${TARGET}.`
      )
    );
  }

  function renderViz(s) {
    if (!s.vizzes.length)
      return h(
        "div.st-empty",
        null,
        "Nothing here yet. Miss an idea twice, or press “Show me”, and the tutor builds something to play with."
      );
    vizAt = Math.max(0, Math.min(s.vizzes.length - 1, vizAt));
    const viz = s.vizzes[vizAt];
    const state = building.get(viz.id);
    const step = d => () => {
      vizAt += d;
      render();
    };
    const bar = h(
      "div.st-vizbar",
      null,
      h("strong", null, viz.title),
      h("span.st-grow"),
      s.vizzes.length > 1 &&
        h(
          "span.st-pager",
          null,
          h(
            "button.st-btn.st-quiet",
            {
              type: "button",
              disabled: vizAt === 0,
              "aria-label": "Previous visualization",
              onclick: step(-1),
            },
            "‹"
          ),
          `${vizAt + 1} / ${s.vizzes.length}`,
          h(
            "button.st-btn.st-quiet",
            {
              type: "button",
              disabled: vizAt === s.vizzes.length - 1,
              "aria-label": "Next visualization",
              onclick: step(1),
            },
            "›"
          )
        ),
      h(
        "button.st-btn.st-quiet",
        {
          type: "button",
          disabled: state === "building",
          onclick: () => {
            viz.broken = "";
            buildViz(viz);
          },
        },
        "Rebuild"
      )
    );
    let body;
    if (state === "building")
      body = h(
        "div.st-empty.st-building",
        { role: "status" },
        h("span.st-dots", { "aria-hidden": "true" }, h("i"), h("i"), h("i")),
        "Building the visualization"
      );
    else if (state) body = h("div.st-empty", { role: "alert" }, state);
    else if (!viz.html)
      body = h(
        "div.st-empty",
        null,
        "This one was cleared to save space. Rebuild it to see it again."
      );
    return h(
      "div.st-viz",
      null,
      bar,
      viz.broken &&
        h(
          "p.st-error",
          { role: "alert" },
          "This visualization hit an error and may not work. Rebuild it to try again."
        ),
      body
    );
  }

  if (session)
    needMath(session.turns.map(t => t.say || "").join("")).then(render);
  render();
}
