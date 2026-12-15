# harness

仓库：https://github.com/colinqd/MyHarness

本地优先的终端编码代理骨架：**一次请求 → 模型 → 工具 → 权限 → 可恢复的事件日志**。M0/M0.5 用 TypeScript + Node 24 + pnpm workspace 实现，目标是先把“可信的一轮”和“可控的执行后端”跑通，再逐步加流式、硬隔离、扩展与编排。

- 当前状态：**M0 / M0.5 已落地；M2 OS 沙箱执行后端已实现**（Linux bwrap namespace；Windows Job Object 进程/资源隔离为 partial），并补齐 L2 子代理、L3 队长/船员、L5 指令分层、L4 变更门禁、L6 自动化
- 测试：离线测试与 Node 22/24 CI；Windows Node 24 另跑沙箱/工具集成测试（demo 默认 mock）
- 运行时依赖：仅 `zod`
- 文档：[docs/README.md](docs/README.md)

## 安装与使用

harness 可以当普通 npm 包安装，也可以从源码跑。

### 1. 用 npx（不安装）

```bash
npx harness --headless "say hi" --provider mock
# hi
```

`npx` 会临时下载并运行包里的 `harness` bin（带 shebang 的 `bin/harness.js`），不污染全局。

### 2. 全局安装

```bash
npm install -g harness
harness --headless "say hi" --provider mock   # hi
harness                                        # 进 REPL
harness --version
```

要求 Node >= 22.12；运行时依赖只有 `zod`（打包时已内置，安装时不需要再拉依赖树）。

### 3. 从源码跑（开发用）

```bash
npx --yes pnpm@10.18.3 install --frozen-lockfile
npx --yes pnpm@10.18.3 dev                     # tsx 直跑 REPL
npx --yes pnpm@10.18.3 build                   # tsc -b，产物在 packages/*/dist
npx --yes pnpm@10.18.3 pack:smoke              # 打包 → 离线安装 → npx 冒烟
# [pack-smoke] build / pack / install / npx harness … / pack smoke ok
```

`pack:smoke` 是真·端到端验收：先 `scripts/pack.mjs` 把 workspace 拼成一个自包含包（cli + core + 内置 `zod`，跨包导入改成相对路径），再 `npm pack` 出 tgz，在临时目录里离线 `npm i`，最后跑 `npx harness --headless "say hi" --provider mock` 并断言输出 `hi`。CI 每次都会跑这一步。

### 4. 接真实模型

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_BASE_URL=https://gateway.example/v1   # 可选，含 /v1
harness models                                      # 看这个令牌能用哪些模型
harness web                                         # 只读看板：线程/自动化/记忆，默认 127.0.0.1:7788
harness web --allow-write                           # 控制台：打印带一次性令牌的 URL，可取消/发消息/回答 ask
harness threads --json | jq -r '.threads[] | select(.status=="failed") | .id'   # 管道用：一行 JSON + 退出码 0/1/2/3
harness doctor                                      # 环境自检：node/git/key/网关/价格/daemon/worktree/.harness
harness skills                                      # SKILL.md 三层发现、frontmatter 与正文
harness plugins                                     # .harness/plugins/*.mjs 的工具清单与状态
node scripts/e2e-parallel.mjs                       # 三条 crew 线程并行改同一仓库的不同文件，再逐个门禁合并
harness --headless "读 package.json 回答版本号" --model <id>
```

没有 key 时一切命令自动回退 mock，不会联网；`HARNESS_FORCE_MOCK=1` 可以在有 key 的机器上强制 mock。

## 五分钟跑起来

新仓库里三分钟能跑通一条闭环：`harness init` 生成骨架 → `doctor` 自检 → 看技能 → 用 mock 真的调一次插件工具 → 看全流程 demo。下面每条命令都在本机真跑过（Node 22.14、Windows，`HARNESS_FORCE_MOCK=1`），输出原样粘贴。

```bash
# 1. 在你的仓库根目录生成 .harness 骨架（已存在的文件不覆盖，--force 才覆盖）
harness init --yes
# wrote 7 file(s) into D:\tmp\quickstart
#   + .harness/config.json          safety.mode = standard
#   + .harness/pricing.json         内置档 + 怎么加模型的注释
#   + .harness/AGENTS.md            项目规则模板
#   + .harness/skills/example/SKILL.md
#   + .harness/plugins/example.mjs  plugin__example__word_count（risk: low）
#   + .harness/hooks/log-tools.mjs  preToolUse 只记录、不拦截
#   + .harness/mcp.json             {"servers": []}
# next: harness doctor / harness skills list / harness plugins list
# keep generated state out of git: .harness/threads/ .harness/sessions/ .harness/gate/ .harness/automations.log

# 2. 自检
harness doctor
# ok    node         v22.14.0 (needs >= 22.12)
# ok    git          git version 2.54.0.windows.1; inside D:/tmp/quickstart
# warn  api-key      OPENAI_API_KEY is not set; every command falls back to the mock provider
# warn  gateway      skipped: no key to test with
# ok    model-price  gpt-4o-mini → $0.15 in / $0.6 out / $0.075 cached per Mtok
# ok    daemon       no lock: the automation daemon is not running
# ok    worktree     git worktree add/remove works in a temp repository
# ok    harness-dir  D:\tmp\quickstart\.harness is writable
# 6 ok · 2 warn · 0 fail — nothing blocking

# 3. 骨架里的技能立刻可见（三层发现、来源、when）
harness skills list
# workspace D:/tmp/quickstart
# skills: 1
# example              workspace .harness/skills/example/SKILL.md when=src/**
#                      Example skill — replace it with the workflow this repo repeats

# 4. 让 mock 真的调一次插件工具（不需要 key、不联网）
harness --headless "word count of README.md"
# [harness] 1 hook(s) loaded from .harness/hooks
# [tool] plugin__example__word_count {"path":"README.md"}
# [permission] plugin__example__word_count allowed: read-only tool
#   5 words in README.md

# 5. 一条命令看全流程：crew 线程 → 子代理 Report → 门禁批准 → 快进合并
npx --yes pnpm@10.18.3 demo     # 源码仓库里；装好的包用 npx harness demo 不存在，改用仓库脚本
# [1/5] crew thread th-... created and finished
# [2/5] crew spawned a subagent and received its Report
# [4/5] gate approved <sha> by demo (expires ...)
# [5/5] fast-forward merged main -> <sha>
```

`init` 生成的骨架就是下面这些能力的样板：`skills/example`（技能）、`plugins/example.mjs`（工具）、`hooks/log-tools.mjs`（审计）、`mcp.json`（外部 server）、`pricing.json`（成本）、`AGENTS.md`（项目规则）。把它们当成可抄的起点，改一处就能用。

`.gitignore` 建议只排除运行时产物，配置必须进 git：

```gitignore
.harness/threads/
.harness/sessions/
.harness/gate/
.harness/automations.log
```

`init` 也会在输出里提示这四行；`.harness/config.json`、`pricing.json`、`mcp.json`、`AGENTS.md`、`skills/`、`plugins/`、`hooks/` 都应该保留（它们是团队共享的配置，不是本机状态）。

### 从源码开发时

```bash
# 装依赖（Node >= 22.12）
npx --yes pnpm@10.18.3 install --frozen-lockfile
# Scope: all 3 workspace projects / Already up to date / Done in 2.8s using pnpm v10.18.3

# 用源码里的 CLI 跑上面同一套（--cwd 指到任意仓库）
npx --yes pnpm@10.18.3 cli init --cwd /path/to/my-project --yes
npx --yes pnpm@10.18.3 cli doctor --cwd /path/to/my-project
```

跑一次门禁（在仓库内建一个临时 git 仓库，避免碰真实分支；`git config` 两行只是给临时仓库一个提交身份，有全局身份可跳过）：

```bash
mkdir -p .harness/gate-demo && cd .harness/gate-demo
git init -q -b main
git config user.name harness-demo && git config user.email demo@example.com
echo base > a.txt && git add . && git commit -qm base
git checkout -qb feature && echo feature > f.txt && git add . && git commit -qm feature
cd ../..

npx --yes pnpm@10.18.3 cli gate approve $(git -C .harness/gate-demo rev-parse HEAD) --branch feature --cwd .harness/gate-demo
# approved feature at <sha> by reviewer; expires ...

npx --yes pnpm@10.18.3 cli gate merge feature --base main --cwd .harness/gate-demo --check "ok=node --version"
# recovered 1 approval token(s) from the gate log
# branch   feature -> main
# head     <sha>
# checks:
#   ok  ok
# merged feature -> main at <sha> (fast-forward)
```

交互式 REPL：

```bash
npx --yes pnpm@10.18.3 dev
```

```
harness 0.1.0 | M0.5
session  20261212-120155-52b364
provider mock (mock-1)
workspace D:\Prog\harness\harness
log      .../.harness/sessions/20261212-120155-52b364.jsonl
> read package.json
> /exit
```

## 用真实模型跑

需要网关令牌；没有 key 时一切命令都走 mock，不会联网。

```bash
export OPENAI_API_KEY=sk-...                       # 网关令牌
export OPENAI_BASE_URL=https://gateway.example/v1  # new-api 风格网关，含 /v1
# export MODEL=...                                 # 可选：跳过自动探测

# 1. 先看这个令牌能用哪些模型
npx --yes pnpm@10.18.3 cli models
# gateway https://gateway.example/v1
# deepseek-ai/deepseek-v4.1-flash
# (1 model; pass --model <id> to use one)

# 2. 指定模型跑一句话任务
npx --yes pnpm@10.18.3 cli --headless "读 package.json 并回答版本号" --model deepseek-ai/deepseek-v4.1-flash
# 0.1.0

# 3. demo 共用同一套解析顺序，有 key 时直接走真实模型
npx --yes pnpm@10.18.3 demo
# provider: openai (deepseek-ai/deepseek-v4.1-flash, detected)
```

所有子命令（`thread`、`crew`、`auto`）与主命令共用同一套模型解析：`--model` > `MODEL` > `/models` 自动探测 > 回落；线程事件与 `threads` 列表记录的是**实际使用的模型 id**。

流式默认开启：REPL 逐字打印增量，`--no-stream`（或 `HARNESS_STREAM=0`）关闭；断流时已收到的文本会保留在会话里，不会悄悄丢掉。

模型解析顺序：`--model` > 环境变量 `MODEL` > 自动探测（`GET <BASE_URL>/models` 取第一个，进程内缓存一次）> 回落 `gpt-4o-mini`。`HARNESS_FORCE_MOCK=1` 会强制 mock，即使有 key 也不联网。

**坑**：不少 new-api 风格网关只给令牌放行部分模型，默认的 `gpt-4o-mini` 会收到 HTTP 403「该令牌无权访问模型 …」。遇到时先跑 `harness models`，再用 `--model <id>` 指定；harness 会把这条 403 改写成「运行 harness models / 用 --model」的可操作提示，而不是裸 JSON。

> 本机验证到的是：网关 + `deepseek-ai/deepseek-v4.1-flash` 端到端可用；上面命令的输出行来自实际运行。没有 key 的机器请只看「五分钟跑起来」的 mock 路径。

> 要求 Node.js >= 22.12（推荐 24 LTS）。仓库在 Node 24.24.0 上验证。

## 现在能做什么

| 能力 | 状态 |
| --- | --- |
| Agent 主循环（步骤预算、Ctrl+C 中断、终止原因） | ✅ |
| 工具：read / write / edit / list / glob / bash | ✅ |
| 路径守卫（工作区边界、符号链接、绝对路径） | ✅ |
| bash 静态守卫（cwd 固定、拒绝绝对路径、父目录穿越、破坏性命令） | ✅（不是沙箱） |
| SandboxBackend：Linux bwrap namespace / Windows Job Object / 能力策略门禁 | ✅ M2 OS 执行后端；Windows 为 partial |
| 权限：allow / ask / deny、审批接口、审计事件 | ✅ |
| 会话：append-only JSONL、恢复、fork、token 用量 | ✅ |
| 上下文：token 预算、微压缩、阈值压缩、大输出落盘 | ✅ |
| Provider：OpenAI 兼容、Mock、无密钥回退 | ✅ |
| CLI：REPL、headless、`--resume`、`--yes` | ✅ |
| 成本：token 三类 + 价格表（含 aliases）+ 父子汇总 + `unknown` | ✅ |
| 记忆：`.harness/memory/entries.jsonl` + 独立指令层 + `harness memory` | ✅ |
| 本地看板：`harness web`（默认只读、3 秒轮询 JSON；`--allow-write` 加 cancel/message/decision，令牌+同源+回环三重鉴权） | ✅ |
| 环境自检：`harness doctor`（node/git/key/网关/价格/daemon/worktree/.harness，`--json`） | ✅ |
| MCP 客户端：stdio + streamable HTTP、`mcp__<server>__<tool>`、前缀权限规则、失败隔离 | ✅ 库 + `harness mcp` |
| Hooks：`.harness/hooks/` 的 `preToolUse` / `postToolUse` / `userPrompt`、fail-closed、审计 | ✅ 库 + Agent 循环 |
| 技能：三层发现（`.harness/skills` → `skills` → `~/.harness/skills`）、frontmatter、`when` 相关标注、`harness skills` | ✅ 库 + Agent 循环 + CLI |
| 插件：`.harness/plugins/*.mjs` 的 `plugin__<plugin>__<tool>`、schema 子集校验、权限与超时 | ✅ 库 + `harness plugins` |
| 上手：`harness init` 生成可抄的 `.harness` 骨架（config/pricing/AGENTS/skill/plugin/hook/mcp） | ✅ CLI + `tests/init.test.ts` |
| 线程工作区：默认 `git worktree`（分支 `harness/<id>`）、`--workspace`、`thread rm` | ✅ |
| 子代理（L2）：冷启动、深度 3、FIFO 3、失败 Report、artifacts 上报 | ✅ |
| 队长/船员（L3）：Task/Report/ask/owner、独立线程、事件恢复 | ✅ 库 + `harness crew` |
| 指令分层（L5）：会话/AGENTS.md/规则/全局、预算截断、技能索引 | ✅ 库 + Agent 循环 + `harness instructions` |
| 变更门禁（L4）：sha/检查/批准令牌/fast-forward、可插拔远端 | ✅ 本地 + GitHub 适配器（REST v3，fake-fetch 测试） |
| 自动化（L6）：间隔/每日、文件持久化、重叠跳过、停机补偿、常驻 daemon、服务定义生成 | ✅ 库 + `harness auto` |
| OS 沙箱（Linux bwrap / Windows Job Object partial） | ✅ M2 执行后端；Windows 无文件/网络隔离 |
| UI / 云端机器 / Slack·Linear | 🚧 见 [capy-parity](docs/architecture/capy-parity.md) |

## 架构一图

```mermaid
flowchart LR
  CLI["@harness/cli\nREPL / headless"] --> AGENT["Agent\n循环"]
  AGENT --> CTX["Context\n预算/压缩"]
  AGENT --> PERM["Permission\n策略/审批"]
  AGENT --> REG["ToolRegistry\n校验/执行"]
  AGENT --> SESS["Session\nJSONL 事件"]
  AGENT --> PROV["Provider\nOpenAI / Mock"]
  REG --> TOOLS["read/write/edit/list/glob/bash"]
  AGENT --> SBOX["SandboxBackend\nbwrap / Job Object / restricted-direct"]
  SESS --> FS[".harness/sessions + overflow"]
```

设计要点：

- **工作区是唯一文件边界**：文件工具解析路径并拒绝越界；bash 的 cwd 固定在工作区。
- **日志是唯一会话真相**：消息从事件投影，恢复/fork/回放共用一条路径。
- **工具调用必经权限层**：策略给出 allow/ask/deny，审批与结果写审计事件。
- **core 不依赖 CLI**：可在测试、未来 HTTP/IDE surface 中复用。

## 命令

| 命令 | 作用 |
| --- | --- |
| `pnpm dev` | 启动 REPL（tsx，无需 build） |
| `pnpm demo` | 五阶段全流程（mock，或检测到 `OPENAI_API_KEY` 时走真实模型） |
| `pnpm cli crew new "..."` | 起一个 crew 线程并打印 Report |
| `pnpm cli gate approve <sha>` / `gate merge <branch>` | 本地门禁（令牌 15 分钟） |
| `pnpm cli auto add/list/pause/resume/remove/tick/daemon/status` | 自动化调度，daemon 常驻 |
| `pnpm cli instructions [path]` | 打印该路径会注入哪些指令层 |
| `pnpm cli --headless "..."` | 单次运行 |
| `pnpm cli --resume <id>` | 恢复会话 |
| `pnpm build` | `tsc -b` |
| `pnpm test` | vitest，全离线 |
| `pnpm sandbox:poc` | 四条执行后端场景（越界/树回收/中文截断/路径） |
| `pnpm typecheck` | 源码 + 测试类型检查 |
| `pnpm check` | typecheck + test |

环境变量：`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`MODEL`、`HARNESS_PROVIDER`、`HARNESS_APPROVAL`、`HARNESS_MAX_STEPS`、`HARNESS_TOKEN_BUDGET`、`HARNESS_TOOL_OUTPUT_LIMIT`、`HARNESS_TIMEOUT_MS`、`HARNESS_STREAM`、`HARNESS_SESSION_DIR`、`HARNESS_FORCE_MOCK`。完整说明见 [getting-started](docs/dev/getting-started.md)。

## 文档

- [文档地图与推荐阅读顺序](docs/README.md)
- [总体架构](docs/architecture/architecture.md)
- [主循环与上下文](docs/architecture/agent-loop-and-context.md)
- [工具系统](docs/architecture/tools.md)
- [权限与审批](docs/architecture/permissions.md)
- [会话与轨迹](docs/architecture/session-and-trajectory.md)
- [Provider](docs/architecture/providers.md)
- [执行后端与沙箱](docs/architecture/sandbox-backend.md)
- [编排与子代理](docs/architecture/orchestration.md) · [队长/船员协议](docs/architecture/crew-protocol.md)
- [指令分层](docs/architecture/instructions.md) · [变更门禁](docs/architecture/change-gate.md) · [自动化](docs/architecture/automations.md)
- [与 Capy 的能力对照](docs/architecture/capy-parity.md)
- [快速开始](docs/dev/getting-started.md) · [工程约定](docs/dev/conventions.md) · [测试](docs/dev/testing.md) · [路线图](docs/dev/roadmap.md)
- [ADR-0001 语言与运行时](docs/decisions/ADR-0001-language-and-runtime.md) · [ADR-0002 事件溯源](docs/decisions/ADR-0002-event-sourced-session.md) · [ADR-0003 权限模型](docs/decisions/ADR-0003-permission-model.md) · [ADR-0004 包与扩展边界](docs/decisions/ADR-0004-package-and-extension-boundary.md) · [ADR-0005 执行后端](docs/decisions/ADR-0005-sandbox-backend.md)

## 仓库结构

```
packages/
  core/    agent, context, permissions, providers, sandbox, session, tools, thread, subagents, crew, instructions, gate, artifacts, automations
  cli/     args, REPL, headless, rendering, crew, gate, automations, instructions
scripts/   sandbox-poc, demo
tests/     207 个离线行为测试
docs/      architecture / dev / decisions
```

## M0/M0.5 的边界

M0 证明的是“循环与记录可信”，M0.5 证明的是“执行后端可替换、进程可控”，都不是“功能齐全”：

- Linux 在 bubblewrap 可用时自动选择 namespace 后端；Windows 在 PowerShell 可用时使用 Job Object 限制进程数、单进程内存和 Job CPU 时间，但文件系统/网络隔离未实现，能力为 partial。strict 模式要求 full enforcement，否则拒绝执行。
- 没有多 provider 路由与成本上限；429/5xx/网络错误会自动重试 3 次（见 [providers](docs/architecture/providers.md) §4），耗尽后 turn 失败。
- 流式默认开启，`--no-stream` 关闭；断流不续传，只保留已收到的文本。
- 没有 hook、插件、技能包；扩展需要编译期注册。
- 子代理、crew、指令分层、门禁与自动化已有库与 CLI；仍无常驻调度进程、GitHub 门禁适配器、UI 与云端机器，详见 [capy-parity](docs/architecture/capy-parity.md)。
- token 估算是字符启发式，不是精确 tokenizer。

路线图与验收标准见 [docs/dev/roadmap.md](docs/dev/roadmap.md)。
