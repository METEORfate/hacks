# 故人 · Echoes

故人是一款面向四川大学 TRAE on Campus 黑客松的 AI 人文互动作品。苏轼、李白、王阳明依据各自的思想档案，回应学业失意、职业选择等现代议题。

## 本地运行

需要 Node.js 20 或更新版本，以及兼容 OpenAI Chat Completions 的模型服务。先安装依赖，并在尚无 `.env` 时复制示例配置。

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
# 编辑 .env，填写 LLM_API_KEY，并按服务商配置 LLM_BASE_URL 和 LLM_MODEL
npm start
```

浏览器访问 [127.0.0.1:5173](http://127.0.0.1:5173)。使用 `npm run dev` 可在修改后端时自动重启。

## 路演顺序

1. 在故人阁打开苏轼，询问如何面对一次失败，查看回复下的思想依据。
2. 用快速模式唤醒一个还没入库的人（如辛弃疾），查看实时进度与生成的档案，再与他对话。
3. 在千年圆桌邀请李白和王阳明讨论「该选稳定的工作，还是做喜欢的事？」。
4. 在对话中开启长期记忆，分享一个目标。随后可查看、修改或删除记忆。

[查看六分钟路演脚本](docs/路演脚本.md)

## 实现与数据

Express 同时提供页面和 API，使用 SSE 传送对话、唤醒阶段和圆桌发言。预置档案位于 `personas/`。新人物和记录写入 `backend/data/`，也可通过环境变量 `ECHOES_DATA_DIR` 指定其他位置。对话与长期记忆按浏览器 Cookie 和人物区分。长期记忆默认开启，可在输入框下方关闭，历史对话可单独清空。

对话模型通过编号选择相关档案条目，后端从档案读取引文和出处。`public/` 存放原生 JavaScript 界面和 AI 生成的水墨插画。

快速蒸馏使用模型知识。研究模式尝试读取中文维基百科人物条目，访问失败时会在进度中注明，并使用模型知识生成研究笔记。新人物的档案与引文候选需人工复核。界面标注 AI 模拟与现代议题推演。

人物不限年代：古代、近现代与当代的已故公众人物都可以唤醒。时代禁词、称呼、知识截止按卒年分别设定；近现代人物的作品可能仍在版权保护期，只作短句引用。在世的人与非公众人物不在唤醒范围。

## 人物保真：两层蒸馏、few-shot 与审查

人物档案按 Nuwa.skill 的结构落盘，思想与语言分开，避免"所有古人都说同一种文言"。

```
personas/<id>/
├── SKILL.md              思想蒸馏：价值观、心智模型、决策启发式、认知边界
├── style.md              语言风格蒸馏：时代母语、常用词、句式、修辞、论证方式、禁忌
├── dialogues.json        10–20 组模拟对白（标注场景与关键词，运行时选 3–5 组做 few-shot）
├── constraints.json      时代、知识截止、称呼、时代禁词、披露规则
├── voice.json            结构化口吻（兼容旧档案）
└── references/
    ├── casebook.md       案例卡：处境—做法—依据—出处
    ├── voice.md          原话库：只收有出处的句子
    └── references.json   结构化引文，供溯源编号
```

运行时链路：

1. 组装 System Prompt：身份与语言契约 → 时代边界 → SKILL.md（思想）→ style.md（语言）→ 相关案例 → few-shot → 可考原话 → 记忆 → 禁用表达。
2. 按用户问题给对白打分（场景、标签、字面重合），只挑相关示例，不凑数。
3. 生成完整回答后先过保真审查（`backend/fidelity.js`）：外语、AI 助手腔、分点总结、现代管理词、无端「此是推演」、时代不合的称呼，命中到阈值再让模型改写一次。
4. 审查通过才把正文分块下发给前端，因此不会出现"先显示再清空"。
5. 溯源编号只在可考档案范围内生效，模型无法伪造出处。

改造前后的同题对比见 [docs/保真度评测.md](docs/保真度评测.md)，可用 `npm run eval:fidelity` 重新跑。

```powershell
npm test                    # 保真审查、few-shot、上下文完整性
npm run eval:fidelity       # 六问 × 全部人物，写入 test/results/
npm run materialize         # 把扁平人物档案幂等补齐为 Nuwa.skill 目录结构
```

人物生成流程借鉴 [Nuwa.skill](https://github.com/alchaincyf/nuwa-skill) 对价值观、心智模型、决策启发式和表达风格的整理方法，由项目后端实现。上游由 Huashu（花叔）以 MIT License 发布。[上游许可](https://github.com/alchaincyf/nuwa-skill/blob/main/LICENSE)

模型密钥由服务器读取。本地演示默认绑定 `127.0.0.1`。
