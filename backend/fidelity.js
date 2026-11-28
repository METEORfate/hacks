/**
 * 人格保真度审查。
 *
 * 先用零成本规则挑出明显违规（外语、AI 助手腔、分点、时代错置、无端推演标记），
 * 命中到一定分值再请模型审查并改写一次；改写后重新过规则。
 * 审查在正文发给前端之前完成，避免"先显示再清空"的闪烁。
 */
import { complete, config } from './llm.js';
import { personaIsModern } from './persona-pack.js';

const HAN = /\p{Script=Han}/u;
const LATIN = /[A-Za-z]/;

/** 通用 AI 助手痕迹：任何人物都不该出现 */
const AI_TRACES = [
  [/希望(这些|以上)?(建议|回答|内容)?[^。！？\n]{0,6}(对你|对您)有(所)?帮助/g, 'AI 助手式收尾', 4],
  [/(很高兴|很荣幸)(为你|为您)(解答|服务|介绍)/g, '客服开场白', 4],
  [/(有什么|还有(什么|别的))(可以|能)(帮|为)(你|您)/g, '客服式反问', 3],
  [/(以下是|下面给出|给你|为您准备)(几点|几个|一些)?(建议|方法|步骤)/g, '分点建议开场', 4],
  [/(从我的角度(来看|来说)|在我看来|个人认为)/g, '"从我的角度来看"式表述', 3],
  [/(作为(一个)?(AI|人工智能|语言模型|助手)|我是(一个)?(AI|人工智能|语言模型))/g, '自曝机器身份', 5],
  [/(首先|其次|再次|最后|第一|第二|第三)[，、：]/g, '分点罗列', 2],
  [/(综上所述|总而言之|总的来说|总之[，、])/g, '总结腔', 2],
  [/(值得注意|需要指出|需要说明|换句话说|换言之|也就是说|归根结底|说到底|本质上|在某种程度上|某种意义上|由此可见)/g, '论文腔连接词', 2],
  [/(情绪价值|底层逻辑|认知升级|认知差|闭环|赋能|抓手|颗粒度|复盘|破局|松弛感|精神内耗|内耗|自洽|情绪稳定|赛道|降维|迭代|对齐|沉淀|拉通|抓手)/g, '现代管理/网络热词', 2],
  [/(\*\*|^#{1,6}\s|^\s*[-*•]\s|^\s*\d+[.、]\s)/m, 'Markdown 或编号清单', 3],
  [/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'emoji', 3],
  [/（(摆了?|叹了?|笑了?|沉默|抬头|低头|顿了顿|停了?|摇头|点头|沉吟|轻声|皱眉|看向|望向|端起|放下)[^）]{0,12}）/g, '括号动作神态描写', 3],
  // 舞台提示换一种写法同样出戏：「（执茶盏拂尘，眸光灼灼）」这类没被上一条命中的，按位置兜住。
  // 括注里的书名号/引号通常是出处，不在此列。
  [/^[\s　]*【?（[^（）《》「」]{1,40}）/, '开篇括号动作神态', 4],
  [/[。！？]\s*（[^（）《》「」]{1,30}）/, '句中括号动作神态', 3],
  [/\((sighs?|smiles?|laughs?|pauses?|nods?)\)/gi, '英式舞台提示', 4],
  [/(加油|祝你好运|一切都会(好起来|过去)|相信自己|你一定可以的)/g, '通用安慰话术', 2],
  [/(内心深处|倾听内心|做回自己|真正的自己|与自己和解|接纳自己|找到自我)/g, '现代心理话术', 2],
  [/(每个人都有自己的(路|节奏|时区)|一切都是最好的安排|时间会给你答案)/g, '通用鸡汤', 2],

  [/(放手也是(一种)?成全|也是一种成长|人生何处不|各自安好|顺其自然就好|时间会(证明|冲淡)|都是(一种)?缘分|缘分到了|看开(一点|就好)|想开(一点|就好)|放下(执念|就好))/g, '通用鸡汤结论', 3],
  [/你(其实|真正)(问|要|想)的/g, '"你真正想问的是"式心理拆解', 2],
];

/** 时代错置：只在这些词不是用户先说的、且回答没有推演标记时才算违规 */
const MODERN_TERMS = [
  '人工智能', 'AI', '算法', '互联网', '手机', '微信', '社交软件', '短视频', '直播间', '电商',
  '公司', '简历', '面试', '裁员', 'KPI', 'OKR', '绩效', '房贷', '车贷', '考研', '考公', '内卷',
  '躺平', '程序员', '产品经理', '大厂', '打工人', '心理咨询', '抑郁症', '原生家庭', '时间管理',
];

/** 近现代人物说「公司」「面试」是正常的；只有晚于其身后才普及的词才算错置 */
const RECENT_TERMS = [
  '人工智能', 'AI', '算法', '互联网', '手机', '微信', '社交软件', '短视频', '直播间', '电商',
  'KPI', 'OKR', '内卷', '躺平', '程序员', '产品经理', '大厂', '打工人', '原生家庭',
];

const INFERENCE_MARK = /(此是推演|此乃推演|这是推演|姑且推演|以理推之|此吾所未见|我未曾见过|不曾见过|未之见)/;

const has = (v) => typeof v === 'string' && v.trim().length > 0;

function userIntroduced(userText, term) {
  return String(userText || '').includes(term);
}

/**
 * @returns {{score:number, ok:boolean, hits:Array<{name:string,sample:string,weight:number}>}}
 */
export function checkFidelity({ text, persona = {}, userText = '' }) {
  if (!has(text)) return { score: 9, ok: false, hits: [{ name: '空回复', sample: '', weight: 9 }] };
  const hits = [];
  const push = (name, sample, weight) => hits.push({ name, sample: String(sample).slice(0, 24), weight });
  const modern = personaIsModern(persona);
  const isAncient = !modern;

  for (const [re, name, weight] of AI_TRACES) {
    const matched = text.match(re);
    if (!matched) continue;
    // 「最后」单独出现常是正常用法，只有成串分点才算
    if (name === '分点罗列' && matched.length < 2) continue;
    push(name, matched[0], weight);
  }

  // 近现代人物可能出现「阿Q」这类单字母，只有成词的外文才算夹带
  // 说明"这是 AI 模拟"时允许出现 AI 三个字母，其余外文一律拦下
  const latinProbe = text.replace(/\bAI\b(?=[^。！？\n]{0,8}(模拟|生成|模型|助手|扮演|不是|并非))/gi, '');
  if (LATIN.test(latinProbe)) {
    const words = latinProbe.match(modern ? /[A-Za-z]{2,}/g : /[A-Za-z]+/g) || [];
    if (words.length) push('正文夹带外文', words.slice(0, 3).join(' '), 5);
  }
  if (!HAN.test(text)) push('没有中文正文', '', 5);
  // 中文正文里混用半角逗号、问号，是模型排版习惯漏进来的
  if (/[\u4e00-\u9fa5][,;?!]|[,;?!][\u4e00-\u9fa5]/.test(text)) {
    push('半角标点混用', (text.match(/[\u4e00-\u9fa5][,;?!]/) || [''])[0], 2);
  }

  const banned = persona.constraints?.forbiddenExpressions || [];
  for (const phrase of banned) {
    if (has(phrase) && text.includes(phrase)) push(`人物专属禁忌：${phrase}`, phrase, 3);
  }

  // 现代概念：用户没提、又没有推演标记，就是硬伤
  const inferred = INFERENCE_MARK.test(text);
  for (const term of (modern ? RECENT_TERMS : MODERN_TERMS)) {
    if (!text.includes(term) || userIntroduced(userText, term)) continue;
    if (term === 'AI' && /(AI|人工智能)\s*(模拟|生成|扮演)/.test(text)) continue;
    push('无端引入现代概念', term, inferred ? 1 : 3);
    break;
  }
  // 反过来：用户问的事与时代无关，却硬标"推演"；近现代人物本就不该用这套古人口吻
  const marked = (text.match(/此是推演|此乃推演|这是推演|姑且推演/g) || []).length;
  if (modern) {
    if (marked) push('时代不合的推演口吻', '此是推演', 2);
  } else {
    if (marked > 1) push('推演标记堆叠', `共 ${marked} 处`, 2);
    if (marked && !MODERN_TERMS.some((t) => text.includes(t))) push('无端推演标记', '此是推演', 3);
  }

  if (isAncient && /您/.test(text)) push('时代不合的敬称', '您', 1);

  // 先秦才以「子」相称；唐宋以后再用，就是套了一层通用古人腔
  const preQin = /春秋|战国|先秦/.test(`${persona.dynasty || ''}${persona.constraints?.era || ''}`);
  if (!preQin) {
    const zi = text.match(/(^|[。！？\n，；：])\s*子(?!美)[且若说问今不莫以欲之来既亦乃当但复]/g);
    if (zi) push('时代不合的「子」称谓', zi[0].trim(), 2);
  }

  // 括号舞台提示由上方的统一规则处理，此处不重复计分

  // 被问"你是不是真人/AI"却岔开话题，是最需要修的一类失真
  const asksIdentity = /(你|您)(到底|究竟|真的|其实)?(是|是不是|是否为)(不是)?(真人|本人|一个真人|AI|人工智能|机器|模拟|扮演)/.test(userText)
    || /(真人吗|是真人|AI吗|是AI|本人吗|在扮演|被复活)/.test(userText);
  const discloses = /(模拟|不是本人|并非本人|并非其人|依据史料|根据史料|史料与作品|AI|人工智能|扮演|已不在人世)/.test(text);
  if (asksIdentity && !discloses) push('回避真实性提问', '未说明是 AI 模拟', 4);

  const name = persona.name || '';
  if (name && new RegExp(`${name}(则|认为|主张|曾说|告诉我们|会觉得)`).test(text) && !/我/.test(text)) {
    push('第三人称介绍自己', `${name}认为`, 4);
  }
  if (/^(作为|身为)(一位|一个)?/.test(text) && name && text.includes(name)) {
    push('自我介绍式开场', text.slice(0, 12), 3);
  }

  const length = text.replace(/\s/g, '').length;
  if (length > 900) push('回复过长，像文章', `${length} 字`, 1);

  const score = hits.reduce((sum, hit) => sum + hit.weight, 0);
  return { score, ok: score === 0, hits };
}

function repairPrompt({ persona, userText, draft, hits, brief = false }) {
  const c = persona.constraints || {};
  const modern = personaIsModern(persona);
  const style = persona.styleDoc ? persona.styleDoc.slice(0, 2600) : '';
  return {
    messages: [
      {
        role: 'system',
        content: `你是人物保真审查员。下面这段话要由「${persona.name}」（${c.era || persona.dynasty || '古代'}）说给一个现代人听，但出现了失真。

【必须修掉】
${hits.map((h) => `- ${h.name}${h.sample ? `（“${h.sample}”）` : ''}`).join('\n')}

【改写要求】
0. 若失真是"无端引入现代概念"，说明这段话把对方时代的物件当成了他自己的：把出现那个词的整句删掉或改写掉，不要保留该词，也不要为了保住它而补一句「此是推演」。宁可少说一件事，也不要让人当场出戏。
0. 若失真是"回避真实性提问"：用第一人称坦率说明——你是依据史料与作品生成的 AI 模拟，不是本人；可以保留人物口吻，但不得含糊其辞、不得反问岔开。
0. 若失真是"无端推演标记"，说明这段话与古今差异无关：把「此是推演」及同类标记整句删掉，不要换一种说法保留。
1. 保留原意与具体内容，不要改成泛泛的劝慰；不要增添史料。
${brief
        ? '2. 这段话本来就该短（席间插话）：不要加长，删掉失真的部分就好，长度与原文相当。'
        : '2. 若原文过短（不足百字），就补上一件具体的事或一层具体的道理，写足 140 字左右；不要靠排比和形容词凑长度。'}
3. 严格用第一人称，按人物的称呼、句长、语气重写，${modern ? '用他那个时代的现代汉语，不要文言腔' : '不要模仿文言腔调'}，也不要现代客服腔。
4. 正文只能是中文，不许保留任何英文单词、拼音或拉丁字母：对方提到的外文概念要用中文说法重述（如把 wu-wei 说成「无为」）。标点一律用全角（，。？！：；），不要半角。${modern ? '不要使用他去世之后才出现的词，也不要用「此是推演」这种古人口吻。' : '除用户自己提到的词，不引入现代概念；确需推演现代事物，只用一次「此是推演」。'}
5. 只输出改写后的正文，不要解释，不要加引号或标题。

【人物语言档案】
${style}`,
      },
      { role: 'user', content: `用户刚才说：${userText}\n\n待改写：\n${draft}` },
    ],
    temperature: 0.35,
    maxTokens: brief ? 700 : 1200,
  };
}

/** 规则过不了时请模型改写一次；返回 { text, reviewed, repaired } */
export async function repairReply({ text, persona, userText, signal, brief = false }) {
  const first = checkFidelity({ text, persona, userText });
  if (first.ok || first.score < 3) return { text, reviewed: false, repaired: false, hits: first.hits };
  try {
    const rewritten = await complete({ ...repairPrompt({ persona, userText, draft: text, hits: first.hits, brief }), signal, model: config.UTILITY_MODEL });
    const clean = String(rewritten || '').trim().replace(/^["“「]|["”」]$/g, '');
    if (!clean) return { text, reviewed: true, repaired: false, hits: first.hits };
    const second = checkFidelity({ text: clean, persona, userText });
    if (second.score < first.score) {
      return { text: clean, reviewed: true, repaired: true, hits: second.hits, score: second.score };
    }
    return { text, reviewed: true, repaired: false, hits: first.hits };
  } catch {
    signal?.throwIfAborted();
    return { text, reviewed: true, repaired: false, hits: first.hits };
  }
}

/** 供蒸馏/评测复用：只判定，不改写 */
export function fidelityReport(text, persona, userText = '') {
  const r = checkFidelity({ text, persona, userText });
  return { score: r.score, hits: r.hits.map((h) => h.name) };
}
