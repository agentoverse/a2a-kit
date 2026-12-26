# Official SDKs, by hand

Only for an adapter without a template ([choosing an SDK](choosing-an-sdk.md)). Build every point of [adapter patterns](adapter-patterns.md) yourself; the template's source shows one way.

Looked up in the registries on 2026-12-25. The official list is at a2a-protocol.org. Pin the exact version.

| Language | Package | Version | Needs | `A2A-Version` check in its source |
|---|---|---|---|---|
| Python | `a2a-sdk[http-server]` | 1.4.1 | Python 3.10+ | missing means 0.3, refused; every `1.x` is accepted |
| TypeScript, JavaScript | `@a2a-js/sdk` | 1.3.0 | Node 20+ | missing or unknown is refused |
| Go | `github.com/a2aproject/a2a-go/v2` | v2.9.0 | Go 1.26 | missing is refused; compares `Major.Minor` |
| Java | group `org.a2aproject.sdk`, for example `a2a-java-sdk-transport-jsonrpc` (Maven Central; the group `io.github.a2asdk` is 0.3) | 1.6.0.Final | Java 17+ | missing is refused when the card has only 1.0; compares `Major.Minor` |
| .NET | `A2A`, `A2A.AspNetCore` | 1.0.0-preview4, no stable one | .NET 8 or 10 | missing and 0.3 are **accepted** |
| Rust | `a2a-lf`, `a2a-server-lf` | 0.4.4, 0.6.1, no 1.x | Rust 1.85 | missing is refused; every `1.x` is accepted |

"Refused" is right for an agent that serves only 1.0. The templates also refuse `1.1` and later. All of these packages speak protocol 1.0; the package version is another number.

Tried in this kit's trials: Python and TypeScript many times, and one or two agents each with Go v2.9.0, Java 1.5.1.Final and .NET 1.0.0-preview4. Rust was not tried. A preview SDK is a decision for the human; the alternative is a bridge.

## What the trials found

- **All**: no check of a repeated `messageId` in the Python, TypeScript and Go SDKs, and the task already exists when your executor runs. The check goes around the request handler.
- **Python, Go**: wrong parameters are answered with the parser's own text. In Go also with `NewErrorSanitizer`. Check the parameters before the SDK does.
- **Go**: `ListTasks` answers "unauthenticated" until the task store has an authenticator.
- **Java** outside its reference server: register a `TransportMetadata` service, or every call fails with `-32603`. Set `authorizationRequired(false)` when you check keys yourself, or every new message is "Task not found". Give each card extension a description, or the card fails. With 1.5.1.Final, a plain send came back unfinished after about 30 seconds, and a large number as the request's `id` came back changed. Test both.
- **.NET**: refuse other versions than 1.0 yourself, and repeat the request's `id` in that answer. On cancel, let `CancelAsync` write the final state; if `ExecuteAsync` also does, `CancelTask` answers with an error. `UserText` holds only the first text part, so join all parts yourself. Do not pass the token of the HTTP request to the agent: a caller that hangs up would stop the work.

## TypeScript

These points are for code that uses `@a2a-js/sdk` 1.3.0 directly.

- The SDK holds security schemes as `{"$case": ..., "value": ...}` and sends the card in that form. Serve `AgentCard.toJSON(card)`.
- Its Express handler has no setting for the body size and answers a large body with an HTML error page.
- Error classes come from `@a2a-js/sdk/errors`.
- **CommonJS**: the SDK's types are only for ES modules (error TS1479). Import the types with `import type ... with { "resolution-mode": "import" }` and load the code with `require`.
