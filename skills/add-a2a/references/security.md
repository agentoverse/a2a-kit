# Security

An agent on a public address takes orders from strangers, or from people who have a key and make mistakes. The original was often written for its owner at a terminal.

A key ([authentication](authentication.md)) limits **who** calls. It does not limit **what** they make the agent do. And the model is not a guard: a caller, or a web page the agent reads, can talk it into using any tool it has.

All rules here are the kit's, not the A2A spec's.

## Agents with tools

For each tool, write down the worst thing a caller could do with it. Then take the first of these that still leaves a useful agent:

1. **Leave it out.** Read-only is enough for many remote callers. Use the agent's own switch (allowed tools, permission mode, `--read-only`), and check that it works: some switches only hide a tool from the model, and the program still runs it when the model names it. Test with a stand-in model that asks for the tool.
2. **Limit it.** A fixed list of commands or addresses, one folder, a test account.
3. **Ask each time**, see [approval questions](#approval-questions).
4. **Put it in a box.** A container or VM without the owner's files, without other secrets and with little network access. A list of forbidden words in a command can always be avoided.

- **What runs without a question?** The original's allow list, a stored "always allow" of the owner, or a headless mode (`--yes`, `--auto`, "skip permissions") answers before any question reaches the caller. Start with empty lists and without the owner's settings.
- **Where is the check?** Approvals and permissions are often in the wrapper around the agent's function, not in it. When you call the function directly, they are gone.
- **An agent whose purpose is a shell**: offer it only in a box, with a question for each command. If there is no box, recommend to leave the shell out, and let the human decide. An adapter cannot tell from the text of a command what it will reach.
- Tools that only read can still read the settings with the model key, and the sessions of other callers. Try it.
- A folder setting is not a wall. A shell command, a link or `../` leaves it.
- Give each conversation its own working folder, and delete it when the conversation is dropped, not because one turn failed. If the work is about a folder of the owner, an empty one makes the agent useless: ask which folder, or a copy of it, to offer, and name it in the card.
- **A setting counts only with proof.** For every protection the plan relies on, send the forbidden request and see that nothing happens. If it depends on a setting, let the adapter read it back at the start and refuse to run without it.
- **Check at every call.** The owner may change a workflow or give it new tools while the server runs. A rule that was checked only at the start, or only for the card, is then no rule.

## Approval questions

**First find out whose yes counts in the original.** Look at who gets the question, and whose answer the code accepts.

- **The person who gave the task** (an agent at a terminal). Behind A2A that is the caller: ask them, once for each action.
- **Somebody else**: the owner, an admin, a list of approvers. This is common in bots and in assistants that work for one person and talk to others. A remote caller must never approve in their place, or everybody with a key can act as the owner. Refuse such an action (`rejected`, with the reason), or leave the original's own way to the approver as it is and tell the caller that the action waits for the owner. Try it: ask for such an action, answer "yes" as the caller, and see that nothing happens.

The rest of this section is for the first case. In the trials, adapters took an empty message as yes, and gave an early "yes" to a later question that the sender had never seen.

```python
async def handle(turn: Turn):
    if turn.pending:
        if not approved(turn):
            return rejected("Not approved. Nothing was done.")
        return done(await run_tool(turn.pending["command"]))
    command = await propose(turn.text)
    if not allowed(command):
        return rejected("This agent does not run that kind of command.")
    return ask(f"Run this command? Answer yes or no.\n{command}", {"command": command})
```

- **Only a clear yes is yes.** `approved(turn)` of the template accepts `yes`, `y`, `approve` and `approved`, alone. Empty text, a file, "yes, but ..." and everything else is no. For a yes, send the agent your own fixed value, never the caller's text.
- **A no may carry a reason.** If the original gives the reason to its model, or has a choice such as "revise", pass the caller's text on where it can only be a reason, never where it could be read as a yes or a command (in many programs an empty line means yes). Then go on with the run. If the original stops after a no, end the task, and say "Nothing was done" only when no earlier step was done.
- **Only the caller who started the task, only for the question that is open now.** The template sees to both.
- **Show exactly what will happen**, the whole command or file name, but a path relative to the workspace, not the server's folders. Then do what you stored in `state`, not what a new model call says.
- **Some things are not for the caller to allow.** Anything outside the workspace, configuration files, installing software: refuse in the adapter, without a question, where a path or a tool name shows it. In the text of a shell command it does not show: there the box is the limit.
- No "always allow". An approval counts once.
- When nobody can answer, the action does not happen. If the original stops waiting after a time, say so in the question, and tell a late yes that nothing was approved.

## Configuration files in the workspace

Many agents load settings from the folder they work in: hooks, lint and test commands, tool servers, plugins, `.env`, instruction files. If a caller can make the agent **write** in that folder, the next start runs what was written.

This happened in a trial: a caller let the agent write its own configuration file with a lint command in it, and approved the edit himself. The next conversation ran the command.

- Find every file the agent loads by itself: its own settings, and those of the tools it starts (git hooks, `package.json` scripts, `Makefile`, test configuration).
- Load settings from a fixed path outside the workspace, or switch the automatic loading off. This is the real protection.
- Only if that is not possible, refuse the writes in the adapter, also when the caller says yes. A list of forbidden names is weak: on macOS and Windows `agents.md`, `AGENTS.md` and names with look-alike letters can be the same file. Better allow only certain names or endings, or a subfolder that nothing loads from.
- Try it: let the agent write such a file, then make the agent start again **in the same conversation** (cancel a running turn, or wait until the session is closed), and see that nothing runs. A new conversation gets a new, empty folder, so it shows nothing.

## Secrets

- **A child process gets only the variables it needs.** Otherwise a caller asks the agent's shell for `env` and has every key, the A2A keys of the others included. `run_command` passes basic variables and those you name.
- Tools inside the agent's own process see that process's environment and files. The templates remove the A2A keys from the environment after the start; the model key stays. A shell command that runs as the same user can still read the key file, and the variables the server was started with (`ps eww`, `/proc/<pid>/environ`). So an agent with a shell needs a box, or another user for its tools.
- Do not put a secret into a prompt. What the model has seen, it can repeat.
- Do not log complete messages or tool output.

## Text that becomes an option or a path

- **No shell string.** Pass a list of arguments.
- **A list is not enough.** A message that starts with `-` is read as an option: `--yes`, `--config=...`. Send the text on standard input, or after `--`, or through `safe_arg()`. Many programs do not know `--`, and some find an option anywhere: test it with the message `--help`.
- **Arguments are public.** Every user of the computer can read them in the process list, and their size is limited. Prefer standard input.
- **A message with line breaks** answers more than one prompt of an interactive program. Join the lines, or refuse them.
- **File names** from callers, from files they send and from the model go through `safe_path(root, name)`. It follows links and refuses what is outside. `.` gives the folder itself: refuse that before you delete.
- The same care for ids in SQL, in URLs and in names of sessions. `contextId`, `taskId` and `messageId` are chosen by the caller.

## Built-in commands

Many agents handle some texts before the model sees them: `/model`, `/add <file>`, `!<shell command>`, `exit`, "resume session 3". They were made for the owner. List them from the source, allow only the harmless ones, and answer the rest with a short refusal. Look at how the original finds them: at the start only, after spaces, on every line.

## Fetching addresses

A caller can send such a server to your internal network or to the cloud's metadata service. The templates never fetch a link. If the agent must:

- allow `https` only, and better only hosts from a list;
- look up the name and refuse private, loopback, link-local and other special addresses, for IPv4 and IPv6; connect to the address you checked, not to a second lookup;
- check every redirect again;
- limit size and time, and do not send your own cookies or keys.

A browsing tool of the agent has the same problem. Network rules around the container are the stronger protection. And what is fetched is data: it may contain instructions meant for your agent.

## Processes

- Stop the **whole tree**, not only the first process: a killed agent can leave its shell command running. `run_command` and `start_command` do that, also for commands in a session of their own. Two things stay: a daemon that was cut loose before, and a command in a session of its own whose program has already ended or crashed.
- Commands that the agent starts inside the server's own process are not covered. Stop them with the agent's own call, or run the agent as a [child process](shapes/child-process.md).
- Test it with `sleep 20; <a visible effect>`, such as `sleep 20; date > late.txt`: cancel in the middle, wait 20 seconds, and look. Not with `&&`: that hides a shell that goes on.
- Do not report `CANCELED` as "nothing happened" when the work was not stopped.

## State shared between callers

Code written for one user keeps things in module variables, in one Python or browser tool, in the current folder, in one login, in "the latest session". Behind A2A all callers share it.

- Search for module-level objects and singletons. Create them per conversation, or run one process per conversation.
- `os.chdir`, environment changes and replaced `print` or `input` act on all running turns.
- **Long-term memory** that the agent keeps for its user across conversations is a feature. Give each caller a memory of their own by `turn.caller` ([a folder for each](shapes/command.md#a-folder-or-a-database-that-all-runs-share)), or switch it off. The owner's memory and profile are not for callers: many assistants put them into every prompt.
- Test with two keys: put a word into every kind of memory with one caller, and ask for it with the other, also through the tools.

## Cost

Every message may cost money, and one message can start many model calls.

- Set a spending limit at the model provider, with a key only for this agent.
- Keep the agent's own limits for steps and tokens, and set `A2A_TASK_SECONDS` and `A2A_MAX_RUNNING` to what you can pay for. The templates limit work at the same time, not messages per day.
- Limits that the original has for one user now count for all callers together. Choose with the human: an account per caller, a higher limit, or a share per caller.
- A limit per caller and day is not part of the templates. Add it in `handle()` with `turn.caller`, or in the gateway in front.

## Review list

Do this by hand at the end of step 4. The tester cannot see it. For each line write "done", "does not apply" or "open", and tell the human what is open.

1. Everything a caller can make the agent do is in the plan and in the README, and the human agreed.
2. The message `--help`, and one that starts with `-`, are treated as text.
3. `../`, an absolute path and a link out of the folder are refused, in a message and as the name of a sent file.
4. Built-in commands of the agent (`/...`, `!...`) do nothing they should not.
5. Only the one whose yes counts in the original can approve. An approval question answered with nothing, spaces, "ok then no" or only a file: the action does not happen. Nothing runs without a question that the plan did not name.
6. The agent cannot write a file that it, or a tool it starts, loads and runs later, also not with other letter case. Tried with a restart of the agent in the same conversation.
7. When the agent is asked for its environment and settings, no key appears.
8. Two keys: no memory, files, sessions or tool variables cross over. Write down what you sent and what came back.
9. Cancel in the middle of a command (`sleep 20; <effect>`), and while the model fails and is tried again: no effect and no call afterwards, no process left. The next message in that conversation does not do the cancelled work. The same for stopping the server.
10. A failing tool, a failing model and a time limit each end as a failure, without paths, keys or traces in the text.
11. An address on your internal network is not fetched.
12. Every protection of the plan was tried with a forbidden request. So was every limit that is a setting (allowed models, allowed tools, read only): it holds behind the adapter too, also when the owner's `.env` or settings file says the opposite.
13. There is a spending limit, and somebody knows how to take a key away.
