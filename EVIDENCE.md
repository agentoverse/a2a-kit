# What was tested on real agents

In December 2026 the kit was tried on 41 open source agents that had no A2A 1.0 support. This page says how, and what came out, including what did not work.

## How

- A coding agent (Claude Code with Claude Sonnet) followed the skill on each project, at a fixed commit. The stops for a human were answered in advance: "approved, with your recommended answers".
- A second coding agent (Claude Opus), which had not seen the first one's work, started the result again, ran the tester twice, called the agent with the client of the official JavaScript SDK, compared it with the original, and looked for defects. It judged each project: *yes* (usable), *with limits*, or *no*.
- The language model was a small local program with fixed answers. All third-party code ran in a sandbox on one Mac. Nothing was deployed.
- After each round the kit was changed. 24 projects were used to improve version 0.4.1. The 14 projects of the second round and the 3 of the last round marked "new" were tried for the first time on a version that they had not influenced.

## Results

| | 0.4.1 | 0.5.0, second round | 0.5.0, last round |
|---|---|---|---|
| Projects (new ones) | 24 (24) | 22 (14) | 9 (3) |
| Passed the tester of that version when the adapter was finished | 24 | 22 | 9 |
| Judged *yes* / *with limits* / *no* | 8 / 15 / 1 | 6 / 16 / 0 | 1 / 8 / 0 |
| Defects found by the second agent, for each project | 3.2 | 1.9 | 1.9 |
| Lines of own adapter code, median | 444 | 163 | 220 |

Read these numbers with care:

- **The share of *yes* did not go up.** The last round took on purpose the projects that still had limits, and three large new ones. What changed is the kind of defect. In the first round one adapter let a caller run commands on the server, another ran a command after an empty answer, and many answered retries wrongly or showed internal errors. We did not see these again. The second round still had serious ones: in one adapter a caller could get around the block on files that the agent reads as instructions, in another callers shared a long-term memory, and one dropped a part of a message. Most of what was left in the last round belongs to the single agent: a model call that cannot be stopped, a memory that ends too early, a setting that is not passed on.
- On the 8 projects that were tried in both of the first two rounds, defects went from 41 to 13.
- The tester of 0.4.1 passed all 24 first adapters. The tester of 0.5.0 fails 22 of the same 24. A pass today says much more, but still not everything.
- When the second agent repeated the tester, two runs did not pass again: BotSharp in the second round (the agent allows 100 conversations a day) and mini-swe-agent in the last (it was started with one key, and one of its scenarios needs two).
- The judge is a language model too. The counts are as it reported them, small points included. The rounds hold different projects.
- After the last of these rounds the kit was corrected again. The corrected version was then used for the calls through Agentoverse, below.

**So: expect a working A2A interface after one session, and expect one or two points to decide or to fix by hand.** Read the limits in the report and the review list of the [security guide](skills/add-a2a/references/security.md) before you give the address to anybody.

## Called through Agentoverse

On 25 and 26 December 2026 all 41 agents were registered on a test instance of Agentoverse, built from its development version, on the same Mac. They were then called through it like a user does: every skill and every example of every card, and, where the agent has it, questions, approvals, conversations, a second user, cancel, files and failures.

- **First round**, with a release candidate: 571 of 631 prepared calls ended as expected. It showed two real errors of the kit. The Python template wrote a time limit in a form that Agentoverse ignores, and the tester passed agents that the platform's own check refuses. It also showed that many calls proved little, and that the test instance could not store files. All this was corrected.
- **Last run**, by a script and without any AI, with the runtime files of this version: **all 41 agents passed the compatibility check of the platform, and 813 of 813 calls ended as expected.** A call without a key never reached the work of an agent.
- The calls and what they expect were corrected between the rounds, each with a written reason. So the last number says that the result can be repeated, not that everything worked at the first try.
- A second agent read the answers as a user would: 17 good, 24 acceptable, 0 bad. Its remaining serious points are about single adapters. Examples: in mini-swe-agent and soloncode users share one machine and can reach each other's files, and many skills of pal-mcp-server want a JSON call that a person must write by hand.

## Projects

The two values are the judgement and the number of defects found in **our adapter**, not in the project. The projects have no connection with this kit and did not take part. The adapters were not published.

| Project, at the commit tried | Language | Adapter | 0.4.1 | 0.5.0 second | 0.5.0 last |
|---|---|---|---|---|---|
| [aaif-goose/goose](https://github.com/aaif-goose/goose/tree/250d77def390b48065d22aa8841e1404361b69d8) | Rust | bridge, other |  | with limits, 2 | yes, 1 |
| [ag2ai/build-with-ag2](https://github.com/ag2ai/build-with-ag2/tree/29eeac374d18003696d8725d88e76d20176034a1) (`e-commerce-customer-service`) | Python | inside the process | with limits, 6 | yes, 1 |  |
| [Aider-AI/aider](https://github.com/Aider-AI/aider/tree/5dc9490bb35f9729ef2c95d00a19ccd30c26339c) | Python | bridge, other | no, 6 | with limits, 2 |  |
| [askimo-ai/askimo](https://github.com/askimo-ai/askimo/tree/686b287a64afda371fe4146acdda017e6c4489a9) (`cli`) | Kotlin | bridge, other |  | with limits, 3 | with limits, 1 |
| [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server/tree/7afc7c1cc96e23992c8f105f960132c657883bb1) | Python | bridge, other | with limits, 5 | with limits, 3 | with limits, 3 |
| [BuilderIO/ai-shell](https://github.com/BuilderIO/ai-shell/tree/8e4a29b2defabc191d9ae9e117c96b78f6f9de6b) | TypeScript | bridge to a command | with limits, 6 | with limits, 2 |  |
| [clawdotnet/SharpClawCode](https://github.com/clawdotnet/SharpClawCode/tree/7db4808b062cda0df85c57cf8992b13b65cd105d) | C# | bridge to a command | with limits, 3 | yes, 0 |  |
| [cosmicstack-labs/mercury-agent](https://github.com/cosmicstack-labs/mercury-agent/tree/dc817e466837fb9e4e86b56e350ff340a6957a4c) | TypeScript | inside the process |  | with limits, 3 |  |
| [divar-ir/ai-doc-gen](https://github.com/divar-ir/ai-doc-gen/tree/bd3aba71a0c57aa43aef4020917989efc4507db3) | Python | bridge to a command | yes, 3 |  |  |
| [dzhng/deep-research](https://github.com/dzhng/deep-research/tree/97fbcdb638f993b12507087dc424116fa82fe024) | TypeScript | bridge to a command |  | yes, 0 |  |
| [earendil-works/pi](https://github.com/earendil-works/pi/tree/f925ebc1f8d8ed718a105937e4647ceff3642ac2) (`packages/coding-agent`) | TypeScript | inside the process |  | with limits, 2 |  |
| [gke-labs/kubectl-ai](https://github.com/gke-labs/kubectl-ai/tree/062cd064914be6bff206efa985126a70c4def198) | Go | bridge to an HTTP API | with limits, 7 | with limits, 1 |  |
| [HKUDS/nanobot](https://github.com/HKUDS/nanobot/tree/3ec4fff0c1708c7266233bc504dad4793fe6c43a) | Python | inside the process |  | yes, 0 |  |
| [HKUSTDial/DeepEar](https://github.com/HKUSTDial/DeepEar/tree/b309725c3797e603f3a62e84eccbccf2197e535d) | Python | bridge to a command |  |  | with limits, 2 |
| [jakobdylanc/llmcord](https://github.com/jakobdylanc/llmcord/tree/706d217ebc7e670889705ec648990989ed1516b7) | Python | inside the process | yes, 2 |  |  |
| [jina-ai/node-DeepResearch](https://github.com/jina-ai/node-DeepResearch/tree/35d4121f2ed37d5b7d3681e226fd741baebea888) | TypeScript | inside the process | with limits, 3 |  |  |
| [JoshuaC215/agent-service-toolkit](https://github.com/JoshuaC215/agent-service-toolkit/tree/8c8f38dff309666d93489e91389d29d3903e602c) | Python | inside the process | with limits, 4 |  |  |
| [langchain-ai/openwiki](https://github.com/langchain-ai/openwiki/tree/a4c3d673659239fa8a77f7022b3bd153d7e712b5) | TypeScript | bridge to a command | yes, 0 |  |  |
| [langchain-ai/react-agent-js](https://github.com/langchain-ai/react-agent-js/tree/59c618dfab12b1db0a5c8b65c6081b4ebdd769f7) | TypeScript | inside the process | yes, 1 |  |  |
| [linuz90/claude-telegram-bot](https://github.com/linuz90/claude-telegram-bot/tree/3bee4418b45ecbdd28f6323d0de9a9420157f4e9) | TypeScript | inside the process |  | with limits, 2 |  |
| [lwyBZss8924d/DeepSearchAgents](https://github.com/lwyBZss8924d/DeepSearchAgents/tree/a437476f1d3779eccf2846c2d133c7211045b3da) | Python | inside the process | with limits, 1 |  |  |
| [Mintplex-Labs/anything-llm](https://github.com/Mintplex-Labs/anything-llm/tree/14df84ade8d8e830a5f1b15e99245c87d312e586) | JavaScript | bridge to an HTTP API |  | with limits, 3 |  |
| [openai/openai-agents-js](https://github.com/openai/openai-agents-js/tree/d069ae28080181125a7a3f8d45a0b50a7410e9be) (`examples/customer-service`) | TypeScript | inside the process | with limits, 2 |  |  |
| [openai/openai-cs-agents-demo](https://github.com/openai/openai-cs-agents-demo/tree/7115e7e47a342d98364ff03141e4f1638c9568ef) (`python-backend`) | Python | inside the process | yes, 2 |  |  |
| [opensolon/soloncode](https://github.com/opensolon/soloncode/tree/8e44f40a2969461b3dc345d3c2e9e1ea0313bc2b) | Java | bridge to a command | with limits, 2 | with limits, 1 | with limits, 3 |
| [opsdroid/opsdroid](https://github.com/opsdroid/opsdroid/tree/4f1ef7c45a2ed26a95fb88b8fdb7e4deb33bde4a) | Python | inside the process | yes, 1 |  |  |
| [pietheinstrengholt/rssmonster](https://github.com/pietheinstrengholt/rssmonster/tree/850901cc723ce616b910823994a3cf698674637c) (`inference`) | JavaScript | inside the process | with limits, 2 |  |  |
| [PlanExeOrg/PlanExe](https://github.com/PlanExeOrg/PlanExe/tree/d0bd83c2a535c0c727bcfcd675b3567657e45585) (`worker_plan`) | Python | inside the process | yes, 2 |  |  |
| [PySpur-Dev/pyspur](https://github.com/PySpur-Dev/pyspur/tree/97b9856e49f227a52868b73493c23c43fb4de358) | Python | bridge to an HTTP API |  |  | with limits, 2 |
| [SciSharp/BotSharp](https://github.com/SciSharp/BotSharp/tree/bc4fc2bb9fa1abd73a139d89b6bf5c65615aa3d5) | C# | bridge to an HTTP API |  | with limits, 3 |  |
| [seratch/ChatGPT-in-Slack](https://github.com/seratch/ChatGPT-in-Slack/tree/9cbbcea5a03660fb62f1b9289bc749dfa8e3ca34) | Python | bridge, other |  | yes, 1 |  |
| [ShenSeanChen/waku-agent](https://github.com/ShenSeanChen/waku-agent/tree/0cc6303311491a36f84a662304b30acfcf658c51) | Python | inside the process |  | with limits, 2 | with limits, 2 |
| [sigoden/aichat](https://github.com/sigoden/aichat/tree/82976d349ad97ac9aae0655ad631dace5e2a6385) | Rust | bridge to a command | with limits, 3 |  |  |
| [sipeed/picoclaw](https://github.com/sipeed/picoclaw/tree/bbf6893ca7afad27f1d00a0f5a45982a549c6ed6) | Go | inside the process | with limits, 3 |  |  |
| [spring-ai-alibaba/Lynxe](https://github.com/spring-ai-alibaba/Lynxe/tree/27ead6adaf501b87333f04844f539bf278c2448a) | Java | bridge to an HTTP API |  |  | with limits, 2 |
| [strands-agents/agent-builder](https://github.com/strands-agents/agent-builder/tree/136b6f96675a4f856eeb8fa8ad68c7d293a75c7e) | Python | inside the process | with limits, 4 |  |  |
| [streamlit/llm-examples](https://github.com/streamlit/llm-examples/tree/7cf260745675e41f92e7436d3777aafdab9dad9f) | Python | bridge to a command |  | yes, 2 |  |
| [strnad/CrewAI-Studio](https://github.com/strnad/CrewAI-Studio/tree/8b123b34624f06c1630465fa23e537b02ecaa6eb) | Python | bridge to a command |  | with limits, 3 |  |
| [SWE-agent/mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent/tree/eea7bc9f9c5eed05a176203c4eb8734c95d26e1e) | Python | bridge, other | with limits, 6 | with limits, 3 | with limits, 1 |
| [VoltAgent/voltagent](https://github.com/VoltAgent/voltagent/tree/856c0a415566993b8cd8032e8266ef459be7c6cc) (`examples/with-subagents`) | TypeScript | inside the process | yes, 3 |  |  |
| [yijiejiang/kaogong-school](https://github.com/yijiejiang/kaogong-school/tree/5b51788504f4075ec9c639284ccbde390fec63de) (`backend`) | Python | inside the process |  | with limits, 2 |  |

## Not tested

Real language models, a public address, the public Agentoverse, workflows of several agents on it, the agents on Windows or Linux, and coding agents other than Claude Code. No agent in Ruby, PHP or Elixir was run.
