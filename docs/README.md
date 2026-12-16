# deepseekRuntime 交付文档

基于 DeepSeek Harness 的独立通用 Agent Runtime。运行入口在 `runtime/`，文档在本目录。

| 文档 | 内容 |
|---|---|
| [01-Harness源码研究报告.md](01-Harness源码研究报告.md) | Agent 循环、会话、上下文、LLM、工具、Skills、MCP、流式、中断、持久化、文件、并发的源码依据 |
| [02-架构设计.md](02-架构设计.md) | 分层、关键决策、安全模型、多实例、验收对应 |
| [03-Runtime-API.md](03-Runtime-API.md) | 版本化 HTTP/SSE API、错误码、示例、语义 |
| [04-测试报告.md](04-测试报告.md) | 14 项端到端验收结果与能力矩阵 |
| [05-OpenSandbox接入方案.md](05-OpenSandbox接入方案.md) | 执行链定位、三种接入形态、适配设计与实施阶段 |
| [06-Plugin-Runtime预留设计.md](06-Plugin-Runtime预留设计.md) | MCP/Skills/API 插件、凭据隔离、动态启停接口 |
| [07-部署文档.md](07-部署文档.md) | 构建、配置、启动、systemd/nginx、排障 |
| [08-平台接入指南.md](08-平台接入指南.md) | 控制台 / API Key / OpenAI 兼容端点 / 原生会话接口 / 错误码 / CORS |

## 快速开始

```bash
# 1) 构建 repo（首次）
#    见 07-部署文档.md §2
# 2) 配置
cp runtime/.env.example runtime/.env   # 填 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL / RUNTIME_TOKEN
# 3) 启动
node runtime/server.mjs
# 4) 打开 http://127.0.0.1:8787/
```

## 验证

```bash
D:/nvm/v24.21.0/node.exe D:/trae/deepseekRuntime/runtime/tests/e2e.mjs
# 预期：14/14 checks passed
```

## 能力标注约定

- **已实测**：`runtime/tests/e2e.mjs` 跑通
- **源码确认**：读过对应实现
- **理论可实现**：设计可行、本期未实现
- **暂不支持**：当前版本没有
