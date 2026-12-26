# Tests of the TypeScript template

They need packages, so the top-level `node --test` skips them until you install these once:

```bash
npm ci --ignore-scripts --prefix tests/templates/typescript
node --test tests/templates/typescript/*.test.mjs
```

The packages may also be elsewhere: set `A2A_TEMPLATE_DEPS` to the folder that holds `node_modules`. The tests listen on `127.0.0.1` only, on free ports; `A2A_TEST_PORT_BASE=26200` takes them from the 100 ports from there on. Nothing here calls a model or another server.

`typecheck.test.mjs` compiles the template in ES module and CommonJS projects, with old and new versions of TypeScript and `@types/node`, in a new project with the settings of `tsc --init`, and lets Node run the `.ts` files itself (skipped before Node 22.18). `sessions.test.mjs` checks `turn.session()`. `mount.test.mjs` mounts it in Express 4 and 5, Fastify and Hono. The other files check the guarantees listed in the template's README.

The tests wait for what must happen, not for a time, so they also pass on a busy computer. A test that hangs fails after three minutes, and the run goes on.
