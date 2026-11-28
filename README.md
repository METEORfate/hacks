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
2. 用快速模式唤醒杜甫，查看实时进度和人物档案，再与杜甫对话。
3. 在千年圆桌邀请李白和王阳明讨论「该选稳定的工作，还是做喜欢的事？」。
4. 在对话中开启长期记忆，分享一个目标。随后可查看、修改或删除记忆。

[查看六分钟路演脚本](docs/路演脚本.md)

## 实现与数据

Express 同时提供页面和 API，使用 SSE 传送对话、唤醒阶段和圆桌发言。预置档案位于 `personas/`。新人物和记录写入 `backend/data/`，也可通过环境变量 `ECHOES_DATA_DIR` 指定其他位置。对话与长期记忆按浏览器 Cookie 和人物区分。长期记忆默认关闭，历史对话可单独清空。

对话模型通过编号选择相关档案条目，后端从档案读取引文和出处。`public/` 存放原生 JavaScript 界面和 AI 生成的水墨插画。

快速蒸馏使用模型知识。研究模式尝试读取中文维基百科人物条目，访问失败时会在进度中注明，并使用模型知识生成研究笔记。新人物的档案与引文候选需人工复核。界面标注 AI 模拟与现代议题推演。

人物生成流程借鉴 [Nuwa.skill](https://github.com/alchaincyf/nuwa-skill) 对价值观、心智模型、决策启发式和表达风格的整理方法，由项目后端实现。上游由 Huashu（花叔）以 MIT License 发布。[上游许可](https://github.com/alchaincyf/nuwa-skill/blob/main/LICENSE)

模型密钥由服务器读取。本地演示默认绑定 `127.0.0.1`。
