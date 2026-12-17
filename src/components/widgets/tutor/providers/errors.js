/** An error from a model provider, sorted into kinds the page can act on. */
export class ApiError extends Error {
  constructor(message, { status = 0, kind = "other" } = {}) {
    super(message);
    this.status = status;
    /** "key" | "quota" | "blocked" | "network" | "aborted" | "other" */
    this.kind = kind;
  }
}

/** Sort an HTTP failure into a kind. */
export function kindOf(status, message = "") {
  if (status === 429) return "quota";
  if (status === 401 || status === 403 || /api key/i.test(message))
    return "key";
  return "other";
}
