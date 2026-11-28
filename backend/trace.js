/**
 * 溯源抽取。
 *
 * 角色扮演特化的模型（如 qwen-flash-character）几乎不会按指令在正文后附 JSON 标记，
 * 一旦标记缺失，前端就看不到"这句话凭什么这么说"的依据，作品的核心卖点直接失效。
 * 这里把溯源拆成一次独立的工具模型调用：正文照常流式下发，引用由服务端在后台补出，
 * 并用编号白名单 + 长度截断做兜底，模型无法伪造档案里没有的出处。
 */
import { completeJSON } from './llm.js';

const BASES = new Set(['原文', '经历', '推演']);

function refLines(persona) {
  const refs = Array.isArray(persona.references) ? persona.references : [];
  return refs
    .map((ref, i) => {
      const quote = String(ref.quote || '').replace(/\s+/g, ' ').slice(0, 90);
      return `${i + 1}. ${ref.title || '未命名'}｜${ref.source || ''}${quote ? `｜原文：${quote}` : '｜（无原文，属生平经历）'}`;
    })
    .join('\n');
}

/**
 * @returns {Promise<Array<{reference:number,basis:string,note:string}>>}
 */
export async function traceSources({ persona, answer, userText, signal }) {
  const refs = Array.isArray(persona.references) ? persona.references : [];
  if (!refs.length || !answer) return [];
  try {
    const data = await completeJSON({
      messages: [
        {
          role: 'system',
          content: `你是引文核对员。下面是一份关于「${persona.name}」的编号档案，以及一段以第一人称扮演他/她说出的话。
请判断这段话里哪些内容确实有档案支撑，输出支撑它的档案编号。

判定尺度：
- 只有档案能直接支撑话里某个具体说法时才选，泛泛的价值观相近不算。
- 话里出现档案原句、明显化用原句、或复述档案记载的某段经历，才给"原文"或"经历"。
- 若只是把档案的思想套到现代议题上（如用"逝者如斯"谈跳槽），算"推演"。
- 宁可少给，不要凑数；一句都靠不上就返回空数组。

输出 JSON：{"citations":[{"reference":编号,"basis":"原文|经历|推演","note":"一句中文，指出话里哪一句由这条档案支撑"}]}，最多 3 条。`,
        },
        {
          role: 'user',
          content: `【编号档案】\n${refLines(persona)}\n\n【对方的问题】\n${userText}\n\n【他刚才的回答】\n${answer}`,
        },
      ],
      temperature: 0.1,
      maxTokens: 500,
      signal,
    });
    const list = Array.isArray(data.citations) ? data.citations : [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const index = Number(item?.reference);
      if (!Number.isInteger(index) || index < 1 || index > refs.length || seen.has(index)) continue;
      seen.add(index);
      const basis = BASES.has(item?.basis) ? item.basis : '推演';
      out.push({
        reference: index,
        basis,
        note: typeof item?.note === 'string' ? item.note.slice(0, 240) : '',
      });
      if (out.length >= 3) break;
    }
    return out;
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}
