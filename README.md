# 故人 · Echoes

> 让逝去的人物，以思想的形式重新归来。

一个 AI 人文交互平台：用户可以与经过「人物思维蒸馏」的历史人物对话，也可以输入任意姓名，现场唤醒一位新的故人。

不是语气模仿，而是价值观、心智模型与决策方式的重建。

---

## 一、它解决什么问题

传统文化大多以静态文字呈现。即使用 AI 与古人对话，市面上多数产品也只是用一段人设 Prompt 模仿语气：说得出「之乎者也」，却说不出他为什么会这样判断。

故人 把人物研究变成一条可执行的蒸馏流水线：从生平、著作与历史记载中提炼价值观排序、心智模型、决策启发式、表达 DNA 与认知边界，生成一份可加载的 `SKILL.md`。对话时以这份档案为上下文，并在每条回答后附上可核查的思想依据，明确区分「历史原文」与「面对现代问题的推演」。

## 二、四个核心能力

| 能力 | 说明 |
|---|---|
| 故人阁 | 三位预置故人（苏轼、李白、王阳明），已完成完整蒸馏，可直接对话 |
| 故人唤醒 | 输入姓名 → 辨识身份 → 检索生平 → 蒸馏认知体系 → 质检溯源 → 持久化保存 |
| 故人对话 | SSE 流式输出、多轮上下文、思想溯源、AI 模拟标识 |
| 千年圆桌 | 两至三位故人围绕同一议题立论、互相质疑，由主持人指出真正的分歧 |

附加：**故人记忆**（从对话中提取用户处境与困惑，经允许保存，后续对话自动引入，可查看与删除）。

## 三、快速开始

```bash
npm install
cp .env.example .env      # 填入任意 OpenAI 兼容服务的 Key
npm start                 # http://localhost:5173
```

`.env`：

```
LLM_API_KEY=sk-xxxx
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-chat
PORT=5173
```

API Key 只存在于 Node 进程内，任何接口都不会把它下发到浏览器。

## 四、目录结构

```
echoes/
├── server.js                 # Express 服务与 SSE 路由
├── backend/
│   ├── llm.js                # OpenAI 兼容客户端（流式 / JSON / 超时与中断）
│   ├── chat.js               # 对话引擎：上下文拼装、溯源解析、记忆提取
│   ├── distill.js            # 蒸馏引擎：识别 → 研究 → 蒸馏 → 质检 → 生成 SKILL.md
│   ├── roundtable.js         # 圆桌引擎：立论 → 回应 → 主持人总结
│   ├── store.js              # JSON 持久化（会话隔离的对话与记忆）
│   └── data/                 # 运行时数据（不入库）
├── personas/                 # 预置人物：SKILL.md + meta + references
├── public/                   # 前端（原生 ES Module，无构建步骤）
└── assets/                   # 水墨人物画像
```

## 五、蒸馏流水线

```
identify → research → distill → verify → save
```

1. **辨识身份**：确认人物为谁，处理同名歧义；不可信则终止。
2. **检索生平**：以研究员口吻产出四段研究笔记（生平节点 / 著作原句 / 思想内核 / 争议误读），流式显示。
3. **蒸馏认知体系**：结构化输出 5 条价值观（带强度）、5 个心智模型（含运作逻辑与使用时机）、6 条决策启发式、表达 DNA、认知边界、5 条参考资料。
4. **质检与溯源**：统计来源数量、含原文引证的条数，生成局限说明与置信度。
5. **生成与保存**：由结构化数据组装 `SKILL.md`，写入 `backend/data/personas/`，刷新不丢失。

前端以阶段式动画呈现真实进度，而非假进度条。

## 六、对话引擎

每次请求的上下文由五部分构成：行为约束 → 人物 SKILL → 可引用档案（编号） → 用户长期记忆 → 最近十二轮对话。

模型被要求在正文后输出 `⟦溯源⟧` 与索引数组，服务端据此把编号映射回真实档案，**引文一律取自档案原文，不由模型现场生成**——这是为了杜绝伪引。标记为「推演」的条目不显示原文，只说明推演逻辑。

## 七、接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/personas` | 人物列表 |
| GET | `/api/personas/:id` | 人物详情（含 skill、references、记忆、对话） |
| POST | `/api/chat` | 对话（SSE：delta / sources / memory / done） |
| POST | `/api/distill` | 唤醒（SSE：stage / note / done） |
| POST | `/api/roundtable` | 圆桌（SSE：speaker / delta / turn_end / done） |
| DELETE | `/api/personas/:id/memory/:mid` | 删除单条记忆 |

会话通过 HttpOnly Cookie 隔离：不同浏览器的对话与记忆互不可见，人物档案本身共享。

## 八、致谢与许可

人物研究与思维蒸馏的工作流参考开源项目
**[alchaincyf/nuwa-skill](https://github.com/alchaincyf/nuwa-skill)**（Distill how anyone thinks）。
该项目的版权与许可归原作者所有，本项目仅借鉴其研究—提炼—生成—质检的方法论，并适配为可在线运行的服务。

水墨人物画像由 AI 生成，仅作视觉呈现，不作史料依据。

---

TRACE on Campus · 四川大学 · 屏幕里的故人
