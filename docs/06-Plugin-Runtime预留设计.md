# Plugin Runtime 预留设计（接口级）

- 定位：为「MCP 插件 / Skills 插件 / API 插件 + OAuth / API Key / Headers + 动态启停 + 每用户凭据」预留清晰的扩展边界。
- 本期范围：**只定义接口与数据模型，不实现插件市场，不建 UI**。
- 标注：源码确认 / 理论可实现 / 暂不支持
- 与 Harness 的关系：插件 Runtime **不依赖 Harness 内部类型**。MCP/Skills 最终通过 Harness 的插件能力落地，但这只是「执行后端」之一。

---

## 1. 设计原则

| 原则 | 含义 |
|---|---|
| 插件独立于 Harness | 插件描述、凭据、启停状态是 Runtime 自己的领域模型 |
| 凭据与配置分离 | 描述文件只存非敏感配置；密钥按用户/租户解析，只在内存与子进程 env 中出现 |
| 默认关闭 | 插件必须显式启用；未知插件不加载 |
| 每用户可覆盖 | 全局插件可被用户级配置/凭据覆盖（按白名单） |
| 可审计 | 记录「谁在何时启用了哪个插件、用了哪类凭据」，但不记录密钥值 |

---

## 2. 数据模型（预留）

```ts
type PluginKind = 'mcp' | 'skill' | 'api'

interface PluginDescriptor {
  id: string                 // 稳定 id，例如 "mcp:github"
  kind: PluginKind
  version: string
  title: string
  description?: string
  scope: 'global' | 'user'   // global=管理员安装；user=用户自装（预留）
  config: Record<string, unknown>   // 非敏感：URL、工具白名单、超时等
  auth:
    | { type: 'none' }
    | { type: 'apiKey'; header?: string }        // 值由凭据解析器提供
    | { type: 'header'; names: string[] }        // 任意请求头
    | { type: 'oauth2'; provider: string; scopes: string[] } // 预留
  enabledByDefault: boolean
}

interface PluginBinding {       // 某个用户对某个插件的启用状态
  userId: string
  pluginId: string
  enabled: boolean
  updatedAt: string
  credentialRef?: string        // 指向凭据存储，不存明文
}

interface ResolvedCredentials {
  env?: Record<string, string>          // 注入子进程（MCP stdio 常用）
  headers?: Record<string, string>      // 注入 HTTP（MCP http / API 插件）
}
```

凭据解析接口：

```ts
interface CredentialResolver {
  resolve(userId: string, descriptor: PluginDescriptor): Promise<ResolvedCredentials>
  // 生命周期：内存缓存 + 过期；不写日志；不落盘（或落加密存储，另行实现）
}
```

---

## 3. 三类插件

### 3.1 MCP 插件

**当前能力（源码确认 + 配置已接入）**：Harness 的 `dsh-mcp-client` 支持 stdio 与 Streamable HTTP，工具名 `mcp__<server>__<tool>`。本项目已在 `runtime.patch.yml` 用 `MCP_STDIO_*` / `MCP_HTTP_*` 环境变量选择性挂载。

**预留演进（理论可实现）**：
1. 把「一个 descriptor」翻译成一段 Cordis 插件行（`mcp-stdio` 或 `mcp-http`）；
2. 每用户凭据通过 `ResolvedCredentials` 注入该用户子进程 env / headers；
3. 动态启停 = 修改该用户下一次 spawn 的 patch 覆盖（现有机制：relay 配置变更即重建进程，可复用）。

**暂不支持**：运行时热插拔已建立进程的 MCP 连接、MCP 工具级 RBAC。

### 3.2 Skills 插件

**当前能力（已实测）**：`shared-skills/<name>/SKILL.md` 通过 `DSH_SKILL_DIRS` 挂载，会话中注入 catalog，模型用 `skill {name}` 加载。

**预留演进（理论可实现）**：
- descriptor 的 `config.dir` 指向技能目录；
- 每用户启停 → 该用户子进程的 `DSH_SKILL_DIRS` 差异化；
- 用户自装技能 → 写入 `data/users/<key>/skills/`，加入该用户目录列表。

**暂不支持**：技能版本冲突解决、技能市场签名校验。

### 3.3 API 插件

**定义**：把外部 HTTP API 包装成模型可调用的工具（本质是「工具网关」）。

**预留演进（理论可实现）**：
- Runtime 侧注册一个工具组，转发到 descriptor 的 `config.baseUrl`；
- 凭据用 `headers` 解析；
- 请求/响应 schema 由 descriptor 声明，转发前做输入校验。

**暂不支持**：OAuth 授权码回调、token 刷新、逐工具配额。

---

## 4. 动态启停（设计）

| 层 | 行为 |
|---|---|
| 控制面（未来） | `PUT /v1/plugins/:id/enabled { userId, enabled }` 更新绑定 |
| 生效时机 | 该用户**下一次 spawn** 时生效；运行中用户收到「配置已变更，重启后生效」 |
| 现有机制映射 | 与 relay 配置变更一致：`llmSignature`/`pluginSignature` 变化 → 空闲则回收重建，忙则 429 |

建议增加 `pluginSignature(userId)` 参与子进程配置签名，避免重复重建。

---

## 5. 凭据隔离

| 规则 | 说明 |
|---|---|
| 不入库明文 | 凭据只存在内存/加密存储；descriptor 只存引用 |
| 不进日志 | Runtime 日志只打印 `pluginId` 与 `userId` 的指纹 |
| 不进镜像 | 容器/工作区不包含密钥文件 |
| 最小注入 | stdio MCP 用 env；HTTP MCP/API 用请求头；用完即弃 |
| 每用户覆盖 | 全局默认凭据可选；用户级凭据优先 |
| OAuth | 需要回调域名与刷新机制，当前**暂不支持**，仅保留类型 |

---

## 6. 与验收的边界

- 本期**不做**：插件市场、管理 UI、计费、插件沙箱权限模型。
- 本期**已具备**：MCP 配置接入（env 级）、Skills 挂载（已实测）、relay 每用户凭据（已实测）。
- 下一期建议顺序：MCP 每用户凭据 → 动态启停 API → API 插件 → OAuth。

---

## 7. 接口落点（避免以后返工）

- HTTP 层：未来新增 `/v1/plugins*` 路由，**不影响**现有 `/v1/sessions*`。
- 引擎层：`HarnessEngine` 增加 `pluginSignature`/`applyPlugins`，或由新的 `PluginRuntime` 组合进 `harnessOptions`。
- 组合层：`runtime.patch.yml` 保持「基础能力」，插件行由 Runtime 动态拼装（当前是静态环境变量，后续改为按用户渲染 patch）。
