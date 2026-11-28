import 'dotenv/config';

const BASE = (process.env.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
const KEY = process.env.LLM_API_KEY || '';
const MODEL = process.env.LLM_MODEL || 'deepseek-chat';

if (!KEY) console.warn('[echoes] 未检测到 LLM_API_KEY，请检查 .env');

function endpoint(path) {
  // 兼容 https://api.openai.com/v1 这类带版本号的 base
  return BASE.endsWith('/v1') ? `${BASE}${path}` : `${BASE}/v1${path}`.replace('/v1/v1', '/v1');
}

async function request(body, signal) {
  const res = await fetch(endpoint('/chat/completions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({ model: MODEL, ...body }),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM ${res.status}: ${text.slice(0, 300)}`);
  }
  return res;
}

/** 流式调用，逐 token 回调，返回完整文本 */
export async function stream({ messages, temperature = 0.7, maxTokens = 1600, onToken, signal }) {
  const res = await request(
    { messages, temperature, max_tokens: maxTokens, stream: true },
    signal
  );
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const json = JSON.parse(payload);
        const delta = json.choices?.[0]?.delta?.content || '';
        if (delta) {
          full += delta;
          onToken?.(delta, full);
        }
      } catch {
        /* 忽略心跳等非 JSON 片段 */
      }
    }
  }
  return full;
}

/** 非流式调用，返回文本 */
export async function complete({ messages, temperature = 0.7, maxTokens = 1200 }) {
  const res = await request({ messages, temperature, max_tokens: maxTokens, stream: false });
  const json = await res.json();
  return json.choices?.[0]?.message?.content || '';
}

function extractJSON(raw) {
  let text = (raw || '').trim();
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('未找到 JSON');
  return JSON.parse(text.slice(start, end + 1));
}

/** 要求模型返回 JSON 对象，失败自动重试一次 */
export async function completeJSON({ messages, temperature = 0.4, maxTokens = 1600 }) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
    try {
      const raw = await complete({
        messages:
          i === 0
            ? messages
            : [
                ...messages,
                { role: 'user', content: '只输出一个合法的 JSON 对象，不要任何解释、不要 markdown 代码块。' },
              ],
        temperature: i === 0 ? temperature : 0.2,
        maxTokens,
      });
      return extractJSON(raw);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export const config = { MODEL, BASE };
