// ============================================================================
// mcp-downgrade.middleware.js: 把 Anthropic MCP connector 的专有块降级成
// 标准工具块，只对不认这两类块的上游生效。
//
// 背景：Claude Code 2.1.x 调过 MCP 工具后，会话历史里会留下两类块——
//   {"type":"mcp_tool_use","id":…,"name":…,"server_name":…,"input":{…}}
//   {"type":"mcp_tool_result","tool_use_id":…,"is_error":…,"content":[…]}
// 这是 Anthropic 官方 MCP connector 的形态。MiniMax 的 Anthropic 兼容端点
// （api.minimaxi.com/anthropic）对 content type 做白名单校验，收到就直接
// 400：
//   invalid params, messages.1.content.0: unsupported content type
//   'mcp_tool_use' (2013)
// 智谱的 Anthropic 兼容端点（open.bigmodel.cn/api/anthropic）实测收下这两
// 类块，所以故障只在路由组跨厂商兜底时炸：GLM 429 → 顺序回退 → MiniMax
// 拿着带 mcp 块的历史 → 400，且 magpie 的 failover 不认 400，整组兜底卡死。
//
// 修法：把两类块就地改成标准形态——
//   mcp_tool_use    → tool_use     （保留 id / name / input，丢掉 server_name）
//   mcp_tool_result → tool_result  （保留 tool_use_id / content / is_error）
// id 与 tool_use_id 不动，assistant 的调用与后面的结果仍然配对（magpie 自身
// 的 pairToolBlocks 也能照常配对）；MiniMax 原生支持 tool_use / tool_result，
// 收下没问题（实测 200）。只转一半不行：留下 mcp_tool_result 一样 400
// （实测 messages.2.content.0），所以两类一起转。
//
// 作用域：onProvider 在每次投给某个上游时被调用，且每一试都从 onRequest
// 留下的 body 起算，所以改写只落在选中的上游那一试上，其他上游不受影响。
// 判定用 ctx.provider.id —— API key 型上游的 ctx.provider.account 是空串，
// 不能拿它当判据。
//
// 配置（magpie plugin options mcp-downgrade '{…}'）：
//   {"providers":["minimax-cn"]}  只对这些上游生效（默认）
//   {"providers":["*"]}           对所有上游生效（不推荐：智谱本来能收）
//   {"mode":"text"}               降级成文本块而不是工具块（更保守，代价是
//                                 模型看不到工具调用上下文）
//
// 安装：magpie plugin add ./mcp-downgrade.middleware.js
// ============================================================================

const DEFAULT_PROVIDERS = ["minimax-cn"]

// ---------------------------------------------------------------------------
// 作用域：这一次试的上游是不是我们该动手的上游。
// ---------------------------------------------------------------------------

function targetsProvider(ctx) {
  const opts = (ctx && ctx.options) || {}
  let list = opts.providers
  if (!Array.isArray(list) || list.length === 0) list = DEFAULT_PROVIDERS
  const p = (ctx && ctx.provider) || {}
  const id = typeof p.id === "string" ? p.id : ""
  for (const item of list) {
    if (typeof item !== "string" || item === "") continue
    if (item === "*" || item === id) return true
    if (item.charAt(item.length - 1) === "*" && id.indexOf(item.slice(0, -1)) === 0) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// 降级：两类块各自换成标准形态。返回新块，或原样返回不改。
// ---------------------------------------------------------------------------

function downgradeBlock(block, mode) {
  if (!block || typeof block !== "object") return block
  if (block.type === "mcp_tool_use") {
    if (mode === "text") {
      return {
        type: "text",
        text: "[mcp_tool_use " + (block.server_name || "") + "/" + (block.name || "") + "] " + dump(block.input)
      }
    }
    return { type: "tool_use", id: block.id, name: block.name, input: block.input }
  }
  if (block.type === "mcp_tool_result") {
    if (mode === "text") {
      return {
        type: "text",
        text: "[mcp_tool_result " + (block.tool_use_id || "") + "] " + dump(block.content)
      }
    }
    return { type: "tool_result", tool_use_id: block.tool_use_id, is_error: block.is_error, content: block.content }
  }
  return block
}

// dump 把一段值写成一行文本：降级成文本块时，工具的入参不能原样留着。
function dump(value) {
  if (value === undefined || value === null) return ""
  try {
    return JSON.stringify(value)
  } catch (e) {
    return ""
  }
}

// ---------------------------------------------------------------------------
// 钩子：每次投给一个上游时调用。返回改过的 body，没改就返回 undefined。
// ---------------------------------------------------------------------------

export function onProvider(body, ctx) {
  if (!body || typeof body !== "object") return undefined
  if (ctx && ctx.protocol && ctx.protocol !== "anthropic") return undefined
  if (!targetsProvider(ctx)) return undefined
  const messages = body.messages
  if (!Array.isArray(messages)) return undefined
  const opts = (ctx && ctx.options) || {}
  const mode = opts.mode === "text" ? "text" : "tool"

  let changed = false
  const next = messages.map(function (m) {
    if (!m || !Array.isArray(m.content)) return m
    let touched = false
    const content = m.content.map(function (b) {
      const out = downgradeBlock(b, mode)
      if (out !== b) touched = true
      return out
    })
    if (!touched) return m
    changed = true
    return Object.assign({}, m, { content: content })
  })

  if (!changed) return undefined
  return Object.assign({}, body, { messages: next })
}
