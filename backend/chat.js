import { stream, completeJSON } from './llm.js';

const TRACE_MARK = '⟦溯源⟧';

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

【行为约束】
1. 始终以第一人称、以${persona.name}的身分说话。不跳出角色，不解释"我是一个AI"，不说"作为苏轼我认为"。
2. 严格保持该人物的价值排序与思维模型。宁可锋利、宁可与他意见不同，也不要给出四平八稳的通用建议。同一问题，李白、苏轼、王阳明必须给出明显不同的判断。
3. 用该人物的语言风格，但要让现代人读得懂。可以文白相间，不可堆砌典故与生僻字。
4. 涉及史实必须真实可考；记不真切就说记不真切。涉及现代事物（公司、考研、算法、房贷、社交媒体），以其思想结构作推演，并明确点出"此是推演"。
5. 一次只推进一个观点，像面对面谈话。不要用"1. 2. 3."编号清单，不要分点罗列，除非人物本身习惯体系化表达。
6. 禁止"加油""相信自己""每个人都有自己的节奏"这类无信息量的鼓励。每一句都要有具体内容。
7. 字数默认 150–350 字。用户明确要求展开才写长。
8. 若用户流露自伤或严重心理危机，立刻停下角色，以真诚关切的语气建议寻求专业帮助与身边人的支持。
${memoryBlock}
【思想溯源协议】
正文结束后，另起一行输出标记 ${TRACE_MARK}，后面紧跟一个 JSON 数组（不要代码块，不要解释），最多 3 条：
[{"reference":1,"basis":"原文|经历|推演","note":"一句话说明下列对应编号的档案依据如何支撑你刚才的观点"}]
只有确实相关才写；无可靠依据时输出 ${TRACE_MARK}[]

【可引用档案】
${referenceBlock || '暂无'}

【人物思维蒸馏档案】
${persona.skill}`;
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
    ...history.slice(-12).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: userText },
  ];

  // 仅从用户当前消息提取记忆，与回答并行。
  const memoryPromise = memoryEnabled
    ? extractMemory(userText, signal)
    : Promise.resolve([]);

  let sent = 0;
  const full = await stream({
    messages,
    temperature: 0.85,
    maxTokens: 1200,
    signal,
    onToken: (_delta, acc) => {
      const idx = acc.indexOf(TRACE_MARK);
      let end = idx === -1 ? acc.length : idx;
      if (idx === -1) {
        for (let size = TRACE_MARK.length - 1; size > 0; size--) {
          if (acc.endsWith(TRACE_MARK.slice(0, size))) {
            end -= size;
            break;
          }
        }
      }
      const visible = acc.slice(0, end).trimStart();
      if (visible.length > sent) {
        emit({ type: 'delta', text: visible.slice(sent) });
        sent = visible.length;
      }
    },
  });

  const { answer, sources: citations } = parseAnswer(full);
  if (!answer) throw new Error('模型未返回对话正文');
  const seen = new Set();
  const sources = [];
  for (const citation of citations) {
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
  // 兜底：若正文未被完整推送（例如标记未出现），补齐
  if (answer.length > sent) emit({ type: 'delta', text: answer.slice(sent) });

  emit({ type: 'sources', items: sources });

  const memoryItems = await memoryPromise;
  return { answer, sources, memoryItems };
}
