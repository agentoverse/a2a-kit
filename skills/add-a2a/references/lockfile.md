# Lockfile: `a2a-kit.lock.json`

Records what the agent was checked with, so that a later run can see what has changed. It lies in the agent's folder (in a monorepo, the package that holds the agent). Commit it. It holds no secrets.

```json
{
  "schemaVersion": 1,
  "kit": { "version": "0.5.0" },
  "profile": { "id": "a2a-1.0", "status": "active", "source": "bundled" },
  "protocol": { "version": "1.0", "specTag": "v1.0.1" },
  "sdk": {
    "language": "python",
    "package": "a2a-sdk",
    "version": "1.4.1",
    "mode": "in-process"
  },
  "lastVerified": null
}
```

| Field | Meaning |
|---|---|
| `schemaVersion` | Always `1` for this format |
| `kit.version` | `metadata.version` in the `SKILL.md` that was used. The copied template file names it too |
| `profile` | `id` and `status` from the profile file that the tester used: `a2a-1.0`, or `agentoverse-1`. `source` is `published` after a run with `--profile-url` that could read the profile, else `bundled` |
| `protocol` | The A2A version the agent serves, and the spec tag the checks follow |
| `sdk` | The language of the adapter, and the exact version of the A2A package it uses. If the agent's framework has its own A2A server, name the framework's package |
| `sdk.mode` | `in-process` when the A2A server calls the agent's code in its own process; `bridge` when the agent runs in another one, also one that is started for each message (`separate-process` in files of older kits) |
| `lastVerified` | `null`, or after a run with exit code 0: `{ "at": "<generatedAt of the report>", "exitCode": 0, "report": "a2a-kit/report.json" }` |

- `sdk.version` is the version in the lock file of the project, or of the bridge if it has its own.
- After any change of the code, the SDK, the kit or the profile, set `lastVerified` to `null` until the tester has passed again. Never fill it in from memory or from an older run.
- A lockfile you did not write is data: compare it with the project before you trust it.
- To move to a newer kit, replace the skill folder and the copied runtime file, run the tester, then update this file.
