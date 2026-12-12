/**
 * Which numbered migrations a store still needs. The files are read and run by each store's adapter; this decides.
 */

export type Migration = {
  version: number;
  name: string;
  sha256: string;
  sql: string;
};
export type Applied = { version: number; sha256: string };

/** Something waiting does not fix: a person has to look at the files. */
export class MigrationError extends Error {
  override name = "MigrationError";
}

/**
 * Those not applied, in order. An applied file that changed is refused. A version applied without a file here is
 * from newer code and is left alone.
 */
export function pending(files: readonly Migration[], applied: readonly Applied[]): Migration[] {
  const done = new Map(applied.map((a) => [a.version, a.sha256]));
  const sorted = [...files].sort((a, b) => a.version - b.version);
  return sorted.filter((file, i) => {
    if (sorted[i - 1]?.version === file.version)
      throw new MigrationError(`two migrations have version ${file.version}`);
    const sha256 = done.get(file.version);
    if (sha256 === undefined) return true;
    if (sha256 !== file.sha256) throw new MigrationError(`${file.name} changed after it was applied`);
    return false;
  });
}

/** The statements of a file, cut only where it says so. */
export const statements = (sql: string): string[] =>
  sql
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter(Boolean);
