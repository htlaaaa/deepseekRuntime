# DeepSeek Harness 多 Agent Runtime 架构调研报告

> 调研对象：`D:\trae\deepseekRuntime\repo`（DeepSeek Harness 源码）与本项目 `runtime/`
> 调研日期：2026-12-15
> 调研性质：**只读源码调研与架构分析**，未修改任何现有代码，未实施改造
> 证据约定：所有结论标注 `相对仓库根/文件:行号`；`repo/` 下为 Harness 源码，`runtime/`、`docs/` 下为本项目文件。

## 0. 结论摘要（先读这一段）

1. **Harness 一个进程可以承载多个 Agent / 多个 Session。** 这不是推测，而是代码事实：`AgentRegistry` 以 `Map<SessionId, AgentEntry>` 持有活跃 Agent（`repo/packages/core/agent/src/index.ts:245-246`），SDK server 自带 `sessions = new Map<string, SessionRecord>()`（`repo/packages/sdk/server/src/server.ts:90`），Web 的 session-controller 也在同一进程内为多个会话分别创建 Agent（`repo/packages/api/session-controller/src/agent.ts:387-398,563-578`）。
2. **Agent 与 Session 在任意时刻是 1:1 绑定。** `AgentRegistry.enter` 断言 `agent.id === agent.session.id`，重复 id 直接抛错（`repo/packages/core/agent/src/index.ts:461-469`）；不存在“一个 Agent 同时挂多个 Session”，但“一个 Session 只能被一个写入进程持有”（文件租约，`repo/packages/session/session-persistence-jsonl/src/lease.ts:58-130`）。
3. **“Worker” 不是 Harness 的原生实体。** 源码中没有一个可调度的 Worker 服务/对象用于 Agent 执行；`worker_threads` 只出现在插件市场解析、客户端上传、Excel/PDF、实验性 browser-use/inspector 等局部场景。本项目的“每用户引擎进程”是**Runtime 层概念**，不是 Harness 的 Worker。
4. **沙箱不是容器、也不是进程隔离。** 原生 `SandboxProvider` 只有 `confine(argv, policy, signal)` 这一个能力（`repo/packages/sandbox/sandbox/src/index.ts:159-178`），是对同内核/同文件系统的 argv 包装（bwrap / landlock / seatbelt / windows-acl），README 明确写着 “Confinement is same-world only”（`repo/packages/sandbox/README.md`）；没有原生 Docker / OpenSandbox provider。
5. **Skill 与 MCP 都有按 Agent 作用域分层的机制，但“默认配置”是进程级共享，不是天然多租户隔离。**
   - Skill：`SkillRegistry` 使用 `ScopedLayers`（`repo/packages/skill/skill/src/index.ts:356-362`），技能目录通过 `agent/pre-step` 以**持久 user 消息**注入（`repo/packages/skill/tool-skill/src/index.ts:215-279`），文件系统 provider 的根目录是插件配置级（`repo/packages/skill/skill-filesystem/src/index.ts:244-263`）。
   - MCP：没有中央 MCP Manager，一个 `@deepseek-ai/dsh-mcp-client` 插件实例 = 一个 MCP server；工具注册进该插件所在上下文的 scope 层（`repo/packages/mcp/mcp-client/src/index.ts:154-202`、`tools.ts:113-162`）。宿主级挂载 = 全进程 Agent 可见；按 Agent 挂载有 ACP 先例（`repo/packages/acp/acp/src/mcp.ts:26-32`）。
6. **多租户的强边界在 Harness 内要靠“进程边界”（或替换整个执行能力 seam 接外部沙箱）**：Cordis 服务是进程单例，模型路由/凭据/持久化根/Skill 根/MCP env 大多是进程配置，同进程内做不到真正不可信租户隔离。**在当前项目已有形态（每用户一个 runtime 进程）上，最小改造成本最低的是继续强化 B（每用户进程 + 多会话），按安全等级再叠加 D（外部沙箱）**；C（单进程多 Agent）适合可信租户内部的多助手/多会话；E（无状态 Runtime + 外部状态存储）在源码上没有对应支持，需大改。详见第 10、11 节。
7. **本项目当前已具备**：每用户子进程、HTTP 网关、SSE 流式、Web UI、会话列表/历史/resume/delete、按进程中断、每用户独立模型路由、Docker 每用户容器；**主要缺口**：MCP 凭据是服务端 env 级（非每用户）、Skill 额外目录 `DSH_SKILL_DIRS` 是项目 patch 而非原生且默认共享、无单会话取消 RPC、容器默认 `danger-full-access`、同进程多租户隔离能力弱、无外部沙箱 provider。详见第 12 节。

---

## 1. 调研范围与方法

- 阅读并交叉验证的文件范围：
  - 核心：`repo/packages/core/{agent,agent-loop,scope,session,tools,system-prompt}`、`repo/packages/sdk/{protocol,server,client}`、`repo/packages/bundle/{base,sdk-app,sdk-minimal,web-app}`
  - 能力：`repo/packages/skill/*`、`repo/packages/mcp/*`、`repo/packages/sandbox/*`、`repo/packages/fs/*`、`repo/packages/shell/*`、`repo/packages/subprocess/*`、`repo/packages/ssh/*`
  - 编排：`repo/packages/subagent/*`、`repo/packages/preset/*`、`repo/packages/api/session-controller`、`repo/packages/workspace/workspace`、`repo/packages/session/{session-persistence,session-persistence-jsonl,working-directory}`
  - 本项目：`runtime/server.mjs`、`runtime/runtime.patch.yml`、`runtime/engine/adapter.mjs`、`runtime/engine/docker-bin.mjs`、`runtime/engine/session-store.mjs`
- 证据分级（全文使用）：

| 级别 | 含义 |
|---|---|
| **原生支持** | Harness 源码已有直接实现/协议，开箱可用 |
| **配置可实现** | 通过 Cordis 配置/patch/作用域组装即可实现，无需改 Harness 核心源码 |
| **需要二次开发** | 需要新增服务、协议方法、插件或替换 seam 实现 |
| **完全不支持** | 源码中无对应机制，或与现有架构前提冲突 |
| **待验证** | 本次只读调研未找到足够源码证据，或需运行期验证 |

---

## 2. Harness 原生核心架构

### 2.1 架构总图

```mermaid
flowchart TB
  subgraph Host["dsh 进程（Node）"]
    subgraph Cordis["Cordis 插件树（单例服务）"]
      Base["dsh-base 配置行<br/>llm / tools / system-prompt / sandbox / approval /<br/>persistence / skill / mcp-client / subagent"]
      Loop["ctx.agentLoop<br/>AgentLoop（factory）"]
      Reg["ctx.agents<br/>AgentRegistry Map&lt;SessionId,AgentEntry&gt;"]
      Store["ctx.sessions<br/>SessionStore"]
      Tools["ctx.tools<br/>ToolRuntime ScopedLayers"]
      SP["ctx.systemPrompt<br/>ScopedLayers"]
      Skills["ctx.skills<br/>SkillRegistry ScopedLayers"]
      SB["ctx.sandbox / sandboxPolicy<br/>SandboxProvider + 策略解析"]
      FS["ctx.fs / ctx.subprocess / ctx.shell"]
      Persist["ctx.sessionPersistence<br/>JSONL 单写租约"]
    end

    A1["Agent 1<br/>ReactLoopAgent + agent.ctx(scope)"]
    A2["Agent 2<br/>ReactLoopAgent + agent.ctx(scope)"]
    AS1["Session 1<br/>内存事件日志"]
    AS2["Session 2<br/>内存事件日志"]
    SS["SDK server / session-controller / Web UI"]

    Loop --> Reg
    Reg --> A1
    Reg --> A2
    A1 --- AS1
    A2 --- AS2
    Store --> AS1
    Store --> AS2
    A1 --> Tools
    A1 --> SP
    A1 --> Skills
    A2 --> Tools
    A2 --> SP
    A2 --> Skills
    A1 --> FS
    FS --> SB
    AS1 --> Persist
    SS --> Reg
    SS --> Store
  end
  Disk["$DSH_HOME/sessions/.../session.vN.jsonl[.zstd]"]
  Persist <--> Disk
  LLM["外部模型 API（ctx.llm 适配器）"]
  Tools -. "模型请求 / 工具调用" .- LLM
```

### 2.2 插件树与启动组装

- 一切能力都是 Cordis 插件，运行中的 `dsh` 是 profile + bundle + patch 叠加出的配置树（见 `repo/docs/architecture.zh.md`“Profile 与组合包”）。
- 基础层 `dsh-base` 声明了绝大多数能力行：`llm`、`agent`、`agent-default-model`、`session-persistence-jsonl`（root 默认 `dshHomePath('sessions')`）、`working-directory`、`sandbox-local`、`sandbox-policy`、`bash-sandbox`/`pwsh-sandbox`、`approval`、`permission`、`skill` / `skill-filesystem` / `tool-skill`、`subagent` / `subagent-spawn-in-process` / `subagent-fork-in-process`、`mcp-resources`、`tools`、`system-prompt`、`agent-loop`（`agents: []`）等（`repo/packages/bundle/base/cordis.patch.yml:34-525`，尤其 `sandbox-policy:243-247`、`skill-filesystem:311`、`mcp-resources:492`、`agent-loop:511-514`）。
- `sdk` profile 在 `sdk-app` 里追加 `sdk-jsonrpc-server`，把 persona 设为 “You are a coding agent powered by the {{model}} model.”，并关闭 `hmr`、`session-title-llm`（`repo/packages/bundle/sdk-app/cordis.patch.yml`）。
- `sdk-minimal` 是独立显式组合树，不叠加 `base`（`repo/packages/bundle/sdk-minimal/cordis.patch.yml`）。
- Web 应用把“宿主平面”和“预设平面”拆开：`tool-bash/pwsh/fs/fs-search` 在宿主禁用、由 preset 自带；Skill 注册表留在宿主，`skill-filesystem`/`tool-skill` 由 preset 自带；MCP 资源是 scoped-layered 服务（`repo/packages/bundle/web-app/cordis.patch.yml:480-560`、`repo/packages/bundle/web-app/presets/standard.patch.yml`）。

### 2.3 核心服务与 `ctx` 键

| 包 | 职责 | `ctx` 键 | 关键源码 |
|---|---|---|---|
| `core/agent` | `Agent` 接口、活跃 Agent 注册表、`agent/*` 事件类型 | `ctx.agents` | `repo/packages/core/agent/src/index.ts:245` |
| `core/agent-loop` | 默认驱动器 `AgentLoop` + `ReactLoopAgent` | `ctx.agentLoop` | `repo/packages/core/agent-loop/src/index.ts:388`、`agent.ts:98-140` |
| `core/scope` | 按 agent 划分作用域的分层注册 | 库 | `repo/packages/core/scope/src/index.ts:137-185`、`store.ts:159-266` |
| `core/session` | 追加式 `SessionEvent` 日志与内存 `SessionStore` | `ctx.sessions` | `repo/packages/core/session/src/index.ts:1049-1265` |
| `core/tools` | 带 scope 分层与限制的工具注册/执行 | `ctx.tools` | `repo/packages/core/tools/src/index.ts:808-1132,1186-1255` |
| `core/system-prompt` | 作用域化提示词段/上下文/变量组装 | `ctx.systemPrompt` | `repo/packages/core/system-prompt/src/index.ts:439-676` |
| `sdk/protocol` | 换行分隔 JSON-RPC 2.0 协议类型 | — | `repo/packages/sdk/protocol/src/types.ts:145-153` |
| `sdk/server` | `HarnessSdkJsonRpcServer` | — | `repo/packages/sdk/server/src/server.ts:83-420` |
| `skill/*` | Skill 注册表、文件系统 provider、`skill` 工具 | `ctx.skills` | `repo/packages/skill/skill/src/index.ts:356-621` |
| `mcp/*` | MCP client 插件（每实例一 server）、MCP 资源 | `ctx.mcpResources` | `repo/packages/mcp/mcp-client/src/index.ts:154-202` |
| `sandbox/*` | 沙箱策略与 argv 包装 provider | `ctx.sandbox` / `ctx.sandboxPolicy` | `repo/packages/sandbox/sandbox/src/index.ts:159-178` |
| `session/session-persistence-jsonl` | JSONL 持久化与单写租约 | `ctx.sessionPersistence` | `repo/packages/session/session-persistence/src/index.ts:137-203`、`session-persistence-jsonl/src/lease.ts:58-130` |

### 2.4 一次轮次的真实调用链（摘要）

主链（来自 `repo/docs/agent-lifecycle.zh.md` 与源码）：

```text
followup/send
  -> Agent 入队（agent/inbox/*）
  -> ReactLoopAgent.turn()                      repo/packages/core/agent-loop/src/agent.ts:298
       turn/start
       组装 systemPrompt + tools schema
       -> agent/pre-step waterfall（Skill 目录、compaction 等在此接管）
       -> step/start
       -> agent/request waterfall + prepareCall
       -> 写 system/message、user/message、request/header|context
       -> llm/stream -> 流式 chunk -> assistant/message | assistant/attempt
       -> tools: tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result
       -> step/end；仍有欠账/新输入 -> 下一步
       -> agent/turn-stopping（自然停止时）
       turn/end
```

持久事实写入 `session/event`，实时状态通过 `agent/*` 分发（`repo/docs/architecture.zh.md`“事件”与“轮次流程”）。

---

## 3. Runtime / Agent / Session / Worker / Sandbox 关系

### 3.1 概念对照

| 概念 | 在本项目 / Harness 中的真实含义 | 源码证据 |
|---|---|---|
| **Runtime 服务** | 本项目的 HTTP 网关进程（`runtime/server.mjs`），负责鉴权、路由、SSE、拉起/回收每用户 Harness 子进程。**不是 Harness 内概念** | `runtime/server.mjs:10-23,66-97` |
| **Harness 进程** | 一个 `dsh --profile <p>` Node 进程 = 一棵 Cordis 插件树 = 一组进程单例服务 | `repo/packages/sdk/client/src/launch.ts:128-157`（spawn `dsh --profile sdk`）、`runtime/engine/adapter.mjs:120` |
| **Agent** | 进程内对象 `ReactLoopAgent`，持有自己的 `scope` 与作用域上下文 `agent.ctx` | `repo/packages/core/agent-loop/src/agent.ts:98-131` |
| **Session** | 持久事件日志（JSONL）+ 内存 `Session`；与 Agent 共用同一个 id | `repo/packages/core/session/src/index.ts:1049-1265`、`repo/packages/core/agent/src/index.ts:461-469` |
| **Worker** | **Harness 没有面向 Agent 的 Worker 实体**。仅局部库使用 `worker_threads`（插件市场解析、客户端上传/Excel/PDF、实验性 browser-use/inspector）。本项目的“用户引擎进程”属于 Runtime 编排层 | 全仓检索 `worker_threads` 结果；本报告附录 A |
| **Sandbox** | 同内核/同文件系统内的进程 argv 包装能力 + 策略（`read-only` / `workspace-write` / `danger-full-access`），不是容器、不是独立进程 | `repo/packages/sandbox/sandbox/src/index.ts:30-73,159-178`、`repo/packages/sandbox/README.md` |
| **Workspace** | Web 侧的项目分组实体（仅 Host/UI），不是沙箱；会话头 `cwd` 决定工作目录，同时是沙箱写根 | `repo/packages/workspace/workspace/src/types.ts:69-107`、`repo/packages/sandbox/sandbox-policy/src/index.ts:164-168` |

### 3.2 关系图

```mermaid
flowchart LR
  subgraph RuntimeSvc["Runtime 服务（本项目 HTTP 网关 runtime/server.mjs）"]
    HTTP["HTTP / SSE / Web UI"]
    AC["EngineAdapter<br/>每用户子进程（LRU、空闲回收）"]
  end
  subgraph Proc["Harness 进程 = dsh --profile sdk"]
    subgraph Tree["Cordis 插件树（进程单例）"]
      LLM["ctx.llm"]
      T["ctx.tools"]
      SK["ctx.skills"]
      MCP["mcp-client 插件实例<br/>(每实例=1个 MCP server)"]
      SBX["ctx.sandbox + sandboxPolicy<br/>(argv 包装, same-world)"]
      PER["ctx.sessionPersistence<br/>(JSONL + 写租约)"]
    end
    subgraph Agents["进程内多个 Agent（各自 scope）"]
      Ag1["Agent A<br/>agent.ctx"]
      Ag2["Agent B<br/>agent.ctx"]
    end
  end
  subgraph Ext["进程外/系统边界"]
    Disk["会话 JSONL 文件"]
    SandboxRunner["bwrap / landlock / seatbelt / windows-acl<br/>（同一内核）"]
    MCPSrv["MCP servers（stdio 子进程 / HTTP）"]
    Model["模型 API / 中转站"]
  end

  HTTP --> AC -->|"JSON-RPC over stdio"| Proc
  Ag1 --> T
  Ag2 --> T
  Ag1 --> SK
  Ag2 --> SK
  Ag1 --> MCP
  Ag2 --> MCP
  Ag1 --> SBX --> SandboxRunner
  Ag2 --> SBX
  Ag1 --> PER --> Disk
  Ag2 --> PER
  T --> LLM --> Model
  MCP --> MCPSrv
  Ag1 -. "1:1 sessionId" .- S1["Session A（日志）"]
  Ag2 -. "1:1 sessionId" .- S2["Session B（日志）"]
```

### 3.3 明确回答

- **Runtime 是否等于一个 Harness 进程？** 不是。Runtime 是外层服务/编排层（本项目是 `server.mjs`），Harness 进程是被它拉起的执行体；一个 Runtime 可以管理多个 Harness 进程（`runtime/engine/adapter.mjs:419-442`，`RUNTIME_MAX_PROCESSES` 默认 4，`runtime/server.mjs:73`）。
- **Agent 是否等于 Session？** 在 Harness 语义里同一 id、一一对应，但不是同一个对象：Agent 是运行时对象（状态/队列/scope），Session 是持久日志（`AgentRegistry.enter` 断言 `agent.id === agent.session.id`，`repo/packages/core/agent/src/index.ts:461-469`）。
- **Worker 是否等于 Agent？** 不是，Harness 没有 Worker 实体；如果我们在项目里引入“Worker”，那只是我们对外层进程/容器的命名，需要自己在 Runtime 层实现池化与调度。
- **Sandbox 是否是独立 Worker？** 不是。原生 sandbox 只是在**同一进程/同一内核**中对工具执行 argv 的约束包装（`repo/packages/sandbox/sandbox/src/index.ts:177`、`repo/packages/sandbox/README.md`）。

---

## 4. Agent 生命周期（问题逐项）

### 4.1 创建

- 入口：`ctx.agents.create(CreateAgentOptions)`（`repo/packages/core/agent/src/index.ts:393`），`CreateAgentOptions` 字段含 `sessionId`、`parentAgent`、`meta{cwd,parentSession,isSeeded,origin,delegationDepth,agentPreset}`、`seed`、`agentOptions`、`setup`（`repo/packages/core/agent/src/index.ts:63-119`）。
- `AgentRegistry` 把创建委托给注册的 factory：`AgentLoop` 在初始化时 `ctx.agents.setFactory(this)`（`repo/packages/core/agent-loop/src/index.ts:388`）。
- 实际创建：`new ReactLoopAgent(loopCtx, id, options, session)`（`repo/packages/core/agent-loop/src/index.ts:604`），`ReactLoopAgent` 构造函数内 `this.scope = createScope(loopCtx, this)`、`this.ctx = this.scope.ctx`（`repo/packages/core/agent-loop/src/agent.ts:130-131`）——**scope key 就是 Agent 对象本身**。
- 发布顺序：`create` -> `createStoredSession` -> `setupAndPublish`；publish 阶段依次 `sessions.enter` / `agents.enter` / `announce`（`repo/packages/core/agent-loop/src/index.ts:688,715,750,790` 附近；`repo/packages/core/session/src/index.ts:1210,1265`）。`setup` 回调在“scope 与 agent 已存在、但尚未发布”的 setup window 执行（`repo/docs/glossary.zh.md` 的 setup window 条目）。
- 结论：**创建 Agent 原生支持**；`setup` 窗口是注入按 Agent 配置（模型、preset、MCP、Skill provider、工具限制）的官方位置。

### 4.2 注册表与重复约束

- `AgentRegistry` 内部 `store = new Map<SessionId, AgentEntry>()`（`repo/packages/core/agent/src/index.ts:245-246`），提供 `get`（:568）、`list`（:588）、`isOwnedBy`（:580）。
- `enter` 校验 id 一致性并拒绝重复（`repo/packages/core/agent/src/index.ts:461-469`）：**同一进程内一个 SessionId 同时只能有一个 Agent；一个 SessionId 不能同时存在两个 Agent**。

### 4.3 同进程多 Agent

- **原生支持**。证据：
  - 注册表是 Map，SDK server `sessions = new Map<string, SessionRecord>()`（`repo/packages/sdk/server/src/server.ts:90`），`session/prompt` 对未知 `sessionId` 懒创建 agent+session（`types.ts:36-37`、`server.ts:196-198,379-396`）。
  - Web session-controller 为每个会话 `composeAgent` + `ctx.agents.create`（`repo/packages/api/session-controller/src/agent.ts:387-398,563-578`）。
  - 子 Agent 也通过 `agents.create` / `agents.resume` 在同进程内创建（`repo/packages/subagent/subagent/src/manager.ts:851-935`，尤其 `:906-921`）。
- 限制：同进程内共享所有 Cordis 单例服务与进程级配置（模型默认路由、凭据、env、持久化根、Skill 默认根、MCP 宿主实例、沙箱 provider）。

### 4.4 独立上下文（每 Agent）

- 每个 Agent 有自己 `agent.ctx`（scope 上下文），可做：注册工具（scope-local，支持同名 shadowing）、限制工具（`agentCtx.tools.restrict({allow,deny})`，要求 scoped ctx，`repo/packages/core/tools/src/index.ts:1105-1132`）、注册提示词段/上下文/变量（`repo/packages/core/system-prompt/src/index.ts:478-561`）、注册监听器（按 scope 过滤分发，`repo/packages/core/scope/src/index.ts:170-185`）、挂载子插件（preset、MCP、browser-use 等）。
- 解析规则：`view(scope)` = 全局层 + `chainLayers(scope)`，restriction 取交集，scope-local 同名覆盖全局（`repo/packages/core/tools/src/index.ts:1186-1227`；`repo/packages/core/scope/src/store.ts:159-266`）。
- 结论：**工具/提示词/监听器的按 Agent 隔离是原生支持**。

### 4.5 每 Agent 独立模型 / 工具 / 系统提示词

| 维度 | 结论 | 证据 |
|---|---|---|
| 模型 | `agentOptions.provider/model/reasoningEffort/maxTokens` 随 Agent 创建传入；Web 可后续切换（scoped `system-prompt/assemble`、`agent/request`、`agent/pre-step` 注册在 `agent.ctx`） | `repo/packages/sdk/server/src/server.ts:405-409`、`repo/packages/core/agent/src/model-selection.ts:81-132`、`repo/packages/api/session-controller/src/agent.ts:329` |
| 工具 | scope 分层 + restriction + shadowing | `repo/packages/core/tools/src/index.ts:1105-1227` |
| 提示词 | scope 化的 section/context/variable；preset 可带 persona | `repo/packages/core/system-prompt/src/index.ts:478-561`；`repo/packages/bundle/web-app/presets/standard.patch.yml` |
| 整体组合（preset） | `AgentPresetRegistry` 按 scope 生成 generation 并挂载预设插件（`createScope` + `bindScopeParent`）；`AgentPreset` 插件声明 `plugins` 行 | `repo/packages/preset/agent-preset-registry/src/index.ts:52-114,250-267`、`repo/packages/preset/agent-preset/src/index.ts`、`repo/packages/preset/agent-preset-registry/src/mount.ts:69,213` |
| 注意 | preset 中服务若会泄漏到根上下文需要 `isolate` realm（源码注释：“Preset services require isolate realms”） | `repo/packages/preset/agent-preset-registry/src/mount.ts:213` |

### 4.6 销毁与恢复

- 销毁：`AgentHandle.dispose()` 触发 teardown：abort、取消 machine、等待空闲、`scope.dispose()`、关闭 handle、detach（`repo/packages/core/agent-loop/src/index.ts:544-591`；`repo/packages/core/agent/src/index.ts:160-163`）。
- 恢复：`ctx.agents.resume(ResumeAgentOptions)`（`repo/packages/core/agent/src/index.ts:412`）→ `AgentLoop.resume`（`repo/packages/core/agent-loop/src/index.ts:843`）→ `resumeWith`（:852-926）：`persistence.open(id,'write')`、`handle.read(0)`、`interruptedTurnClosers` 修复未闭合尾部、`sessions.prepare` 带 seed，再 `setupAndPublish(..., 'resume')`。
- 结论：**Agent 生命周期（创建/销毁/恢复）原生支持；每 Agent 模型/工具/提示词可配置实现（经 agentOptions/setup/preset），preset 在 SDK server 中默认未组合，需要配置或二次开发。**

---

## 5. Session 生命周期

### 5.1 创建与 id

- `SessionStore` 在 `repo/packages/core/session/src/index.ts:1049`；`counter` 在 :1051；`create` :1111，`prepare` :1143，默认 id 为 `session-${++counter}`（:1146）；Web 侧使用 `session-${randomUUID()}`（`repo/packages/api/session-controller/src/agent.ts:560`）。
- `prepare` 同时准备内存 `Session`（:1185）；`enter`（:1210）登记进 store；`announce`（:1265）发事件。

### 5.2 Session 与 Agent 的关系

- 严格 1:1（`agent.id === agent.session.id`，重复会抛错，`repo/packages/core/agent/src/index.ts:461-469`）。
- 多 Session per Agent：**不支持**（同一 Agent 只有一个 session）。
- 多 Session per 进程：**原生支持**（SDK server Map、子 Agent 独立 session、Web 每会话一个 Agent）。
- 子 Agent / fork：`SessionStore` 有 seed 与继承事件数；`subagent-fork-in-process` 按对话种子创建子会话（`repo/packages/bundle/base/cordis.patch.yml:367-370`；`repo/packages/core/session/src/index.ts:1389` 附近 fork 创建子会话）。

### 5.3 存储格式

- 逻辑格式 `SESSION_FORMAT_VERSION = 4`（`repo/packages/core/session/src/types.ts:90`）；JSONL v0 为 `session.jsonl[.zstd]`，v1+ 为 `session.vN.jsonl[.zstd]`，目录布局 `$root/<projectKey>/<sessionId>/`（`repo/packages/session/session-persistence-jsonl/src/format.ts:254-267`）；相邻迁移链一次只做 `vN -> vN+1`（`generation.ts:817`）。
- `SessionPersistence` 抽象：`create/open(id,'read'|'write')/flush/stat/list/export`（`repo/packages/session/session-persistence/src/index.ts:137-203`）。

### 5.4 进程亲和与并发安全

- 单写租约 `SessionWriteLease`：POSIX 非阻塞 `flock` / Windows 信号量（`repo/packages/session/session-persistence-jsonl/src/lease.ts:4,58-130`），`acquireWriteLease` 在 storage 中获取（`storage.ts:348-353`）；`writers` Map 防止同进程重复打开写句柄并抛 `SessionAlreadyOwnedError`/`SessionAlreadyExistsError`（`storage.ts:395-439`）。
- 结论：**同一 session 同一时刻只能有一个写入者（跨进程靠文件租约，同进程靠 writers Map）**；这既是恢复安全的基础，也意味着“同一会话不能被两个 Harness 进程并行处理”。
- 同进程并发：JSON-RPC 请求可并发分派（`repo/packages/sdk/server/README.md:52`），同一会话的轮次由 Agent inbox/驱动器串行化；不同会话可并行。
- 崩溃修复：`interruptedTurnClosers`（`repo/packages/core/session/src/repair.ts:53,209`；`resumeWith` 中调用）会为未闭合的中断尾部补关闭，并限制已发布 migration 的插入条件。

### 5.5 恢复

- `session/resume` RPC：对已打开或正在打开的 session 拒绝（`repo/packages/sdk/server/src/server.ts:222-238`）；恢复走 `ctx.agents.resume`（`:398-420`）。恢复后历史可通过 `deriveMessages()` 从日志投影（`repo/packages/core/session/src/index.ts:984`）。

---

## 6. 进程 / Worker 模型

### 6.1 SDK 进程形态

- `dsh --profile sdk`（由 `@deepseek-ai/dsh-sdk-client` spawn，`repo/packages/sdk/client/src/launch.ts:128-157`；client spawn 在 `src/client.ts:211-218`）。
- 传输：stdio 上换行分隔 JSON-RPC 2.0（`repo/packages/sdk/protocol/src/transport.ts:1-5`），收到的行异步处理（`:180-189`），未知方法 `-32601`，handler 异常 `-32603`（`:226-238`）。
- 服务端：`HarnessSdkJsonRpcServer`（`repo/packages/sdk/server/src/server.ts:83`），内部 `sessions Map`（:90）、`sessionCreations Map`（:91，防同 session 并发创建）。

### 6.2 协议能力清单（全量）

`HarnessSdkRequestMap`（`repo/packages/sdk/protocol/src/types.ts:145-153`）：

| 方法 | 参数要点 | 源码 |
|---|---|---|
| `initialize` | `cwd`、`provider`、`model`、`reasoningEffort?`、`maxTokens?`——**进程级** | `types.ts:14-27`、`server.ts:155-189` |
| `session/prompt` | `sessionId`、`contentBlocks`；未知 id 懒创建 | `types.ts:32-37`、`server.ts:196-213` |
| `session/resume` | `sessionId`（已打开则拒绝） | `types.ts:62`、`server.ts:222-238` |
| `session/wait` | `sessionId` | `types.ts:~70`、`server.ts:240-257` |
| `session/working-directory/get` / `set` | 读/改会话工作目录 | `types.ts:150-151` |
| `shutdown` | 关闭进程内所有会话 | `types.ts:152`、`server.ts:298-334` |

通知（`types.ts:136-142`）：`session.event`（持久日志事件）、`session.status`（Agent 生命周期状态）、`subagent.started` / `subagent.finished`。

**缺失**：没有会话列表、单会话关闭、prompt 取消/中断、运行时切换模型、按会话挂载 preset 的 RPC。README 明确：“The wire has no per-session close or prompt-cancel method — SDK-created agents remain live until process shutdown.”（`repo/packages/sdk/server/README.md:130`）。客户端侧 abort 只丢弃 pending waiter（`repo/packages/sdk/client/src/client.ts:324` 附近），不等于服务端取消。

### 6.3 一个 SDK 进程能做什么、不能共享什么

```mermaid
sequenceDiagram
  participant Client as SDK client / Runtime adapter
  participant Srv as HarnessSdkJsonRpcServer
  participant Reg as AgentRegistry
  participant Ag as ReactLoopAgent(s)
  participant Sess as Session / JSONL
  Client->>Srv: initialize {cwd, provider, model}  (进程级)
  Client->>Srv: session/prompt {sessionId:A}
  Srv->>Reg: getOrCreateSession(A)
  Reg->>Ag: create/resume(sessionId A, agentOptions 来自 initialize)
  Ag->>Sess: turn/start ... events
  Sess-->>Srv: session.event* / session.status*
  Srv-->>Client: notification session.event / session.status
  Client->>Srv: session/prompt {sessionId:B}  (并发可不同会话)
  Srv->>Reg: getOrCreateSession(B)
  Note over Ag,Sess: 同 session 请求由 inbox/driver 串行，不同 session 并行
  Client->>Srv: shutdown
  Srv->>Reg: cancel & dispose 所有活跃 session
```

- **可共享**：插件树、模型适配器与路由（initialize 进程级）、全局工具、全局 MCP 实例、全局 Skill provider、沙箱 provider、持久化服务。
- **不可共享/进程级锁定**：provider/model（每次 initialize 校验并存储，`server.ts:155-189`）、`cwd` 默认（每个 SDK 会话 header 都记这个 cwd，`types.ts:18-19`、`server.ts:411` 附近）、环境变量与凭据（MCP headers/env、模型 API key 通过 env）、持久化根（配置级）、Skill 根（插件配置级）。**SDK server 不组合 preset**（`repo/packages/sdk/server/src/server.ts:399-402` 注释：“No preset composition...”），所有模型可见能力来自宿主平面全局层。
- 会话生命周期：SDK 进程内 Agent 一直存活到进程关闭（README:130），`shutdown` 时统一清理（`server.ts:298-334`）。

### 6.4 与“Worker”概念的澄清

- Harness 没有“Agent Worker / Worker Pool”概念。若需要 Worker 池，需要在 Runtime 层自己实现进程池 + 调度；Harness 只提供“一个进程内多个 Agent/Session”的能力。
- 本项目当前 `runtime/engine/adapter.mjs` 每用户保持一个子 runtime（`spawnEntry:419-442`、`RUNTIME_MAX_PROCESSES` 默认 4、`RUNTIME_IDLE_MS` 默认 900000，`runtime/server.mjs:73-74`），属于“每用户 Harness 进程”模式，而非 Worker 池。

---

## 7. Skill 隔离机制（10 问）

### 7.1 加载与注册流程图

```mermaid
flowchart TB
  Disk["磁盘技能目录（按 rank）<br/>1 项目 .dsh/skills<br/>2 项目 .agents/skills<br/>3 customSkillDirs<br/>4 $DSH_HOME/skills<br/>5 $DSH_AGENTS_HOME/skills<br/>6 bundledSkillDir"]
  FSProv["FileSystemSkillProvider<br/>roots(cwd) 生成根列表<br/>解析 SKILL.md frontmatter"]
  Reg["ctx.skills = SkillRegistry<br/>ScopedLayers（global + scope 链）"]
  Watch["SkillWatchManager<br/>chokidar 监听 + invalidateCache"]
  TS["tool-skill 插件"]
  Pre["agent/pre-step（按 agent scope）"]
  Cat["持久 user 消息<br/>&lt;available_skills&gt; 目录<br/>（首轮或目录变化时发布/替换）"]
  Tool["skill 工具调用<br/>返回 SKILL.md 正文"]
  Model["模型可见内容"]

  Disk --> FSProv --> Reg
  Watch --> Reg
  TS --> Pre
  Pre -->|"ctx.skills.snapshot({cwd, scope: agent})"| Reg
  Reg --> Cat --> Model
  Model -->|"调用 skill(name)"| Tool
  Tool -->|"ctx.skills.get(name,{scope})"| Reg
  Tool --> Model
```

### 7.2 逐项回答

| # | 问题 | 结论与证据 |
|---|---|---|
| 1 | Skill 如何存储与组织 | 目录扫描 + `SKILL.md`（YAML frontmatter + 正文）；名称 kebab-case，`description` 必填，支持 `whenToUse`、`metadata`、`disable-model-invocation`、`user-invocable`（`repo/packages/skill/skill-filesystem/src/index.ts:804-936,1007-1017`）。 |
| 2 | Skill Loader | `FileSystemSkillProvider`（`.../skill-filesystem/src/index.ts:149-263`）；`get` 每次重新解析（:209-225 附近）。 |
| 3 | Skill Registry | `ctx.skills` = `SkillRegistry`（`repo/packages/skill/skill/src/index.ts:356`），用 `ScopedLayers`（:362），提供 `registerProvider`(:390)、`register`(:439)、`list`(:470)、`snapshot`(:481)、`get`(:500)、`invalidateCache`(:621)、`skills/change` 事件(:296)。 |
| 4 | 默认目录与优先级 | `roots(cwd)`：`project-dsh .dsh/skills` → `project-agents .agents/skills` → `customSkillDirs` → `$DSH_HOME/skills` → `$DSH_AGENTS_HOME/skills` → `bundled`（`skill-filesystem/src/index.ts:244-263`）；`customSkillDirs`、`bundledSkillDir` 是配置项（:52-87），bundled 默认取 `DSH_BUNDLED_SKILL_DIR`（:72,175）。**注意：`DSH_SKILL_DIRS` 不是 Harness 原生 env**，是本项目 `runtime/runtime.patch.yml` 把它映射到 `customSkillDirs`。 |
| 5 | 如何进入提示词 | **不是 systemPrompt section**。`tool-skill` 监听 `agent/pre-step`，按 agent scope 调 `ctx.skills.snapshot({cwd, signal, scope: agent})`，过滤 `isModelInvocable`，把技能目录以 `<available_skills>` 持久 user 消息发布/替换（`repo/packages/skill/tool-skill/src/index.ts:215-323`，`snapshot` 调用在 :224，目录行格式在 :321-323）。`skill-filesystem` 与 `tool-skill` 中没有 `systemPrompt` 用法（源码检索确认）。 |
| 6 | 模型如何加载技能正文 | 模型调用 `skill` 工具，`execute` 返回 `renderSkillContent` 结果（`repo/packages/skill/tool-skill/src/index.ts:84-158`、`skill/src/index.ts:170-183`），正文作为工具结果进入历史；另有“手势”解析 `/skill-name`（`tool-skill/src/index.ts:179-206,411`）。 |
| 7 | 热更新 | `SkillWatchManager` 使用 chokidar（含 `awaitWriteFinish` 等）监听根目录与祖先，变更触发缓存失效/`skills/change`（`skill-filesystem/src/index.ts:287-505`；`skill/src/index.ts:621`）。 |
| 8 | 版本管理 | **无原生版本机制**：没有版本字段/解析/选择逻辑；同名按层与 rank 解析（前层/更具体者胜出）。 |
| 9 | 授权 | **无原生多租户 ACL**。只有 frontmatter 的 `disable-model-invocation` / `user-invocable` 可见性控制（`tool-skill/src/index.ts:222-228,411` 附近；`skill-filesystem/src/index.ts:1007-1017`）与来源层 rank/trustedHost；没有“哪个用户能看哪个技能”的权限模型。 |
| 10 | 同进程 A 用技能 A、B 用技能 B 是否安全 | **默认共享、不算隔离**：`skill-filesystem` 插件默认在宿主平面挂载、对全进程可见；所有 Agent 默认看到同一组根目录（`roots(cwd)` 仅随 cwd 变化）。**可以按 Agent 区分**：Web 侧把 `skill-filesystem`/`tool-skill` 放进 preset 并由 preset scope 挂载（`repo/packages/bundle/web-app/cordis.patch.yml:480-560`），以及 `SkillRegistry` 的 scope 分层/`registerProvider` 在 scoped ctx 注册（`skill/src/index.ts:390-428`、`scope/src/index.ts:137-147`）。但 SDK profile 的 server 不组合 preset（`sdk/server/src/server.ts:399-402`），同进程要在 SDK 模式下实现“按 Agent 不同技能根”需要二次开发（在 `setup` 中用 `agentCtx.plugin(...)` 挂载独立 provider/preset，需验证 scope 隔离边界）。**结论**：同进程技术上可做到“各挂各的 provider”，但默认配置下 A/B 共享同一技能目录，不能作为不可信多租户边界；可信场景（同一用户多个助手）可用 preset 区分。 |

---

## 8. MCP 隔离机制（9 问 + 最终问题）

### 8.1 连接与工具注册流程图

```mermaid
flowchart TB
  Cfg["Cordis 配置行<br/>@deepseek-ai/dsh-mcp-client<br/>Config = stdio | streamable-http"]
  Inst["apply(ctx, config)<br/>1 个插件实例 = 1 个 MCP server"]
  Res["activeServerNames 按 scope 预留 serverName<br/>(scopeOf(ctx) ?? ctx.root)"]
  Conn["startConnection<br/>stdio / StreamableHTTP transport<br/>getInstructions + listTools(refresh)"]
  Sync["syncTools<br/>publicToolName = mcp__&lt;server&gt;__&lt;raw&gt;<br/>ctx.tools.register(...)（注册到该 ctx 的 scope 层）"]
  TReg["ctx.tools ToolRuntime<br/>view(scope) 按 agent scope 解析"]
  ResSvc["ctx.mcpResources (ScopedLayers)<br/>MCP_SERVERS 提示词段 + 资源工具"]
  Retry["scheduleReconnect（默认 maxAttempts 10）"]
  Dispose["dispose：注销工具、释放 serverName、断开连接"]

  Cfg --> Inst --> Res --> Conn
  Conn --> Sync --> TReg
  Conn --> ResSvc
  Conn -. 失败 .-> Retry --> Conn
  Dispose --> TReg
```

### 8.2 逐项回答

| # | 问题 | 结论与证据 |
|---|---|---|
| 1 | 是否有 MCP Manager | **没有中央 MCP Manager**。每个 `@deepseek-ai/dsh-mcp-client` 插件实例独立连接一个 MCP server（模块注释 `repo/packages/mcp/mcp-client/src/index.ts:1-10`），协议只支持 `stdio` 与 `streamable-http`（`Config = z.union`，:119-142）。 |
| 2 | MCP 客户端如何连接 | `apply`（`mcp-client/src/index.ts:154-202`）→ `startConnection`（`connection.ts:127`）→ `connectGeneration`（:257-343：SDK Client + transport + `getInstructions` + `syncTools`）；失败按退避重连（默认 `enabled:true, initialDelayMs:500, maxDelayMs:30000, maxAttempts:10`，`connection.ts:41-46,56-93`；`scheduleReconnect:211-245`）。 |
| 3 | 工具如何注册 | `syncTools` 调 `client.listTools(..., {cacheMode:'refresh'})`，转换为工具并 `ctx.tools.register`（`mcp-client/src/tools.ts:113-162`，注册在 :150），冲突时回滚（:153-160）。公开名为 `mcp__<serverName>__<rawName>`，超长/非法字符截断+SHA（:81-87）。 |
| 4 | 是否有 Agent Scope | **是，取决于插件实例挂在哪个上下文**。工具注册进 `ctx.tools` 的当前 scope 层；`activeServerNames` 按 `scopeOf(ctx) ?? ctx.root` 预留（`mcp-client/src/index.ts:43-47,163-175`）。宿主插件 → 全局层 → 进程内所有 Agent 可见；`agentCtx.plugin(McpClient, config)` → 该 Agent 的 scope 层。 |
| 5 | 是否有按 Agent 先例 | 有。ACP：`mountAcpMcpServers(agentCtx, ...)` 循环 `agentCtx.plugin(McpClient, config)`（`repo/packages/acp/acp/src/mcp.ts:26-32`），在 `acp/src/session.ts:138,162` 的 `setup(agentCtx, agent)` 中调用；browser-use：`createScope(ctx, agent)` 后 `scope.ctx.plugin(McpClient, ...)`（`repo/packages/experimental/browser-use-runtime/src/mcp.ts:121,134,148`）。 |
| 6 | 资源工具与提示词 | `ctx.mcpResources` 是 `ScopedLayers` 服务（`repo/packages/mcp/mcp-resources/src/index.ts:51`），提供 `MCP_SERVERS` 提示词段（:59-70），按 `scopeOf(ctx)` 注册资源工具（:80-115），按 `exec.agent` scope 查找（:122-126）。 |
| 7 | 鉴权 / OAuth / Token | 配置仅支持静态 env（stdio）与静态 headers（streamable-http）（`mcp-client/src/index.ts:52-103`；transport 头/env 在 `transport.ts:21-44` 附近）；**没有凭证存储（ctx.credentials）/OAuth 流程集成**。凭据来自配置（可用 `!!js` 读进程 env，如本项目 `runtime/runtime.patch.yml`）。 |
| 8 | 热更新 | HMR 通过 dispose 旧实例 + 新实例热替换（模块注释 `mcp-client/src/index.ts:9-10`）；`dispose` 释放工具与 serverName 并断连（`connection.ts:395-414`；`mcp-client/src/index.ts:184-192`）。 |
| 9 | 同进程 A 用 PLM MCP、B 用 GitHub MCP 能否实现 | **能，但默认不按 Agent 隔离**。若在宿主配置两行 `mcp-client`（plm、github），两者工具都进全局层，A、B 都可见且都可用（`tools.register` 于宿主 ctx）。要按 Agent 区分，需要：在 `setup(agentCtx)` 里按 Agent `agentCtx.plugin(McpClient, 对应配置)`（ACP 先例），或在 preset 中声明 MCP 行并由 preset scope 挂载（Web 的 preset 机制支持，需 `isolate` realm 约束，`mount.ts:213`）。SDK server 当前不组合 preset（`server.ts:399-402`），所以 **SDK 模式下需要二次开发**（在 server 的 `createSession` 中增加 preset/按会话 MCP 挂载，或在本项目保持每用户进程+每用户 env/patch 来区分）。凭据按用户不同时，同进程共用 env 无法区分，天然更适合进程级隔离。 |

**分类**：MCP 连接/工具注册 **原生支持**；按 Agent/preset 挂载工具 **配置可实现（Web）/需二次开发（SDK）**；每用户独立凭据存储 **完全不支持（原生）**，需通过进程 env 或外部配置注入实现。

---

## 9. Sandbox 与 Workspace（10 问）

### 9.1 执行流程图

```mermaid
flowchart TB
  Tool["工具调用（tool-bash / pwsh / fs / ...）"]
  Bash["SandboxBashExecutor<br/>static inject=[subprocess, sandbox, sandboxPolicy]"]
  PolicySvc["ctx.sandboxPolicy.resolve()<br/>mode 优先级：request 覆盖 > 会话投影 > 默认<br/>workspaceRoot = session.header.cwd"]
  Shell["ctx.shell.execute"]
  Confine["ctx.sandbox.confine(argv, policy)<br/>同内核 argv 包装"]
  Sub["ctx.subprocess.spawn"]
  FS["ctx.fs（fs-sandbox / fs-local）"]
  Local["LocalSandboxProvider<br/>Linux bwrap/landlock<br/>macOS seatbelt<br/>Windows windows-acl"]
  Proc["子进程（同一内核/同一文件系统）"]

  Tool --> Bash --> PolicySvc --> Shell --> Confine --> Sub --> Proc
  Tool --> FS
  FS -->|"读：不设围栏<br/>写：逐次按策略围栏"| PolicySvc
  Confine --> Local
```

### 9.2 逐项回答

| # | 问题 | 结论与证据 |
|---|---|---|
| 1 | Sandbox 是什么 | 抽象 `SandboxProvider.confine(argv, policy, signal)`（`repo/packages/sandbox/sandbox/src/index.ts:159-178`）；权限模式 `read-only` / `workspace-write` / `danger-full-access`（:30-73）；策略 `mode` + `workspaceRoot`（:42-73）。 |
| 2 | 默认实现 | `LocalSandboxProvider`（`repo/packages/sandbox/sandbox-local/src/index.ts:252`），Linux 优先 bwrap、次 landlock；macOS seatbelt；Windows windows-acl（:142-166）；Windows 侧另有每会话写 ACL 授权与回收（`windowsAclRunnerArgv:358`、`revokeAclGrants`，:465-488 附近；文件头注释 :2-8）。 |
| 3 | 是否是容器/进程隔离 | **不是**。README 明确 “Confinement is same-world only: it shares the host kernel and filesystem, while containers, microVMs, and remote executors replace whole capabilities instead of registering here.”（`repo/packages/sandbox/README.md`）。没有 Docker/OpenSandbox 原生 provider（packages 中无 docker/sandbox provider 实现）。 |
| 4 | 策略如何解析 | `SandboxPolicyService.resolve`（`repo/packages/sandbox/sandbox-policy/src/index.ts:110-181`）：`mode` 取 request 覆盖 → 会话 `sandbox/mode` 投影覆盖 → 配置默认；`workspaceRoot` 取 `session.header.cwd` 否则配置（:164-168）；配置默认 `read-only`（:113），base bundle 配 `DSH_PERMISSION_MODE ?? 'workspace-write'`、`workspaceRoot: process.cwd()`（`repo/packages/bundle/base/cordis.patch.yml:243-247`）。 |
| 5 | bash 执行如何接入 | `SandboxBashExecutor` 静态注入 `subprocess/sandbox/sandboxPolicy`（`repo/packages/shell/bash-sandbox/src/index.ts`），`resolve` 算策略、`execute` 调 `ctx.sandbox.confine`（`danger-full-access` 时跳过围栏），最终由 `ctx.subprocess` spawn。 |
| 6 | 文件系统怎么办 | `SandboxedFileSystem extends LocalFileSystem`：读不设围栏，写逐次按策略围栏；源码注释明确“containment, not a security boundary; kernel-grade isolation of untrusted CODE stays ctx.shell's job”（`repo/packages/fs/fs-sandbox/src/index.ts`）。此外存在 `fs-observation-policy`（base patch 行）。 |
| 7 | 哪些能力可以替换（seam） | `ctx.fs`（fs-local/fs-sandbox/fs-ssh）、`ctx.shell`（local/sandbox）、`ctx.subprocess`（local/ssh）、`ctx.terminal`、`ctx.lsp`、`ctx.ptcRuntime`。SSH 家族是远程执行先例：`SshConnection`（`repo/packages/ssh/ssh/src/index.ts:59`），helper 在远端加载 `SandboxPolicyService + SandboxedFileSystem + LocalSubprocessRuntime + LocalSandboxProvider`（`repo/packages/ssh/ssh/src/helper.ts:31-38,149-153`）；但 **shipped bundle 中没有 ssh 行**（`packages/bundle` 检索无 ssh 配置），成熟度/部署路径需验证。 |
| 8 | 是否有每 Agent 独立 Sandbox provider | 源码中只有按上下文注册的 provider 服务与按请求/会话解析的策略；**未找到按 Agent 切换 provider 实现**的机制；同一进程内所有 Agent 共用 `ctx.sandbox`（标 **待验证/需要二次开发**）。 |
| 9 | 宿主旁路能力有哪些 | 绕过 `ctx.fs/ctx.subprocess` 直接用宿主能力的能力：`skill-filesystem` 的 node:fs、`document/office-to-pdf`（node:fs + libreoffice-kit，`repo/packages/document/office-to-pdf/src/index.ts:1-10`）、`skill-office`（`readFileSync`，`repo/packages/skill/skill-office/src/index.ts:3-4,75-93`）、computer-use、browser-use、持久化/storage/settings/spill/attachment/directory-picker/open-in-app 等宿主基础设施、native addons。这些能力不会自动被外部沙箱约束。 |
| 10 | Workspace 是什么 | Web 侧的项目分组实体（Host/UI 概念，非模型可见），持久化于 storageDomain（`repo/packages/workspace/workspace/src/types.ts:69-107`、`index.ts:170-220`），成员由 session header 的 cwd 归一化匹配（`index.ts:510-583,807-830`）。工作目录服务 `ctx.workingDirectory` 把 cwd 记入会话日志（`working-directory/change`，`repo/packages/session/working-directory/src/index.ts:36-40,62-206`），缺省回退 `config.defaultDirectory ?? process.cwd()`（:77-79）。沙箱写根来自 `session.header.cwd`（不可在会话中修改沙箱根）。 |

### 9.3 “Agent Worker Pool + 独立 Sandbox” 可行性

- **能做的部分**：Harness 的执行能力是 seam（`fs`/`subprocess`/`shell`/`terminal`/`lsp`/`ptcRuntime`），理论上可替换为“远程/外部沙箱”实现（SSH 家族给出了同类替换先例，说明 `fs`+`subprocess`+`sandbox` 一起替换可行）。Worker Pool 可在 Runtime 层启动多个 Harness 进程/容器，把不同 session 调度到不同 worker。
- **做不到/成本高的部分**：
  1. 原生没有外部沙箱 provider（没有 Docker/OpenSandbox 实现），需要自行实现整套 `fs`/`subprocess`/`sandbox` 替换并保证 `bash-sandbox`/`fs-sandbox`/`terminal`/`lsp` 全部走新 seam。
  2. 同进程内按 Agent 切换沙箱 provider 未找到机制（标 **待验证**）；更现实的是“每 session 一个 Worker 进程/容器”，这会带来进程资源开销。
  3. 宿主旁路能力（skill-filesystem node:fs、office-to-pdf、browser-use、computer-use、宿主基础设施）不会自动进入外部沙箱，必须关闭或在沙箱内重写，否则“独立 Sandbox”不成立。
  4. 会话文件单写租约要求同一会话只能被一个进程持有（`lease.ts:58-130`），调度上必须做会话粘性（同一 session 不能漂移到两个 worker 并行）。
- **结论**：**需要二次开发（较大改造）**，属于“可行但非原生”的 D 模式。

---

## 10. 多租户场景可行性（A–E）

| 场景 | 含义 | 原生支持度 | 关键依据与限制 |
|---|---|---|---|
| A 不同 AI 助手 | 多个助手（persona/工具/模型不同） | **配置可实现**（Web preset 路径）/ **需二次开发**（SDK 路径） | Web：`composeAgent(presetId)` + `presets.mount(agentCtx, resolvedId)`（`session-controller/src/agent.ts:387-398`）与 preset 声明（`agent-preset`/`agent-preset-registry`）；SDK server 不组合 preset（`sdk/server/src/server.ts:399-402`），且 initialize 模型是进程级（`types.ts:14-27`）。同进程多 Agent 本身原生支持（`AgentRegistry` Map）。 |
| B 不同企业 | 企业级配置：不同模型/凭据/MCP/Skill/持久化根 | **原生支持进程级隔离（每企业一进程）**；同进程 **需要二次开发且不安全** | 模型路由与凭据经 env/进程配置（本项目 `runtime/runtime.patch.yml`、`runtime/engine/adapter.mjs:461-482`）；持久化根是插件配置（base patch `session-persistence-jsonl.root`）；Skill 根、MCP env 是进程级；没有原生 per-tenant 配置层。 |
| C 不同用户 | 同部署多终端用户 | **进程级隔离可行（当前项目形态）**；同进程内 **不算安全隔离** | 同进程共享 env/credentials（MCP headers/env、模型 key）、共享 sandbox provider（same-world）、共享 Skill 默认根、MCP 宿主实例；`agent.ctx` scope 只隔离注册层，不隔离宿主旁路能力与进程环境。 |
| D 同一用户多个会话 | 一个用户多会话并行/切换 | **原生支持** | SDK server `sessions Map`、`sessionCreations Map`（`server.ts:90-91`），会话恢复/按 sessionId 路由；会话文件单写租约防跨进程重复写（`lease.ts`）；本项目已有会话列表/历史/恢复/删除（`runtime/engine/session-store.mjs`、`runtime/server.mjs`）。 |
| E 并发执行多个任务 | 多会话/多 Agent 并发 | **原生支持（不同会话并行；同会话串行）** | JSON-RPC 请求可并发分派（`sdk/server/README.md:52`）；同 session 由 inbox/driver 串行（`ReactLoopAgent` 队列、`turn`）；子 Agent 有深度上限 `maxDepth` 默认 1（`repo/packages/subagent/subagent/src/index.ts:190-196`）与并发池；本项目 `RUNTIME_MAX_PROCESSES` 默认 4（`runtime/server.mjs:73`）限制并行用户进程数。 |

---

## 11. 六种 Runtime 架构模式对比（A–F）

> 方案定义沿用任务书。所有评估均基于上述源码事实，不预设结论。

### 11.1 对比总表

| 维度 | A 每会话独立 Harness 进程 + 沙箱 | B 每用户进程多会话（当前项目） | C 单进程多 Agent | D Agent Worker Pool + 独立 Sandbox | E 无状态 Runtime + 外部状态存储 | F 按安全等级混合 |
|---|---|---|---|---|---|---|
| 源码支持 | **原生支持**（进程=隔离单位，SDK/CLI 均可；本项目每用户进程是按用户归并的变体） | **原生支持**（SDK server 多 session Map；`session/prompt` 按 id 创建） | **同进程多 Agent 原生支持**；但“按会话 preset/模型/MCP/技能差异化”需配置或二次开发 | **需要二次开发**：无外部沙箱 provider、无每 Agent provider 切换、有宿主旁路能力 | **完全不支持（原生）**：会话日志/持久化是插件树内服务，`sessionPersistence` 是本地 JSONL 文件+租约（`lease.ts`）；无远程状态存储接口 | 组合 A/B/C + 必要时 D 的沙箱层 |
| 需要改动 | 编排层（进程生命周期、会话路由） | 已有；补每用户 MCP/Skill 凭据与配置注入 | SDK server 增加 preset/按会话配置/取消/模型切换 RPC（Web 路径可参考）；处理进程级共享配置 | 实现 Docker/OpenSandbox 类 provider 替换 `fs/subprocess/sandbox` 等 seam；Worker 池调度；会话粘性；审计旁路 | 替换持久化、事件分发、恢复/租约模型（大改，且原子性/并发模型需重建） | 按需组合上述改动 |
| 多用户隔离 | 强（进程边界；若再加外部沙箱则更强） | 强（进程边界；当前容器默认 `danger-full-access`，容器内同世界） | 弱（共享进程单例/env/凭据/sandbox/MCP/Skill 根；只能视为可信租户） | 取决于沙箱落地与旁路关闭；会话/进程边界仍需要 | 取决于外部存储与鉴权设计 | 强（不可信走 A+D，可信租户内走 B/C） |
| MCP 隔离 | 天然按进程 env 配置 | 每用户 env/patch 可配（当前 MCP_* 是网关服务级 env，需按用户注入） | preset/agentCtx 挂载可区分（Web 配置可；SDK 需开发）；凭据不能按用户区分 | 同 C，另有远程 MCP 网络出口问题 | 同 C，且状态外置 | 按租户/安全级 |
| Skill 隔离 | 天然按进程 `$DSH_HOME/skills` 等 | 每用户 `DSH_HOME` 已隔离（`adapter.mjs:118`）；额外共享目录由 `DSH_SKILL_DIRS` 注入 | preset scope 可区分（Web 配置可；SDK 需开发） | 同 C + 注意 skill-filesystem 直接 node:fs 旁路 | 同 C | 按租户/安全级 |
| 并发能力 | 每会话一进程，进程数随会话增长；受 `RUNTIME_MAX_PROCESSES`/内存限制 | 同用户多会话可并行（同一进程）；进程数随用户增长 | 进程内并发最高效（会话级并行、子 Agent 并发池） | 池化并发，可横向扩展 worker；需调度器 | 理论可水平扩展（但需长连接/事件推送设计） | 分层并发 |
| 资源开销 | 高（每会话一 Node 进程+插件树） | 中（每用户一进程；空闲回收 `RUNTIME_IDLE_MS`） | 低（一个进程） | 中-高（worker 池+沙箱容器/远端） | 中（网关无状态，存储/沙箱另算） | 可控 |
| 实现复杂度 | 低 | 低（当前已有） | 中（协议/配置扩展）；安全上不适合不可信租户 | 高 | 很高 | 中-高 |
| 可扩展性 | 进程级横向扩展容易（需路由/会话粘性） | 用户级横向扩展（需会话路由粘性到用户进程） | 单进程受限；需多进程复制 + 粘性 | 池化+外部沙箱最适合大规模；依赖调度器 | 理论上最好 | 灵活 |
| 主要风险 | 进程/内存开销；容器内默认权限过宽；模型/配置进程锁 | 同进程内多窗口共享凭据配置需注意（同用户可接受）；容器内同世界 | 隔离不足导致跨租户数据/凭据泄漏；宿主旁路；SDK 无取消/列表/模型切换 | 旁路能力绕沙箱；会话单写租约与漂移；改造面大；待验证项多 | 与 Harness 日志/租约/修复/投影语义冲突，改造成本极高 | 运维复杂（多路径） |

### 11.2 逐案源码证据说明

**A（每会话独立 Harness 进程 + 沙箱）**
- 支持：每个 Harness 进程拥有独立插件树/单例服务；SDK 客户端每次 `initialize` 设定 provider/model/cwd（`types.ts:14-27`）；本项目已实现“每用户进程”（`adapter.mjs:419-442`）。
- 改动：把“每用户”粒度改为“每会话”或混合（用户进程内保留会话级隔离），并做进程回收/会话粘性；沙箱若要“每会话独立容器”仍无原生 provider，需要在进程外自己起容器（Docker 模式已有每用户容器先例 `runtime/engine/docker-bin.mjs`）。
- 隔离：强（进程边界隔离 env、凭据、Skill 根、MCP 实例、持久化根；`DSH_HOME`/`DSH_SESSION_ROOT` 每进程独立，`adapter.mjs:118,461-463`）。但 Harness 原生 sandbox 仍是 same-world，进程本身不是沙箱；需要容器/外部沙箱防护不可信代码。
- 风险：资源开销与进程管理复杂度最高；本项目 `RUNTIME_MAX_PROCESSES` 默认 4（`runtime/server.mjs:73`）会限制高并发。

**B（每用户进程多会话，当前项目形态）**
- 支持：SDK server `sessions Map`（`server.ts:90`）+ `getOrCreateSession`（:379-396）+ 每会话 agent 创建（:398-420） → 一个用户进程天然可跑多会话。
- 现状证据：`runtime/engine/adapter.mjs` 每个用户一个 `spawn` 子进程（:118-120、:419-442），子进程环境含 `DSH_HOME`、`DSH_SESSION_ROOT`、`DSH_CWD`（:461-463）、`LLM_*`（:469-474）、`DSH_PERMISSION_MODE`（:481-482）；`runtime/runtime.patch.yml` 配置 relay、approval=never、per-user session root、skill customDirs、MCP env 行。
- 隔离：用户之间强隔离（进程+目录+凭据 env）；同一用户内多会话共享用户凭据/技能——通常可接受。
- 缺口：网关层 MCP 凭据是服务端 env 读取（`runtime/runtime.patch.yml` 的 `MCP_*` 行在子进程读取 `process.env`；`adapter.mjs` 传递的是网关的 process.env），需要把 MCP 配置改成按用户写入子进程 env 或生成 per-user patch；`DSH_SKILL_DIRS` 默认共享 `SHARED_SKILLS`（`runtime/server.mjs:167-169`），需按用户覆盖或改用 per-user `$DSH_HOME/skills`；容器模式默认 `enginePermissionMode: 'danger-full-access'`（`runtime/server.mjs:85`）。
- 风险：同用户多会话并行的取消/停止粒度是整进程（`adapter.mjs` 注释：SDK 无 cancel RPC，`cancelTurn` 回收进程，:13、:287）；空闲回收 `RUNTIME_IDLE_MS` 900000（`server.mjs:74`）。

**C（单进程多 Agent）**
- 支持：`AgentRegistry` + scope 分层 + preset + subagent 都是原生能力；Web 路径证明了按会话 preset 组合与模型选择（`session-controller/src/agent.ts:329,387-398,563-578`；`model-selection.ts:81-132`）。
- 改动：SDK server 不支持 preset（`server.ts:399-402`），initialize 的 provider/model 是进程级（`types.ts:14-27`）；要让不同会话用不同模型/技能/MCP，需要在 `setup`/preset 里完成，或扩展 RPC（模型选择、取消、preset）。MCP 按 Agent 挂载有 ACP/browser-use 先例可参考（`acp/src/mcp.ts:26-32`、`browser-use-runtime/src/mcp.ts:121-148`）。
- 隔离风险：进程级 env/credentials、持久化根、默认 Skill 根、宿主 MCP 实例、same-world sandbox 均共享；scope 隔离的是注册层，不是 OS/凭据边界；`skill-filesystem` 与 office 工具走 node:fs 旁路。**只适合可信租户/同一用户多助手**。
- 并发：进程内最高效（不同会话并行、同会话串行 inbox）。

**D（Agent Worker Pool + 独立 Sandbox）**
- 支持面：seam 替换（`fs/subprocess/sandbox` 等）与 SSH 远程执行先例（`ssh/ssh/src/helper.ts:31-38,149-153`；`fs-ssh`、`subprocess-ssh`、`sandbox-ssh` 包存在）。Worker 池可在 Runtime 层实现。
- 需二次开发：无 Docker/OpenSandbox provider（源码检索确认）；沙箱只是在同一内核包装 argv（`sandbox/README.md`）；没有每 Agent provider 切换机制（待验证/需开发）；旁路能力需关闭或沙箱化（skill-filesystem node:fs、office-to-pdf、browser-use、computer-use、宿主基础设施）；会话文件租约（`lease.ts:58-130`）要求会话粘性调度；容器内需要 Linux bwrap/landlock 等运行时依赖，运行环境兼容性需验证（待验证）。
- 结论：D 是“最靠近真正不可信代码多租户”的方向，但在 Harness 源码层面**不是开箱能力**，属于较大二次开发；单独用它替换现有 B 性价比不高，更适合作为 B/F 的“不可信代码执行层”。

**E（无状态 Runtime + 外部状态存储）**
- 源码事实：`SessionPersistence` 抽象存在（`session-persistence/src/index.ts:137-203`），但默认实现是本地 JSONL + 文件锁租约（`lease.ts`、`storage.ts`），且事件流、恢复、projection、attachment/spill 等都依赖本地文件/进程内服务；没有远程状态存储后端。Agent 状态（inbox、运行状态、driver）本身在进程内 `ReactLoopAgent`。要实现 E，需重写持久化/租约/恢复/投影与事件分发，工作量极大，且会牵动 `session/event` “模型可见即已记录”的语义（`repo/docs/architecture.zh.md` “会话日志”）。
- 结论：**完全不支持（原生）**，需要大规模二次开发；不建议作为近期方案。

**F（混合）**
- 基于证据的组合：不可信租户/需代码沙箱 → 进程/容器边界（A 或 B 的容器版）+ 外部沙箱（D 层）；可信租户内部多助手/多会话 → 单进程多 Agent（C，Web 的 preset 路径已给出可复用实现，但 SDK server 需补齐）；同用户多会话 → 继续 B（原生多 session）。
- 结论：F 并非先验最优，而是源码约束（进程单例、env/凭据进程级、sandbox same-world、SDK 协议缺 cancel/preset）下，**能把“强隔离”和“资源利用率”分别放在合适层级**的组合；若业务全部是可信单租户，C/B 更简单；若全部是不可信用户+代码执行，A/B+外部沙箱更必要。详见第 14 节推荐。

---

## 12. 本项目当前能力与缺口

### 12.1 当前能力（已实现）

| 能力 | 实现位置 |
|---|---|
| Web UI（聊天/会话列表/历史/新建/删除/取消/模型切换/SSE 流式） | `runtime/web/`、`runtime/server.mjs` |
| HTTP 网关 + 鉴权（`RUNTIME_TOKEN`）+ CORS | `runtime/server.mjs:25,66-97`；路由列表见 `runtime/server.mjs:10-23` |
| 每用户一个 Harness 子进程（`dsh --profile sdk` JSON-RPC） | `runtime/engine/adapter.mjs:118-120,419-442` |
| 每用户独立 `DSH_HOME` / 会话根 / 工作目录 / 模型路由 env | `runtime/engine/adapter.mjs:461-482`；`runtime/runtime.patch.yml` |
| 每用户独立 relay 凭据（不同用户不同 model/API key） | `adapter.mjs:466-474`；`spawnEntry` 在配置变化时回收重建（:387-416） |
| 空闲回收/进程上限 | `runtime/server.mjs:73-74` |
| 会话列表/历史/恢复/删除 | `runtime/engine/session-store.mjs`；`runtime/server.mjs` 对应 handler |
| 中断（整用户进程回收） | `runtime/engine/adapter.mjs:13,287` |
| 共享 Skills 目录（项目 patch 映射 env） | `runtime/runtime.patch.yml`（`DSH_SKILL_DIRS` → `customSkillDirs`）；`runtime/server.mjs:167-169` |
| MCP stdio / streamable-http 接入（服务级 env 配置） | `runtime/runtime.patch.yml` 插入 `mcp-stdio`/`mcp-http` 两行 `@deepseek-ai/dsh-mcp-client` |
| Docker 引擎模式：每用户容器 `dsrt-engine-<userKey>` | `runtime/engine/docker-bin.mjs`；`runtime/server.mjs:81-87`；`docs/04-测试报告.md` 第 8 节 |
| 内置 Web 静态资源防越权（`/server.mjs` 404 等） | 已实测（见 `docs/04-测试报告.md` 用例与第 2 节） |

### 12.2 缺口（与“通用多租户 Agent Runtime”的差距）

| 缺口 | 现状源码证据 | 影响 | 对应 Harness 能力/限制 |
|---|---|---|---|
| 每用户 MCP 凭据/配置 | 网关服务级 env（`MCP_*`）被所有用户子进程继承；`runtime.patch.yml` 只有 1 个 stdio + 1 个 http 行 | 无法 A 用 PLM、B 用 GitHub 且各用各的 token | Harness MCP 支持按上下文挂载/静态 headers，但需要每用户配置注入（本项目可配置化） |
| 每用户 Skill 目录 | `runtime/runtime.patch.yml` 读 `DSH_SKILL_DIRS`；`runtime/server.mjs:167-169` 默认共享 `SHARED_SKILLS`；未按用户覆盖 | 共享目录对全部用户可见 | 每用户 `DSH_HOME` 已隔离其 `$DSH_HOME/skills`；额外目录需按用户 env 注入 |
| 单会话取消/停止 | SDK 协议无 cancel/close（`sdk/server/README.md:130`、`types.ts:145-153`）；`adapter.mjs:287` 只能整进程回收 | 同用户多会话并行时不能单独取消某会话 | 需要二次开发（协议扩展）或保持每会话一进程 |
| 同进程多模型/多 preset | SDK `initialize` 进程级 provider/model；server 不组合 preset（`server.ts:399-402`） | 一个用户进程内所有会话同一模型/能力集 | 需二次开发或每用户多进程（按模型/配置） |
| 容器内沙箱强度 | `RUNTIME_ENGINE_PERMISSION_MODE` 默认 `danger-full-access`（`server.mjs:85`） | 容器内登录用户代码可写整个容器文件系统 | 可配置为 `workspace-write`，但依赖容器内 bwrap/windows-acl 可用性（待验证） |
| 无外部沙箱 provider | Harness 无 Docker/OpenSandbox sandbox provider；sandbox 只 same-world | 不可信代码仍跑在同一内核（即使容器隔离，容器内 still same-world） | 需二次开发替换 `fs/subprocess/sandbox` seam |
| 无 Worker 池/会话调度 | 本项目每用户进程 + LRU（`RUNTIME_MAX_PROCESSES` 4） | 高并发/成本控制受限 | 可在 Runtime 层自行实现 |
| 无每小时/全局配额与授权模型 | 无相关服务；Skill 无授权模型 | 企业租户管理缺失 | 完全需自建 |
| 每用户持久化根隔离 | 已通过 `DSH_SESSION_ROOT`（项目 patch）实现，非 Harness 原生 env（Harness 原生是 `session-persistence-jsonl.root` 配置 + `DSH_HOME`） | 可用但需知晓是项目约定 | 配置可实现 |

---

## 13. 最小改造建议（按投入产出排序，不含实施）

> 以下为“基于现有项目的下一步”建议，均未实施。

1. **每用户 MCP 注入（配置/胶水层，不改 Harness）**：既然每用户已是独立子进程，可在 `adapter.mjs` spawn 时按用户写入 `MCP_*` 子进程 env，或生成 per-user patch（已支持 `RUNTIME_PATCHES`，`runtime/server.mjs:97`）。多 MCP server 需扩展为按用户渲染多行 `mcp-client` 配置。Harness 侧无需改动（依据：`mcp-client` 插件每实例一 server，配置在插件行；env 在子进程启动时读取，`runtime.patch.yml` 使用 `!!js process.env.*`）。
2. **每用户 Skill 目录（配置/胶水层）**：把用户专属 Skill 放到该用户 `DSH_HOME/skills`（原生根，`adapter.mjs:118` 已每用户 `DSH_HOME`）；额外目录在 `adapter.mjs` 按用户覆盖 `DSH_SKILL_DIRS`，不要把 `SHARED_SKILLS` 当默认全局。无需改 Harness（依据：`skill-filesystem/src/index.ts:244-263` 根解析）。
3. **容器默认权限收紧（配置）**：把 `RUNTIME_ENGINE_PERMISSION_MODE` 从 `danger-full-access` 改为 `workspace-write`，并验证容器内 sandbox runner 可用性（待验证：Linux 容器里 bwrap 需要的权限/能力；Windows 容器 ACL）。依据 `runtime/server.mjs:85`、`repo/packages/bundle/base/cordis.patch.yml:243-247`。
4. **单会话取消（二选一）**：
   - 轻方案：保持进程级取消，但在每用户进程内只跑单会话（牺牲同用户并行）；或
   - 正规方案：在 SDK 协议增加 `session/cancel`（或 `session/close`），服务端调用 Agent 取消机制（`agent.ts` 的 cancel/队列）——属于 Harness 二次开发，需改 protocol/server/client 与测试。
   依据：`repo/packages/sdk/protocol/src/types.ts:145-153`、`repo/packages/sdk/server/README.md:130`、`runtime/engine/adapter.mjs:13,287`。
5. **同用户多会话并发（配置，已验证 SDK 支持）**：网关层会话路由到同一用户进程，按 `sessionId` 区分；实现会话粘性并注意取消粒度。依据 `sdk/server/src/server.ts:90,379-420`。
6. **每会话模型/助手（二选一）**：
   - 继续每用户进程：按用户/模型配置重建进程（现已按 relay 配置变化回收，`adapter.mjs:387-416`）；
   - 若要一个用户进程内多助手/多模型：在 SDK server `createSession` 中接入 preset（参考 Web `session-controller/src/agent.ts:387-398`）并扩展模型选择 RPC（参考 `model-selection.ts:81-132`），属二次开发。
7. **外部沙箱（仅在需要执行不可信代码时）**：按 D 模式落地：实现外部 `fs`/`subprocess`/`sandbox`（及 `shell`/`terminal`/`lsp`）seam + 关闭/重写宿主旁路能力（`skill-filesystem` node:fs、office-to-pdf、browser-use、computer-use、宿主基础设施）+ Worker 池与会话粘性（受 `lease.ts:58-130` 约束）。工作量大，建议先评估是否已有 `docs/05-OpenSandbox接入方案.md` 中的外部执行层可复用。
8. **会话/消息 API 与 Web UI**：本阶段已完成（会话列表、历史、删除、取消、模型切换、SSE、UI 重做），无需再动 Harness。

---

## 14. 推荐架构与源码依据

### 14.1 推荐形态

**推荐“按租户/安全等级分层”的 F 混合形态，但明确每一层的源码边界：**

```text
┌──────────────────────────────────────────────────────────────┐
│ Runtime 网关服务（HTTP/SSE/鉴权/会话路由/配额/审计）          │
│  - 会话粘性：sessionId -> 所属 Worker/进程                     │
│  - 租户配置：模型、MCP、Skill 目录、沙箱策略                   │
└───────────────┬──────────────────────────────┬────────────────┘
                │ 不可信用户/需代码隔离           │ 可信租户/同用户多助手
                ▼                              ▼
      Harness 进程/容器（每租户或每会话）      Harness 进程（每租户）
      - 独立 DSH_HOME / 会话根 / env 凭据      - 多 Session（原生）
      - 需要不可信代码时：外部沙箱执行层        - 可选 preset 多助手（需扩 SDK 或走 Web 路径）
        （替换 fs/subprocess/sandbox seams）
```

- **默认不改变当前“每用户一进程 + 多会话”的基线（B）**：它已经利用 Harness 原生多 Session 能力，并且进程边界天然隔离了 Harness 无法同进程隔离的进程级配置（env、凭据、模型路由、持久化根、Skill 根、MCP 实例）。
- **把同进程多 Agent（C）限定在可信租户内部**：
  - 原生支持的部分：`AgentRegistry`（Map per session）、scope 工具/提示词/监听器、subagent 深度控制、多 session。
  - 需补齐的部分（若要在 SDK 路径启用）：preset 组合（参考 `session-controller/src/agent.ts:387-398` 与 `agent-preset-registry`）、按 Agent MCP 挂载（参考 `acp/src/mcp.ts:26-32`）、按会话模型选择（`model-selection.ts:81-132`）。
  - 不能用它做不可信用户边界：同进程共享 `ctx.sandbox`（same-world）、进程 env、默认 Skill 根、宿主 MCP 实例。
- **需要执行不可信代码时，叠加“外部沙箱执行层”**：
  - 因为原生 `SandboxProvider` 只是同内核 argv 包装（`sandbox/README.md`、`sandbox/src/index.ts:159-178`），真正的隔离需要替换 `ctx.fs`/`ctx.subprocess`/`ctx.sandbox`/`ctx.shell`/`ctx.terminal`/`ctx.lsp`（seam 可替换，SSH 家族证明可整套替换，`ssh/ssh/src/helper.ts:31-38,149-153`）。
  - 同时关闭或迁移宿主旁路能力（node:fs、libreoffice、browser-use 等），否则沙箱不闭合。
  - Worker 池与调度由 Runtime 层实现；会话单写租约（`lease.ts:58-130`）要求同一 session 的请求固定路由到持有它的 Worker。

### 14.2 为什么不是其他结论（源码依据）

- **不推荐纯 C**：进程单例与进程级配置使同进程无法隔离不可信租户的凭据、MCP、Skill 根与沙箱；`tools.restrict`/scope 只作用于注册层，`skill-filesystem` 等仍直接访问宿主文件系统。
- **不推荐纯 A**：每会话一进程资源开销最高；而且没有每个会话独立的外部沙箱 provider 时，“+沙箱”并不比 B 的进程隔离多出内核级隔离（原生 sandbox 仍 same-world）。
- **不推荐纯 D 作为唯一方案**：改造面大（替换执行 seam、关闭旁路、Worker 池、会话粘性、外部 provider），且当前 SDK 缺少取消/列表等协议能力；但 D 的“外部沙箱层”是按需增强不可信代码隔离的正确方向。
- **不推荐 E**：Harness 的持久化/恢复/租约是本地文件与进程内服务强耦合，无远程状态存储接口，改造成本极高且会破坏 crash repair/单写语义。
- **F 的合理性**来自上述源码约束本身，而不是预设：强隔离放在“进程/容器 + 外部沙箱”层，资源复用放在“进程内多会话/多 Agent”层，二者边界与 Harness 的原生能力边界一致。

### 14.3 支撑推荐的关键源码索引

| 结论 | 源码证据 |
|---|---|
| 进程内多 Session | `repo/packages/sdk/server/src/server.ts:90-91,196-238,379-420`；`repo/packages/core/agent/src/index.ts:245-246` |
| Session/Agent 1:1 与重复拒绝 | `repo/packages/core/agent/src/index.ts:461-469`；`repo/packages/core/session/src/index.ts:1049-1185` |
| 进程级模型路由 | `repo/packages/sdk/protocol/src/types.ts:14-27`；`repo/packages/sdk/server/src/server.ts:155-189,405-409` |
| 无取消/关闭/列表 RPC | `repo/packages/sdk/protocol/src/types.ts:145-153`；`repo/packages/sdk/server/README.md:130` |
| SDK 不组合 preset | `repo/packages/sdk/server/src/server.ts:399-402` |
| 按 Agent 作用域工具/提示词/监听器 | `repo/packages/core/tools/src/index.ts:1105-1227`；`repo/packages/core/system-prompt/src/index.ts:439-676`；`repo/packages/core/scope/src/index.ts:137-185` |
| Web preset 多助手先例 | `repo/packages/api/session-controller/src/agent.ts:329,387-398,563-578`；`repo/packages/preset/agent-preset-registry/src/index.ts:52-114,250-267` |
| Skill 目录注入与根目录 | `repo/packages/skill/tool-skill/src/index.ts:215-323`；`repo/packages/skill/skill-filesystem/src/index.ts:244-263`；`repo/packages/skill/skill/src/index.ts:356-621` |
| MCP 每实例一 server 与工具注册 | `repo/packages/mcp/mcp-client/src/index.ts:1-10,43-47,119-202`；`repo/packages/mcp/mcp-client/src/tools.ts:81-87,113-162` |
| 按 Agent MCP 挂载先例 | `repo/packages/acp/acp/src/mcp.ts:26-32`；`repo/packages/acp/acp/src/session.ts:138,162`；`repo/packages/experimental/browser-use-runtime/src/mcp.ts:121-148` |
| 沙箱为 same-world argv 包装 | `repo/packages/sandbox/sandbox/src/index.ts:30-73,159-178`；`repo/packages/sandbox/README.md` |
| 策略与 workspaceRoot | `repo/packages/sandbox/sandbox-policy/src/index.ts:110-181`；`repo/packages/bundle/base/cordis.patch.yml:243-247` |
| fs/shell/subprocess 可替换 seam | `repo/packages/fs/fs/src/index.ts:87`（`fs-sandbox`、`fs-ssh`）；`repo/packages/shell/bash-sandbox/src/index.ts`；`repo/packages/subprocess/subprocess/src/index.ts:117` |
| 持久化单写租约与格式 | `repo/packages/session/session-persistence-jsonl/src/lease.ts:58-130`；`repo/packages/session/session-persistence-jsonl/src/storage.ts:348-439`；`repo/packages/core/session/src/types.ts:90` |
| 本项目每用户进程与 env | `runtime/engine/adapter.mjs:118-120,419-482,514-516`；`runtime/server.mjs:66-97,167-169`；`runtime/runtime.patch.yml` |

---

## 附录 A：待验证事项（本次只读调研未取得充分证据）

1. **每 Agent 独立 SandboxProvider 切换**：未找到源码机制；如需按会话/按 Agent 选择不同 provider（而非策略），需进一步确认 Cordis `isolate` realm 与 preset 服务的运行时行为。
2. **Linux 容器内 bwrap/landlock 运行条件**：Docker 引擎模式下把权限改为 `workspace-write` 是否可直接工作（容器 capability/seccomp 限制）需运行期验证。
3. **Windows ACL 沙箱在容器/服务账户下的行为**：`windows-acl` runner 的授权回收语义（`sandbox-local/src/index.ts:144-149,358-488`）在非交互服务环境下需验证。
4. **SSH 远程执行家族的成熟度与配置方式**：包存在且给出替换先例（`ssh/ssh/src/helper.ts`），但未在 shipped bundle 中看到配置行，实际使用路径待确认。
5. **MCP HMR 热替换时序**：`mcp-client` 注释提到 dispose 旧实例+新实例热替换（`mcp-client/src/index.ts:9-10`），工具可见性的瞬时窗口需运行期确认。
6. **preset 切换时旧连接/MCP/工具清理时序**：`AgentPresetRegistry` 有 generation/retire（`agent-preset-registry/src/index.ts:60,148-152`），具体与 MCP 连接释放的配合未逐行验证。
7. **Skill provider 按 Agent 注册的隔离边界**：`SkillRegistry.registerProvider`（`skill/src/index.ts:390-428`）在 agentCtx 上注册时，provider 是否只对该 scope 可见（scoped layers 支持），需用实际插件验证；文档层面需确认 `list`/`snapshot` 的 scope 参数对 provider 调用的影响（`snapshot` 传入 `{cwd, signal, scope: agent}`，`tool-skill/src/index.ts:224`）。
8. **每用户 MCP 多 server 配置**：当前 `runtime.patch.yml` 仅 2 个固定行（stdio/http），多 server/每用户不同 server 需要调整 patch 生成方式（源码层面 Harness 支持任意多 `mcp-client` 插件行，每行独立 `serverName`，`mcp-client/src/index.ts:160-175`）。
9. **`skill` 工具正文返回细节与历史占用**：正文以工具结果进入会话历史的准确格式与大小限制未逐行核对（`tool-skill/src/index.ts:84-158`）。
10. **源码中 `worker_threads` 的完整使用清单**：仅确认不存在 Agent Worker 实体；局部使用点未逐一列全。

---

## 附录 B：关键文件清单

- `repo/docs/architecture.zh.md`、`repo/docs/agent-lifecycle.zh.md`、`repo/docs/glossary.zh.md`
- `repo/packages/core/agent/src/index.ts`、`repo/packages/core/agent/src/model-selection.ts`
- `repo/packages/core/agent-loop/src/index.ts`、`repo/packages/core/agent-loop/src/agent.ts`
- `repo/packages/core/scope/src/index.ts`、`repo/packages/core/scope/src/store.ts`
- `repo/packages/core/session/src/index.ts`、`repo/packages/core/session/src/types.ts`、`repo/packages/core/session/src/repair.ts`
- `repo/packages/core/tools/src/index.ts`、`repo/packages/core/system-prompt/src/index.ts`
- `repo/packages/sdk/protocol/src/types.ts`、`repo/packages/sdk/protocol/src/transport.ts`
- `repo/packages/sdk/server/src/server.ts`、`repo/packages/sdk/server/README.md`
- `repo/packages/sdk/client/src/client.ts`、`repo/packages/sdk/client/src/launch.ts`
- `repo/packages/bundle/base/cordis.patch.yml`、`repo/packages/bundle/sdk-app/cordis.patch.yml`、`repo/packages/bundle/sdk-minimal/cordis.patch.yml`、`repo/packages/bundle/web-app/cordis.patch.yml`、`repo/packages/bundle/web-app/presets/standard.patch.yml`
- `repo/packages/skill/skill/src/index.ts`、`repo/packages/skill/skill-filesystem/src/index.ts`、`repo/packages/skill/tool-skill/src/index.ts`
- `repo/packages/mcp/mcp-client/src/index.ts`、`tools.ts`、`connection.ts`、`repo/packages/mcp/mcp-resources/src/index.ts`
- `repo/packages/acp/acp/src/mcp.ts`、`repo/packages/acp/acp/src/session.ts`、`repo/packages/experimental/browser-use-runtime/src/mcp.ts`
- `repo/packages/sandbox/sandbox/src/index.ts`、`repo/packages/sandbox/sandbox-local/src/index.ts`、`repo/packages/sandbox/sandbox-policy/src/index.ts`、`repo/packages/sandbox/README.md`
- `repo/packages/fs/fs-sandbox/src/index.ts`、`repo/packages/shell/bash-sandbox/src/index.ts`、`repo/packages/ssh/ssh/src/helper.ts`
- `repo/packages/session/session-persistence-jsonl/src/lease.ts`、`storage.ts`、`format.ts`、`generation.ts`
- `repo/packages/subagent/subagent/src/manager.ts`、`child-agent.ts`、`repo/packages/subagent/subagent/src/index.ts`
- `repo/packages/preset/agent-preset/src/index.ts`、`repo/packages/preset/agent-preset-registry/src/index.ts`、`mount.ts`
- `repo/packages/api/session-controller/src/agent.ts`、`skill-catalog.ts`
- `repo/packages/workspace/workspace/src/types.ts`、`index.ts`、`repo/packages/session/working-directory/src/index.ts`
- `runtime/server.mjs`、`runtime/runtime.patch.yml`、`runtime/engine/adapter.mjs`、`runtime/engine/docker-bin.mjs`、`runtime/engine/session-store.mjs`
- `docs/03-Runtime-API.md`、`docs/04-测试报告.md`、`docs/05-OpenSandbox接入方案.md`、`docs/06-Plugin-Runtime预留设计.md`
