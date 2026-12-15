# ADR-0005：执行后端与沙箱选型

- 状态：已接受
- 日期：2026-12-12
- 相关：[sandbox-backend.md](../architecture/sandbox-backend.md)、[ADR-0003](ADR-0003-permission-model.md)

## 背景

bash 工具需要执行模型生成的命令。M0 直接在 `child_process.spawn` 里跑，只有静态命令守卫和权限审批；没有统一的执行后端，也无法在 Linux/CI 上替换成真正的沙箱。

本机约束：Windows 10 LTSC 1809（10.0.17763），无 Docker、无 `wsl.exe`、无 hypervisor。Docker Desktop 要求 Win10 2004+；WSL2 要求 1903+。因此本机做不出 OS 级隔离，这是硬约束，不是偏好。

候选：

1. 受限直跑 + 策略层；
2. 容器（Docker/containerd）；
3. Linux bwrap/firejail。

## 选项

### A. 受限直跑 + 策略层

- 实现：spawn + cwd realpath + 静态命令守卫 + env 白名单 + 进程树 kill + 输出预算。
- 隔离：无内核隔离；能防常见越界/失控，不能防解释器绕过/网络/守护进程。
- 成本：低；全平台；本机唯一可行。
- 失败模式：静态守卫绕过、taskkill 失败、PID 复用、网络不受控。

### B. 容器

- 实现：Docker/containerd，工作区 bind mount，`--network none`，只读 rootfs，seccomp。
- 隔离：强；进程/文件/网络/资源都能约束。
- 成本：中高；daemon、镜像供应链、挂载配置；Windows 依赖 WSL2/Hyper-V 或 Win10 2004+。
- 本机：不可用。CI/Linux 可用。

### C. Linux bwrap/firejail

- 实现：bubblewrap 或 firejail；user namespace + bind mount + seccomp + net unshare。
- 隔离：强（取决于内核配置与 profile）；firejail 的 setuid 模式有额外攻击面。
- 成本：中；仅 Linux；发行版/内核差异；需要维护 profile。
- 本机：不可用。

## 决定

1. 在 core 中引入 **`SandboxBackend` 接口**（exec + capabilities + enforcement 上报），bash 工具只依赖接口。
2. 本机/Windows 默认使用 **`RestrictedDirectBackend`**，如实上报 `enforcement: "partial"` 与 `network: "none"`。
3. **硬隔离不在 Windows 本机假装实现**；在 Linux/CI 上新增 bwrap 或容器后端，要求上报 `full`/`partial`；请求硬隔离但后端不可用时 **deny**，不静默降级。
4. 受限直跑必须做到：cwd realpath、命令守卫、`taskkill /T /F` 或进程组 kill、64KB 输出截断 + 落盘、env 白名单、AbortSignal。
5. 网络参数是**请求**，不是强制；结果里用 `networkEnforced: false` 明示。

## 后果

正面：

- bash 与 Agent 不再绑死某个执行方式；Linux 后端可以按环境注入。
- 超时/中断会回收整棵进程树，输出不会无限进上下文，密钥不会默认传给子进程。
- 能力与强制等级进入结果/审计，用户能看到“这是 partial”。

负面：

- Windows 上仍然不是安全边界；解释器、网络、守护进程都能绕过。
- env 白名单可能破坏依赖 `NODE_OPTIONS`/`GIT_*`/代理变量的命令。
- `taskkill` 是平台相关的外部命令；极少数情况下无法回收脱离进程树的进程。
- 输出 spill 会增加 `.harness/overflow` 的体积，需要清理策略。
- 接口需要长期维护；新增字段必须可选，避免破坏第三方后端。

## 验证

- `pnpm build`、`pnpm test` 全绿（新增 `tests/sandbox.test.ts` 6 个断言）。
- `pnpm sandbox:poc` 输出四条场景，包含：越界写拒绝、超时树回收且 PID 不存在、144KB 中文输出截断且 replacement=0、`..`/junction 规范化拒绝。
- bash 既有测试（cwd、输出预算、帮助）全部保持通过。

## 复审条件

- Linux/CI 引入 bwrap/容器后，需要重新评估默认后端与 `enforcement` 语义。
- Windows 上实现 Job Object/受限令牌后，可把 `processTreeKill`/`enforcement` 提升，但仍不等于文件/网络隔离。
- 如果网络策略成为默认拒绝，`network` 必须从“请求”变为“强制”，并新增拒绝测试。


## M2 实施补充：能力与失败关闭

Linux 首选 bubblewrap。后端使用 mount/user/PID/IPC/UTS namespace，将 workspace 作为唯一可写项目目录，系统运行时目录只读挂载；当请求 `network: "deny"` 时启用独立网络 namespace。执行环境仅注入显式允许的变量，并通过 shell rlimit 限制 CPU 时间、虚拟内存和进程数。

`SandboxManager` 在调用后端前核对请求的最低隔离等级和网络能力。strict bash 要求 `enforcement: full` 且必须能够强制网络拒绝；不满足时返回策略拒绝，禁止静默降级。

Windows 当前仍为 `restricted-direct / partial`。Job Object、受限令牌及 ACL 的真实集成需要 Windows 原生实现与 Windows runner/实机测试，不能将 taskkill 或普通 ACL 文档描述成完整沙箱。Linux namespace 隔离也不是 VM，仍需持续进行内核与逃逸安全评估。


Windows M2 adds a Job Object process-control backend using suspended process creation followed by Job Object assignment before resume. It enforces active-process count, process memory and job CPU time, and uses kill-on-job-close for cleanup. Its capability remains `partial`: no restricted token/AppContainer, filesystem ACL boundary or network isolation is claimed. A full Windows hostile-code boundary remains outside this implementation and requires a supported Windows Sandbox/Hyper-V/AppContainer deployment target.
