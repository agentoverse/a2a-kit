# Security

## Report a vulnerability

Report it privately: open the **Security** tab of this repository on GitHub and choose **Report a vulnerability**. Please do not open a public issue for it.

Say which file and version it is about, how to reproduce it, and what an attacker gains. Leave out real keys and other people's data.

If the problem is in the A2A SDK or in your coding agent, report it to that project.

## Supported versions

The kit is before version 1.0. Fixes go into the newest release only.

The template files are copied into your project, so a fix does not reach you by itself. Watch the [changelog](CHANGELOG.md) and [update](README.md#update) your copy. The first lines of the runtime file name its version.

## What the kit protects

The runtime templates, each point with a test:

- a key on every A2A method when keys are set, checked before the request body is read. In public the server does not start without an `https` address and a key, unless you allow anonymous callers;
- tasks, conversations and repeated messages are kept apart per key owner;
- limits on request size, running and waiting work, time, and everything kept in memory;
- error answers without stack traces, server paths or keys;
- `run_command` / `runCommand` start programs without a shell and without the A2A keys, and stop their children. `safe_path` / `safePath` keep a file name inside a folder;
- links in messages are never fetched.

The tester sends HTTP requests only. It runs nothing from a scenario file or a reply, and it does not print or save keys.

Neither sends telemetry.

## What it does not protect

- **What your agent does with a message.** A caller with a key can ask for everything the agent is able to do. Read [the security guide](skills/add-a2a/references/security.md) before you offer an agent with tools, files or a shell.
- **Prompt injection**, in messages or in what the agent reads.
- **Cost.** There is no limit per day or per caller.
- **The network.** TLS, a firewall and protection against floods are the task of your host or proxy.
- **Your computer from your coding agent.** The skill is a text with rules, not a sandbox. The coding agent runs commands and the project's code with your rights. For code you do not trust, use a container without your credentials.
- A full pass of the tester is not a security audit.
