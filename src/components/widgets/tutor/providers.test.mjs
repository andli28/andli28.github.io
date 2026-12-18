// Run with: node --test src/components/widgets/tutor/providers.test.mjs
//
// Each adapter's real code, against a stubbed `fetch`.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import anthropic from "./providers/anthropic.js";
import gemini from "./providers/gemini.js";
import openai from "./providers/openai.js";
import { ApiError, kindOf } from "./providers/errors.js";

const CUTOFF =
  "The reply was cut off before it finished. Try again, or pick a model with a larger output limit.";
const SCHEMA = {
  type: "object",
  properties: { say: { type: "string" } },
  required: ["say"],
};
const REPLY = JSON.stringify({ say: "What does main do here?" });
const TURNS = [{ role: "user", text: "hi" }];

const realFetch = globalThis.fetch;
let calls = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
});

/** Answer every request with `handler(url, body, init)`, keeping a log. */
function stub(handler) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method || "GET", body });
    if (init.signal?.aborted) throw abortError();
    return handler(String(url), body, init);
  };
}
const posts = () => calls.filter(c => c.method === "POST");
const abortError = () =>
  Object.assign(new Error("This operation was aborted"), {
    name: "AbortError",
  });
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** A response whose body fails with an AbortError once `ac` is aborted. */
function abortedBody(ac) {
  const body = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode('{"cand'));
      setTimeout(() => {
        ac.abort();
        ctrl.error(abortError());
      }, 5);
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function failure(promise) {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof ApiError, `expected an ApiError, got ${e}`);
    return e;
  }
  assert.fail("expected the call to throw");
}

// ---------------------------------------------------------------- errors

test("kindOf: only a real key problem is a key problem", () => {
  assert.equal(kindOf(401, "Unauthorized"), "key");
  assert.equal(
    kindOf(400, "API key not valid. Please pass a valid API key."),
    "key"
  );
  assert.equal(kindOf(400, "API key expired. Please renew it."), "key");
  assert.equal(kindOf(401, "Incorrect API key provided: sk-x."), "key");
  assert.equal(kindOf(403, "Your API key was reported as leaked."), "key");
  assert.equal(
    kindOf(403, "Country, region, or territory not supported"),
    "other"
  );
  assert.equal(
    kindOf(
      403,
      "Generative Language API has not been used in project 123 before or it is disabled."
    ),
    "other"
  );
  assert.equal(kindOf(404, "Model not found for this API key"), "other");
  assert.equal(kindOf(429, "Rate limit reached"), "quota");
  assert.equal(kindOf(429), "quota");
  assert.equal(
    kindOf(429, "Request too large for gpt-x: Limit 30000, Requested 52000."),
    "other"
  );
  assert.equal(kindOf(500, "boom"), "other");
});

// ---------------------------------------------------------------- Gemini

const gOk = (text = REPLY, finishReason = "STOP") =>
  json({
    candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason }],
  });
const gErr = (status, message) =>
  json({ error: { code: status, message, status: "X" } }, status);
const gGen = (extra = {}) =>
  gemini.generate({
    key: "AIza-x",
    model: "gemini-test",
    system: "SYS",
    turns: TURNS,
    ...extra,
  });

test("Gemini: a schema call succeeds and sends the schema", async () => {
  stub(() => gOk());
  assert.equal(await gGen({ schema: SCHEMA }), REPLY);
  assert.equal(posts().length, 1);
  const config = posts()[0].body.generationConfig;
  assert.equal(config.responseMimeType, "application/json");
  assert.equal(config.responseSchema.type, "OBJECT");
});

test("Gemini: a call without a schema asks for no JSON mode", async () => {
  stub(() => gOk("<div>hello</div>"));
  assert.equal(await gGen(), "<div>hello</div>");
  assert.equal(posts().length, 1);
  assert.equal("generationConfig" in posts()[0].body, false);
});

test("Gemini: MAX_TOKENS is a cutoff, with or without partial text", async () => {
  for (const text of [REPLY.slice(0, 12), ""]) {
    stub(() => gOk(text, "MAX_TOKENS"));
    const e = await failure(gGen({ schema: SCHEMA }));
    assert.equal(e.kind, "cutoff");
    assert.equal(e.message, CUTOFF);
  }
});

test("Gemini: empty replies say why", async () => {
  stub(() => gOk("", "RECITATION"));
  let e = await failure(gGen());
  assert.equal(e.kind, "blocked");
  assert.equal(
    e.message,
    "Gemini stopped because its reply repeated existing text too closely, which can happen when it quotes code. Try again, or use another model."
  );

  stub(() => gOk("", "SAFETY"));
  e = await failure(gGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "Gemini's safety filter stopped this reply.");

  stub(() => gOk("", "OTHER"));
  e = await failure(gGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "Gemini returned nothing (OTHER).");

  stub(() => json({ promptFeedback: { blockReason: "SAFETY" } }));
  e = await failure(gGen());
  assert.equal(e.message, "Gemini's safety filter stopped this reply.");

  stub(() => json({}));
  e = await failure(gGen());
  assert.equal(e.message, "Gemini returned nothing.");
});

test("Gemini: HTTP failures are sorted into kinds", async () => {
  stub(() => gErr(400, "API key not valid. Please pass a valid API key."));
  let e = await failure(gGen({ schema: SCHEMA }));
  assert.equal(e.kind, "key");
  assert.equal(posts().length, 1);

  stub(() =>
    gErr(403, "Generative Language API has not been used in project 1")
  );
  e = await failure(gGen());
  assert.equal(e.kind, "other");
  assert.match(e.message, /has not been used in project/);

  stub(() => gErr(429, "You exceeded your current quota."));
  e = await failure(gGen());
  assert.equal(e.kind, "quota");

  stub(() => gErr(429, "Request too large: requested 250000 tokens."));
  e = await failure(gGen());
  assert.equal(e.kind, "other");
  assert.equal(e.status, 429);
  assert.equal(e.message, "Request too large: requested 250000 tokens.");

  stub(() => new Response("", { status: 503 }));
  e = await failure(gGen());
  assert.equal(e.kind, "other");
  assert.equal(e.message, "Gemini answered 503.");
});

test("Gemini: network failure and abort", async () => {
  stub(() => {
    throw new TypeError("Failed to fetch");
  });
  let e = await failure(gGen());
  assert.equal(e.kind, "network");

  const before = new AbortController();
  before.abort();
  stub(() => gOk());
  e = await failure(gGen({ signal: before.signal }));
  assert.equal(e.kind, "aborted");

  const during = new AbortController();
  stub(() => abortedBody(during));
  e = await failure(gGen({ signal: during.signal, schema: SCHEMA }));
  assert.equal(e.kind, "aborted");
  assert.equal(e.message, "Stopped.");
  assert.equal(posts().length, 1);
});

test("Gemini: a 400 about size is not sent again", async () => {
  stub(() =>
    gErr(
      400,
      "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576)."
    )
  );
  let e = await failure(gGen({ schema: SCHEMA }));
  assert.equal(e.kind, "other");
  assert.equal(posts().length, 1);

  stub(() => gErr(400, "prompt is too long"));
  e = await failure(gGen({ schema: SCHEMA }));
  assert.equal(e.message, "prompt is too long");
  assert.equal(posts().length, 1);

  stub(() => gErr(400, "User location is not supported for the API use."));
  await failure(gGen({ schema: SCHEMA }));
  assert.equal(posts().length, 1);
});

test("Gemini: a 400 about the schema is retried without it", async () => {
  stub((url, body) =>
    body.generationConfig
      ? gErr(
          400,
          "Invalid JSON payload received. Unknown name \"responseSchema\" at 'generation_config'"
        )
      : gOk()
  );
  assert.equal(await gGen({ schema: SCHEMA }), REPLY);
  assert.equal(posts().length, 2);
  assert.ok(posts()[0].body.generationConfig);
  assert.equal("generationConfig" in posts()[1].body, false);
});

test("Gemini: model list keeps text models, strongest first", async () => {
  const m = (id, methods = ["generateContent"]) => ({
    name: `models/${id}`,
    displayName: id,
    supportedGenerationMethods: methods,
  });
  stub(() =>
    json({
      models: [
        m("gemini-2.5-flash"),
        m("gemini-3-pro-preview"),
        m("gemini-embedding-001", ["embedContent"]),
        m("gemini-2.5-flash-image"),
        m("gemini-2.5-pro"),
        m("gemma-3-27b-it"),
      ],
    })
  );
  const ids = (await gemini.listModels("AIza-x")).map(x => x.id);
  assert.deepEqual(ids, [
    "gemini-3-pro-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
  ]);
});

// ---------------------------------------------------------------- OpenAI

const oOk = (content = REPLY, finish_reason = "stop", message = {}) =>
  json({
    choices: [
      { message: { role: "assistant", content, ...message }, finish_reason },
    ],
  });
const oErr = (status, message, code = null) =>
  json({ error: { message, type: "invalid_request_error", code } }, status);
const oGen = (extra = {}) =>
  openai.generate({
    key: "sk-x",
    model: "gpt-test",
    system: "SYS",
    turns: TURNS,
    ...extra,
  });

test("OpenAI: a schema call succeeds and asks for JSON", async () => {
  stub(() => oOk());
  assert.equal(await oGen({ schema: SCHEMA }), REPLY);
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0].body.response_format, { type: "json_object" });
  assert.deepEqual(posts()[0].body.messages, [
    { role: "system", content: "SYS" },
    { role: "user", content: "hi" },
  ]);
});

test("OpenAI: a call without a schema sends no response_format", async () => {
  stub(() => oOk("<div>hello</div>"));
  assert.equal(await oGen(), "<div>hello</div>");
  assert.equal(posts().length, 1);
  assert.equal("response_format" in posts()[0].body, false);
});

test("OpenAI: finish_reason length is a cutoff", async () => {
  for (const content of [REPLY.slice(0, 12), "", null]) {
    stub(() => oOk(content, "length"));
    const e = await failure(oGen({ schema: SCHEMA }));
    assert.equal(e.kind, "cutoff");
    assert.equal(e.message, CUTOFF);
  }
});

test("OpenAI: content filter, refusal and empty replies are blocked", async () => {
  stub(() => oOk(null, "content_filter"));
  let e = await failure(oGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "OpenAI's content filter stopped this reply.");

  stub(() => oOk(null, "stop", { refusal: "I can't help with that." }));
  e = await failure(oGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "The model declined this request.");

  stub(() => oOk(""));
  e = await failure(oGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "OpenAI returned nothing.");
});

test("OpenAI: HTTP failures are sorted into kinds", async () => {
  stub(() => oErr(401, "Incorrect API key provided: sk-x."));
  let e = await failure(oGen({ schema: SCHEMA }));
  assert.equal(e.kind, "key");
  assert.equal(posts().length, 1);

  stub(() => oErr(403, "Country, region, or territory not supported"));
  e = await failure(oGen());
  assert.equal(e.kind, "other");
  assert.equal(e.message, "Country, region, or territory not supported");

  stub(() => oErr(404, "The model `gpt-nope` does not exist"));
  e = await failure(oGen());
  assert.equal(e.kind, "other");

  stub(() => oErr(429, "Rate limit reached for gpt-test. Try again in 20s."));
  e = await failure(oGen());
  assert.equal(e.kind, "quota");

  stub(() => oErr(429, "You exceeded your current quota."));
  e = await failure(oGen());
  assert.equal(e.kind, "quota");

  const big =
    "Request too large for gpt-test in organization org-x on tokens per min (TPM): Limit 30000, Requested 52000.";
  stub(() => oErr(429, big));
  e = await failure(oGen({ schema: SCHEMA }));
  assert.equal(e.kind, "other");
  assert.equal(e.status, 429);
  assert.equal(e.message, big);
  assert.equal(posts().length, 1);
});

test("OpenAI: network failure and abort", async () => {
  stub(() => {
    throw new TypeError("Failed to fetch");
  });
  let e = await failure(oGen());
  assert.equal(e.kind, "network");

  const before = new AbortController();
  before.abort();
  stub(() => oOk());
  e = await failure(oGen({ signal: before.signal }));
  assert.equal(e.kind, "aborted");

  const during = new AbortController();
  stub(() => abortedBody(during));
  e = await failure(oGen({ signal: during.signal, schema: SCHEMA }));
  assert.equal(e.kind, "aborted");
  assert.equal(e.message, "Stopped.");
  assert.equal(posts().length, 1);
});

test("OpenAI: a 400 about size is not sent again", async () => {
  stub(() => oErr(400, "prompt is too long"));
  let e = await failure(oGen({ schema: SCHEMA }));
  assert.equal(e.message, "prompt is too long");
  assert.equal(posts().length, 1);

  stub(() =>
    oErr(
      400,
      "This model's maximum context length is 128000 tokens. However, your messages resulted in 250000 tokens.",
      "context_length_exceeded"
    )
  );
  e = await failure(oGen({ schema: SCHEMA }));
  assert.equal(e.kind, "other");
  assert.equal(posts().length, 1);

  stub(() => oErr(400, "Unsupported value: 'messages[0].role'"));
  await failure(oGen({ schema: SCHEMA }));
  assert.equal(posts().length, 1);
});

test("OpenAI: a 400 about the format is retried without it", async () => {
  stub((url, body) =>
    body.response_format
      ? oErr(
          400,
          "Invalid parameter: 'response_format' of type 'json_object' is not supported with this model."
        )
      : oOk()
  );
  assert.equal(await oGen({ schema: SCHEMA }), REPLY);
  assert.equal(posts().length, 2);
  assert.ok(posts()[0].body.response_format);
  assert.equal("response_format" in posts()[1].body, false);
});

test("OpenAI: model list keeps chat models, newest first", async () => {
  const ids = [
    ["gpt-4o", 100],
    ["gpt-5", 500],
    ["gpt-5-mini", 510],
    ["gpt-5-pro", 520],
    ["gpt-5-pro-2025-10-06", 521],
    ["o3", 400],
    ["o3-pro", 410],
    ["o4-mini", 420],
    ["gpt-4-base", 90],
    ["gpt-5-codex", 530],
    ["computer-use-preview", 300],
    ["gpt-5-computer-use", 531],
    ["omni-moderation-latest", 200],
    ["whisper-1", 10],
    ["dall-e-3", 20],
    ["text-embedding-3-large", 30],
    ["gpt-4o-audio-preview", 110],
    ["gpt-4o-realtime-preview", 111],
    ["gpt-4o-search-preview", 112],
    ["gpt-4o-transcribe", 113],
    ["gpt-image-1", 114],
    ["gpt-3.5-turbo-instruct", 50],
    ["gpt-4o-mini-tts", 115],
    ["chatgpt-4o-latest", 120],
    ["gpt-4.1-preprod", 130],
    ["babbage-002", 5],
  ];
  stub(() =>
    json({
      data: ids.map(([id, created]) => ({ id, created, object: "model" })),
    })
  );
  const models = await openai.listModels("sk-x");
  assert.deepEqual(
    models.map(m => m.id),
    [
      "gpt-5-mini",
      "gpt-5",
      "o4-mini",
      "o3",
      "gpt-4.1-preprod",
      "chatgpt-4o-latest",
      "gpt-4o",
    ]
  );
  assert.deepEqual(models[0], { id: "gpt-5-mini", label: "gpt-5-mini" });
});

// ------------------------------------------------------------- Anthropic

/** A Messages API reply, as the server-sent events the SDK streams. */
function aStream(texts = [REPLY], stop = "end_turn") {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
  ];
  texts.forEach((text, index) => {
    events.push({
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    });
    for (let k = 0; k < text.length; k += 7)
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: text.slice(k, k + 7) },
      });
    events.push({ type: "content_block_stop", index });
  });
  events.push({
    type: "message_delta",
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 5 },
  });
  events.push({ type: "message_stop" });
  return new Response(
    events
      .map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}
const aErr = (status, type, message, headers = {}) =>
  json({ type: "error", error: { type, message } }, status, headers);
const aModel = (max_tokens = 128000) =>
  json({ id: "x", type: "model", display_name: "X", max_tokens });
const isModel = url => url.includes("/v1/models");
/** Model lookups succeed; `messages` answers the POST. */
const aStub = messages =>
  stub((url, body, init) =>
    isModel(url) ? aModel() : messages(url, body, init)
  );
// The adapter remembers each model's output cap, so every test uses its own.
let aCount = 0;
const aGen = (extra = {}) =>
  anthropic.generate({
    key: "sk-ant-x",
    model: `claude-test-${aCount++}`,
    system: "SYS",
    turns: TURNS,
    ...extra,
  });

test("Claude: a schema call succeeds and sends the schema", async () => {
  aStub(() => aStream());
  assert.equal(await aGen({ schema: SCHEMA }), REPLY);
  assert.equal(posts().length, 1);
  const body = posts()[0].body;
  assert.deepEqual(body.output_config, {
    format: { type: "json_schema", schema: SCHEMA },
  });
  assert.equal(body.max_tokens, 64000);
  assert.equal(body.system, "SYS");
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

test("Claude: a call without a schema sends no output_config", async () => {
  aStub(() => aStream(["<div>", "hello</div>"]));
  assert.equal(await aGen(), "<div>hello</div>");
  assert.equal(posts().length, 1);
  assert.equal("output_config" in posts()[0].body, false);
});

test("Claude: stopping at a limit is a cutoff", async () => {
  for (const stop of ["max_tokens", "model_context_window_exceeded"])
    for (const texts of [[REPLY.slice(0, 12)], []]) {
      aStub(() => aStream(texts, stop));
      const e = await failure(aGen({ schema: SCHEMA }));
      assert.equal(e.kind, "cutoff", stop);
      assert.equal(e.message, CUTOFF);
    }
});

test("Claude: refusal and empty replies are blocked", async () => {
  aStub(() => aStream(["I can't"], "refusal"));
  let e = await failure(aGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "Claude declined this request.");

  aStub(() => aStream([]));
  e = await failure(aGen());
  assert.equal(e.kind, "blocked");
  assert.equal(e.message, "Claude returned nothing.");
});

test("Claude: 401 is a key problem, 403 is not", async () => {
  stub(() => aErr(401, "authentication_error", "invalid x-api-key"));
  let e = await failure(aGen());
  assert.equal(e.kind, "key");
  assert.equal(e.status, 401);

  aStub(() =>
    aErr(403, "permission_error", "This model is not available in your region.")
  );
  e = await failure(aGen());
  assert.equal(e.kind, "other");
  assert.equal(e.status, 403);
  assert.match(e.message, /not available in your region/);

  stub(() => aErr(403, "permission_error", "nope"));
  e = await failure(anthropic.listModels("sk-ant-x"));
  assert.equal(e.kind, "other");

  stub(() => aErr(404, "not_found_error", "model: nope"));
  e = await failure(aGen());
  assert.equal(e.kind, "other");
  assert.equal(e.status, 404);
});

test("Claude: a 429 is quota, and is not retried by the SDK", async () => {
  aStub(() =>
    aErr(429, "rate_limit_error", "rate limited", { "retry-after": "0" })
  );
  const e = await failure(aGen());
  assert.equal(e.kind, "quota");
  assert.equal(e.status, 429);
  assert.equal(posts().length, 1);
});

test("Claude: an overloaded reply is not retried by the SDK either", async () => {
  aStub(() =>
    aErr(529, "overloaded_error", "Overloaded", { "retry-after-ms": "1" })
  );
  const e = await failure(aGen());
  assert.equal(e.kind, "other");
  assert.equal(posts().length, 1);
});

test("Claude: a 429 for a request that is too large is not quota", async () => {
  aStub(() =>
    aErr(
      429,
      "rate_limit_error",
      "Request too large: this request would exceed your organization's rate limit of 30,000 input tokens per minute."
    )
  );
  const e = await failure(aGen({ schema: SCHEMA }));
  assert.equal(e.kind, "other");
  assert.equal(e.status, 429);
  assert.match(e.message, /Request too large/);
  assert.equal(posts().length, 1);
});

test("Claude: network failure and abort", async () => {
  stub(() => {
    throw new TypeError("Failed to fetch");
  });
  let e = await failure(aGen());
  assert.equal(e.kind, "network");

  const before = new AbortController();
  before.abort();
  aStub(() => aStream());
  e = await failure(aGen({ signal: before.signal }));
  assert.equal(e.kind, "aborted");
  assert.equal(posts().length, 0);
});

test("Claude: the model lookup can be aborted", async () => {
  const ac = new AbortController();
  stub((url, body, init) => {
    assert.ok(init.signal, "the lookup carries a signal");
    if (!isModel(url)) return aStream();
    return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(abortError()));
      setTimeout(() => ac.abort(), 5);
      setTimeout(() => resolve(aModel()), 200);
    });
  });
  const e = await failure(aGen({ signal: ac.signal }));
  assert.equal(e.kind, "aborted");
  assert.equal(posts().length, 0);
});

test("Claude: abort while the reply is streaming", async () => {
  const ac = new AbortController();
  aStub((url, body, init) => {
    const start = {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    };
    const body2 = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(
          new TextEncoder().encode(
            `event: message_start\ndata: ${JSON.stringify(start)}\n\n`
          )
        );
        init.signal.addEventListener("abort", () => ctrl.error(abortError()));
        setTimeout(() => ac.abort(), 10);
      },
    });
    return new Response(body2, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  const e = await failure(aGen({ signal: ac.signal }));
  assert.equal(e.kind, "aborted");
});

test("Claude: a 400 about size is not sent again", async () => {
  aStub(() =>
    aErr(
      400,
      "invalid_request_error",
      "prompt is too long: 250000 tokens > 200000 maximum"
    )
  );
  let e = await failure(aGen({ schema: SCHEMA }));
  assert.equal(e.kind, "other");
  assert.equal(e.status, 400);
  assert.match(e.message, /prompt is too long/);
  assert.equal(posts().length, 1);

  aStub(() =>
    aErr(
      400,
      "invalid_request_error",
      "Your credit balance is too low to access the Anthropic API."
    )
  );
  e = await failure(aGen({ schema: SCHEMA }));
  assert.match(e.message, /credit balance/);
  assert.equal(posts().length, 1);
});

test("Claude: a 400 about the schema is retried without it", async () => {
  aStub((url, body) =>
    body.output_config
      ? aErr(
          400,
          "invalid_request_error",
          "output_config: structured outputs are not supported by this model"
        )
      : aStream()
  );
  assert.equal(await aGen({ schema: SCHEMA }), REPLY);
  assert.equal(posts().length, 2);
  assert.ok(posts()[0].body.output_config);
  assert.equal("output_config" in posts()[1].body, false);
});

test("Claude: model list, current Opus first", async () => {
  stub(() =>
    json({
      data: [
        { id: "claude-haiku-5-5", display_name: "Haiku", max_tokens: 64000 },
        { id: "claude-opus-5-5", display_name: "Opus", max_tokens: 128000 },
      ],
      has_more: false,
      first_id: "a",
      last_id: "b",
    })
  );
  assert.deepEqual(await anthropic.listModels("sk-ant-x"), [
    { id: "claude-opus-5-5", label: "Opus" },
    { id: "claude-haiku-5-5", label: "Haiku" },
  ]);
});

test("an ordinary tokens-per-minute limit is still a limit", async () => {
  const { kindOf } = await import("./providers/errors.js");
  assert.equal(
    kindOf(
      429,
      "Rate limit reached for gpt-x on tokens per min (TPM): Limit 30000, Used 22954, Requested 8960. Please try again in 3.8s."
    ),
    "quota"
  );
});
