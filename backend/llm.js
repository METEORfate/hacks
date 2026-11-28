import 'dotenv/config';

const BASE = (process.env.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
const KEY = process.env.LLM_API_KEY || '';
// 角色模型负责"说话"，工具模型负责结构化任务（溯源抽取、记忆、蒸馏、改写）。
// 角色扮演特化的模型往往拒绝出戏输出 JSON，这类任务必须换通用模型。
const MODEL = process.env.LLM_MODEL || 'deepseek-chat';
const UTILITY_MODEL = process.env.LLM_UTILITY_MODEL || MODEL;
const TIMEOUT_MS = 90_000;

if (!KEY) console.warn('[echoes] 未检测到 LLM_API_KEY，请检查 .env');

function endpoint(path) {
  // 兼容 https://api.openai.com/v1 这类带版本号的 base
  return BASE.endsWith('/v1') ? `${BASE}${path}` : `${BASE}/v1${path}`.replace('/v1/v1', '/v1');
}

async function request(body, signal, model = MODEL) {
  if (!KEY) throw new Error('未配置 LLM_API_KEY');
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(endpoint('/chat/completions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({ model, ...body }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`模型服务返回 HTTP ${res.status}${detail ? `（${detail.slice(0, 160)}）` : ''}`);
  }
  return res;
}

/** 流式调用，逐 token 回调，返回完整文本 */
export async function stream({ messages, temperature = 0.7, maxTokens = 1600, frequencyPenalty, presencePenalty, onToken, signal, model = MODEL }) {
  const body = { messages, temperature, max_tokens: maxTokens, stream: true };
  // 轻微的频率惩罚可压掉模型反复搬同一套句式（"不是…而是…"这类），不改变人物风格
  if (typeof frequencyPenalty === 'number') body.frequency_penalty = frequencyPenalty;
  if (typeof presencePenalty === 'number') body.presence_penalty = presencePenalty;
  const res = await request(body, signal, model);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let finished = false;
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
      if (!payload) continue;
      if (payload === '[DONE]') {
        finished = true;
        continue;
      }
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        /* 忽略心跳等非 JSON 片段 */
        continue;
      }
      if (json.error) throw new Error('模型服务中断流式响应');
      const choice = json.choices?.[0];
      if (choice?.finish_reason) finished = true;
      const delta = choice?.delta?.content;
      if (typeof delta === 'string' && delta) {
        full += delta;
        onToken?.(delta, full);
      }
    }
  }
  if (!finished) throw new Error('模型响应提前结束');
  if (!full.trim()) throw new Error('模型未返回正文');
  return full;
}

/** 非流式调用，返回文本 */
export async function complete({ messages, temperature = 0.7, maxTokens = 1200, frequencyPenalty, presencePenalty, signal, model = MODEL }) {
  const body = { messages, temperature, max_tokens: maxTokens, stream: false };
  if (typeof frequencyPenalty === 'number') body.frequency_penalty = frequencyPenalty;
  if (typeof presencePenalty === 'number') body.presence_penalty = presencePenalty;
  const res = await request(body, signal, model);
  const json = await res.json();
  return json.choices?.[0]?.message?.content || '';
}

/** 模型常在字符串里直接换行、留尾逗号：先修这些，再解析 */
export function repairJSON(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') continue;
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function extractJSON(raw) {
  let text = (raw || '').trim();
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('未找到 JSON');
  const body = text.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch {
    return JSON.parse(repairJSON(body));
  }
}

/** 要求模型返回 JSON 对象，失败自动重试一次。结构化任务默认走工具模型 */
export async function completeJSON({ messages, temperature = 0.4, maxTokens = 1600, signal, model = UTILITY_MODEL }) {
  let lastErr;
  for (let i = 0; i < 2; i++) {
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
        signal,
        model,
    });
    try {
      return extractJSON(raw);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

export const config = { MODEL, UTILITY_MODEL, BASE };
