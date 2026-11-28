# 《草堂来信》后端 · AI 杜甫

按 [项目开发企划](../项目开发企划.md) 的「后端与内容」分工实现：单个聊天接口、杜甫角色卡、已核对诗句白名单、模型超时处理。

## 启动（Windows PowerShell）

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env   # 填入 LLM_API_KEY；联调可先设 LLM_MOCK=1
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

健康检查：

```powershell
curl.exe http://127.0.0.1:8000/health
# {"status":"ok","model_configured":true,"mock":false,"model":"deepseek-chat"}
```

## 环境变量（写在 `backend/.env`，已被 git 忽略）

| 变量 | 必填 | 说明 |
|---|---|---|
| `LLM_API_KEY` | 是 | OpenAI 兼容接口的主 Key |
| `LLM_API_KEY_BACKUP` | 否 | 429/5xx 时换用一次 |
| `LLM_BASE_URL` | 否 | 默认 `https://api.deepseek.com/v1`，需含 `/v1` |
| `LLM_MODEL` | 否 | 默认 `deepseek-chat` |
| `LLM_TIMEOUT_SECONDS` | 否 | 默认 `8`，超时直接 503 |
| `LLM_MOCK` | 否 | `1` = 本地剧本回复，供前端联调，不调用模型 |

## 接口契约

`POST /api/chat`，请求与响应均为 JSON，后端不存会话。

```json
{
  "history": [
    {"role": "user", "content": "下晚课时，食堂阿姨用纸板把门口的积水推开了。"},
    {"role": "assistant", "content": "水推到哪儿去了？你站在那里，可曾听见纸板擦地的声音？"}
  ],
  "message": "我离得远，没听见。只看见她的鞋尖湿了。"
}
```

```json
{
  "reply": "那就写你看得真切的鞋尖吧。门前的水给人推开了，她的鞋尖却还湿着。若只留一句，你想让读者先看见哪一样？",
  "source": {
    "title": "茅屋为秋风所破歌",
    "author": "杜甫",
    "quote": "床头屋漏无干处，雨脚如麻未断绝。"
  }
}
```

没有合适出处时 `source` 为 `null`。模型只返回诗句 id，原文由后端从白名单填入，避免错引。

### 错误

- 空输入 / 非法请求：`400`，`{"error":"暂时收不到回信，请重试"}`
- 模型不可用、超时、限流重试后仍失败：`503`，同一错误体

### 行为细节

- `history` 只接受 `user` / `assistant`，最多 20 条；后端取最近 12 条（6 轮）拼接。
- 模型超时 8 秒即返回 503，不做无限重试。
- 429 或 5xx 时，若配置了 `LLM_API_KEY_BACKUP`，换 Key 重试一次。
- 模型返回被解析为 `{"reply","source_id"}`；`source_id` 不在白名单一律按无出处处理。
- 当前为 JSON 接口（联调契约）。前端需按 40ms/字 逐字呈现，避免白屏等待。

## 前端联调

Vite 开发服务器把 `/api` 代理到本机后端：

```js
// vite.config.js
export default {
  server: {
    proxy: { '/api': 'http://127.0.0.1:8000' },
  },
};
```

前端独自开发时，后端设 `LLM_MOCK=1` 即可用固定剧本走通全部交互。

## 诗句白名单（已核对原文）

| id | 篇名 | 原文 |
|---|---|---|
| `chunye_xiyu` | 春夜喜雨 | 随风潜入夜，润物细无声。 |
| `maowu_pochu` | 茅屋为秋风所破歌 | 床头屋漏无干处，雨脚如麻未断绝。 |
| `maowu_guangsha` | 茅屋为秋风所破歌 | 安得广厦千万间，大庇天下寒士俱欢颜。 |
| `chunwang` | 春望 | 感时花溅泪，恨别鸟惊心。 |
| `yueye_huai` | 月夜忆舍弟 | 露从今夜白，月是故乡明。 |
| `lvye_shuhuai` | 旅夜书怀 | 星垂平野阔，月涌大江流。 |
| `wangyue` | 望岳 | 会当凌绝顶，一览众山小。 |
| `jiangnan_lijiunian` | 江南逢李龟年 | 正是江南好风景，落花时节又逢君。 |
| `jiangpan_duobu` | 江畔独步寻花 | 留连戏蝶时时舞，自在娇莺恰恰啼。 |
| `zeng_huaqing` | 赠花卿 | 锦城丝管日纷纷，半入江风半入云。 |
| `kezhi` | 客至 | 花径不曾缘客扫，蓬门今始为君开。 |
| `jueju` | 绝句 | 窗含西岭千秋雪，门泊东吴万里船。 |
| `denggao` | 登高 | 无边落木萧萧下，不尽长江滚滚来。 |
| `shihaoli` | 石壕吏 | 暮投石壕村，有吏夜捉人。 |

## 角色卡

完整 prompt 见 [`app/persona.py`](app/persona.py)。地基八条：

1. 每轮只问一个问题，回复不超过 60 字，问完就停。
2. 必须取用对方刚说过的具体词，不许换成同义词。
3. 不评价、不夸奖、不总结。
4. 对方用了「好像」「可能」「大概」时，先把不确定处问清。
5. 唐人口吻，称「君」，半文半白，不堆典故。
6. 不出现现代词。
7. 不代写诗句，除非对方明确要求。
8. 一轮之内不许出现两个问号。

追问三角度：听见了什么（声音）／你站在哪儿（位置）／那是几时（时刻）。观察法取材《春夜喜雨》与《茅屋为秋风所破歌》，均以 nuwa-skill 的「招式 + 心智模型」方式提炼，赛时用精简角色卡，不做完整蒸馏。

## 内容验收

```powershell
curl.exe -X POST http://127.0.0.1:8000/api/chat -H "Content-Type: application/json" -d "{\"history\":[],\"message\":\"下晚课时，食堂阿姨用纸板把门口的积水推开了。\"}"
```

三种不同校园观察各喂三轮，若追问分别落在「声音／位置／时刻」且句式不重复，人设即成立。
