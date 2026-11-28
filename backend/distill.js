import { stream, completeJSON } from './llm.js';
import { createHash } from 'node:crypto';
import { savePersona, allPersonas } from './store.js';

const slug = (s) => {
  const map = { 苏轼: 'sushi', 李白: 'libai', 王阳明: 'wangyangming' };
  if (Object.hasOwn(map, s)) return map[s];
  return `p-${createHash('sha256').update(s).digest('hex').slice(0, 20)}`;
};

const list = (value) => Array.isArray(value) ? value : [];
const strings = (value) => list(value).filter((item) => typeof item === 'string' && item.trim());
const findPersona = (name) => allPersonas().find((p) => p.name === name || p.id === slug(name));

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
- 四部分，每部分 2–4 句：一、生平关键节点（含对其思想形成有决定性作用的挫折或转折）；二、代表著作与可引用的原句；三、思想内核（他相信什么、反对什么）；四、争议与误读。
- 只写你确有把握的内容；不确定的史料不要写。不要编造引文。
- 纯文本，用「一、二、三、四、」作小标题，不用 markdown 符号，总长 400–550 字。`;

const DISTILL_PROMPT = (name, research) => `你是人物思维蒸馏引擎（Nuwa.skill 工作流）。任务：把「${name}」蒸馏成一个可对话的人物 Agent 档案。

${research ? `已有研究笔记：\n${research}\n` : '请先在内部检索你关于此人的知识，再蒸馏。\n'}

蒸馏原则：
- 蒸馏的是「思想结构」，不是「语气模仿」。要能解释他为什么会这样判断，而不只是模仿他怎么说。
- 价值观必须有强度排序；心智模型必须有名称、运作逻辑、以及"何时使用"；决策启发式必须具体到可执行。
- 表达 DNA 要写清语体、手法、禁忌、建议长度。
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
 "style":{"register":"语体","devices":"常用手法","forbidden":"禁忌","length":"建议字数"},
 "boundaries":["3条认知边界与现代推演规则"],
 "references":[{"title":"篇名或事件","type":"诗|文|语录|经历|书信","quote":"真实原文，不超过50字","note":"一句话说明其证明什么","source":"出处"}],
 "quality":{"confidence":0.0,"caveats":["1-2条蒸馏局限"]}
}
values 5 项，models 5 项，heuristics 6 条，references 5 条。全部用中文。`;

function composeSkill(d) {
  const vals = (d.values || []).map((v, i) => `${i + 1}. **${v.name}**（强度 ${v.weight ?? 0.8}）\n   ${v.desc}`).join('\n');
  const models = (d.models || [])
    .map((m, i) => `### ${i + 1}. ${m.name}\n${m.logic}\n\n**何时使用**：${m.usage}`)
    .join('\n\n');
  const heur = (d.heuristics || []).map((h, i) => `${i + 1}. ${h}`).join('\n');
  const bnd = (d.boundaries || []).map((b) => `- ${b}`).join('\n');
  const st = d.style || {};
  const anchors = (d.references || [])
    .map((r) => `| ${(r.note || r.title).slice(0, 28)} | ${r.title} |`)
    .join('\n');

  return `# ${d.name} · 人物思维蒸馏（SKILL）

> 本文件由故人 Echoes 的蒸馏流程自动生成（快速蒸馏），使用约定：模型扮演的是**思想与语气**，不是史实数据库。凡史实之外的问题，必须以其思维方式推演，并标注「此是推演」。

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

- **语体**：${st.register || '文白相间，可读为先'}
- **手法**：${st.devices || '以生活细节作比喻'}
- **禁忌**：${st.forbidden || '不堆砌典故，不说空话'}
- **长度**：${st.length || '默认 150–350 字'}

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
      maxTokens: 3900,
      signal,
    });
  d.values = list(d.values).filter((v) => typeof v?.name === 'string' && typeof v.desc === 'string');
  d.models = list(d.models).filter((m) => typeof m?.name === 'string' && typeof m.logic === 'string' && typeof m.usage === 'string');
  d.heuristics = strings(d.heuristics);
  d.boundaries = strings(d.boundaries);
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

  /* ---------- 4. 质检与溯源 ---------- */
  emitStage('verify', '检查档案完整性', 'start');
  const refs = [...d.references];
  const withQuote = refs.filter((r) => (r.quote || '').trim().length > 6);
  const warnings = ['模型生成的引文候选需复核'];
  if (withQuote.length < 2) warnings.push('引文候选较少');
  if (biography) refs.unshift({ title: biography.title, type: '百科', quote: '', note: '用于了解人物生平', source: '中文维基百科', url: biography.url });
  d.researchMode = quick ? '快速蒸馏（模型知识）' : biography ? '百科辅助蒸馏' : '研究笔记蒸馏（模型知识）';
  d.quality = { caveats: [...warnings, ...strings(d.quality?.caveats)] };
  emitStage('verify', '检查档案完整性', 'done', {
    detail: `${refs.length} 条参考条目 · ${withQuote.length} 条引文候选`,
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
