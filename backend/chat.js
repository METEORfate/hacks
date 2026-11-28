import { completeJSON } from './llm.js';
import { traceSources } from './trace.js';
import {
  buildSystem, emitChunks, speakAsPersona, trimHistory, TRACE_MARK,
} from './persona-voice.js';
import { citationList } from './persona-pack.js';

export { TRACE_MARK };

function visibleBody(text, finished) {
  const index = text.indexOf(TRACE_MARK);
  if (index !== -1) return text.slice(0, index);
  if (!finished) {
    for (let size = TRACE_MARK.length - 1; size > 0; size--) {
      if (text.endsWith(TRACE_MARK.slice(0, size))) return text.slice(0, -size);
    }
  }
  return text;
}

export function parseAnswer(raw) {
  const text = String(raw || '');
  const idx = text.indexOf(TRACE_MARK);
  if (idx !== -1) {
    const answer = text.slice(0, idx).trim();
    const rest = text.slice(idx + TRACE_MARK.length).trim();
    let sources = [];
    try {
      const start = rest.indexOf('[');
      const end = rest.lastIndexOf(']');
      if (start !== -1 && end !== -1) sources = JSON.parse(rest.slice(start, end + 1));
    } catch {
      /* 解析失败则静默降级 */
    }
    return { answer, sources: Array.isArray(sources) ? sources.slice(0, 3) : [] };
  }
  // 兜底：模型省掉了标记，直接把引用数组贴在正文末尾
  const start = text.lastIndexOf('[');
  if (start !== -1) {
    const tail = text.slice(start).trim();
    if (tail.endsWith(']')) {
      try {
        const arr = JSON.parse(tail);
        if (Array.isArray(arr) && arr.length && arr.every((x) => x && typeof x === 'object' && 'reference' in x)) {
          return { answer: text.slice(0, start).trim(), sources: arr.slice(0, 3) };
        }
      } catch {
        /* 不是引用数组，按正文处理 */
      }
    }
  }
  return { answer: text.trim(), sources: [] };
}

/** 从一轮对话中提取值得长期记住的信息 */
export async function extractMemory(userText, signal) {
  try {
    const data = await completeJSON({
      messages: [
        {
          role: 'system',
          content:
            '你是记忆提取器。从对话中提取「关于用户本人」的、未来仍有价值的长期信息，例如兴趣、经历、处境、目标、困惑、价值观。不要提取寒暄、情绪化的一次性表达、或关于历史人物本身的知识。每条不超过40字，用第三人称"他/她"或直接陈述。没有值得记的就返回空数组。输出 JSON：{"memories":[{"text":"...","kind":"兴趣|经历|处境|目标|困惑|价值观"}]}',
        },
        { role: 'user', content: userText },
      ],
      temperature: 0.2,
      maxTokens: 400,
      signal,
    });
    return (data.memories || []).filter((m) => m && m.text).slice(0, 3);
  } catch {
    return [];
  }
}

/** 把引文编号映射回档案，推演类不展示原文 */
function collectSources(persona, citations) {
  const seen = new Set();
  const sources = [];
  const list = citationList(persona);
  for (const citation of citations) {
    const index = citation?.reference;
    const ref = Number.isInteger(index) ? list[index - 1] : null;
    if (!ref || seen.has(index)) continue;
    seen.add(index);
    sources.push({
      title: ref.title,
      source: ref.source,
      url: ref.url,
      quote: citation.basis === '推演' ? '' : ref.quote,
      basis: citation.basis === '推演' ? '推演' : (ref.quote ? '原文' : '经历'),
      note: typeof citation.note === 'string' ? citation.note.slice(0, 240) : '',
    });
  }
  return sources;
}

/**
 * 处理一次对话，通过 emit 输出 SSE 事件。
 * 顺序：生成 → 保真审查 → 定稿分块下发 → 溯源。前端不会看到被撤销的草稿。
 */
export async function runChat({ persona, history, userText, memories = [], memoryEnabled, emit, signal, minAnswerLength = 90 }) {
  const messages = [
    { role: 'system', content: buildSystem({ persona, userText, memories }) },
    ...trimHistory(history, 10),
    { role: 'user', content: userText },
  ];

  // 仅从用户当前消息提取记忆，与回答并行。
  const memoryPromise = memoryEnabled ? extractMemory(userText, signal) : Promise.resolve([]);

  const options = {
    persona,
    messages,
    userText,
    maxTokens: 1000,
    temperature: 0.8,
    signal,
    bodyOf: (text) => visibleBody(text, false),
  };

  let draft = await speakAsPersona(options);
  let parsed = parseAnswer(draft.body + draft.tail);

  // 过短的回复在演示里最伤：补写一次，取更长的那版
  if (minAnswerLength > 0 && parsed.answer.replace(/\s/g, '').length < minAnswerLength) {
    try {
      const retry = await speakAsPersona({
        ...options,
        messages: [
          ...messages,
          { role: 'system', content: '上一版过于简短。这次写足 150 字左右：先接住他的处境，再举一件下面「旧事」里给过的事（不要自己编新事），最后落到一个他能做的小动作上。不要写成清单，不要用括号写动作。' },
        ],
      });
      const alt = parseAnswer(retry.body + retry.tail);
      if (alt.answer.length > parsed.answer.length) {
        draft = retry;
        parsed = alt;
      }
    } catch {
      signal?.throwIfAborted();
    }
  }

  const { body, tail, fidelity } = draft;
  const { answer, sources: citations } = parsed;
  if (!answer) throw new Error('模型未返回对话正文');

  emit({ type: 'fidelity', ...fidelity });
  // 角色模型常常不吐溯源标记：正文先下发，引用由工具模型在后台补齐，不阻塞首字
  const tracePromise = citations.length
    ? Promise.resolve(citations)
    : traceSources({ persona, answer, userText, signal });
  await emitChunks(answer, (text) => emit({ type: 'delta', text }));

  const sources = collectSources(persona, await tracePromise);
  emit({ type: 'sources', items: sources });

  const memoryItems = await memoryPromise;
  return { answer, sources, memoryItems, fidelity };
}
