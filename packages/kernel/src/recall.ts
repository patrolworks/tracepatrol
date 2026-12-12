/** What a memory search asks and answers, and how text is matched when no index does it. */

export type Recalled = {
  scope: string;
  text: string;
  kind: string | null;
  occurredAt: Date;
  proofCount: number;
  /** From 0 to 1. */
  score: number;
  documentId: string;
  tags: string[];
  sessionId: string | null;
};

export type RecallQuery = {
  scope: string;
  query: string;
  /** All of them, or the memory is out. */
  tags: string[];
  limit: number;
};

export const queryWords = (query: string): string[] => [
  ...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []),
];

/** The share of the words found in the text. */
export function matchScore(words: readonly string[], text: string): number {
  if (!words.length) return 0;
  const lower = text.toLowerCase();
  return words.filter((word) => lower.includes(word)).length / words.length;
}
