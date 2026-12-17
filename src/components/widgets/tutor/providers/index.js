// The model providers the tutor can run on. Each one has the same shape:
//   listModels(key) → [{ id, label }]
//   generate({ key, model, system, turns, schema, signal }) → text
// where `turns` is [{ role: "user" | "assistant", text }] and `schema` is
// an optional JSON Schema for the reply.

import anthropic from "./anthropic.js";
import gemini from "./gemini.js";
import openai from "./openai.js";

export { ApiError } from "./errors.js";

export const PROVIDERS = [gemini, anthropic, openai];
export const provider = id => PROVIDERS.find(p => p.id === id) || gemini;
