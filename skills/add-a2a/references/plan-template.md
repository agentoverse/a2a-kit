# Plan template

Write `a2a-kit/plan.md` in this shape. The human reads the first section and answers it. Keep the plan to about one page.

- **At most 5 decisions.** Only things that change what callers or the owner get and that the facts do not settle. Decide the rest yourself and put it under "Technical details".
- Plain words: no field names, state names or error codes in the decisions.
- Every decision has a recommended answer and says what it changes. "As recommended" must be a complete answer.
- No open questions to yourself. Find out before you write.
- If something changes after the approval, say so in the report. If it touches a decision, ask again.

## Template

```markdown
# Plan: add A2A to <agent name>

## Decisions for you

1. **Who may call the agent?**
   Recommended: only callers with a key that you give them.
   What changes for callers: without a key, every request is refused.

2. **Will it be registered on Agentoverse or another platform?**
   Recommended: <answer from what you know>.
   What changes: <the extra rules of that platform, or nothing>.

3. **<question in plain words>**
   Recommended: <answer>.
   What changes for callers: <one or two sentences>.

<at most 5>

## What a caller can make the agent do

<From facts.md: run commands, read or write files, spend money, send messages, see data of other
users. For each: allowed, limited to what, or switched off, and how you will prove it.
"Nothing of this kind" if so.>

## What will change

- Way: <the framework's own A2A server, a template inside the agent, a bridge, or an SDK by hand>, because <reason>
- Left out: <what the original does around the agent and the adapter does not: retries, limits, buttons; or "nothing">
- New files: <list, with the folder>
- Changed files: <list, with the reason for each>
- New dependencies: <package and exact version; the lock file that changes>
- Language version: <unchanged, or old -> new and who is affected>
- Network addresses the agent already has: <which stay open to whom, and which are closed>

## What I need from you

- <a test account, the name of a setting the original needs, never its value; or "nothing">

## How it will be checked

- Scenarios: <one line each, with the fact it is based on; mark facts "not run live">
- Not applicable: <kind and reason>, or none
- Not checked: <what the tester cannot see here>

## Technical details

<Conversations and what is remembered. Repeated messages. Cancel, and what cannot be stopped.
Time limits. The agent's own limits, each with its number. What a bare "hello" gets. Files.
Where the versions come from.>
```

## Decisions that often apply

Use those that fit the facts, not the whole list. The first two are always asked.

| Question | Recommended answer | Read |
|---|---|---|
| Who may call the agent? | Only callers with a key | [authentication](authentication.md) |
| Will it be registered on a platform? | What the human said; if nothing, plain A2A | [Agentoverse](agentoverse.md) |
| The agent can run commands, change files or spend money. What may a remote caller do? | The least that is still useful: read only, or inside one folder. A shell only in a container or VM | [security](security.md) |
| The agent asks for approval before it acts, and the person who gave the task answers. Who approves now? | The caller, once for each action, with the owner's "always allow" lists empty. When nobody can answer, refuse | [security](security.md#approval-questions) |
| The agent asks its owner or an admin, not the person who gave the task. Who approves now? | Still only the owner. A caller cannot approve: such actions are refused, or wait for the owner as before | [security](security.md) |
| The agent remembers things about its user for a long time. What do callers get? | A memory of their own for each caller, or none. Never the owner's | [security](security.md) |
| The original has limits for one user, or each user brings their own model key. Who pays, and for how much? | The owner, with a spending limit, and a share per caller if one could use it up for all | [security](security.md) |
| A request can name files or settings on the server. Is that allowed? | No. The caller sends the content, or a name inside one folder | [security](security.md) |
| All callers share one account or one set of data. Is that right? | Only if every key holder may see everything; otherwise say what must change first | [authentication](authentication.md) |
| A run cannot be stopped once it has begun. What happens on a cancel? | The card and the README say so. If the run has several steps that cost money or change something, run it in a process that can be ended | [adapter patterns](adapter-patterns.md#cancel) |
| The original reports errors as normal answers. Report them as failures? | Yes, with the original's own message | [adapter patterns](adapter-patterns.md) |
| The SDK needs a newer language version. Raise it? | No, use a bridge, unless CI, deployment and all developers can follow | [choosing an SDK](choosing-an-sdk.md) |
| The agent already serves A2A 0.3. Keep that? | Only if such callers exist | [choosing an SDK](choosing-an-sdk.md) |
