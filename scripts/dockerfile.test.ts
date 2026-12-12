import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");

/** The sources of every `COPY` of the image: a path that is not in the repository breaks the build on the first install. */
function copySources(dockerfile: string): string[] {
  const sources: string[] = [];
  for (const line of dockerfile.split(/\r?\n/)) {
    const match = /^\s*COPY\s+(?!--from)(?:--\S+\s+)*(.+)$/i.exec(line);
    if (!match?.[1]) continue;
    const parts = match[1].trim().split(/\s+/);
    sources.push(...parts.slice(0, -1));
  }
  return sources;
}

test("every path the Dockerfile copies is in the repository", () => {
  const sources = copySources(readFileSync(join(root, "Dockerfile"), "utf8"));
  expect(sources.length).toBeGreaterThan(0);
  expect(sources.filter((source) => !existsSync(join(root, source)))).toEqual([]);
});

/** The folders of the repository that source files outside of them import (`../../contract/...`). */
function importedRoots(): string[] {
  const roots = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", ".turbo"].includes(entry.name)) walk(path);
      } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
        for (const match of readFileSync(join(root, path), "utf8").matchAll(/from\s+"((?:\.\.\/)+)([a-z][\w-]*)\//g)) {
          const target = join(dirname(path), `${match[1]}${match[2]}`);
          if (target === match[2]) roots.add(match[2] ?? "");
        }
      }
    }
  };
  for (const dir of ["apps", "packages"]) walk(dir);
  return [...roots];
}

test("the image copies every top-level folder the apps and packages import from", () => {
  const copied = new Set(copySources(readFileSync(join(root, "Dockerfile"), "utf8")));
  const roots = importedRoots();
  expect(roots).toContain("contract");
  expect(roots.filter((folder) => !copied.has(folder))).toEqual([]);
});
