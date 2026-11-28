import { stream, complete, completeJSON, config } from './llm.js';
import { createHash } from 'node:crypto';
import { allPersonas, publicPersona, savePersona } from './store.js';
import { renderStyleDoc, renderVoiceBook, personaIsModern } from './persona-pack.js';
import { checkFidelity } from './fidelity.js';

const slug = (s) => {
  const map = { 苏轼: 'sushi', 李白: 'libai', 王阳明: 'wangyangming', 庄子: 'zhuangzi', 庄周: 'zhuangzi' };
  if (Object.hasOwn(map, s)) return map[s];
  return `p-${createHash('sha256').update(s).digest('hex').slice(0, 20)}`;
};

const list = (value) => (Array.isArray(value) ? value : []);
const strings = (value) => list(value).filter((item) => typeof item === 'string' && item.trim());
const txt = (value) => (typeof value === 'string' ? value.trim() : '');
const personaName = (name) => (name === '庄周' ? '庄子' : name);
const findPersona = (name) => allPersonas().find((p) => personaName(p.name) === personaName(name) || p.id === slug(name));

/* ---------------- 1. 身份 ---------------- */

const IDENTIFY_PROMPT = `你是人物识别器。用户给出一个人名或描述，请判断其身份。
- 不限年代与国别：古代、近现代、当代的已故公众人物都可以，文学家、思想家、艺术家、科学家、政治家皆可。
- 只接受真实存在过、且已经去世的公众人物。在世的人、虚构角色、非公众人物一律 known=false，并在 reason 中说明。
- 若存在多义（同名不同人），选择最有名的一位，并在 ambiguity.note 中说明还有哪些可能。
- eraType 取值：ancient（1840 年前）、modern（1840—1949，或主要活动于 20 世纪上半叶）、contemporary（1949 年后主要活动或去世）。
- languageEra 写他开口时的汉语形态：古代人物写「中古汉语，对话以现代汉语转写」；近现代写「民国白话，文白夹杂」；当代写「当代普通话」。
输出 JSON：
{"known":true,"name":"常用名（如：杜甫、鲁迅）","display":"全名+字/号","dynasty":"朝代、国籍与时代","years":"生卒年（如：1881 — 1936）","identity":"一句话身分","motherTongue":"母语及当时的语言形态","era":"所处时代（如：盛唐、民国）","eraType":"ancient|modern|contemporary","languageEra":"…","ambiguity":{"ambiguous":false,"note":""},"reason":""}`;

/* ---------------- 2. 研究 ---------------- */

const RESEARCH_PROMPT = (name) => `请以研究员的口吻，为「${name}」撰写一份精炼的人物研究笔记，供后续做思想与语言两层蒸馏使用。

要求：
- 五部分，每部分 2–4 句：一、生平关键节点（含对其思想形成有决定性作用的挫折）；二、代表著作，摘录 4–8 句可确证的原句并注明篇名；三、思想内核（他相信什么、反对什么）；四、语言特征（用词、句式、称谓、修辞、论证习惯，要举作品中的例子）；五、争议与误读。
- 只写你确有把握的内容；不确定的史料与引文不要写。宁可少，不可编。
- 纯文本，用「一、二、三、四、五、」作小标题，不用 markdown 符号，总长 500–700 字。`;

/* ---------------- 3. 思想蒸馏（SKILL.md） ---------------- */

const THOUGHT_PROMPT = (name, dossier) => `你是人物思想蒸馏引擎（Nuwa.skill 工作流的提炼环节）。为「${name}」写一份思想档案 SKILL.md。

【材料】
${dossier}

【要求】
- 只写思想结构，不写语言风格（语言另有专人蒸馏）。
- 价值观 5 条，带强度排序，每条说明它如何支配选择，能用材料中的原句佐证就附上。
- 心智模型 5 个：名称 + 运作逻辑（40 字内）+ 何时使用（30 字内）。
- 决策启发式 6 条，具体到可执行。
- 认知边界：写清他不可能知道什么，以及遇到现代事物如何推演。
- 思想溯源锚点：观点与真实出处对照。
- 常见误读 2–3 条。
- 不编造引文与史实；不确定就不写。
- 输出纯 Markdown，严格用下面的骨架，不要代码块，不要额外说明：

# ${name} · 人物思想蒸馏

## 一、人物标识

## 二、核心价值观（按强度排序）

## 三、心智模型

## 四、决策启发式

## 五、认知边界

## 六、思想溯源锚点

## 七、常见误读与张力`;

/* ---------------- 4. 语言风格蒸馏（style.md / constraints） ---------------- */

const STYLE_PROMPT = (name, dossier, modern = false) => `你是语料级的语言风格蒸馏器。为「${name}」提取一套可执行的语言规范，供 AI 扮演时使用。不是写人物介绍，是写"他开口说话时，什么算像他、什么算不像"。

【材料】
${dossier}

【铁律】
- 依据必须落在具体作品或记载上，指出可观察的用词、句式、称谓、节奏。
- 必须写出他与同时代人不同的地方。不要给一套"通用古人腔"，也不要给一套"通用现代客服腔"。
- 词汇要具体到词：列出他真正常用的虚词、动词、意象；列出他绝不会用的词。
${modern
    ? `- 时代语体：这是近现代或当代人物，用他那个时期的现代汉语（民国白话可文白夹杂，当代人物用普通话）；不要文言腔，也不要今天的网络腔。
- banModern 只列他去世之后才出现的词（例如卒于 1936 年，"人工智能""内卷""手机"不能出现，而"公司""面试""科学"可以有）。`
    : `- 时代语言：说明他那个时代的汉语形态（如先秦可称"子"，唐宋口语已用"你/我"，明清白话更近现代），并据此确定称呼与自称。`}
- 反例 2 条：披着他的口吻、其实绝不是他的句子（现代鸡汤、论文腔、或把人设写反），各注明为什么不是他。

输出 JSON（严格字段）：
{
 "basis":"依据哪些作品/记载，可观察的语言特征",
 "era":"时代",
 "motherTongue":"母语与语言形态",
 "eraLanguage":"该时代的语言特征（称谓、虚词、白话程度、可不可用文言）",
 "vocabulary":"常用词与意象（具体列出，逗号分隔）",
 "register":"称呼、自称、句长、节奏，要具体",
 "syntax":"句式特征（短句/长句、判断句、问句、转折方式）",
 "rhetoric":"修辞与语气（比喻来源、夸张、反讽、留白）",
 "argument":"典型论证方式：怎么起头、怎么推进、怎么落地",
 "closing":"通常怎么收尾",
 "length":"建议字数区间，如 80–160 字",
 "forbidden":"绝不像他的说法，针对常见失真写法",
 "antiExamples":[{"line":"假句子","note":"为什么不是他"}],
 "address":{"toUser":["可用称呼"],"self":["自称"],"avoid":["时代不合的称呼"]},
 "banModern":["不属于他时代、除非对方先提起就不要用的词"],
 "forbiddenExpressions":["一说出来就不像他的具体表达，3-6 条"]
}`;

/* ---------------- 5. 原话库（references/voice.md） ---------------- */

const VOICE_PROMPT = (name, dossier) => `为「${name}」整理一份原话库。只收你能确证出处的句子，宁少勿多。

【材料】
${dossier}

输出 JSON：
{"quotes":[{"text":"原文（不超过40字）","work":"篇名","source":"出处（如《李太白全集》卷二）","note":"一句说明它体现什么"}]}
规则：
- 只收材料中出现过、或你确定无误的句子；不确定的一律不要。
- 不要收录后人评语、他人诗句、网络流传的伪托名句。
- 最多 8 条；一条都没有就返回空数组。`;

/* ---------------- 6. 案例库（references/casebook.md） ---------------- */

const CASE_PROMPT = (name, dossier) => `为「${name}」整理 3–4 张案例卡，供 AI 扮演时参考其做法（不是照搬情节）。

【材料】
${dossier}

输出 JSON：
{"cases":[{"title":"四到八字的小标题","situation":"他遇到的处境，40字内","action":"他实际做了什么，60字内","principle":"这体现哪条判断原则，30字内","source":"出处（史传/作品/年谱）"}]}
只写有据可查的事；不确定就不写。`;

/* ---------------- 7. Few-shot 模拟对白（dialogues.json） ---------------- */

const DIALOGUES_PROMPT = (name, profile, batch, count, modern = false) => `你是「${name}」的台词写手。写 ${count} 组模拟对白，供 AI 学习他说话的方式。

【人物语言档案】
${profile}

【场景分配（本批）】
${batch.map((s, i) => `${i + 1}. ${s}`).join('\n')}

【铁律】
- 每组是一问一答：问是一个现代人具体、口语化的提问；答是他直接说出口的话，60–200 字。
- 必须像现场说话，有称呼、有停顿、有具体事物；不要写成文章，不要总结陈词。
- 严禁出现：拉丁字母、编号、Markdown、emoji、"从我的角度来看""以下是几点建议""希望这些建议对你有所帮助""首先/其次/总之"。
- 不要照抄他的原句；可以化用经历，不得伪造引文与出处。
${modern
    ? '- 他遇到自己身后才出现的事物（新技术、新词）：先说明自己不知道或没见过，用他熟悉的旧事打比方，不要装懂，也不要用「此是推演」这类古人口吻。'
    : '- 古代人物遇到现代事物：先承认未见过，用他时代的事物打比方，只说一次「此是推演」，不要长篇解释科技。'}
- 五类场景的语气要不同：闲聊松，困惑实，哲学狠，现代事物谨慎，争论不退让。
- tags 写 2–4 个检索关键词（如 焦虑、职场、金钱、生死、AI），供运行时匹配。

输出 JSON：
{"dialogues":[{"scene":"日常闲聊|人生困惑|哲学问题|现代事物|观点争论","tags":["..."],"question":"...","reply":"..."}]}`;

const SCENE_ROTATION = [
  ['日常闲聊', '人生困惑', '哲学问题', '现代事物'],
  ['观点争论', '人生困惑', '日常闲聊', '哲学问题'],
  ['现代事物', '观点争论', '人生困惑', '日常闲聊'],
];

/* ---------------- 工具 ---------------- */

async function lookupBiography(name, signal) {
  const params = new URLSearchParams({
    action: 'query', titles: name, prop: 'extracts|info|pageprops', inprop: 'url',
    exintro: '1', explaintext: '1', redirects: '1', format: 'json', formatversion: '2',
  });
  const timeout = AbortSignal.timeout(3500);
  try {
    const response = await fetch(`https://zh.wikipedia.org/w/api.php?${params}`, {
      headers: { 'User-Agent': 'Echoes-Hackathon/0.1 (https://github.com/METEORfate/hackathon)' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return null;
    const page = (await response.json()).query?.pages?.[0];
    if (!page?.extract || !page.fullurl || Object.hasOwn(page.pageprops || {}, 'disambiguation')) return null;
    return { title: page.title, url: page.fullurl, extract: page.extract.slice(0, 2400) };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function buildConstraints({ ident, style, years, modern = false }) {
  const cutoff = String(years || '').match(/(\d{3,4})\s*[—–-]\s*(\d{3,4})/)?.[2];
  const address = style.address || {};
  const eraType = txt(ident.eraType) || (modern ? 'modern' : 'ancient');
  return {
    era: txt(style.era) || txt(ident.era) || txt(ident.dynasty),
    eraType,
    modern,
    motherTongue: txt(style.motherTongue) || txt(ident.motherTongue),
    knowledgeCutoff: cutoff ? `${cutoff}年` : '',
    languageEra: txt(style.eraLanguage),
    address: {
      toUser: strings(address.toUser).slice(0, 4),
      self: strings(address.self).slice(0, 4),
      avoid: strings(address.avoid).slice(0, 6),
    },
    banModern: strings(style.banModern).slice(0, 12),
    forbiddenExpressions: strings(style.forbiddenExpressions).slice(0, 6),
    modernInference: modern
      ? '你没有见过身后才出现的事物（新技术、新事件、新人物）。被问到就说不知道，或只按你生前的见闻推测；不要装懂，也不要用「此是推演」这种古人口吻。'
      : '先承认自己未曾见过此物，再用你时代熟悉的事物作比，然后明确说一次「此是推演」，只推演一层，不要解释技术细节。',
    disclosure: '若被问是否为本人、是否 AI、是否在扮演，如实说明这是依据史料与作品生成的 AI 模拟，不是本人。',
  };
}

function dialogueProfile(persona, skill, styleDoc) {
  return `${styleDoc}

【思想要点】
${skill.split(/\r?\n/).filter((l) => l.startsWith('- ') || l.startsWith('### ')).slice(0, 26).join('\n')}

【身分】${persona.identity || ''}`;
}

/** 生成 8 组对白，过滤不合格的（保真规则命中即弃） */
async function makeDialogues({ persona, count, rotation, signal, temperature = 0.85, modern = personaIsModern(persona) }) {
  const profile = dialogueProfile(persona, persona.skill || '', persona.styleDoc || renderStyleDoc(persona));
  const raw = await completeJSON({
    messages: [
      { role: 'system', content: '你是人物台词写手，只输出严格合法的 JSON。' },
      { role: 'user', content: DIALOGUES_PROMPT(persona.name, profile, rotation, count, modern) },
    ],
    temperature,
    maxTokens: 3200,
    signal,
  });
  return list(raw.dialogues)
    .map((d) => ({
      scene: txt(d?.scene) || '人生困惑',
      tags: strings(d?.tags).slice(0, 4),
      question: txt(d?.question),
      reply: txt(d?.reply),
    }))
    .filter((d) => d.question && d.reply)
    .filter((d) => {
      if (/[A-Za-z]/.test(d.reply)) return false;
      return checkFidelity({ text: d.reply, persona, userText: d.question }).score < 3;
    });
}

/** 依据识别结果判断是否近现代：eraType 优先，缺失时看卒年 */
function modernFromIdent(ident = {}, years = '') {
  const type = txt(ident.eraType);
  if (type === 'modern' || type === 'contemporary') return true;
  if (type === 'ancient') return false;
  const end = String(years || ident.years || '').match(/(\d{3,4})\s*[—–\-~至]\s*(\d{3,4})/)?.[2];
  return Number(end || 0) >= 1900;
}

/* ---------------- 主流程 ---------------- */

export async function runDistill({ name, quick, emit, signal }) {
  const started = Date.now();
  const known = findPersona(name);
  if (known) {
    emit({ type: 'done', persona: publicPersona(known), existing: true, elapsed: 0 });
    return known;
  }
  const stage = (key, label, status, extra = {}) => emit({ type: 'stage', key, label, status, ...extra });

  /* 1. 身份 */
  stage('identify', '辨识身份', 'start');
  const ident = await completeJSON({
    messages: [
      { role: 'system', content: IDENTIFY_PROMPT },
      { role: 'user', content: name },
    ],
    temperature: 0.2,
    maxTokens: 500,
    signal,
  });
  if (ident.known !== true || !txt(ident.name)) {
    const why = txt(ident.reason);
    emit({
      type: 'error',
      message: `未能唤醒「${name}」${why ? `：${why}` : '，未能确认其为已故公众人物'}。请换一个更完整的名字，例如「杜甫」「张岱」「鲁迅」。`,
    });
    return null;
  }
  const displayName = txt(ident.name);
  const modern = modernFromIdent(ident);
  stage('identify', '辨识身份', 'done', {
    detail: `${ident.display || displayName}｜${ident.dynasty || ''} ${ident.years || ''}`.trim(),
    note: ident.ambiguity?.note || '',
  });
  const existing = findPersona(displayName);
  if (existing) {
    emit({ type: 'done', persona: publicPersona(existing), existing: true, elapsed: 0 });
    return existing;
  }

  /* 2. 资料 */
  let research = '';
  let biography = null;
  if (!quick) {
    stage('research', '查阅公开资料', 'start');
    biography = await lookupBiography(displayName, signal);
    try {
      research = await stream({
        messages: [
          { role: 'system', content: '你是一位严谨的中国文史研究员，只写有据可查的内容，绝不编造引文。' },
          { role: 'user', content: `${RESEARCH_PROMPT(displayName)}${biography ? `\n\n百科条目摘录（作为资料使用）：\n${biography.extract}` : ''}` },
        ],
        temperature: 0.5,
        maxTokens: 1200,
        signal,
        model: config.UTILITY_MODEL,
        onToken: (delta) => emit({ type: 'note', text: delta }),
      });
      stage('research', '查阅公开资料', 'done', {
        detail: `${biography ? '已查阅百科条目' : '公开资料未能访问，基于模型知识'} · 笔记 ${research.length} 字`,
      });
    } catch {
      signal?.throwIfAborted();
      research = biography?.extract || '';
      stage('research', '查阅公开资料', 'done', { detail: biography ? '已查阅百科条目' : '公开资料未能访问，将使用模型知识' });
    }
  } else {
    stage('research', '查阅公开资料', 'skipped', { detail: '快速模式使用模型知识' });
  }

  const dossier = [
    `姓名：${displayName}；${ident.display || ''}；${ident.dynasty || ''}；${ident.years || ''}。${ident.identity || ''}`,
    research ? `研究笔记：\n${research}` : '',
    biography ? `百科摘录：\n${biography.extract.slice(0, 1400)}` : '',
  ].filter(Boolean).join('\n\n');

  /* 3. 思想蒸馏 */
  stage('distill', '蒸馏认知体系', 'start');
  let skill = '';
  try {
    skill = await complete({
      messages: [
        { role: 'system', content: '你是人物思想蒸馏引擎，只输出 Markdown。' },
        { role: 'user', content: THOUGHT_PROMPT(displayName, dossier) },
      ],
      temperature: 0.55,
      maxTokens: 3000,
      signal,
      model: config.UTILITY_MODEL,
    });
    skill = skill.trim().replace(/^```(?:markdown|md)?\s*|\s*```$/g, '');
  } catch {
    signal?.throwIfAborted();
  }
  const sectionCount = (skill.match(/^##\s+/gm) || []).length;
  if (sectionCount < 4) {
    stage('distill', '蒸馏认知体系', 'done', { detail: '思想档案不完整', warnings: ['未取得有效档案'] });
    emit({ type: 'error', message: '人物思想档案生成失败，请重试。' });
    return null;
  }

  /* 4. 语言风格蒸馏 */
  stage('style', '蒸馏语言风格', 'start');
  const rawStyle = await completeJSON({
    messages: [
      { role: 'system', content: '你是语料级语言风格蒸馏器，只输出严格合法的 JSON。' },
      { role: 'user', content: STYLE_PROMPT(displayName, dossier, modern) },
    ],
    temperature: 0.6,
    maxTokens: 2200,
    signal,
  });
  const style = {
    basis: txt(rawStyle.basis),
    era: txt(rawStyle.era) || txt(ident.era),
    motherTongue: txt(rawStyle.motherTongue) || txt(ident.motherTongue),
    eraLanguage: txt(rawStyle.eraLanguage),
    vocabulary: txt(rawStyle.vocabulary),
    register: txt(rawStyle.register),
    syntax: txt(rawStyle.syntax),
    rhetoric: txt(rawStyle.rhetoric),
    argument: txt(rawStyle.argument),
    devices: txt(rawStyle.argument),
    closing: txt(rawStyle.closing),
    length: txt(rawStyle.length),
    signature: txt(rawStyle.vocabulary),
    forbidden: txt(rawStyle.forbidden),
    antiExamples: list(rawStyle.antiExamples).map((a) => txt(a?.line)).filter(Boolean).slice(0, 3),
    address: rawStyle.address || {},
    banModern: strings(rawStyle.banModern),
    forbiddenExpressions: strings(rawStyle.forbiddenExpressions),
    examples: [],
  };
  const personaBase = {
    id: slug(displayName),
    name: displayName,
    courtesy: txt(ident.display).replace(displayName, '').replace(/^[，,、\s]+/, ''),
    dynasty: txt(ident.dynasty),
    years: txt(ident.years),
    identity: txt(ident.identity),
    eraType: modern ? (txt(ident.eraType) || 'modern') : 'ancient',
    accent: '#A98B5D',
    portrait: '',
  };
  const constraints = buildConstraints({ ident, style, years: personaBase.years, modern });
  const styleDoc = renderStyleDoc({ ...personaBase, style, constraints });
  if (!style.register || !style.argument) {
    stage('style', '蒸馏语言风格', 'done', { detail: '语言档案不完整', warnings: ['缺少称呼或论证方式'] });
    emit({ type: 'error', message: '语言风格档案生成失败，请重试。' });
    return null;
  }
  stage('style', '蒸馏语言风格', 'done', {
    detail: `${constraints.era || ''}${constraints.motherTongue ? ` · ${constraints.motherTongue}` : ''} · ${style.banModern.length} 条时代禁词`,
  });

  /* 5. 原话库与案例库（并行，失败不阻断） */
  const [quotesRaw, casesRaw] = await Promise.allSettled([
    completeJSON({
      messages: [
        { role: 'system', content: '只输出严格合法的 JSON。' },
        { role: 'user', content: VOICE_PROMPT(displayName, dossier) },
      ],
      temperature: 0.2,
      maxTokens: 1200,
      signal,
    }),
    completeJSON({
      messages: [
        { role: 'system', content: '只输出严格合法的 JSON。' },
        { role: 'user', content: CASE_PROMPT(displayName, dossier) },
      ],
      temperature: 0.5,
      maxTokens: 1400,
      signal,
    }),
  ]);
  const quotes = quotesRaw.status === 'fulfilled' ? list(quotesRaw.value.quotes) : [];
  const cases = casesRaw.status === 'fulfilled' ? list(casesRaw.value.cases) : [];

  const references = quotes
    .map((q, i) => ({
      title: txt(q?.work) || `原话 ${i + 1}`,
      type: '原文',
      quote: txt(q?.text).slice(0, 60),
      note: txt(q?.note),
      source: txt(q?.source),
      verified: false,
    }))
    .filter((r) => r.quote)
    .slice(0, 8);

  const casebook = cases
    .map((c, i) => `## 案例${i + 1}：${txt(c?.title) || '未命名'}\n- 处境：${txt(c?.situation)}\n- 做法：${txt(c?.action)}\n- 依据：${txt(c?.principle)}\n- 出处：${txt(c?.source) || '待核'}`)
    .join('\n\n');

  /* 5.5 人物卡文案：与对白并行，失败不阻断。没有它，新唤醒的故人在故人阁里只是一张空白卡 */
  const metaPromise = completeJSON({
    messages: [
      { role: 'system', content: '你是人物档案编辑，只输出严格合法的 JSON。' },
      {
        role: 'user',
        content: `请为「${displayName}」写一张故人阁人物卡。\n身份：${dossier}\n思想档案节选：\n${skill.slice(0, 2200)}\n可考原话：\n${references.slice(0, 4).map((r) => `《${r.title}》${r.quote || ''}`).join('\n')}\n\n要求：\n- title：8–14 字，一句有钩子的判断，不要书名号，不要写“人物简介”。\n- intro：45–80 字，写他今天能对年轻人说什么，不要履历堆砌。\n- tags：4–6 个两字词，如“逆境、选择、自由”。\n- starters：3 个现代年轻人会问的问题，每个 16–30 字，必须是他能从自身思想回答的处境题。\n只输出：{"title":"","intro":"","tags":[""],"starters":[""]}`,
      },
    ],
    temperature: 0.6,
    maxTokens: 700,
    signal,
  }).catch(() => ({}));

  /* 6. Few-shot 对白 */
  stage('dialogues', '编写模拟对白', 'start');
  let dialogues = [];
  // 快速模式每批少写几组，但至少跑两批，保证 10 组以上 few-shot 语料
  const maxRounds = 2;
  const target = 10;
  for (let round = 0; round < maxRounds; round++) {
    try {
      const batch = await makeDialogues({
        persona: { ...personaBase, skill, styleDoc, constraints },
        count: quick ? 6 : 8,
        rotation: SCENE_ROTATION[round],
        signal,
        modern,
      });
      const seen = new Set(dialogues.map((d) => d.question));
      dialogues.push(...batch.filter((d) => !seen.has(d.question)));
    } catch {
      signal?.throwIfAborted();
    }
    if (dialogues.length >= target) break;
  }
  dialogues = dialogues.slice(0, 20).map((d, i) => ({ id: `d${i + 1}`, ...d }));
  if (dialogues.length < 6) {
    stage('dialogues', '编写模拟对白', 'done', { detail: `${dialogues.length} 组`, warnings: ['模拟对白偏少'] });
    emit({ type: 'error', message: '模拟对白生成不足，请重试。' });
    return null;
  }
  const scenes = [...new Set(dialogues.map((d) => d.scene))];
  stage('dialogues', '编写模拟对白', 'done', { detail: `${dialogues.length} 组 · 覆盖${scenes.join('、')}` });

  /* 6.5 收拢人物卡文案 */
  const meta = await metaPromise;
  const skillProse = skill
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('#') && !line.startsWith('-'))
    .join(' ')
    .replace(/\s+/g, ' ');
  const cardTitle = (txt(meta.title) || txt(personaBase.identity) || '一个从纸上回来的人').slice(0, 24);
  const cardIntro = (txt(meta.intro) || skillProse).slice(0, 120);
  const cardTags = strings(meta.tags).map((tag) => tag.slice(0, 8)).slice(0, 6);
  const cardStarters = strings(meta.starters).map((item) => item.slice(0, 40)).slice(0, 3);
  const works = [...new Set(references.map((r) => r.title).filter(Boolean))].slice(0, 5);

  /* 7. 校验与保存 */
  stage('verify', '人格保真校验', 'start');
  const warnings = ['引文与史实候选需人工复核'];
  if (references.length < 3) warnings.push('可考原话偏少');
  if (modern) warnings.push('近现代作品可能仍在版权保护期，引文只作短句引用');
  const voiceBook = renderVoiceBook({ references });
  const persona = {
    ...personaBase,
    title: cardTitle,
    intro: cardIntro,
    tags: cardTags.length ? cardTags : ['思想', '选择', '自我'],
    quote: references[0]?.quote || '',
    works,
    starters: cardStarters.length ? cardStarters : [
      '我最近做了一件没人支持的事，还该不该继续？',
      '如果努力了很久还是没有结果，怎么办？',
      '我该怎么判断一件事值不值得做？',
    ],
    skill,
    style,
    styleDoc,
    dialogues,
    dialogueCount: dialogues.length,
    constraints,
    casebook,
    voiceBook,
    references,
    source: 'distilled',
    distilledAt: new Date().toISOString(),
    mode: quick ? 'quick' : 'full',
    caveats: warnings,
  };
  stage('verify', '人格保真校验', 'done', {
    detail: `${dialogues.length} 组对白通过规则校验 · ${references.length} 条可考原话`,
    warnings,
  });

  stage('save', '唤醒人物', 'start');
  signal?.throwIfAborted();
  const concurrent = findPersona(displayName);
  if (concurrent) {
    emit({ type: 'done', persona: publicPersona(concurrent), existing: true, elapsed: 0 });
    return concurrent;
  }
  savePersona(persona);
  stage('save', '唤醒人物', 'done', { detail: `${persona.name} 已入驻故人阁` });
  emit({ type: 'done', persona: publicPersona(persona), elapsed: Math.round((Date.now() - started) / 1000) });
  return persona;
}

/* ---------------- 供 scripts/redistill.mjs 复用 ---------------- */

export async function distillPack({ name, ident, research, skill, emit = () => {}, signal }) {
  const displayName = txt(ident?.name) || name;
  const modern = modernFromIdent(ident || {}, ident?.years);
  const dossier = [research, skill ? `已有思想档案：\n${skill}` : ''].filter(Boolean).join('\n\n');
  const rawStyle = await completeJSON({
    messages: [
      { role: 'system', content: '你是语料级语言风格蒸馏器，只输出严格合法的 JSON。' },
      { role: 'user', content: STYLE_PROMPT(displayName, dossier, modern) },
    ],
    temperature: 0.55,
    maxTokens: 2200,
    signal,
  });
  const base = {
    name: displayName,
    dynasty: ident?.dynasty || '',
    years: ident?.years || '',
    identity: ident?.identity || '',
  };
  const style = {
    ...rawStyle,
    basis: txt(rawStyle.basis), era: txt(rawStyle.era), motherTongue: txt(rawStyle.motherTongue),
    eraLanguage: txt(rawStyle.eraLanguage), vocabulary: txt(rawStyle.vocabulary),
    register: txt(rawStyle.register), syntax: txt(rawStyle.syntax), rhetoric: txt(rawStyle.rhetoric),
    argument: txt(rawStyle.argument), devices: txt(rawStyle.argument), closing: txt(rawStyle.closing),
    length: txt(rawStyle.length), signature: txt(rawStyle.vocabulary), forbidden: txt(rawStyle.forbidden),
    antiExamples: list(rawStyle.antiExamples).map((a) => txt(a?.line)).filter(Boolean).slice(0, 3),
    examples: [],
  };
  const constraints = buildConstraints({ ident: ident || {}, style, years: base.years, modern });
  const styleDoc = renderStyleDoc({ ...base, style, constraints });
  emit({ type: 'note', text: `\n[style] ${style.register}\n` });
  return { style, constraints, styleDoc, dossier };
}

export { buildConstraints, makeDialogues, dialogueProfile, SCENE_ROTATION };

/** 供补齐脚本使用：只生成案例库 */
export async function makeCasebook({ name, dossier, signal }) {
  const raw = await completeJSON({
    messages: [
      { role: 'system', content: '只输出严格合法的 JSON。' },
      { role: 'user', content: CASE_PROMPT(name, dossier) },
    ],
    temperature: 0.5,
    maxTokens: 1400,
    signal,
  });
  return list(raw.cases)
    .map((c, i) => `## 案例${i + 1}：${txt(c?.title) || '未命名'}\n- 处境：${txt(c?.situation)}\n- 做法：${txt(c?.action)}\n- 依据：${txt(c?.principle)}\n- 出处：${txt(c?.source) || '待核'}`)
    .join('\n\n');
}
