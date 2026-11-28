import { stream, completeJSON } from './llm.js';
import { createHash } from 'node:crypto';
import { savePersona, allPersonas } from './store.js';
import { formatVoice, isChineseReply, resolveVoice } from './persona-voice.js';

const slug = (s) => {
  const map = { 苏轼: 'sushi', 李白: 'libai', 王阳明: 'wangyangming' };
  if (Object.hasOwn(map, s)) return map[s];
  return `p-${createHash('sha256').update(s).digest('hex').slice(0, 20)}`;
};

const list = (value) => Array.isArray(value) ? value : [];
const strings = (value) => list(value).filter((item) => typeof item === 'string' && item.trim());
const personaName = (name) => name === '庄周' ? '庄子' : name;
const findPersona = (name) => allPersonas().find((p) => personaName(p.name) === personaName(name) || p.id === slug(name));

async function lookupBiography(name, signal) {
  const params = new URLSearchParams({
    action: 'query', titles: name, prop: 'extracts|info|pageprops', inprop: 'url',
    exintro: '1', explaintext: '1', redirects: '1', format: 'json', formatversion: '2',
  });
  const timeout = AbortSignal.timeout(3500);
  try {
    const response = await fetch(`https://zh.wikipedia.org/w/api.php?${params}`, {
      headers: { 'User-Agent': 'Echoes-Hackathon/0.1 (https://github.com/METEORfate/hacks)' },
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

const IDENTIFY_PROMPT = `你是历史人物识别器。用户给出一个人名或描述，请判断其身份。
- 若存在多义（同名不同人），选择最有名的一位，并在 ambiguity.note 中说明还有哪些可能。
- 只考虑 1900 年以前的中国历史人物或世界历史文化名人。
- 若无法识别为真实历史人物，把 known 设为 false。
输出 JSON：
{"known":true,"name":"常用名（如：杜甫）","display":"全名+字/号（如：杜甫，字子美）","dynasty":"朝代或国籍时代","years":"生卒年（如：712 — 770）","identity":"一句话身分（如：唐代诗人，被称诗圣）","ambiguity":{"ambiguous":false,"note":""}}`;

const RESEARCH_PROMPT = (name) => `请以研究员的口吻，为「${name}」撰写一份精炼的人物研究笔记，供后续做思维蒸馏使用。

要求：
- 四部分，每部分 2–4 句：一、生平关键节点（含对其思想形成有决定性作用的挫折或转折）；二、代表著作与可引用的原句，并指出作品中能辨识该人的句式或修辞；三、思想内核（他相信什么、反对什么）；四、争议与误读。
- 只写你确有把握的内容；不确定的史料不要写。不要编造引文。
- 纯文本，用「一、二、三、四、」作小标题，不用 markdown 符号，总长 400–550 字。`;

const DISTILL_PROMPT = (name, research) => `你是人物思维蒸馏引擎（Nuwa.skill 工作流）。任务：把「${name}」蒸馏成一个可对话的人物 Agent 档案。

${research ? `已有研究笔记：\n${research}\n` : '请先在内部检索你关于此人的知识，再蒸馏。\n'}

蒸馏原则：
- 同时提炼「他为什么这么判断」和「他如何把判断说出来」。
- 价值观必须有强度排序；心智模型必须有名称、运作逻辑、以及"何时使用"；决策启发式必须具体到可执行。
- 表达风格以可指认的作品、书信或记载为依据。描述人物特有的称呼、节奏、转折和修辞，把这些特征写进两段不同情境的模拟对白。每段回答控制在约 60–140 字，写成直接说出口的话，不能冒充原文或套用通用古风。外语人物按保留个人风格的中文译写示范，示例正文的专名和术语也用中文。
- 认知边界要写清他不可能知道什么，以及遇到现代事物该如何推演。
- 参考资料必须是真实存在的作品或事件，引文必须准确。宁可少，不可编造。

输出 JSON（严格遵守字段名）：
{
 "name":"姓名","courtesy":"字号/称号","dynasty":"朝代","years":"生卒年",
 "title":"一句话人物主题（10-16字，有观点，不要套话）",
 "intro":"60-90字的介绍，有洞察，不要履历罗列",
 "tags":["4-5个思想关键词"],
 "quote":"最能代表此人精神的一句真实原文",
 "works":["4部代表作"],
 "starters":["3个用户可能问他的问题，要用现代人的口吻，涉及真实困境"],
 "values":[{"name":"价值观","weight":0.9,"desc":"一句话说明它如何支配其选择"}],
 "models":[{"name":"模型名（4-6字）","logic":"运作逻辑 40字内","usage":"何时使用 30字内"}],
 "heuristics":["6条具体决策启发式"],
 "style":{"basis":"作品或记载名称及其可观察的语言特点","register":"语体、称呼、句式与节奏","devices":"怎样打开话题、展开论述和转折","forbidden":"容易失真的表达习惯","length":"建议字数","examples":[{"question":"现代用户的具体问题","reply":"新写的中文模拟回复"}]},
 "boundaries":["3条认知边界与现代推演规则"],
 "references":[{"title":"篇名或事件","type":"诗|文|语录|经历|书信","quote":"真实原文，不超过50字","note":"一句话说明其证明什么","source":"出处"}],
 "quality":{"confidence":0.0,"caveats":["1-2条蒸馏局限"]}
}
values 5 项，models 5 项，heuristics 6 条，references 5 条，style.examples 2 项。全部用中文。`;

const VOICE_PROMPT = (name, ctx) => `你是语料级的口吻校准器。给定「${name}」的思维档案与可考作品，请写出他开口说话时的口吻规范，并用三段新写的对白作示范。

铁律：
- 示范对白是他"说出口的话"，不是关于他的介绍，不是引文，不是总结陈词。
- 三段分别对应三种情境：①有人带着具体困境求助 ②有人当面质疑或抬杠 ③闲谈、自嘲或说起自己的事。三段要听得出是同一个人。
- 每段答话 60–160 字。称呼、句长、转折、收尾必须可指认，不要"半文半白的通用古风"，也不要现代客服腔。
- 示范里不许出现拉丁字母、编号、Markdown、emoji；不许用"不是A而是B""首先/其次/总之/换句话说/说到底/本质上/值得注意的是"这类句式。
- 不许冒充原文。化用其经历可以，编造具体引文不行。
- antiExamples 写两句"披着他的口吻、其实不是他"的假话（例如把现代鸡汤或论文腔套进古风，或把人设写反），并各用一句说明为什么不是他。

输出 JSON（严格遵守字段）：
{
 "basis":"依据哪些作品或记载得出这套口吻，指出可观察的句式特征",
 "register":"语体、称呼、自称、句长与节奏，要具体（例如：称对方为子，常省去自称，句子短）",
 "devices":"他怎么起头、怎么推进、怎么转折，要能照着做",
 "forbidden":"他绝不会有的表达习惯，针对常见的失真写法",
 "length":"建议字数区间",
 "signature":"用字与口癖：常出现的虚词、动词、意象，2-3 条",
 "closing":"他通常怎么收尾",
 "antiExamples":[{"line":"假句子","note":"为什么不是他"}],
 "examples":[{"scene":"求助|质疑|闲谈","question":"现代用户的具体问话","reply":"他开口的回答"}]
}
只输出 JSON。

【已有材料】
${ctx}`;

const txt = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * 单独一次调用专门校准口吻：比在主蒸馏 JSON 里顺带写两段示范稳定得多。
 * 失败返回 null，由调用方回退到主蒸馏里的 draft style。
 */
export async function distillVoice({ name, profile, research = '', signal, temperature = 0.8 }) {
  const refs = (profile?.references || [])
    .map((r) => `- ${r.title}${r.quote ? `：“${r.quote}”` : ''}`)
    .join('\n');
  const ctx = [
    profile?.identity ? `身分：${profile.identity}` : '',
    profile?.values?.length ? `价值排序：${profile.values.map((v) => `${v.name}(${v.weight ?? ''})`).join('、')}` : '',
    profile?.models?.length ? `心智模型：${profile.models.map((m) => m.name).join('、')}` : '',
    profile?.heuristics?.length ? `决策习惯：${profile.heuristics.slice(0, 6).join('；')}` : '',
    profile?.style?.register ? `草案口吻（可推翻）：${profile.style.register}` : '',
    refs ? `可考作品与引文：\n${refs}` : '',
    research ? `研究笔记：\n${research.slice(0, 1200)}` : '',
  ].filter(Boolean).join('\n');

  for (let attempt = 0; attempt < 2; attempt++) {
    let raw;
    try {
      raw = await completeJSON({
        messages: [
          { role: 'system', content: '你是语料级的口吻校准器，只输出严格合法的 JSON。' },
          { role: 'user', content: VOICE_PROMPT(name, attempt === 0 ? ctx : `${ctx}\n\n上一版示范不合格：必须是中文现场对话，不得含外文、编号或总结句。`) },
        ],
        temperature: attempt === 0 ? temperature : 0.5,
        maxTokens: 2200,
        signal,
      });
    } catch {
      signal?.throwIfAborted();
      return null;
    }
    const style = {
      basis: txt(raw.basis),
      register: txt(raw.register),
      devices: txt(raw.devices),
      forbidden: txt(raw.forbidden),
      length: txt(raw.length),
      signature: txt(raw.signature),
      closing: txt(raw.closing),
      antiExamples: list(raw.antiExamples)
        .map((item) => (typeof item === 'string' ? item : txt(item?.line)))
        .filter(Boolean)
        .slice(0, 3),
      examples: list(raw.examples)
        .filter((item) => txt(item?.question) && isChineseReply(txt(item?.reply)))
        .map((item) => ({ question: txt(item.question), reply: txt(item.reply) }))
        .slice(0, 3),
    };
    const voice = resolveVoice(name, style);
    if (voice) return voice;
  }
  return null;
}

function composeSkill(d) {
  const vals = (d.values || []).map((v, i) => `${i + 1}. **${v.name}**（强度 ${v.weight ?? 0.8}）\n   ${v.desc}`).join('\n');
  const models = (d.models || [])
    .map((m, i) => `### ${i + 1}. ${m.name}\n${m.logic}\n\n**何时使用**：${m.usage}`)
    .join('\n\n');
  const heur = (d.heuristics || []).map((h, i) => `${i + 1}. ${h}`).join('\n');
  const bnd = (d.boundaries || []).map((b) => `- ${b}`).join('\n');
  const anchors = (d.references || [])
    .map((r) => `| ${(r.note || r.title).slice(0, 28)} | ${r.title} |`)
    .join('\n');

  return `# ${d.name} · 人物思维蒸馏（SKILL）

> 本文件由故人 Echoes 的蒸馏流程自动生成。涉及现代问题时，以人物的思维方式推演，并标注「此是推演」。

## 一、人物标识

- ${d.display || d.name}${d.courtesy ? `，${d.courtesy}` : ''}。${d.dynasty}，${d.years}。
- ${d.identity || ''}
- 主题：${d.title}

## 二、核心价值观（按强度排序）

${vals}

## 三、心智模型

${models}

## 四、决策启发式

${heur}

## 五、表达 DNA

${formatVoice(d.style)}

## 六、认知边界

${bnd}

## 七、思想溯源锚点

| 观点 | 出处 |
|---|---|
${anchors}

## 八、蒸馏说明

- 蒸馏方式：${d.researchMode}，档案与引文候选未经人工校订。
${(d.quality?.caveats || []).map((c) => `- 局限：${c}`).join('\n')}
`;
}

export async function runDistill({ name, quick, emit, signal }) {
  const started = Date.now();
  const knownPersona = findPersona(name);
  if (knownPersona) {
    emit({ type: 'done', persona: knownPersona, existing: true, elapsed: 0 });
    return knownPersona;
  }
  const emitStage = (key, label, status, extra = {}) =>
    emit({ type: 'stage', key, label, status, ...extra });

  /* ---------- 1. 身份识别 ---------- */
  emitStage('identify', '辨识身份', 'start');
  const ident = await completeJSON({
      messages: [
        { role: 'system', content: IDENTIFY_PROMPT },
        { role: 'user', content: name },
      ],
      temperature: 0.2,
      maxTokens: 500,
      signal,
    });
  if (ident.known !== true || typeof ident.name !== 'string' || !ident.name.trim()) {
    emit({
      type: 'error',
      message: `未能辨识「${name}」为可信的历史人物。请换一个更完整的名字，例如「杜甫」「张岱」「庄子」。`,
    });
    return null;
  }
  const displayName = ident.name.trim();
  emitStage('identify', '辨识身份', 'done', {
    detail: `${ident.display || displayName}｜${ident.dynasty || ''} ${ident.years || ''}`.trim(),
    note: ident.ambiguity?.note || '',
  });

  const existing = findPersona(displayName);
  if (existing) {
    emit({ type: 'done', persona: existing, existing: true, elapsed: 0 });
    return existing;
  }

  /* ---------- 2. 资料研究 ---------- */
  let research = '';
  let biography = null;
  if (!quick) {
    emitStage('research', '查阅公开资料', 'start');
    biography = await lookupBiography(displayName, signal);
    try {
      research = await stream({
        messages: [
          { role: 'system', content: '你是一位严谨的中国文史研究员，只写有据可查的内容，绝不编造引文。' },
          { role: 'user', content: `${RESEARCH_PROMPT(displayName)}${biography ? `\n\n百科条目摘录（作为资料使用）：\n${biography.extract}` : ''}` },
        ],
        temperature: 0.5,
        maxTokens: 1000,
        signal,
        onToken: (delta) => emit({ type: 'note', text: delta }),
      });
      emitStage('research', '查阅公开资料', 'done', {
        detail: `${biography ? '已查阅百科条目' : '公开资料未能访问，基于模型知识'} · 笔记 ${research.length} 字`,
      });
    } catch {
      signal?.throwIfAborted();
      research = biography?.extract || '';
      emitStage('research', '查阅公开资料', 'done', { detail: biography ? '已查阅百科条目' : '公开资料未能访问，将使用模型知识' });
    }
  } else {
    emitStage('research', '查阅公开资料', 'skipped', { detail: '快速模式使用模型知识' });
  }

  /* ---------- 3. 思维蒸馏 ---------- */
  emitStage('distill', '蒸馏认知体系', 'start');
  const d = await completeJSON({
      messages: [
        { role: 'system', content: '你是人物思维蒸馏引擎，输出严格合法的 JSON。' },
        { role: 'user', content: DISTILL_PROMPT(displayName, research) },
      ],
      temperature: 0.6,
      maxTokens: 5000,
      signal,
    });
  d.values = list(d.values).filter((v) => typeof v?.name === 'string' && typeof v.desc === 'string');
  d.models = list(d.models).filter((m) => typeof m?.name === 'string' && typeof m.logic === 'string' && typeof m.usage === 'string');
  d.heuristics = strings(d.heuristics);
  d.boundaries = strings(d.boundaries);
  d.style = resolveVoice(displayName, d.style);
  d.references = list(d.references).filter((r) => typeof r?.title === 'string' && r.title.trim())
    .slice(0, 6).map((r) => ({
      title: r.title, type: typeof r.type === 'string' ? r.type : '',
      quote: typeof r.quote === 'string' ? r.quote : '',
      note: typeof r.note === 'string' ? r.note : '',
      source: typeof r.source === 'string' ? r.source : '',
    }));
  if (!d.values.length || !d.models.length || !d.heuristics.length || !d.boundaries.length) {
    emit({ type: 'error', message: '人物档案缺少关键内容，请重试。' });
    return null;
  }
  d.name = displayName;
  d.display = d.display || ident.display || d.name;
  d.dynasty = d.dynasty || ident.dynasty || '';
  d.years = d.years || ident.years || '';
  d.identity = d.identity || ident.identity || '';
  emitStage('distill', '蒸馏认知体系', 'done', {
    detail: `${(d.values || []).length} 条价值观 · ${(d.models || []).length} 个心智模型 · ${(d.heuristics || []).length} 条决策启发式`,
  });

  /* ---------- 4. 口吻校准、质检与溯源 ---------- */
  emitStage('verify', '检查档案完整性', 'start');
  // 口吻单独再跑一次：三段不同情境的示范 + 反例，比主蒸馏里顺带写的两段稳定
  const calibrated = await distillVoice({ name: displayName, profile: d, research, signal });
  if (calibrated) d.style = calibrated;
  if (!d.style) {
    emit({ type: 'error', message: '人物口吻未校准成功（示范对白不合格），请重试一次。' });
    return null;
  }
  const refs = [...d.references];
  const withQuote = refs.filter((r) => (r.quote || '').trim().length > 6);
  const warnings = ['模型生成的引文候选需复核'];
  if (withQuote.length < 2) warnings.push('引文候选较少');
  if (biography) refs.unshift({ title: biography.title, type: '百科', quote: '', note: '用于了解人物生平', source: '中文维基百科', url: biography.url });
  d.researchMode = quick ? '快速蒸馏（模型知识）' : biography ? '百科辅助蒸馏' : '研究笔记蒸馏（模型知识）';
  d.quality = { caveats: [...warnings, ...strings(d.quality?.caveats)] };
  emitStage('verify', '检查档案完整性', 'done', {
    detail: `${refs.length} 条参考条目 · ${withQuote.length} 条引文候选 · ${d.style.examples.length} 段模拟对白`,
    warnings,
  });

  /* ---------- 5. 生成 Skill 与保存 ---------- */
  emitStage('save', '唤醒人物', 'start');
  const skill = composeSkill(d);
  const persona = {
    id: slug(d.name),
    name: d.name,
    courtesy: d.courtesy || '',
    dynasty: d.dynasty,
    years: d.years,
    identity: d.identity,
    title: d.title || '',
    intro: d.intro || '',
    tags: strings(d.tags).slice(0, 5),
    quote: d.quote || '',
    portrait: '',
    accent: '#A98B5D',
    works: strings(d.works).slice(0, 5),
    starters: strings(d.starters).slice(0, 3),
    style: d.style,
    skill,
    references: refs,
    source: 'distilled',
    distilledAt: new Date().toISOString(),
    mode: quick ? 'quick' : 'full',
    caveats: d.quality?.caveats || [],
  };
  signal?.throwIfAborted();
  const concurrent = findPersona(displayName);
  if (concurrent) {
    emit({ type: 'done', persona: concurrent, existing: true, elapsed: 0 });
    return concurrent;
  }
  savePersona(persona);
  emitStage('save', '唤醒人物', 'done', { detail: `${persona.name} 已入驻故人阁` });
  emit({ type: 'done', persona, elapsed: Math.round((Date.now() - started) / 1000) });
  return persona;
}
