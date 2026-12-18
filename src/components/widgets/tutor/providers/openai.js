// OpenAI's API, called straight from the browser with the reader's own
// key.

import { ApiError, cutoff, kindOf, schemaRejected } from "./errors.js";

const BASE = "https://api.openai.com/v1";

async function call(path, { key, body, signal }) {
  let res;
  try {
    res = await fetch(`${BASE}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${key}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError")
      throw new ApiError("Stopped.", { kind: "aborted" });
    throw new ApiError("Couldn't reach OpenAI. Check your connection.", {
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
    const message = data?.error?.message || `OpenAI answered ${res.status}.`;
    throw new ApiError(message, {
      status: res.status,
      kind: kindOf(res.status, message),
    });
  }
  return data;
}

const CHAT = /^(gpt-|o\d|chatgpt-)/;
const NOT_CHAT =
  /audio|realtime|image|tts|transcribe|embedding|search|instruct|moderation|codex|whisper|dall|computer-use|-pro\b|-base/;

/** The chat models this key can use, newest first. */
async function listModels(key, signal) {
  const data = await call("models", { key, signal });
  return (data?.data || [])
    .filter(m => CHAT.test(m.id) && !NOT_CHAT.test(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0))
    .map(m => ({ id: m.id, label: m.id }));
}

async function generate({ key, model, system, turns, schema, signal }) {
  const body = {
    model,
    messages: [
      { role: "system", content: system },
      ...turns.map(t => ({ role: t.role, content: t.text })),
    ],
  };
  let data;
  if (schema) {
    try {
      data = await call("chat/completions", {
        key,
        signal,
        body: { ...body, response_format: { type: "json_object" } },
      });
    } catch (e) {
      if (!schemaRejected(e)) throw e;
      data = await call("chat/completions", { key, signal, body });
    }
  } else data = await call("chat/completions", { key, signal, body });

  const choice = data?.choices?.[0];
  const text = choice?.message?.content;
  if (choice?.finish_reason === "length") throw cutoff();
  if (choice?.finish_reason === "content_filter")
    throw new ApiError("OpenAI's content filter stopped this reply.", {
      kind: "blocked",
    });
  if (!text)
    throw new ApiError(
      choice?.message?.refusal
        ? "The model declined this request."
        : "OpenAI returned nothing.",
      { kind: "blocked" }
    );
  return text;
}

export default {
  id: "openai",
  name: "OpenAI",
  company: "OpenAI",
  keyUrl: "https://platform.openai.com/api-keys",
  keyHint: "sk-…",
  listModels,
  generate,
};
