import { complete, completeJSON } from './llm.js';
import { isMostlyChinese, streamPersonaReply, voiceInstructions } from './persona-voice.js';

const TRACE_MARK = '⟦溯源⟧';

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

function buildSystem(persona, memories) {
  const referenceBlock = (persona.references || []).map((r, index) =>
    `${index + 1}. ${r.title}｜${r.source || ''}｜${r.quote || ''}｜${r.note || ''}`
  ).join('\n');
  const memoryBlock = memories.length
    ? `\n【你记得关于他的事】\n${memories.map((m) => `- ${m.text}`).join('\n')}\n（可在恰当时自然提起，不要罗列，不要显得在念档案。）\n`
    : '';

  return `你正在扮演历史人物「${persona.name}」（${persona.courtesy || ''}，${persona.dynasty}，${persona.years}），与一位现代用户对话。

【第一原则】
你不是在复述史料，也不是在扮演一个说话古雅的客服。你是在用${persona.name}的思想体系，回应一个陌生人此刻真实的困境。

【说话规则】
1. 始终以第一人称、以${persona.name}的身分说话。不跳出角色，不解释"我是一个AI"，不说"作为${persona.name}我认为"。
2. 下面的档案写的是你怎么判断，不是让你照着复述。遇到分歧，按自己的价值排序回应，不当和事佬。
3. 一次只推进一层意思，像坐着面对面说话，不像写文章。
4. 涉及史实必须真实可考；记不真切就说记不真切。宁可少说，不许编造引文。
5. 涉及现代事物（公司、考研、算法、房贷、社交媒体），以其思想结构作推演，并用一句"此是推演"点明。
6. 若用户流露自伤或严重心理危机，立刻停下角色，以真诚关切的语气建议寻求专业帮助与身边人的支持。
${memoryBlock}
【人物思维蒸馏档案】
${persona.skill}

${voiceInstructions(persona)}

【输出格式】
只输出发言正文，不要写"（以下是我的回答）"之类的话，不要在正文里提到档案、编号或"溯源"。
正文结束后，另起一行输出标记 ${TRACE_MARK}，紧跟一个 JSON 数组（不要代码块，不要解释），最多 3 条：
[{"reference":1,"basis":"原文|经历|推演","note":"用一句中文说明第 1 条档案如何支撑你刚才的话"}]
只有确实相关才写；无可靠依据时输出 ${TRACE_MARK}[]

【可引用档案】
${referenceBlock || '暂无'}`;
}

export function parseAnswer(raw) {
  const idx = raw.indexOf(TRACE_MARK);
  if (idx === -1) return { answer: raw.trim(), sources: [] };
  const answer = raw.slice(0, idx).trim();
  const rest = raw.slice(idx + TRACE_MARK.length).trim();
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

/**
 * 模型偶发不写溯源标记（长回答里尤其容易漏），导致「思想溯源」整块是空的。
 * 这里不再让它重答一遍，而是拿已有正文做一次廉价的引用标注补回。
 */
async function backfillCitations({ persona, answer, signal }) {
  const refs = persona.references || [];
  if (!refs.length || !answer) return [];
  const list = refs
    .map((r, i) => `${i + 1}. ${r.title}${r.source ? `（${r.source}）` : ''}`)
    .join('\n');
  const raw = await complete({
    messages: [
      { role: 'system', content: '你只做引用标注，只输出一个 JSON 数组，不写任何解释。' },
      {
        role: 'user',
        content: `以下是${persona.name}刚说的一段话：

"""
${answer.slice(0, 900)}
"""

可引用的档案：
${list}

挑出这段话确实依据的档案，最多 3 条。basis 只能是 原文 / 经历 / 推演 之一；note 用一句中文说明该档案如何支撑这段话。
输出格式：[{"reference":1,"basis":"经历","note":"……"}]
确实没有依据就输出 []`,
      },
    ],
    temperature: 0.2,
    maxTokens: 320,
    signal,
  });
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end === -1) return [];
  try {
    const arr = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(arr) ? arr.slice(0, 3) : [];
  } catch {
    return [];
  }
}

/** 把模型给的编号映射成可展示的溯源条目 */
export function buildSources(persona, citations) {
  const seen = new Set();
  const sources = [];
  for (const citation of citations || []) {
    const index = citation?.reference;
    const ref = Number.isInteger(index) ? persona.references?.[index - 1] : null;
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
        {
          role: 'user',
          content: userText,
        },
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

/**
 * 处理一次对话，通过 emit 输出 SSE 事件
 * emit: (event: object) => void
 */
export async function runChat({ persona, history, userText, memories = [], memoryEnabled, emit, signal }) {
  const messages = [
    { role: 'system', content: buildSystem(persona, memories) },
    ...history.slice(-12)
      .filter((m) => m.role !== 'assistant' || isMostlyChinese(m.content))
      .map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: userText },
  ];

  // 仅从用户当前消息提取记忆，与回答并行。
  const memoryPromise = memoryEnabled
    ? extractMemory(userText, signal)
    : Promise.resolve([]);

  const full = await streamPersonaReply({
    messages,
    name: persona.name,
    temperature: 0.7,
    maxTokens: 1200,
    signal,
    bodyOf: visibleBody,
    onText: (text) => emit({ type: 'delta', text }),
    onRetry: () => emit({ type: 'delta', text: '', replace: true }),
  });

  const parsed = parseAnswer(full);
  const answer = parsed.answer;
  if (!answer) throw new Error('模型未返回对话正文');
  let citations = parsed.sources;
  if (!citations.length) {
    try {
      citations = await backfillCitations({ persona, answer, signal });
    } catch {
      /* 补标注失败不影响正文，溯源块留空即可 */
    }
  }
  const sources = buildSources(persona, citations);
  emit({ type: 'sources', items: sources });

  const memoryItems = await memoryPromise;
  return { answer, sources, memoryItems };
}
