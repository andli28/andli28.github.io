// Talking to the Gemini API straight from the browser, with the reader's
// own key. Nothing here goes through this site.

const BASE = "https://generativelanguage.googleapis.com/v1beta";

export class ApiError extends Error {
  constructor(message, { status = 0, kind = "other" } = {}) {
    super(message);
    this.status = status;
    /** "key" | "quota" | "blocked" | "network" | "aborted" | "other" */
    this.kind = kind;
  }
}

async function call(path, { key, body, signal }) {
  let res;
  try {
    res = await fetch(`${BASE}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "x-goog-api-key": key,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError")
      throw new ApiError("Stopped.", { kind: "aborted" });
    throw new ApiError("Couldn't reach Gemini. Check your connection.", {
      kind: "network",
    });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* an empty or non-JSON body; handled below */
  }
  if (!res.ok) {
    const message = data?.error?.message || `Gemini answered ${res.status}.`;
    const kind =
      res.status === 429
        ? "quota"
        : res.status === 401 || res.status === 403 || /api key/i.test(message)
          ? "key"
          : "other";
    throw new ApiError(message, { status: res.status, kind });
  }
  return data;
}

const version = id => {
  const m = id.match(/gemini-(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0;
};
const tier = id =>
  /flash-lite|nano/.test(id)
    ? 0
    : /flash/.test(id)
      ? 1
      : /pro/.test(id)
        ? 3
        : 2;
const stable = id => (/preview|exp|latest/.test(id) ? 0 : 1);

/**
 * The text models this key can use, best guess at the strongest first.
 * Names change faster than this page does, so the list comes from the API
 * and the reader can pick.
 */
export async function listModels(key, signal) {
  const data = await call("models?pageSize=200", { key, signal });
  return (data?.models || [])
    .filter(m => m.supportedGenerationMethods?.includes("generateContent"))
    .map(m => ({
      id: m.name.replace(/^models\//, ""),
      label: m.displayName || m.name,
    }))
    .filter(
      m =>
        m.id.startsWith("gemini") &&
        !/embedding|image|tts|audio|live|robotics|computer-use/.test(m.id)
    )
    .sort(
      (a, b) =>
        version(b.id) - version(a.id) ||
        tier(b.id) - tier(a.id) ||
        stable(b.id) - stable(a.id) ||
        a.id.localeCompare(b.id)
    );
}

/**
 * One reply. `schema` asks for JSON in that shape; if this model or API
 * version won't take the schema, ask again for plain JSON, which the
 * prompt already describes.
 */
export async function generate({
  key,
  model,
  system,
  contents,
  schema,
  signal,
}) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents,
  };
  const path = `models/${encodeURIComponent(model)}:generateContent`;
  let data;
  if (schema) {
    try {
      data = await call(path, {
        key,
        signal,
        body: {
          ...body,
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema,
          },
        },
      });
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 400 || e.kind === "key")
        throw e;
      data = await call(path, { key, signal, body });
    }
  } else data = await call(path, { key, signal, body });

  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter(p => !p.thought && typeof p.text === "string")
    .map(p => p.text)
    .join("");
  if (!text) {
    const why = data?.promptFeedback?.blockReason || candidate?.finishReason;
    throw new ApiError(
      why ? `Gemini returned nothing (${why}).` : "Gemini returned nothing.",
      { kind: "blocked" }
    );
  }
  return text;
}
