# magpie-middleware-mcp-downgrade

把 Anthropic 官方 MCP connector 的专有内容块，降级成标准工具块，只发给「不认这两类块」的上游。

## 为什么需要

Claude Code 2.1.x 调过 MCP 工具后，会话历史里会留下两类块：

```json
{"type":"mcp_tool_use","id":"call_…","name":"webReader","server_name":"web_reader","input":{…}}
{"type":"mcp_tool_result","tool_use_id":"call_…","is_error":false,"content":[…]}
```

MiniMax 的 Anthropic 兼容端点（`api.minimaxi.com/anthropic`）对 content type 做白名单校验，收到就直接 400：

```
invalid params, messages.1.content.0: unsupported content type 'mcp_tool_use' (2013)
```

智谱（`open.bigmodel.cn/api/anthropic`）实测能收下这两类块，于是故障只出现在**路由组跨厂商兜底**时：GLM 撞 429 → 顺序回退 → MiniMax 拿着带 mcp 块的历史 → 400；而 magpie 的 failover 不认 400，整组兜底就此卡死，历史里的污染块还会每轮重发。

同类反馈：[cindy#12252](https://github.com/makecindy/cindy/issues/12252)、[kimi-code#5326](https://github.com/MoonshotAI/kimi-code/issues/5326)、[zai-org/feedback#1501](https://github.com/zai-org/feedback/issues/1501)。

## 做了什么

在 `onProvider` 钩子里改写即将发给目标上游的 body：

| 原块 | 改写后 | 保留 |
|---|---|---|
| `mcp_tool_use` | `tool_use` | `id` / `name` / `input`（丢弃 `server_name`） |
| `mcp_tool_result` | `tool_result` | `tool_use_id` / `is_error` / `content` |

- `id` 与 `tool_use_id` 不动，assistant 的调用与后面的结果仍然配对。
- **两类块必须一起转**：只转一半会得到 `unsupported content type 'mcp_tool_result' (2013)`。
- 判定上游用 `ctx.provider.id`（API key 型上游的 `ctx.provider.account` 是空串，不能当判据）。
- `onProvider` 每一试都从 `onRequest` 留下的 body 起算，所以改写只落在选中的上游那一试，其他上游不受影响。

## 安装

在 magpie 的 **Discover / 插件**页底部输入框填：

```
github:QianLongGit/magpie-mcp-downgrade
```

点「安装」。或用 CLI：

```bash
magpie plugin add github:QianLongGit/magpie-mcp-downgrade
```

## 配置

```bash
magpie plugin options magpie-middleware-mcp-downgrade '{"providers":["minimax-cn"],"mode":"tool"}'
```

| 选项 | 默认 | 含义 |
|---|---|---|
| `providers` | `["minimax-cn"]` | 只对这些上游生效；`"*"` 表示全部（不推荐，智谱本来能收）；支持前缀通配如 `"minimax*"` |
| `mode` | `"tool"` | `tool` = 降级成标准工具块；`text` = 降级成文本块（更保守，代价是模型看不到工具调用上下文） |

## 验证

```bash
# 历史里放 mcp_tool_use / mcp_tool_result
curl -s http://127.0.0.1:3425/v1/messages \
  -H 'content-type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -H 'authorization: Bearer magpie' \
  -d '{"model":"minimax-cn/MiniMax-M3.1-Flash","max_tokens":32,
       "messages":[{"role":"user","content":"hi"},
                   {"role":"assistant","content":[{"type":"mcp_tool_use","id":"call_1","name":"webReader","server_name":"web_reader","input":{"url":"https://example.com/x"}}]},
                   {"role":"user","content":[{"type":"mcp_tool_result","tool_use_id":"call_1","is_error":false,"content":[{"type":"text","text":"hi"}]}]},
                   {"role":"user","content":"say ok"}]}'
```

装之前返回 400 `unsupported content type 'mcp_tool_use' (2013)`，装之后返回 200。

## 已知边界

- 只处理 Anthropic 协议（`ctx.protocol === "anthropic"`）的请求体。
- 会话历史里的旧 mcp 块不用 `/clear`：每次请求都会重新降级。
- 降级后模型看不到 `server_name`，无法区分同名工具来自哪个 MCP server。
