# TypeScript example: notes

The same agent as in the [Python example](../python/README.md), with the same commands and answers.

## Before

```sh
cd examples/typescript/before
npm ci
npm run cli -- add note Buy milk
npm run cli -- count notes
npm run cli -- find note 1
```

Needs Node 20 or newer. The notes are in `notes.json` (another path: `NOTES_FILE`).

## After

```sh
cd examples/typescript/after
npm ci
npm start -- --port 9000
```

The card is at `http://127.0.0.1:9000/.well-known/agent-card.json`. The request in the Python example works here too.

New files: [src/a2aAgent.ts](after/src/a2aAgent.ts), which you would write, and `src/a2aRuntime.ts`, a copy from the template. `npm run typecheck` checks the types. Keys and the other settings: [template README](../../skills/add-a2a/templates/typescript/README.md#settings).
