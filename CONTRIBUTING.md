# Contributing

## From the clone to the first `check`

Bun 1.4.0 is required. `test:integration` needs Docker; `smoke` needs Apple `container` 1.3.0; `test:sdk` needs `uv`.

```bash
bun install --frozen-lockfile
bun run check
```

## Map

`docs/architecture.md` has the design and the review guide; `docs/adr/`, why it is so; `AGENTS.md`, where each change
goes.

## A change

1. A test that fails first.
2. The smallest change that makes it pass.
3. `bun run check` and the command of the level the change touched (table in `AGENTS.md`).
4. `CHANGELOG.md`, when users notice.
