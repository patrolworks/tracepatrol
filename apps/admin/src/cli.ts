/**
 * Local administration. The whole command is checked before anything is connected to, so a typing mistake changes
 * nothing. Exit code 0 done, 1 failed, 2 typed wrong.
 */
import type { Bus } from "@tracepatrol/bus";
import type { Profile } from "@tracepatrol/kernel";
import type { PostgresStore } from "@tracepatrol/store-postgres";
import { grantCommand } from "./grant";
import { scopeCommand } from "./scopes";
import { streamsCommand } from "./streams";
import { tokenCommand } from "./tokens";
import { type Io, Usage } from "./usage";

export type Deps = Io & {
  actor: string;
  profile: Profile;
  postgres(): Promise<PostgresStore>;
  bus(): Promise<Bus>;
};

export const USAGE = `usage: bun run admin <command>
  scope save <slug> [--name N]
  scope list
  grant --principal <consumer>@<instance> --grant <scope>:read,write [--grant ...]
  token create --principal P --grant <scope>:read,write ... [--out file]
  token list
  token revoke <id>
  streams status | streams dead | streams replay <id>`;

type Work = (deps: Deps) => Promise<void>;

function parse([group, ...rest]: string[], deps: Deps): Work {
  const withStore = (run: (open: () => Promise<PostgresStore>) => Promise<void>): Work => {
    return async () => {
      let store: PostgresStore | null = null;
      try {
        await run(async () => {
          store ??= await deps.postgres();
          return store;
        });
      } finally {
        await (store as PostgresStore | null)?.close();
      }
    };
  };
  if (group === "streams") {
    if (deps.profile !== "scale")
      return async () => {
        throw new Error("streams: not available in the standard profile");
      };
    const command = streamsCommand(rest, deps);
    return async () => {
      const bus = await deps.bus();
      try {
        await command(bus);
      } finally {
        await bus.close();
      }
    };
  }
  if (group === "grant") return withStore(grantCommand(rest, deps, deps.actor));
  if (group === "scope") return withStore(scopeCommand(rest, deps, deps.actor));
  if (group === "token") return withStore(tokenCommand(rest, deps, deps.actor));
  throw new Usage(USAGE);
}

export async function run(argv: string[], deps: Deps): Promise<number> {
  let work: Work;
  try {
    work = parse(argv, deps);
  } catch (error) {
    // A mistake of typing. The argument parser's message repeats the argument, so it is not shown.
    deps.note(error instanceof Usage ? error.message : `unknown option or argument\n${USAGE}`);
    return 2;
  }
  try {
    await work(deps);
    return 0;
  } catch (error) {
    deps.note((error as Error).message);
    return 1;
  }
}
