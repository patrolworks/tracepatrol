import { parseArgs } from "node:util";
import type { PostgresStore } from "@tracepatrol/store-postgres";
import { type Io, Usage } from "./usage";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const slug = (raw: string | undefined): string => {
  if (!raw || !SLUG.test(raw)) throw new Usage("a scope is lower case letters, digits, - and _, up to 64");
  return raw;
};

type Open = () => Promise<PostgresStore>;

export function scopeCommand(argv: string[], io: Io, actor: string): (open: Open) => Promise<void> {
  const [verb, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: true,
    options: {
      name: { type: "string" },
    },
  });
  if (verb === "list" && !rest.length)
    return async (open) => {
      for (const scope of await (await open()).allScopes()) io.out(JSON.stringify(scope));
    };
  if (verb !== "save" || positionals.length !== 1) throw new Usage("scope save <slug> [...] | scope list");
  const name = slug(positionals[0]);
  const settings = values.name === undefined ? {} : { name: values.name };
  return async (open) => {
    await (await open()).saveScope(name, settings, actor);
    io.note(`scope ${name} saved`);
  };
}
