// Anthropic's Claude API, through the official SDK, called from the
// browser with the reader's own key. The SDK is loaded only when a Claude
// key is used, so the page doesn't carry it otherwise.

import { ApiError } from "./errors.js";

let sdk = null;
async function client(key) {
  sdk ??= (await import("@anthropic-ai/sdk")).default;
  // The key is the reader's own and never leaves their browser except to
  // Anthropic, which is the case this switch exists for.
  return new sdk({ apiKey: key, dangerouslyAllowBrowser: true });
}

function translate(e) {
  if (!sdk || e instanceof ApiError) return e;
  if (e instanceof sdk.APIUserAbortError)
    return new ApiError("Stopped.", { kind: "aborted" });
  if (
    e instanceof sdk.AuthenticationError ||
    e instanceof sdk.PermissionDeniedError
  )
    return new ApiError(e.message, { status: e.status, kind: "key" });
  if (e instanceof sdk.RateLimitError)
    return new ApiError(e.message, { status: 429, kind: "quota" });
  if (e instanceof sdk.APIConnectionError)
    return new ApiError("Couldn't reach Anthropic. Check your connection.", {
      kind: "network",
    });
  if (e instanceof sdk.APIError)
    return new ApiError(e.message, { status: e.status || 0 });
  return e;
}

const limits = new Map(); // model id -> its output cap

async function listModels(key) {
  try {
    const anthropic = await client(key);
    const models = [];
    for await (const m of anthropic.models.list()) {
      if (m.max_tokens) limits.set(m.id, m.max_tokens);
      models.push({ id: m.id, label: m.display_name || m.id });
    }
    // Start on the current Opus where the key has it.
    const at = models.findIndex(m => m.id === "claude-opus-5-5");
    if (at > 0) models.unshift(...models.splice(at, 1));
    return models;
  } catch (e) {
    throw translate(e);
  }
}

async function generate({ key, model, system, turns, schema, signal }) {
  try {
    const anthropic = await client(key);
    if (!limits.has(model)) {
      const info = await anthropic.models.retrieve(model);
      limits.set(model, info.max_tokens || 16000);
    }
    const params = {
      model,
      max_tokens: Math.min(64000, limits.get(model)),
      system,
      messages: turns.map(t => ({ role: t.role, content: t.text })),
    };
    const run = extra =>
      anthropic.messages
        .stream({ ...params, ...extra }, { signal })
        .finalMessage();
    let message;
    if (schema) {
      try {
        message = await run({
          output_config: { format: { type: "json_schema", schema } },
        });
      } catch (e) {
        // A model without structured outputs: the prompt still asks for JSON.
        if (!(e instanceof sdk.BadRequestError)) throw e;
        message = await run({});
      }
    } else message = await run({});

    if (message.stop_reason === "refusal")
      throw new ApiError("Claude declined this request.", { kind: "blocked" });
    const text = message.content
      .filter(b => b.type === "text")
      .map(b => b.text)
      .join("");
    if (!text)
      throw new ApiError("Claude returned nothing.", { kind: "blocked" });
    return text;
  } catch (e) {
    throw translate(e);
  }
}

export default {
  id: "anthropic",
  name: "Claude",
  company: "Anthropic",
  keyUrl: "https://platform.claude.com/settings/keys",
  keyHint: "sk-ant-…",
  listModels,
  generate,
};
