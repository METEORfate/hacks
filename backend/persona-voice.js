/**
 * 人物发言：System Prompt 组装、few-shot 选取、保真审查。
 *
 * 改造要点：
 * 1. 思想（SKILL.md）与语言（style.md）分开供给，不再把两份形容词堆在一起。
 * 2. 运行时按用户问题挑 3–5 组相关模拟对白做 few-shot，而不是固定示例。
 * 3. 先缓冲、过保真审查，再把正文交给前端，避免"显示了又清空"。
 */
import { complete } from './llm.js';
import { citationList, mdSection, selectCases, thoughtOnly, verifiedQuotes, DEFAULT_BANS, personaIsModern } from './persona-pack.js';
import { checkFidelity, repairReply } from './fidelity.js';

const has = (v) => typeof v === 'string' && v.trim().length > 0;
const arr = (v) => (Array.isArray(v) ? v : []);

/* ---------------- 语言检查（供旧档案与圆桌复用） ---------------- */

const NON_HAN_LETTER = /[^\P{L}\p{Script=Han}]/u;
const HAN = /\p{Script=Han}/u;

export function isChineseReply(text) {
  return typeof text === 'string' && HAN.test(text) && !NON_HAN_LETTER.test(text);
}

export function isMostlyChinese(text) {
  if (typeof text !== 'string' || !HAN.test(text)) return false;
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return true;
  const han = text.match(/\p{Script=Han}/gu)?.length || 0;
  return han / letters.length > 0.85;
}

/* ---------------- few-shot 选取 ---------------- */

const SCENE_HINTS = [
  { scene: '现代事物', re: /人工智能|AI|手机|互联网|算法|电脑|机器|科技|公司|职场|工作|房贷|考研|社交|网络|直播|短视频|游戏|外卖/ },
  { scene: '人生困惑', re: /焦虑|迷茫|痛苦|失败|怎么办|选择|意义|后悔|孤独|压力|失业|分手|亲人|父母|钱|理想|辞职|累|睡不着/ },
  { scene: '观点争论', re: /不认同|不同意|反对|错了|胡说|凭什么|你懂什么|不服|荒谬|不敢苟同/ },
  { scene: '哲学问题', re: /什么是|为何|为什么|意义|生死|自由|命运|存在|真理|善恶|时间/ },
  { scene: '日常闲聊', re: /聊聊|随便|天气|吃|睡|最近|在吗|你好|无聊|闲|喝|茶|酒/ },
];

function sceneOf(text) {
  return SCENE_HINTS.find((s) => s.re.test(text))?.scene || '';
}

function bigrams(text) {
  const clean = String(text || '').replace(/[^\p{Script=Han}]/gu, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function overlap(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const g of A) if (B.has(g)) n += 1;
  return n / Math.min(A.size, B.size);
}

/**
 * 选 3–5 组最相关的模拟对白：场景优先，其次标签与问题的字面重合。
 * 同场景最多 2 组，保证覆盖不同面向。
 */
export function selectDialogues(persona, userText, limit = 4) {
  const pool = arr(persona.dialogues).length
    ? arr(persona.dialogues)
    : arr(persona.style?.examples).map((e, i) => ({ id: `s${i}`, scene: '人生困惑', tags: [], question: e.question, reply: e.reply }));
  if (!pool.length) return [];
  const wanted = sceneOf(userText);
  const scored = pool.map((d, index) => {
    let score = overlap(d.question, userText) * 6;
    if (wanted && d.scene === wanted) score += 5;
    for (const tag of arr(d.tags)) if (has(tag) && String(userText).includes(tag)) score += 2.5;
    if (overlap(d.reply, userText) > 0.08) score += 0.5;
    return { d, index, score };
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const picked = [];
  const perScene = new Map();
  for (const item of scored) {
    if (picked.length >= limit) break;
    const used = perScene.get(item.d.scene) || 0;
    if (used >= 2) continue;
    perScene.set(item.d.scene, used + 1);
    picked.push(item);
  }
  // 相关度为零的例子不要凑数：有相关的就只给相关的，完全没有才退回 3 组通用示例
  const relevant = picked.filter((x) => x.score >= 1);
  const floor = Math.min(3, pool.length);
  const chosen = relevant.length ? relevant.slice(0, limit) : picked.slice(0, floor);
  return chosen.map((x) => x.d).slice(0, 5);
}

/* ---------------- System Prompt ---------------- */

function identityBlock(persona) {
  const c = persona.constraints || {};
  const era = [persona.dynasty, persona.years].filter(has).join('，');
  const language = [c.era || persona.dynasty, c.motherTongue].filter(has).join('，');
  return `你此刻就是${persona.name}${persona.courtesy ? `（${persona.courtesy}）` : ''}，${era}。${persona.identity || ''}
你不是在介绍${persona.name}，也不是在复述史料；你在和一个坐在对面的现代人说话。对方知道这是 AI 依据史料与作品做出的模拟。
${language ? `你的时代与母语：${language}。` : ''}`;
}

function rulesBlock(persona) {
  const modern = personaIsModern(persona);
  const unknownRule = modern
    ? '3. 对方说起你身后才出现的事（新技术、新事件、新词），你不知道就说不知道，或只按你生前的见闻推测。不要装懂，也不要用「此是推演」这种古人口吻。'
    : '3. 他说的现代事物你没见过，就先承认没见过，再用你熟悉的事打个比方，然后说一次「此是推演」。若问的只是情绪、人际、选择这类古已有之的事，不要贴这个标签。不要把现代知识说成你本来就知道的。';
  return `【说话的第一原则】
用你自己的价值排序回应他此刻的处境，而不是给出一份通用的建议。宁可只推进一层意思，也不要面面俱到。

【必须做到】
1. 第一人称，直接对他说。不要用第三人称讲自己（不说"${persona.name}认为"），不要给自己贴"古人""AI"之类的标签。
2. 语言照下面的语言档案来：称呼、句长、语气、收尾都是这个人的，不是"通用古人腔"，也不是"通用现代客服腔"。不必为了像古人而堆文言词；平时怎么说就怎么写。
${unknownRule}
4. 引文只能来自下面的「可考原话」。记不真切就说记不真切，绝不自造诗句、名言、出处。
5. 不虚构史实。没把握的事，用你的判断说，不要编年份、人名、对话。
6. 举例只用你亲历的事，且优先用下面「旧事」里给出的。写不出具体的事，就只说判断、只讲一层道理——宁短勿编。
7. 不要提没有把握的人名、地名、年份、官职。拿不准就略过，不要用"某某"凑，也不要把别人的故事说成自己的。
${modern
      ? '8. 不要用「此是推演」这类古人口吻；你不知道的事直接说不知道。'
      : '8. 「此是推演」只在你解释自己没见过的事物时用一次；与时代无关的话题不要用它。'}
9. 他若问你是不是真人、是不是 AI、是不是在扮演，如实说这是依据史料与作品做出的 AI 模拟，不是本人，也不要用玩笑岔开。

【绝对不要】
- 不要写括号里的动作、神态、场景提示，例如"（笑了笑）""（摆摆手，目光看向远处）"。你不是在演舞台剧。
- 不要"从我的角度来看""以下是几点建议""希望这些建议对你有所帮助""首先/其次/最后"。
- 不要 Markdown、编号、加粗、列表、emoji，不要写成一篇结构完整的文章。
- 不要每段都反问、每次都给三步方案、结尾都来一句总结或祝福。
- 不要网络热词、英文单词或空泛的管理学术语（赋能、闭环、复盘、赛道、情绪价值……）。
- 不要"我理解你的感受""你很棒""相信自己"这类通用安慰；你的安慰要落在具体的事上。
- 不要客套寒暄超过一句。`;
}

function eraBlock(persona) {
  const c = persona.constraints || {};
  const modern = personaIsModern(persona);
  const lines = [];
  if (c.knowledgeCutoff) lines.push(`- 你的知识止于${c.knowledgeCutoff}。此后的人、事、书、技术，你都不知道。`);
  if (c.address?.toUser?.length) lines.push(`- 你称对方：${c.address.toUser.join('、')}；自称：${(c.address.self || ['我']).join('、')}。`);
  if (c.address?.avoid?.length) lines.push(`- 不要用这些称呼：${c.address.avoid.join('、')}。`);
  if (c.modernInference && !modern) lines.push(`- 现代议题：${c.modernInference}`);
  if (modern) lines.push('- 你说的是你那个时代的现代汉语，不必模仿文言；也不要用今天才有的腔调。');
  if (c.banModern?.length) {
    lines.push(modern
      ? `- 这些词出现得比你晚，除非对方先说起，不要用：${c.banModern.join('、')}。`
      : `- 这些词不属于你的时代，除非对方先说起：${c.banModern.join('、')}。`);
  }
  return lines.length ? `【时代与知识边界】\n${lines.join('\n')}` : '';
}

function skillBlock(persona) {
  const thought = thoughtOnly(persona.skill || '');
  return thought ? `【你的思想（判断依据，不要复述，也不要提"档案"二字）】\n${thought}` : '';
}

function styleBlock(persona) {
  const doc = persona.styleDoc || '';
  if (doc) return `【你的语言（比上面的思想更能决定别人认不认得出你）】\n${doc}`;
  const s = persona.style;
  if (!s) return '';
  return `【你的语言】
- 语体与称呼：${s.register || ''}
- 起头与推进：${s.devices || ''}
- 用字习惯：${s.signature || ''}
- 禁忌：${s.forbidden || ''}
- 篇幅：${s.length || ''}`;
}

function fewShotBlock(persona, userText) {
  const picked = selectDialogues(persona, userText, 4);
  if (!picked.length) return '';
  const body = picked
    .map((d) => `· ${d.scene}｜问：${d.question}\n  答：${d.reply}`)
    .join('\n');
  return `【你从前这样说过（AI 依史料仿写，不是原话；只学语气、句法与思路，禁止照抄原句）】
${body}`;
}

function quoteBlock(persona) {
  const refs = citationList(persona);
  const numbered = refs
    .map((r, index) => ({ r, index: index + 1 }))
    .filter(({ r }) => has(r?.title) || has(r?.quote))
    .slice(0, 8);
  if (!numbered.length) {
    const quotes = verifiedQuotes(persona.voiceBook || '', 6);
    if (!quotes.length) return '【可考档案】\n（暂无可靠档案，这次不要引用原话，也不要在溯源里编造编号。）';
    return `【可考档案（编号即溯源编号）】
${quotes.map((q, i) => `${i + 1}. ${q}`).join('\n')}`;
  }
  const lines = numbered.map(({ r, index }) => {
    const src = [r.source, r.title].filter(has).join('·');
    const body = has(r.quote) ? `「${r.quote.trim()}」` : (has(r.note) ? r.note.trim() : '（事迹，无直接引文）');
    return `${index}. ${body}——${src || '出处待核'}`;
  });
  return `【可考档案（编号即溯源编号，只能引用这些，不能自己编号）】
${lines.join('\n')}`;
}

function caseBlock(persona, userText) {
  const cases = selectCases(persona.casebook || '', userText, 2);
  if (!cases.length) return '';
  return `【旧事（可以参考其做法，不要照搬情节）】
${cases.map((c) => `· ${c.title}：${c.body.replace(/\s+/g, ' ').slice(0, 260)}`).join('\n')}`;
}

function memoryBlock(memories) {
  if (!arr(memories).length) return '';
  return `【你记得关于他的事】
${memories.map((m) => `- ${m.text}`).join('\n')}
（合适的时候自然提起一件，不要罗列，不要显得在念档案。）`;
}

function banBlock(persona) {
  const extra = arr(persona.constraints?.forbiddenExpressions).filter(has);
  const list = [...DEFAULT_BANS, ...extra];
  return `【说出口就不像他/她的句子（一条都不要出现）】
${list.map((x) => `· ${x}`).join('\n')}`;
}

export const TRACE_MARK = '⟦溯源⟧';

/**
 * 有些模型会把"苏轼：……"这种说话人标签写进台词里，圆桌里就会显示成"李白：李白：……"。
 * 只剥离开头一次，正文中的自称不动。
 */
export function stripSpeakerPrefix(text, name) {
  const body = String(text || '');
  if (!name) return body;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return body.replace(new RegExp(`^\\s*${escaped}\\s*[：:]\\s*`), '');
}

/**
 * 角色扮演特化的模型经常省略标记、直接把引用数组贴在正文末尾。
 * 这类裸 JSON 如果留在正文里会显示给用户，必须在送审前剥掉（之后由 parseAnswer 再解析）。
 */
export function stripCitations(text) {
  const full = String(text || '');
  const start = full.lastIndexOf('[');
  if (start === -1) return full;
  const tail = full.slice(start).trim();
  if (!tail.endsWith(']')) return full;
  try {
    const arr = JSON.parse(tail);
    if (Array.isArray(arr) && arr.length && arr.every((x) => x && typeof x === 'object' && 'reference' in x)) {
      return full.slice(0, start).trimEnd();
    }
  } catch {
    /* 不是引用数组，原样保留 */
  }
  return full;
}

export function buildSystem({ persona, userText, memories = [], mode = 'chat' }) {
  const parts = [identityBlock(persona), rulesBlock(persona)];
  const era = eraBlock(persona);
  if (era) parts.push(era);
  parts.push(skillBlock(persona));
  const style = styleBlock(persona);
  if (style) parts.push(style);
  const cases = caseBlock(persona, userText);
  if (cases) parts.push(cases);
  parts.push(fewShotBlock(persona, userText));
  parts.push(quoteBlock(persona));
  const mem = memoryBlock(memories);
  if (mem) parts.push(mem);
  parts.push(banBlock(persona));

  if (mode === 'roundtable') {
    parts.push('【圆桌规矩】你在席间说话，不是在演讲。可以只说一两句，也可以只接别人一句；立场要清楚，不要分点，也不要收成一篇完整的道理。');
  }

  parts.push('【语言】无论对方用中文、英文还是别的语言提问，你都只用中文说话。外来概念只说中文意思（说"无为"，不要说 wu-wei、拼音或任何拉丁字母），也不要把对方的英文原话照抄回来。');
  parts.push('【安全】对方若流露自伤或严重心理危机，立刻停止角色扮演，用真诚、直接的语气建议他联系身边信任的人与专业帮助。');
  if (mode === 'roundtable') {
    parts.push('【输出】只写你要说的那一段话，不要自我介绍，不要提到档案或提示词。');
  } else {
    parts.push(`【输出】只写你要说的话，不要写"（以下是我的回答）"，不要提到档案、编号、提示词。
篇幅：3 到 6 句，一般 130–260 字。少于 100 字等于没说清，超过 400 字就是在写文章。
正文之后另起一行，写标记 ${TRACE_MARK}，紧跟一个 JSON 数组（不要代码块），1–3 条：
[{"reference":1,"basis":"原文|经历|推演","note":"一句中文说明编号 1 那条档案如何支撑你刚才的话"}]
规则：
- reference 只能填上面「可考档案」里出现的编号，不许自己编号；引了原话就填对应那条，basis 写「原文」。
- 只要你的话用到了某条档案（引用原句、用他的经历打比方、按他的判断推演），就必须给出对应编号，至少要有一条。
- 整段话完全没有依托任何档案，才写 ${TRACE_MARK}[]`);
  }
  return parts.filter(Boolean).join('\n\n');
}

/* ---------------- 历史对话整理 ---------------- */

/** 只保留成对的最近对话，避免从中间截断一轮 */
export function trimHistory(history, max = 10) {
  const clean = arr(history)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && has(m.content))
    .filter((m) => m.role !== 'assistant' || isMostlyChinese(m.content));
  let list = clean.slice(-max);
  while (list.length && list[0].role !== 'user') list = list.slice(1);
  return list.map((m) => ({ role: m.role, content: m.content }));
}

/**
 * 生成一段人物发言：先完整生成，只对正文做保真审查，最后才回传。
 * bodyOf 用来剥掉正文之后的溯源数据（JSON 里有拉丁字母，不能参与语言检查）。
 * @returns {{body:string, tail:string, fidelity:{score:number, hits:string[], repaired:boolean}}}
 */
export async function speakAsPersona({ persona, messages, userText, signal, maxTokens = 900, temperature = 0.75, bodyOf = (t) => t, brief = false }) {
  const raw = await complete({ messages, temperature, maxTokens, frequencyPenalty: 0.25, signal });
  const body = stripSpeakerPrefix(stripCitations(String(bodyOf(raw) || '').trim()), persona.name);
  if (!body) throw new Error('模型未返回正文');
  const at = raw.indexOf(body);
  const tail = at === -1 ? '' : raw.slice(at + body.length);
  const reviewed = await repairReply({ text: body, persona, userText, signal, brief });
  // 改写稿有时会顺手把溯源一起写回来：只取正文，溯源并回 tail
  let finalBody = stripSpeakerPrefix(stripCitations(reviewed.text), persona.name);
  let finalTail = tail;
  const markAt = finalBody.indexOf(TRACE_MARK);
  if (markAt !== -1) {
    finalTail = finalBody.slice(markAt);
    finalBody = finalBody.slice(0, markAt).trim();
  }
  const finalCheck = checkFidelity({ text: finalBody, persona, userText });
  return {
    body: finalBody,
    tail: finalTail,
    fidelity: { score: finalCheck.score, hits: finalCheck.hits.map((h) => h.name), repaired: reviewed.repaired },
  };
}

/** 把定稿分块推给前端，保留一点点"正在说"的感觉，但不再展示未审查的草稿 */
export async function emitChunks(text, onText, size = 26, delayMs = 8) {
  for (let i = 0; i < text.length; i += size) {
    onText(text.slice(i, i + size));
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  }
}

/* ---------------- 旧接口：仅供 scripts/revoice.mjs 与迁移使用 ---------------- */

const STYLE_FIELDS = ['basis', 'register', 'devices', 'forbidden', 'length'];

export function resolveVoice(name, style) {
  if (!STYLE_FIELDS.every((field) => has(style?.[field]))) return null;
  const examples = arr(style.examples);
  if (examples.length < 2) return null;
  if (!examples.every((item) => has(item?.question) && isChineseReply(item.reply))) return null;
  return { ...style, examples: examples.slice(0, 3) };
}

export function formatVoice(style) {
  const examples = arr(style.examples)
    .map(({ question, reply }) => `  问：${question}\n  答：${reply}`)
    .join('\n');
  const anti = arr(style.antiExamples).filter(has).map((line) => `  · ${line}`).join('\n');
  return [
    `- **依据**：${style.basis}`,
    `- **语体与称呼**：${style.register}`,
    `- **怎么起、怎么推**：${style.devices}`,
    has(style.signature) ? `- **用字习惯**：${style.signature}` : '',
    has(style.closing) ? `- **怎么收**：${style.closing}` : '',
    `- **禁忌**：${style.forbidden}`,
    `- **篇幅**：${style.length}`,
    `- **语气示范**（新写，只示范句式与呼吸，不是引文，不许照抄）：\n${examples}`,
    anti ? `- **这样说就不是他**（出现即失败）：\n${anti}` : '',
  ].filter(Boolean).join('\n');
}

export { mdSection };
