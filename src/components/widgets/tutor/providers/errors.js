/** An error from a model provider, sorted into kinds the page can act on. */
export class ApiError extends Error {
  constructor(message, { status = 0, kind = "other" } = {}) {
    super(message);
    this.status = status;
    /**
     * "key" | "quota" | "blocked" | "cutoff" | "network" | "aborted" |
     * "other"
     */
    this.kind = kind;
  }
}

/** What to say when a reply stopped at the model's output limit. */
export const CUTOFF =
  "The reply was cut off before it finished. Try again, or pick a model with a larger output limit.";

export const cutoff = () => new ApiError(CUTOFF, { kind: "cutoff" });

const BAD_KEY =
  /api key (not valid|expired|not found)|invalid api key|incorrect api key|reported as leaked/i;
// A 429 for one request that is over the limit by itself: waiting, or
// another key, never fixes it.
const TOO_LARGE = /too large/i;

/**
 * Sort an HTTP failure into a kind. Only a real key problem is "key";
 * anything else (a region, a project setting, a missing model) is "other",
 * so the provider's own message is shown.
 */
export function kindOf(status, message = "") {
  if (status === 429) return TOO_LARGE.test(message) ? "other" : "quota";
  if (status === 401 || BAD_KEY.test(message)) return "key";
  return "other";
}

// Only a 400 that is about the schema is worth sending again without it:
// the prompt can be very long, and a second upload of it is not free.
const ABOUT_SCHEMA =
  /schema|response_format|responseSchema|response_mime|generation_?config|json/i;
const ABOUT_SIZE = /too long|too large|token|context/i;

/** Whether a failed schema request should be tried again without it. */
export function schemaRejected(e) {
  return (
    e instanceof ApiError &&
    e.status === 400 &&
    e.kind !== "key" &&
    ABOUT_SCHEMA.test(e.message) &&
    !ABOUT_SIZE.test(e.message)
  );
}
