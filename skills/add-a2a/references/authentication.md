# Authentication

Who may call the agent is always the human's decision. Put it first in the plan.

**Recommended: only callers with a key that the owner gives them.** Without a check, anyone who finds the address can use the agent, its tools and its budget. A key shows who the caller is, not which product the call came through.

What a platform sends and which key schemes it supports is in its own file, for example [Agentoverse](agentoverse.md).

## How it works with the template

1. Make one random key for each caller: `openssl rand -hex 24`, or `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.
2. Give the agent `name:key` pairs in `A2A_API_KEYS` or `A2A_API_KEYS_FILE` ([settings](../templates/python/README.md#settings)). Keep them in the host's secret store, never in the repo.
3. The caller sends `Authorization: Bearer <key>`, or `X-Api-Key: <key>`.
4. To [change a key](deployment.md#change-a-key), keep the name. A new name is a new caller: it does not see the old tasks.

The name is what `turn.caller` holds. Give two people two names. Everybody with the same name shares tasks and conversations.

## Rules for an adapter written by hand

- Check the key on **every** method, `GetTask`, `CancelTask` and streams included, before you read the body. Answer HTTP 401 with a `WWW-Authenticate` header and a JSON-RPC error. Never repeat the key in an answer or a log.
- Compare in constant time (`hmac.compare_digest`, `crypto.timingSafeEqual` on hashes).
- The word `Bearer` counts in any letter case (RFC 7235).
- **Scope everything to the caller** (A2A spec, section 13.1): tasks, conversations, open questions and repeated messages. For another caller's task, answer as if it did not exist (`-32001`). A check in front of the SDK is not enough: the SDK must also get the caller's name, or all callers share one set of tasks.
- The card is public. Do not put anything secret in it.
- Refuse a public start without a key, unless the human chose open access ([start-up checks](adapter-patterns.md#start-up-checks)).

## What the card declares

The template writes this. By hand:

```json
"securitySchemes": {
  "bearer": { "httpAuthSecurityScheme": { "scheme": "Bearer" } }
},
"securityRequirements": [ { "schemes": { "bearer": { "list": [] } } } ]
```

For a key in its own header: `{ "apiKeySecurityScheme": { "location": "header", "name": "X-Api-Key" } }`.

- This is the A2A 1.0 form. The OpenAPI form (`{"type": "http"}`) is 0.3, and `{"$case": ..., "value": ...}` is the inside of an SDK ([TypeScript](official-sdks.md#typescript)). Look at the served card once.
- Every scheme named in `securityRequirements` must be in `securitySchemes`.
- Serve the JSON-RPC address on the same origin as the card.
- The spec also has OAuth 2, OpenID Connect and client certificates. The templates do not. If your users need one, put a gateway in front that checks it and passes the caller's identity on, and declare the scheme that callers really use.

## The agent's own users

The key says who calls the A2A side. The agent may have users, accounts or roles of its own. Decide in the plan which one an A2A caller gets:

- One service account for all callers: every key holder sees everything that account sees. Fine only when that is meant.
- One account per caller: map `turn.caller` to it in `handle()`.

Never take the user's identity from the message text or from `turn.metadata`; the caller can write anything there. Do not give A2A callers the rights of the owner at the terminal. An agent that has rules per channel (local, remote) must see these calls as remote.

## Routes the agent already had

A public address also exposes the REST API, health and admin pages on the same server. List them in the facts, and say for each in the plan: closed, protected with the same key, or open on purpose. Recommended: only the card and the A2A route can be reached from outside.

## If the human chooses no key

Set `A2A_ALLOW_ANONYMOUS=1`. Say plainly in the README and in the report: anyone who knows the address can call the agent and cause its effects, and all callers count as one, so they can see each other's tasks and conversations. Do not prepare such a public deployment for an agent with side effects unless the human confirms it in this conversation.
