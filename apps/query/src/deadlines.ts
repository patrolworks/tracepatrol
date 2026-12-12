/** The time one query may take, and within it the memory index. */
export const DEADLINES = {
  /** The whole request: authentication, body, work and the fallback. */
  requestMs: 13_000,
  /** After this the documents answer instead. A cold index takes several seconds. */
  indexMs: 10_000,
  /** The server closes a quiet connection after this; its own default is shorter than a request may take. */
  idleSeconds: 15,
} as const;
