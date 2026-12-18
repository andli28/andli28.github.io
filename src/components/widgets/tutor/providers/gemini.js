// Google's Gemini API, called straight from the browser with the reader's
// own key.

import { ApiError, cutoff, kindOf, schemaRejected } from "./errors.js";

const BASE = "https://generativelanguage.googleapis.com/v1beta";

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
  } catch (e) {
    if (e?.name === "AbortError" || signal?.aborted)
      throw new ApiError("Stopped.", { kind: "aborted" });
    /* otherwise an empty or non-JSON body; handled below */
  }
  if (!res.ok) {
    const message = data?.error?.message || `Gemini answered ${res.status}.`;
    const kind = kindOf(res.status, message);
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
async function listModels(key, signal) {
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
 * JSON Schema, as the other providers take it, in the dialect Gemini
 * wants: upper-case types, `nullable` for "or null", and an explicit
 * property order (Gemini otherwise writes fields alphabetically).
 */
export function toGeminiSchema(schema) {
  const orNull = schema.anyOf?.find(s => s.type !== "null");
  if (schema.anyOf && orNull)
    return { ...toGeminiSchema(orNull), nullable: true };
  const out = { type: String(schema.type).toUpperCase() };
  if (schema.enum) out.enum = schema.enum;
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, toGeminiSchema(v)])
    );
    out.propertyOrdering = Object.keys(schema.properties);
    if (schema.required) out.required = schema.required;
  }
  return out;
}

const NOTHING = {
  RECITATION:
    "Gemini stopped because its reply repeated existing text too closely, which can happen when it quotes code. Try again, or use another model.",
  SAFETY: "Gemini's safety filter stopped this reply.",
};

/**
 * One reply. `schema` (JSON Schema) asks for JSON in that shape; if this
 * model or API version won't take the schema, ask again for plain JSON,
 * which the prompt already describes.
 */
async function generate({ key, model, system, turns, schema, signal }) {
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: turns.map(t => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: [{ text: t.text }],
    })),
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
            responseSchema: toGeminiSchema(schema),
          },
        },
      });
    } catch (e) {
      if (!schemaRejected(e)) throw e;
      data = await call(path, { key, signal, body });
    }
  } else data = await call(path, { key, signal, body });

  const candidate = data?.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter(p => !p.thought && typeof p.text === "string")
    .map(p => p.text)
    .join("");
  if (candidate?.finishReason === "MAX_TOKENS") throw cutoff();
  if (!text) {
    const why = data?.promptFeedback?.blockReason || candidate?.finishReason;
    throw new ApiError(
      NOTHING[why] ||
        (why
          ? `Gemini returned nothing (${why}).`
          : "Gemini returned nothing."),
      { kind: "blocked" }
    );
  }
  return text;
}

export default {
  id: "gemini",
  name: "Gemini",
  company: "Google",
  keyUrl: "https://aistudio.google.com/apikey",
  keyHint: "AIza…",
  listModels,
  generate,
};
