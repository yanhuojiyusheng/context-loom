# 上下文模型：按模型实际输入设计

本文约束两件事：页面怎么显示上下文，以及后期编辑上下文时怎么算缓存影响。两者的依据只有一个——**模型实际读到的渲染结果**，不是请求体 JSON 的字段顺序，也不是我们记录的字段名。

## 1. 模型实际输入由哪些内容组成

OpenAI Chat Completions 请求体里 `tools` 与 `messages` 是两个平级字段，但服务端渲染 prompt 时按固定层级拼装：

```
[工具定义]  →  [system / developer 指令]  →  [messages 依次渲染]
```

- 工具定义排在指令之前：Anthropic 明文写出缓存前缀顺序是 `tools, system, then messages`；OpenAI 说明 prompt 前几项的排列由服务端决定（《Unrolling the Codex agent loop》），工具与 schema 在 developer instructions 之前注入。
- 请求体里 `tools` 出现在 `messages` 之后（pi 在 `packages/ai/src/api/openai-completions.ts` 的对象字面量里固定这个顺序），这是序列化顺序，不参与渲染。
- 传输参数（`model`、`stream`、`stream_options`、`store`、`max_completion_tokens`、`reasoning_effort`、`prompt_cache_key`）不进入 prompt，页面只在顶部 chip 行显示，不占内容块。

因此页面在「请求上下文」段里的顺序是：**工具定义 → 系统指令 → 对话**。`system`／`developer` 只取开头连续的那一段作为“指令”，出现在对话之后的消息保留原位（真实记录里未出现过，但规则不隐藏它）。

单条消息内部同样按生成顺序显示，而不是按字段出现顺序：

```
assistant: 思考（reasoning_content / reasoning_details） → 正文（content） → 工具调用（tool_calls）
```

理由：JSON 对象的成员顺序没有语义（RFC 8259），上游序列化常常把 `content` 写在 `reasoning_content` 前面；而推理模型的思考确实产生在正文之前。pi 在部分上游会把思考作为 `reasoning_details` 数组回传并进入后续请求（本机记录 `26503c1a` 中有实例），所以请求上下文里的“思考”块是真实上下文，不只是展示品。

**不确定性的边界**：Chat Completions 的最终模板由各上游实现，我们只能断言层级顺序（工具 → 指令 → 消息、思考 → 正文 → 调用），不能断言 token 级拼装细节（例如某个上游是否给工具添加额外包装文本）。页面和文档都不假装知道这一层。

## 2. 内存模型（编辑功能的基础）

上下文在代码里表示为一条**有序 unit 列表**，顺序即渲染顺序：

| unit                      | 来源 JSON 路径（示例）                                                       | 渲染成           |
| ------------------------- | ---------------------------------------------------------------------------- | ---------------- |
| 工具定义                  | `tools[i].function.name` / `.description` / `.parameters`                    | 一段函数 schema  |
| 指令正文                  | `messages[0].content` 中未被标记切分的部分                                   | system 文本      |
| Skills / MCP / 项目指令段 | `messages[0].content` 中 `<skills>`、`<mcp …>`、`<project_context>` 等标记段 | 对应段文本       |
| 用户输入                  | `messages[3].content`（字符串或 `[{type:'text'}]`）                          | 用户消息         |
| 模型正文                  | `messages[2].content`                                                        | assistant 消息   |
| 模型思考                  | `messages[2].reasoning_details` / `reasoning_content`                        | assistant 推理段 |
| 工具调用                  | `messages[2].tool_calls[j]`                                                  | 调用名 + 参数    |
| 工具结果                  | `messages[4].content`（role=`tool`）                                         | 工具输出         |

每个 unit 必须携带：

- **稳定 id**（顺序位置 + 类别，例如 `t1`、`m0`、`m0.p0`），用于编辑草稿与前后对比；
- **原文**：请求里实际携带的字节/JSON（分段内容保存整段 JSON，不抽干结构）；
- **渲染文本**：进入 prompt 的形态（例如工具 schema 由 name/description/parameters 组合，而不是三者分开计）；
- **顺序键**：它在渲染序列中的位置，页面顺序、编辑面板顺序、缓存前缀计算共用同一份列表。

页面渲染、编辑清单、缓存影响都从这一份列表派生，不允许各算一套顺序——否则“显示的顺序”和“计算的顺序”会漂移。

## 3. 编辑语义（后期实现）

- 编辑只改**代理侧转发的请求**，不写回 pi 本地会话；pi 的历史保持原样。
- 草稿保存在记录之外，点“应用”后从**下一次**模型请求生效；已经发出的请求不受影响。
- 原始版（`request`）与修改版（`forwardedRequest`）分别落盘，两者都能看、能对比；代理不再“只转发原始字节”时，这个区分是判断缓存与质量的唯一依据。
- unit 的来源路径决定改哪里：改指令正文是 `messages[0].content`，改工具描述是 `tools[i].function.description`，删一条历史是 `messages` 数组元素。删除/插入会改变后续 unit 的位置，因此草稿以 id + 原位置双键保存，应用时重新校验。

## 4. 缓存影响怎么算、怎么显示

缓存是**渲染后 token 前缀**的精确匹配（Anthropic：前缀缓存；OpenAI：自动前缀缓存，默认开启）。因此：

- 编辑第 k 个 unit，会使**第 k 个及其后**的所有内容失效；k 之前的内容仍可能命中。
- 会改变前缀的典型操作：换模型（缓存域变了）、增删/重排工具、改工具 schema、改指令文本、改写或裁剪历史、改任何会被渲染进 prompt 的参数。
- 请求体顶层字段的书写顺序不影响缓存；数组顺序（工具、消息）才影响。

可计算的：

- 每个 unit 的字符数、累积字符偏移、占整段上下文的比例；
- 上一次请求的 `usage`（`prompt_tokens`、缓存命中 token 及其回退字段）作为真实基准；
- 编辑后的“仍可复用前缀”= 第 k 个 unit 之前的字符累计。

不能计算、因此不显示的：

- 精确 token 边界与逐块 token 归属。Chat Completions 只回报缓存总量，不回报命中位置；本项目不引入 tokenizer 依赖去猜。
- “这次编辑省/多花多少 token”的具体数字。只能给字符占比与失效范围，并明确标注是字符而不是 token。

展示方式（后期）：

1. 编辑面板里每个 unit 显示“前缀到此处为 N 字符 / 占 M%”；
2. 修改某 unit 时提示“其后 X 个 unit（Y 字符）将无法命中前缀缓存”；
3. 应用后在新记录上并列显示：上次缓存命中 token、本次 `usage`、以及被改动的 unit 位置，让人自己对比，而不是由工具下“缓存已损坏”的结论（用户已否决自动风险判定）。

## 5. 明确不做的事

- 不按关键词猜内容来源（插件追加的无标记 system 正文一律算指令正文）。
- 不把不进入 prompt 的传输参数画成内容块。
- 不按请求体字段顺序展示上下文。
- 不对比上一请求给出缓存风险结论，只提供事实与失效范围。
- 不在没有数据时报出 token 数（字符 ≠ token）。

## 6. 待定（实现编辑前需要定的点）

1. **粒度**：工具定义按整个 schema 一个 unit，还是拆到 description / 每个参数？拆得细，编辑和缓存影响都更精确，但界面更碎。
2. **token 估算**：接受“只有字符”，还是允许可选 tokenizer（会引入依赖或需要联网模型名映射）。
3. **编辑范围**：是否允许改动工具 schema（会改变模型可用能力）与 `reasoning_details`（部分上游会忽略）。
4. **落盘**：草稿放记录目录下的独立文件，还是数据库式索引。
