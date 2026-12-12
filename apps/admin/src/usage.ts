/** What went wrong in how the command was typed, and the two ways it is reported. */
export class Usage extends Error {
  override name = "Usage";
}

export type Io = {
  /** The result, on standard output. */
  out(line: string): void;
  /** Everything said about it, on standard error. */
  note(line: string): void;
};
