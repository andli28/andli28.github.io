// The reader's API keys. There can be several, from different providers,
// so that the reader can choose which model teaches them and the page can
// carry on with the next key when one runs out. Each key remembers its
// provider and its own model.

const AT = "tutor:keys";
// Where the first version of the page kept its single key.
const OLD_KEY = "tutor:key";
const OLD_MODEL = "tutor:model";

const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

export function loadKeys(storage) {
  let data = null;
  try {
    data = JSON.parse(storage.getItem(AT) || "null");
  } catch {
    /* start empty */
  }
  const state = {
    // keys saved before there was a choice of provider are Gemini keys
    keys: (Array.isArray(data?.keys) ? data.keys : [])
      .filter(k => k && typeof k.key === "string" && k.key)
      .map(k => ({ provider: "gemini", ...k })),
    active: data?.active || null,
    auto: data?.auto !== false,
  };
  if (!data) {
    const old = storage.getItem(OLD_KEY);
    if (old) {
      addKey(state, { key: old, model: storage.getItem(OLD_MODEL) || "" });
      saveKeys(storage, state);
      storage.removeItem(OLD_KEY);
      storage.removeItem(OLD_MODEL);
    }
  }
  if (!state.keys.some(k => k.id === state.active))
    state.active = state.keys[0]?.id || null;
  return state;
}

export function saveKeys(storage, state) {
  try {
    storage.setItem(AT, JSON.stringify(state));
  } catch {
    /* the keys still work for this visit */
  }
}

/** Add a key, or update the entry that already holds it. */
export function addKey(
  state,
  { key, label = "", model = "", provider = "gemini" }
) {
  const value = key.trim();
  let entry = state.keys.find(k => k.key === value && k.provider === provider);
  if (entry) {
    if (label.trim()) entry.label = label.trim();
    if (model) entry.model = model;
  } else {
    entry = {
      id: uid(),
      label: label.trim() || `Key ${state.keys.length + 1}`,
      provider,
      key: value,
      model,
    };
    state.keys.push(entry);
  }
  if (!state.active) state.active = entry.id;
  return entry;
}

/**
 * Put a new key in place of the one a provider already has, keeping its
 * place in the list and whether it's the one in use.
 */
export function replaceKey(state, { key, model, provider }) {
  const entry = state.keys.find(k => k.provider === provider);
  if (!entry) return addKey(state, { key, model, provider, label: provider });
  entry.key = key.trim();
  entry.model = model;
  delete entry.dead;
  return entry;
}

export function removeKey(state, id) {
  state.keys = state.keys.filter(k => k.id !== id);
  if (state.active === id) state.active = state.keys[0]?.id || null;
}

export const activeKey = state =>
  state.keys.find(k => k.id === state.active) || null;

/** Keys that can be used right now: they have a model chosen. */
const usable = state => state.keys.filter(k => k.model);

/**
 * The order to try keys in for one request: the active one, then the
 * rest in list order starting after it. Just the active one if switching
 * is off.
 */
export function tryOrder(state) {
  const all = usable(state);
  const at = all.findIndex(k => k.id === state.active);
  if (at < 0) return state.auto ? all : [];
  return state.auto ? [...all.slice(at), ...all.slice(0, at)] : [all[at]];
}

/** "…a1B2", enough to tell keys apart without showing them. */
export const maskKey = key => `…${key.slice(-4)}`;

/**
 * Run `call(entry)` with the active key, moving to the next key when one
 * is out of quota or refused. Returns { value, entry, skipped }, where
 * `skipped` lists the keys that failed on the way. Makes the key that
 * worked the active one. Throws the last error if none worked.
 */
export async function withKeys(state, call) {
  const order = tryOrder(state);
  if (!order.length) throw new Error("Add an API key in settings.");
  const skipped = [];
  let last;
  for (const entry of order) {
    try {
      const value = await call(entry);
      delete entry.dead;
      if (skipped.length) state.active = entry.id;
      return { value, entry, skipped };
    } catch (e) {
      last = e;
      // A refused key stays refused: remember it, so the page can say so.
      if (e?.kind === "key") entry.dead = true;
      if (e?.kind !== "quota" && e?.kind !== "key") throw e;
      skipped.push({ entry, kind: e.kind });
    }
  }
  if (last) last.tried = skipped.length;
  throw last;
}
