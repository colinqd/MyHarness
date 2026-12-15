# 执行后端与沙箱边界

> 状态：M0.5 的 `restricted-direct` 与 M2 OS 执行后端已实现。Linux 使用 bubblewrap namespace/mount 隔离；Windows 使用 Job Object 做进程与资源约束（能力为 partial，不提供文件系统/网络隔离）。ADR：[ADR-0005](../decisions/ADR-0005-sandbox-backend.md)。

## 1. 结论先行

- 本机是 **Windows 10 LTSC 1809（10.0.17763）**，没有 Docker、没有 `wsl.exe`、没有 hypervisor。Docker Desktop 最低要求 Win10 2004+，WSL2 要求 1903+，这台机器装不上。
- 因此 M0.5 采用 **受限直跑 + 可插拔 `SandboxBackend` 接口**：工作区 realpath 校验、静态命令守卫、进程树回收、环境白名单、输出预算与落盘、AbortSignal 取消。
- Linux 在 bubblewrap 可用时使用 user/mount/PID/IPC/UTS namespace，workspace 是唯一项目可写目录；请求网络拒绝时启用 network namespace。能力标记为 `full`，但不等同 VM，也不宣称绝对防逃逸。
- Windows 在 PowerShell 可用时使用 Job Object 限制进程数、单进程内存与 Job CPU 时间，并通过 kill-on-job-close 清理进程树。它仍是 `partial`：不提供受限令牌/AppContainer、文件系统 ACL 或网络隔离；strict 模式会拒绝该后端。
- bash 工具已经改走接口；未来换后端不需要改工具或 Agent。

## 2. 威胁模型与本机约束

模型生成的命令是不可信输入。需要防的四类问题：

| 风险 | 例子 | 受限直跑能做什么 | 不能做什么 |
| --- | --- | --- | --- |
| 越界读写 | `echo x > ../outside`、`cat /etc/passwd` | 静态命令守卫拒绝 `..`/绝对路径；cwd realpath 校验 | 解释器内拼接路径、脚本内部读写 |
| 进程失控 | `while true`、递归子进程 | 超时/中断时 `taskkill /T /F`（Windows）或进程组 kill（POSIX） | 脱离进程树的守护进程、被 reparent 的孙进程 |
| 数据外泄 | `curl`、`cat .env` | 凭据路径/命令 deny；bash high risk 审批；env 白名单不传密钥 | 网络隔离；命令内的编码/混淆 |
| 日志/内存爆炸 | 无限输出 | 64KB 截断 + 完整内容落盘 | 防止子进程自身耗尽磁盘 |

本机约束是硬性的：

```
Windows 10 LTSC 1809 (10.0.17763)
  ├─ Docker Desktop: 需要 Win10 2004+ → 不可用
  ├─ WSL2: 需要 1903+ 且开启虚拟化 → 不可用
  ├─ Hyper-V: 无 hypervisor → 不可用
  └─ Job Object: 进程数/内存/CPU 限制已实现；受限令牌、ACL、AppContainer 未实现
```

M2 已加入 Windows Job Object 后端，但它只负责进程生命周期与资源限制，不提供文件系统或网络隔离，不能当作 hostile-code 安全边界。

## 3. 三条路径对比

```mermaid
flowchart TD
  A["需要执行 shell 命令"] --> B{"宿主有 OS 沙箱?"}
  B -->|"Windows 10 1809"| C["受限直跑
realpath + 静态守卫 + 树回收"]
  B -->|"Linux / CI"| D{"镜像/内核允许?"}
  D -->|"可以"| E["bwrap / firejail
namespace + bind mount + seccomp"]
  D -->|"需要完整 rootfs"| F["容器
namespace + cgroup + seccomp"]
  C --> G["enforcement: partial"]
  E --> H["enforcement: full / partial"]
  F --> H
```

| 维度 | ① 受限直跑 + 策略层 | ② 容器（Docker/containerd） | ③ Linux bwrap/firejail |
| --- | --- | --- | --- |
| 隔离强度 | **无内核隔离**；进程/策略控制 | 强：namespace、cgroup、seccomp、只读 rootfs | 强：user namespace、bind mount、seccomp；firejail 还能 setuid |
| 文件边界 | 工作区 realpath + 静态路径守卫；命令内部仍可绕过 | 挂载决定可见范围；只读挂载可限制 | bind mount 决定可见范围；可只挂工作区 |
| 网络 | **无法强制**；只能靠审批/文档 | 默认 bridge 可出网，需 `--network none` 或代理 | 可 unshare net；配置复杂 |
| 进程回收 | `taskkill /T` / 进程组 kill；依赖进程树 | 容器停止即回收；最可靠 | PID namespace 内回收 |
| 实现成本 | 低（本任务已实现） | 中高：daemon、镜像、挂载、Windows 前置条件 | 中：内核/发行版差异、bubblewrap 安装 |
| 运行成本 | 极低（直接 spawn） | 中：镜像拉取、容器启动、磁盘 | 低（bwrap 启动快；firejail 略重） |
| 可移植性 | 全平台 | Linux 好；macOS/Windows 依赖虚拟化 | **仅 Linux** |
| 本机可用 | ✅ | ❌ Docker Desktop 不支持 1809 | ❌ 非 Linux |
| 失败模式 | 静态守卫被解释器绕过；taskkill 失败；PID 复用；网络不受控 | daemon 不可用；挂载泄露宿主路径；镜像供应链 | 内核禁 user namespace；seccomp 误杀；配置漂移 |
| 适用阶段 | Windows 本机 / M0.5 | Linux 服务器 / CI / M2+ | Linux 开发者机器 / CI |

**为什么不是“等 Docker”**：本机装不上，等不到；而且把“没有隔离”包装成“有隔离”比明确写 partial 更危险。**为什么不是 firejail on Windows**：不存在。**为什么不是立刻做 Job Object**：Job Object 能限制进程树与资源，但不是文件系统/网络隔离；先把接口与进程树回收做对，再评估。

## 4. 接口

```ts
interface SandboxBackend {
  readonly name: string;
  readonly capabilities: SandboxCapabilities;
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
}

interface SandboxExecRequest {
  command: string;
  cwd?: string;                 // 默认 workspace；spawn 前 realpath 校验
  timeoutMs?: number;
  env?: Record<string, string>; // 仅显式追加，默认只传白名单
  network?: "allow" | "deny";   // 请求；只有支持 namespace 的后端才能强制拒绝
  minimumEnforcement?: "full" | "partial" | "none";
  signal?: AbortSignal;
  overflowDir?: string;
  label?: string;
}

interface SandboxExecResult {
  exitCode: number | null;
  stdout: string;               // 已截断 + 指针
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  spillPaths: { stdout?: string; stderr?: string };
  pid?: number;
  killedTree: boolean;
  networkEnforced: boolean;     // 仅在执行时确实启用 network namespace 才为 true
}

interface SandboxCapabilities {
  fsBoundary: "workspace-realpath" | "mount-namespace" | "acl" | "none";
  processTreeKill: boolean;
  envWhitelist: boolean;
  network: "none" | "proxy" | "namespace";
  enforcement: "full" | "partial" | "none";
  resourceLimits?: "none" | "rlimit" | "job-object" | "cgroup";
}
```

设计取舍：

- **选项对象而不是 5 个位置参数**：命令、cwd、timeout、env、network 都是可选/可扩展的；对象避免调用方记顺序，也方便加 `overflowDir`、`label`、`signal`。
- **结果显式区分 timedOut/aborted/killedTree**：UI 与审计要能解释“为什么没有输出”，不能只给一个 exitCode。
- **`networkEnforced` 而不是假装支持**：受限直跑没有网络命名空间；请求 `network: "deny"` 时返回 false，调用方/上层必须知道边界。
- **`enforcement` 三档**：`full`（内核隔离）、`partial`（进程/策略控制）、`none`；后端必须如实上报，未来 Linux 后端也要区分 full/partial。

## 5. 受限直跑后端实现

代码：`packages/core/src/sandbox/restricted-direct.ts`。

### 5.1 路径

1. 构造时对 workspace 做 `realpath`。
2. 每次执行前对 `cwd` 调 `resolveWorkspacePath`：拒绝 `..`、绝对路径越界、已存在目标的符号链接/junction 逃逸。
3. 溢出目录用 `assertWritablePath` 检查“最近的已存在祖先”，防止 `link/../..` 之类在创建后才生效。
4. 命令再跑一次 `inspectBashCommand`（与 bash 工具的策略预检相同）：拒绝 `..`、绝对路径、家目录引用、破坏性命令、git 历史改写/force push。

**边界**：命令参数是字符串，后端不解析 shell AST；`node -e "...open('/etc/passwd')"` 这类解释器内部路径不受保护。这是 policy 层与未来 OS 沙箱的职责，文档不装作能防。

### 5.2 进程树回收

- Windows：`spawn(command, { shell: true })` 的 PID 是 `cmd.exe`；超时/中断时同步执行
  `taskkill /PID <pid> /T /F`，杀掉 shell 与所有子孙。
- POSIX：`spawn(..., { detached: true })` 创建进程组，`process.kill(-pid, "SIGKILL")` 杀整组。
- `taskkill` 返回 1 时不一定失败（部分进程已退出）；实现用“shell pid 是否还存在”作为补充判据，并保留 `child.kill("SIGKILL")` 兜底。
- timeout 后再启 3s fallback finish，防止极少数 `close` 不触发导致 Promise 永挂；`AbortSignal` 走同一路径。
- `killedTree` 表示“树回收命令成功/进程已消失”，测试还会独立检查 shell 与 node 子进程 PID。

**失败模式**：脱离进程树的守护进程（`start /b`、服务、计划任务）、被 reparent 的孙进程、PID 复用。受限直跑无法完全防；Linux/容器后端才能可靠回收。

### 5.3 输出预算与落盘

- 每个流默认返回上限 **64 KiB**；超过则按 UTF-8 码点边界截断（不会把中文/emoji 切成 `�`）。
- 完整内容写到 `<workspace>/.harness/overflow/<session>/<label>.<stream>.log`，返回内容带一行指针。
- 捕获上限默认 4 MiB；超过后落盘的是截获部分，标记里仍写真实总字节数（诚实说明不是完整日志）。
- Registry 还有一层 12,000 字符的工具结果预算，会把 bash 的 64KB 再截断到模型上下文可承受的大小，并再落一份 overflow。两层预算职责不同：**后端保护内存/日志，Registry 保护上下文**。

### 5.4 环境白名单

默认只传：

`PATH, PATHEXT, SystemRoot, windir, COMSPEC/ComSpec, TEMP, TMP, TMPDIR, NUMBER_OF_PROCESSORS, PROCESSOR_ARCHITECTURE, OS, LANG, LC_ALL, TERM, HOME, USERPROFILE, HOMEDRIVE, HOMEPATH`

- `PATH` 前置当前 Node 的目录，保证 `node` 可执行。
- **不传** `OPENAI_API_KEY` 等密钥；bash 工具不显式追加 env。
- 调用方只有在构造后端时将环境变量名加入 `envAllowlist`，才能通过请求的 `env` 显式追加该键；未列入白名单的键会在启动子进程前被拒绝。
- 白名单只控制可注入的键名，不验证值是否敏感；调用方仍需避免把密钥或个人数据传入子进程。
- 代价：某些工具依赖 `NODE_OPTIONS`、`GIT_*`、代理变量时会行为变化；这是有意的“默认不泄露”。

### 5.5 网络

- `SandboxNetworkMode` 是**请求**，不是强制；`restricted-direct` 的 `network` 能力是 `"none"`，`networkEnforced` 恒为 false。
- bash 仍以 high risk 进审批；`--yes` 会放行网络命令。
- 真正的网络隔离在 Linux 后端用 net namespace 或代理白名单；M2 前不要在不可信仓库上 `--yes`。

## 6. 四条 PoC 断言（真跑输出）

运行：`pnpm sandbox:poc`（脚本：`scripts/sandbox-poc.ts`）。本机 Node 24.24.0，Windows 10 1809。

```
[1] workspace boundary
  command rejected: sandbox_violation - command rejected: parent-directory traversal is not allowed in bash
  outside file exists: false
  cwd rejected: path_escape
[2] timeout tree kill
  timedOut: true
  killedTree: true
  shell pid: 11548 alive: false
  node pid: 12940 alive: false
[3] 100KB+ Chinese output
  full bytes: 144000
  returned chars: 21943
  truncated: true
  replacement chars: 0
  spill file: C:\Users\chome\AppData\Local\Temp\harness-sandbox-poc-t2DP9v\workspace\.harness\overflow\poc\big-output.stdout.log
[4] path normalization
  sub/../inside.txt -> C:\Users\chome\AppData\Local\Temp\harness-sandbox-poc-t2DP9v\workspace\inside.txt
  ../outside.txt rejected: true
  junction link/secret.txt rejected: true
POC OK
```

对应的自动化断言在 `tests/sandbox.test.ts`（6 个测试）：越界写、cwd 逃逸、超时树回收、AbortSignal 树回收、100KB+ 中文截断/落盘、`..` 与 junction 规范化、env 不继承密钥。

## 7. 失败模式与缓解

| 失败模式 | 表现 | 缓解 |
| --- | --- | --- |
| 静态守卫被解释器绕过 | 脚本内部读写工作区外 | 明确 partial；M2 Linux 沙箱/容器；高风险审批 |
| taskkill 失败/权限不足 | 进程残留 | fallback `child.kill`；测试检查 PID；M2 Job Object/容器 |
| 脱离进程树 | 守护进程存活 | 文档标注；M2 容器/PID namespace |
| 输出截断丢失关键尾部 | 只看到头部 | 64KB 返回 + 完整 spill；模型可 read spill |
| 中文截断乱码 | `�` | UTF-8 码点边界截断；测试断言 replacement=0 |
| env 白名单破坏工具链 | 命令行为异常 | 显式 `env` 追加；文档列出默认键 |
| 网络未隔离 | 数据外泄 | 审批 + 文档；M2 网络策略 |
| spill 目录被符号链接指向外部 | 写工作区外 | `assertWritablePath` 检查最近存在祖先；测试 junction |

## 8. 落地顺序

1. **M0.5（本任务）**：接口 + restricted-direct + bash 接入 + PoC。
2. **M1**：网络请求显式化（bash 默认 `deny`？）、env 规则、spill 清理、审批展示 sandbox 能力。
3. **M2（Linux/CI，已实现）**：`BwrapBackend` 使用 bubblewrap + namespace + bind mount + 可选 `--unshare-net`，并通过 rlimit 约束 CPU/虚拟内存/进程数；当前未实现 seccomp/cgroup。请求硬隔离但后端不可用 → deny，不静默降级。
4. **M2（Windows，已实现 partial）**：`WindowsJobObjectBackend` 在恢复进程前分配 Job Object，限制进程数、单进程内存与 Job CPU 时间，并使用 kill-on-job-close；受限令牌、ACL/AppContainer 与网络隔离仍未实现。
5. **M3+**：容器镜像签名/供应链、网络代理白名单、审计把 backend/capabilities 写进每个 tool_result。


## 9. M2 Linux bubblewrap 后端

`BwrapBackend` 在 Linux 上通过 bubblewrap 建立 user、mount、PID、IPC、UTS namespace。系统运行时目录只读挂载，workspace 作为唯一项目可写目录，`/tmp` 使用独立 tmpfs。请求 `network: "deny"` 时启用 network namespace；环境变量默认最小化；执行器通过 shell rlimit 设置 CPU 时间、虚拟内存和进程数上限。输出仍受内存捕获上限约束，超出部分写入 workspace 的 overflow 目录。

`SandboxManager` 负责最低隔离等级和网络能力的前置校验。strict 模式要求 full enforcement 与网络拒绝能力；后端能力不满足或 bubblewrap 不可用时拒绝执行，不会回退到受限直跑。

### 9.1 能力边界

- Linux 的 `full` 表示实际启用了内核 namespace 与挂载隔离，不代表虚拟机级隔离或绝对防逃逸。
- rlimit 的虚拟内存限制不是 cgroup 内存/磁盘配额；当前不宣称具备磁盘配额或 seccomp 策略。
- 运行时依赖目录按只读方式暴露；宿主机其他个人目录与 workspace 外路径不挂载。
- Windows 默认选择 `WindowsJobObjectBackend`（PowerShell 可用时），能力为 `partial`；Job Object 约束进程树与资源，但尚无受限令牌、AppContainer、文件系统 ACL 或网络隔离。strict 模式会拒绝在 Windows partial 后端执行 bash。
- 生产部署必须验证内核 user namespace、bubblewrap 安装与启动权限；不可用时不会静默降级。



## 10. Windows Job Object backend

`WindowsJobObjectBackend` launches the command suspended, assigns it to a Windows Job Object, applies active-process, per-process memory and job CPU-time limits, and resumes it only after assignment succeeds. The Job Object uses `KILL_ON_JOB_CLOSE`; timeout/cancellation terminates the supervisor and closes the job, cleaning up associated processes.

This backend remains `partial`: Job Objects constrain process lifecycle/resources, but do not provide filesystem ACL isolation or network isolation. It is not suitable as a strong boundary for hostile code. In strict mode, `SandboxManager` refuses it because it cannot meet the requested full enforcement and network-denial requirements.
