# OpenSandbox 接入方案（研究 + 适配设计）

- 目标：把「进程级隔离」升级为「容器级隔离」，且**不改 Runtime HTTP API**。
- 结论先给：可行，但要先动 Harness 的 sandbox 插件层，而不是在 HTTP 层加逻辑。
- 标注：**源码确认** / **理论可实现** / **暂不支持**

---

## 1. 当前执行链（DSH 源码）

工具调用不是直接 `child_process.spawn`，而是穿过一层可替换的服务：

```
模型 tool_call
  → tool-bash / tool-pwsh（工具插件）
  → ctx.shell 服务            repo/packages/shell/shell/src/index.ts
  → bash-sandbox / pwsh-sandbox（策略：read-only / workspace-write / danger）
  → dsh-subprocess-local（子进程抽象）
  → dsh-sandbox-local（本地沙箱实现）
```

配置证据：`repo/packages/bundle/base/cordis.patch.yml:234-250`（`subprocess`、`sandbox`、`sandbox-policy`、`bash-sandbox`、`pwsh-sandbox` 五行）。

**这意味着**：接入 OpenSandbox 的正确位置是「替换 `dsh-sandbox-local` / `dsh-subprocess-local` 这一层」，让 `ctx.fs`、`ctx.subprocess`、`ctx.shell` 落到远端。Harness 早有同类先例：SSH 远程执行 provider（`repo/packages/ssh/*`）。

---

## 2. OpenSandbox 能力（研究结论）

来源：`opensandbox-group/OpenSandbox`（open-sandbox.ai）。以下为其公开架构要点，接入前应以当时版本 API 文档为准。

| 能力 | 说明 | 对 Runtime 的价值 |
|---|---|---|
| 控制面 `POST /v1/...` | FastAPI，管理沙箱生命周期 | 创建/暂停/销毁沙箱 |
| 数据面 `execd` | 执行命令（`POST /command`，SSE 输出）、会话运行、`files/*` 上传下载 | 工具执行与文件 I/O |
| 运行时后端 | Docker / Kubernetes / Firecracker | 从单机到集群 |
| 暂停/恢复 | pause/resume 保留沙箱状态 | 会话空闲时省资源 |
| 资源限制 | CPU/内存/磁盘等 resourceLimits | 防资源滥用 |
| 网络策略 | egress 允许/拒绝 | 控制外网访问 |
| 凭据保险库 | Credential Vault | 与「每用户凭据隔离」对接 |
| SDK | Python `opensandbox`、npm `@alibaba-group/opensandbox` | 便于写 provider |

**没有的**：双向实时文件同步 API（只有 files 上传/下载）。因此工作区同步需要自己设计（见 §4）。

---

## 3. 三种接入形态

### 方案 A：替换 Sandbox Provider（推荐，渐进）
在 Harness 组合里用自定义插件替换 `dsh-sandbox-local`，把 `ctx.fs` / `ctx.subprocess` / `ctx.shell` 路由到 OpenSandbox `execd`。
- 优点：Agent 循环、工具、会话全部不动；API 不动；每用户/每会话可独立沙箱。
- 缺点：需要实现 fs/subprocess 语义（cwd、权限、超时、流式 stdio），工作量集中在这里。

### 方案 B：整个 Harness 跑进沙箱
把 Harness 子进程本身放进 OpenSandbox 容器，Runtime 通过控制面调度。
- 优点：隔离最彻底。
- 缺点：镜像重（含 Node + 依赖）、冷启动慢、调试困难、Runtime 对进程的控制变弱。

### 方案 C：混合（长期）
Runtime 与 Harness 在主控侧；**只有工具执行**进沙箱（方案 A）；文件通过挂载或 files API 同步。

**建议：先 A，验收后再考虑 B 作为「高敏感租户」选项。**

---

## 4. 适配设计（方案 A）

### 4.1 接口

```js
// runtime/sandbox/provider.mjs（新增，不改 server.mjs）
export class SandboxProvider {
  async ensure(userId, sessionId)   // 返回 sandboxId（绑定 user+session）
  async exec(sandboxId, { command, cwd, timeoutMs, stdin, onStdout, onStderr }) // 流式
  async putFile(sandboxId, path, bytes)
  async getFile(sandboxId, path)
  async list(sandboxId, path)
  async pause(sandboxId)
  async destroy(sandboxId)
}
```

### 4.2 会话—沙箱绑定

- 绑定键：`(userKey, sessionId)`。一个会话一个沙箱，避免跨会话文件串扰。
- 创建时机：会话首条消息（或首次工具调用）时惰性创建。
- 回收：`DELETE /v1/sessions/:id` → `destroy`；空闲超时 → `pause`（保留状态），再超时 → `destroy`。
- 与现有进程池的关系：用户子进程仍管 Agent 状态；沙箱只管执行环境。两者生命周期可独立（进程被 cancel 回收，沙箱可保留以便 resume）。

### 4.3 工作区同步

Harness 的工作目录是会话 cwd（`workspaces/<userKey>`）。接入后有两种策略：

| 策略 | 做法 | 适用 |
|---|---|---|
| 挂载共享卷 | 宿主机目录挂进沙箱（Docker volume / K8s PVC） | 单机/同集群，简单 |
| files API 同步 | 消息前 `putFile` 工作区、结束前 `getFile` 回写 | 跨节点，需处理冲突 |

推荐先「共享卷」，跨节点再上 files API。注意 OpenSandbox 无双向同步，需要 Runtime 定义同步点（turn 开始/结束）。

### 4.4 安全策略

- `resourceLimits`：每沙箱 CPU/内存/磁盘上限，按租户档位配置。
- `networkPolicy`：默认 **egress deny**；需要联网的 MCP/API 插件按白名单放行。
- 凭据：用户 relay key 通过 Credential Vault 或运行时注入，不进镜像、不进日志。
- 文件权限：沙箱内以非 root 运行；workspace 可写，其余只读。

### 4.5 错误与降级

- 沙箱不可用 → 该轮 `RUN_FAILED`，**不自动降级到本机执行**（安全优先）。
- 超时 → 终止远端命令，返回工具错误文本给模型。
- 沙箱丢失 → 重建并提示会话可 resume（历史在磁盘，工作区文件可能丢失，需产品层提示）。

---

## 5. 实施阶段

| 阶段 | 内容 | 验收 | 标注 |
|---|---|---|---|
| P0 | 跑通 OpenSandbox 本地 Docker：创建沙箱、执行 `echo`、上传/下载文件 | 手工脚本通过 | 理论可实现 |
| P1 | 实现 `ctx.subprocess` provider（命令执行 + 流式输出 + cwd） | 现有 e2e 的 shell 用例指向沙箱仍 PASS | 理论可实现 |
| P2 | 实现 `ctx.fs` / `ctx.shell` / workspace 挂载 | 文件读写/搜索类工具用例 PASS | 理论可实现 |
| P3 | 生命周期：pause/resume/destroy 与 `/cancel`、`DELETE` 对齐；资源与网络策略 | 新增沙箱专项 e2e | 理论可实现 |
| P4 | 高敏感租户「整机入沙箱」（方案 B）评估 | 压测/隔离评审 | 理论可实现 |

**当前状态：P0 之前（仅完成研究与执行链定位）。**

---

## 6. 风险与待确认

1. OpenSandbox 版本/API 仍在演进：`execd` 的流式协议、files API 细节需以接入时文档为准。
2. 文件同步没有双向 API：跨节点一致性要产品层定义。
3. Windows 宿主机：Firecracker/K8s 后端不适合本机开发环境，本地验证用 Docker 后端。
4. 性能：每次工具调用跨网络往返，需评估 P95；可用长连接/批量命令缓解。
5. 与 Harness 版本耦合：sandbox provider 接口若随上游变化，需要跟进适配。

---

## 7. 对现有交付的影响

- `runtime/server.mjs`、`runtime/engine/adapter.mjs`、HTTP API **无需改动**。
- 新增：`runtime/sandbox/*` provider + 一个 Cordis 插件替换 `dsh-sandbox-local`。
- 部署文档需增加 OpenSandbox 控制面地址、后端类型、资源与网络策略配置。

---

## 8. 已落地的替代实现（2026-12-10）

不引入 OpenSandbox 控制面，直接用 Docker 复刻了同一隔离形态：

- 网关容器（`dsrt-runtime`，8787，持 `docker.sock`）+ 每用户引擎容器
  `dsrt-engine-<userKey>`（`docker run -i --read-only --cap-drop ALL
  --network dsrt-sandbox`），由 `runtime/engine/docker-bin.mjs` 以 stdio 桥驱动；
- 与本文方案的区别：没有独立的 sandbox manager/execd，也没有跨网络的 files API
  （引擎直接读写宿主 bind mount，天然没有“文件同步”问题）；
- 尚未实现：egress 白名单（当前 default allow，与本地 egress 边车默认策略一致）、
  微虚拟机后端（E2B/Firecracker 仍为可选项）、非 root + userns。

实测证据见 [`docs/04-测试报告.md`](04-测试报告.md) 第 8 节，部署形态见
[`deploy/README.zh.md`](../deploy/README.zh.md)。若后续要接真正不可信的
公网用户，仍建议走本文的微虚拟机路线：容器共享宿主内核，隔离强度有上限。
