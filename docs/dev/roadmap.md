# 路线图

> 版本按里程碑推进，每个里程碑必须有可运行的验收，而不是功能清单。当前：**M0 / M0.5 已完成；M2 OS 沙箱执行后端已实现并通过跨平台 CI；M2 其余安全与并发工作仍在路线图中**。

## 2026-12-15 — 五阶段加固实施记录

本轮在独立分支推进，不直接修改 `main`。阶段验收以 GitHub Actions 为准。

- **阶段 1（基础正确性）**：修复同毫秒记忆排序不确定性；将安全配置/会话审计不可变性置于 allow 规则之前；恢复 `hook_event` / `hook_denied` 事件解析。
- **阶段 2（运行可靠性）**：守护进程获得单实例锁后识别过期自动化运行；对可能已产生外部副作用的中断任务采取禁用并留审计事件，而不是自动重放。
- **阶段 3（安全边界）**：受限直跑后端拒绝未列入白名单的显式环境变量；该后端仍然是 `partial`，不宣称提供 OS 文件系统或网络隔离。
- **阶段 4（多代理）**：父级取消信号在子代理仍排队时会移除排队任务，避免取消后任务稍后才启动。
- **阶段 5（验收与产品化）**：CI 覆盖 Node 22/24，加入测试代码 TypeScript typecheck，并为同一工作流启用并发取消。

后续 M2 OS 沙箱交付已在独立 PR 中完成：Linux bwrap namespace 隔离、Windows Job Object partial 后端、能力门禁/失败关闭、跨平台 CI 与边界测试。Windows 文件系统/网络隔离仍未实现；本次不宣称 Windows 提供完整安全沙箱。

## 2026-12-15 — Session schema migration

- Add a sequential session event migration registry.
- Resume migrates unversioned/v0 session logs to v1, normalizing legacy usage counters and safety-mode provenance.
- Migration preserves the original JSONL in a versioned backup, writes a temporary file, then atomically replaces the active log.
- If malformed lines exist, migration is applied in memory only; the source file is left untouched.
- Future unsupported format versions fail closed rather than being interpreted as the current schema.
- Linux and Windows CI cover migration, backup preservation, and future-version rejection.

## 2026-12-15 — Overflow spill retention

- Add per-session overflow cleanup before each agent turn.
- Remove regular spill files older than 30 days.
- Enforce a per-session soft quota of 100 MiB / 1,000 files and prune oldest files back to 80 MiB / 800 files.
- Refuse symlinked overflow directories; never recurse into directories or follow symlink files.
- Cleanup failures are warnings and do not block agent execution.
- Linux Node 22/24 and Windows Node 24 tests cover age retention, byte quotas, and symlink boundaries.

## M0 — 可运行骨架（已完成，2026-12-12）

**目标**：一次用户请求能经过模型、工具、权限、日志完整跑通，并能在无网络/无密钥环境验证。

**已交付**：

- pnpm workspace：`@harness/core` + `@harness/cli`。
- Agent 循环：步骤预算、AbortSignal 中断、turn_end 原因。
- 六个工具：read/write/edit/list/glob/bash；路径守卫 + bash 静态守卫。
- 权限：policy（allow/ask/deny）、审批接口、审计事件。
- 会话：append-only JSONL、恢复、fork、用量统计。
- Provider：OpenAI 兼容 + Mock；无密钥自动回退。
- 上下文：token 估算、微压缩、阈值压缩、大输出落盘。
- CLI：REPL（斜杠命令、审批）、headless、`--resume`、`--yes`。
- 文档：架构 9 篇、开发 4 篇、ADR 4 篇。
- 测试：41 个离线测试；`pnpm build`、`pnpm test`、`pnpm cli --headless "say hi"` 通过。

**验收命令**：

```bash
pnpm install && pnpm build && pnpm test
pnpm cli --headless "say hi"
```

**已知缺口**：bash 不是沙箱；无 tokenizer；REPL 无历史重绘；无插件。流式与重试已实现（见 providers.md §4/§5）。

## M0.5 — 执行后端（已完成，2026-12-12）

**目标**：把 bash 从直接 `spawn` 收敛到可插拔的 `SandboxBackend`；在无法安装 Docker/WSL2 的 Windows 10 1809 上给出诚实的受限直跑实现。

**已交付**：

- `SandboxBackend` 接口：`exec` + capabilities + `enforcement`（full/partial/none）+ `networkEnforced`。
- `RestrictedDirectBackend`：workspace/cwd realpath、静态命令守卫、`taskkill /T /F` 进程树回收、64 KiB 输出截断 + 完整落盘、UTF-8 边界截断、env 白名单、AbortSignal。
- bash 工具改走 `ctx.sandbox`；Agent 默认注入受限直跑后端。
- `tests/sandbox.test.ts` 6 个断言 + `scripts/sandbox-poc.ts` 四场景 PoC。
- `docs/architecture/sandbox-backend.md`、`docs/decisions/ADR-0005-sandbox-backend.md`。

**验收命令**：

```bash
pnpm sandbox:poc
pnpm test   # 47 tests
```

**边界**：`enforcement: partial`，没有文件系统/网络/内核隔离；解释器可绕过静态守卫，守护进程可能脱离进程树。硬隔离在 Linux/CI（bwrap/容器）与 Windows Job Object 后端，属于 M2。

**风险**：`taskkill` 平台差异/权限；env 白名单可能破坏依赖代理变量的命令；overflow 目录增长需要清理。

## M1 — 可用性（下一个）

**目标**：让日常使用不别扭，错误可恢复。

- ~~流式输出~~：已实现，见 [providers](docs/architecture/providers.md) §5。
- provider 重试：429/5xx 指数退避；超时分级；错误信息可操作。
- 审批规则文件：`.harness/permissions.json`，命令前缀/路径 glob，deny > ask > allow。
- 会话体验：`--resume` 校验 workspace；启动时列出最近会话；`/sessions`。
- 上下文：可配置保留轮数；压缩时保留最近用户意图；可选真实 tokenizer。
- 工具：`grep`（或 bash 内置说明）、`apply_patch` 评估；edit 的 diff 预览。

**验收**：真实模型完成“读文件→改一处→跑测试”闭环；Ctrl+C 后 `--resume` 能继续；`pnpm test` 仍全离线。

**风险**：流式与事件日志的“完整消息”边界容易写错；重试可能重复执行非幂等工具（必须只重试 provider 调用，不重试工具）。

## M2 — 安全与并发（OS 沙箱执行后端已交付；其余事项待续）

**目标**：将 bash 执行从策略层升级到可声明能力、可失败关闭的 OS 执行后端，并为后续安全/并发工作建立边界。

**本次 M2 OS 沙箱已交付**：

- `SandboxManager`：按最低 `enforcement` 与网络能力做执行前检查；strict bash 要求 `full` + 可强制网络拒绝，不满足即 deny，不静默回退。
- Linux `BwrapBackend`：bubblewrap user/mount/PID/IPC/UTS namespace；系统运行时只读挂载，workspace 独立可写，`/tmp` 独立 tmpfs；请求 `network: "deny"` 时启用 network namespace；环境白名单与 CPU/虚拟内存/进程数 rlimit。
- Windows `WindowsJobObjectBackend`：恢复进程前分配 Job Object，限制进程数、单进程内存与 Job CPU 时间；kill-on-job-close 回收进程树。能力诚实标记为 `partial`，不宣称文件系统/网络隔离；strict 模式拒绝。
- 默认后端选择：Linux bwrap 可用时选 bwrap；Windows PowerShell 可用时选 Job Object；不可用时回退到 `restricted-direct`，但 strict 策略仍拒绝 partial。
- Windows runner 缓存编译后的 Job Object helper，避免每条命令重复编译；命令 timeout 不包含首次初始化编译时间。
- 自动化验证：Linux 测试真实比较 host 与 sandbox 的 mount/PID/network/user namespace，并验证 workspace 写入与 host 临时文件不可见；Windows 测试真实执行命令并验证超时后子进程树被回收。
- CI：Node 22/24 Linux 全量构建、类型检查、测试、打包与 E2E；Windows Node 24 构建、类型检查、sandbox 与工具集成测试。
- 文档与 ADR 更新，明确 Linux/Windows 的实际能力与未实现边界。

**M2 仍待完成（不属于本次 OS 沙箱交付）**：

- 权限规则持久化 + 审计 sink；审批超时策略；会话级信任。
- 只读工具并行；写工具/bash 串行；事件顺序稳定。
- 工作区快照：fork/回放可复现文件状态；overflow 清理策略。
- **已完成**：会话 schema 迁移器（legacy v0 → v1，原文件备份、原子替换、未来版本拒绝）。
- **已完成**：当前会话溢出文件的按会话保留策略（30 天、100 MiB/1,000 文件硬上限，80 MiB/800 文件回收目标；符号链接不跟随）。
- **仍待完成**：历史会话日志压缩/归档；多代理写入冲突检测与预算传播。

**边界与风险**：

- Linux `full` 表示 namespace/mount 执行隔离，不是 VM 或绝对防逃逸；当前没有 seccomp、cgroup、磁盘配额。
- Windows Job Object 是进程/资源边界，不提供受限令牌/AppContainer、ACL 或网络隔离；不能用于把 hostile code 当成可信代码运行。
- bubblewrap 依赖 Linux user namespace 与内核配置；后端不可启动时不静默降级。

## M3 — 扩展点

**目标**：让外部代码安全地接入，而不破坏回放。

- 中间件 hooks：before/after provider/tool，超时与错误语义。
- 技能包：`.harness/skills/`，SKILL.md 注入与按需加载。
- 插件进程协议原型：stdio JSON-RPC、清单、能力声明、权限二次校验。
- 工具输出脱敏；审计导出。

**验收**：一个独立进程插件能提供工具，且无法绕过权限；hook 组合有测试矩阵。

**风险**：API 稳定性；插件信任链；hook 组合爆炸。

## M4 — 编排

**目标**：多子代理完成可拆分任务，预算与权限可控。

- 单层只读子代理 → 写任务串行 → 任务图并行。
- handoff 契约（任务/切片/预算/输出）；父子会话 id 链。
- 工作区写锁；取消树；预算传播。
- 续跑策略（max_steps/length 后有限自动继续）；计划事件。

**验收**：一个任务拆成 3 个只读调研 + 1 个写实现，汇总结果正确；父取消能终止全部子代理。

**风险**：成本失控；并发写冲突；子代理上下文污染。

## M5 — 评测与产品化

**目标**：可度量、可回归、可分发。

- 评测 runner：fixture + 断言 + Mock/录制回放；CI 跑逻辑回归。
- 轨迹对比、失败分类、指标聚合；OpenTelemetry 导出（可选）。
- 多 provider（Anthropic/Gemini 原生或网关）、成本表、预算上限。
- 打包分发：单文件二进制或 npm 包；自动更新；签名。
- 文档站/示例库。

**验收**：同一评测集在 CI 稳定通过；成本/延迟有基线；新机器一条命令安装。

**风险**：评测过拟合；价格/模型变化；分发与签名维护成本。
