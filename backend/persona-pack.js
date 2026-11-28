/**
 * 人物档案包（Nuwa.skill 结构）读写。
 *
 * personas/<id>/
 *   meta.json              卡面信息
 *   SKILL.md               思想蒸馏（价值观 / 心智模型 / 决策启发式 / 认知边界）
 *   style.md               语言风格蒸馏（时代母语 / 词汇 / 句式 / 修辞 / 论证 / 禁忌）
 *   dialogues.json         10–20 组模拟对白（few-shot 语料，标注场景）
 *   constraints.json       时代、语言、知识边界与禁用表达
 *   voice.json             结构化口吻（兼容旧档案，运行时以 style.md 为准）
 *   references/
 *     casebook.md          案例卡（处境—做法—依据—出处）
 *     voice.md             原话库（只收有出处的句子）
 *     references.json      结构化引文，供前端溯源
 */
import fs from 'node:fs';
import path from 'node:path';

const read = (p, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
};
const readText = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const has = (v) => typeof v === 'string' && v.trim().length > 0;
const arr = (v) => (Array.isArray(v) ? v : []);

/** 旧档案里的少数近现代人物，没有 modern 字段时兜底 */
const LEGACY_MODERN = /^(马克思|尼采|弗洛伊德)$/;

/**
 * 近现代人物判定：语言与时代约束要换一套规则。
 * 顺序：显式 modern 字段 → eraType → 卒年 ≥ 1900 → 旧档案名单。
 */
export function personaIsModern(persona = {}) {
  const c = persona.constraints || {};
  if (typeof c.modern === 'boolean') return c.modern;
  if (c.eraType === 'modern' || c.eraType === 'contemporary') return true;
  const years = String(persona.years || '');
  const span = years.match(/(\d{3,4})\s*(?:年)?\s*[—–\-~至]\s*(\d{3,4})/);
  if (span) return Number(span[2]) >= 1900;
  return LEGACY_MODERN.test(String(persona.name || ''));
}

/** 拆 markdown 的二级标题小节，供按节选取、避免中途截断 */
export function mdSections(md) {
  const out = [];
  const lines = String(md || '').split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    const hit = line.match(/^##\s+(.+?)\s*$/);
    if (hit) {
      current = { title: hit[1], body: [] };
      out.push(current);
    } else if (current) {
      current.body.push(line);
    }
  }
  return out.map((s) => ({ title: s.title, body: s.body.join('\n').trim() }));
}

export function mdSection(md, keyword) {
  return mdSections(md).find((s) => s.title.includes(keyword))?.body || '';
}

/** 去掉「表达 DNA」一节：语言风格改由 style.md 单独承载，避免重复与冲突 */
export function thoughtOnly(skill) {
  const sections = mdSections(skill);
  if (!sections.length) return String(skill || '').trim();
  const head = String(skill).split(/\r?\n##\s+/)[0].trim();
  const keep = sections.filter((s) => !/表达\s*DNA|表达风格|语言风格/.test(s.title));
  return [head, ...keep.map((s) => `## ${s.title}\n\n${s.body}`)].join('\n\n').trim();
}

/** 按关键词给案例卡打分，取前 n 个完整小节 */
export function selectCases(casebook, query, n = 2) {
  const sections = mdSections(casebook);
  if (!sections.length) return [];
  const grams = new Set();
  const clean = String(query || '').replace(/[^\p{Script=Han}]/gu, '');
  for (let i = 0; i < clean.length - 1; i++) grams.add(clean.slice(i, i + 2));
  const scored = sections.map((s, index) => {
    let score = 0;
    for (const g of grams) if (`${s.title}${s.body}`.includes(g)) score += 1;
    return { ...s, score, index };
  });
  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, n)
    .map((s) => ({ title: s.title, body: s.body }));
}

/** 原话库只取「可考原话」一节，且最多 n 条，绝不含误传 */
export function verifiedQuotes(voiceBook, n = 6) {
  const body = mdSection(voiceBook, '可考');
  if (!body) return [];
  return body
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('-'))
    .slice(0, n)
    .map((line) => line.replace(/^-\s*/, '').trim());
}

/**
 * 可引用档案 = references.json + 原话库里未被收录的句子。
 * 保证 references/voice.md 真的进入上下文，也能被溯源编号引用。
 */
export function citationList(persona) {
  const refs = arr(persona.references).filter((r) => has(r?.title) || has(r?.quote));
  const voice = String(persona.voiceBook || '');
  if (!voice) return refs;
  const quotes = verifiedQuotes(voice, 8);
  for (const line of quotes) {
    const hit = line.match(/^「(.+?)」\s*——\s*(.+)$/);
    if (!hit) continue;
    const [, quote, source] = hit;
    if (refs.some((r) => has(r.quote) && (r.quote.includes(quote) || quote.includes(r.quote)))) continue;
    refs.push({ title: source.split(/[·（(]/)[0] || source, type: '原文', quote, source, verified: true });
  }
  return refs;
}

export const DEFAULT_BANS = [  '作为一个人工智能', '作为一个AI', '我是AI', '我是语言模型', '作为一个助手',
  '希望这些建议对你有所帮助', '希望以上内容对你有帮助', '很高兴为你解答', '有什么可以帮到你',
  '以下是几点建议', '以下几点建议', '从我的角度来看', '从我的角度来说',
];

export function readPack(dir) {
  const meta = read(path.join(dir, 'meta.json'));
  if (!meta) return null;
  const refDir = path.join(dir, 'references');
  const styleDoc = readText(path.join(dir, 'style.md'));
  const rawDialogues = read(path.join(dir, 'dialogues.json'), []);
  const dialogues = arr(rawDialogues)
    .filter((d) => has(d?.question) && has(d?.reply))
    .map((d, i) => ({
      id: d.id || `d${i + 1}`,
      scene: has(d.scene) ? d.scene.trim() : '日常闲聊',
      tags: arr(d.tags).filter(has).slice(0, 6),
      question: d.question.trim(),
      reply: d.reply.trim(),
      note: has(d.note) ? d.note.trim() : '',
    }));
  const constraints = read(path.join(dir, 'constraints.json'), {}) || {};
  const style = read(path.join(dir, 'voice.json')) || meta.style || null;
  const references = read(path.join(refDir, 'references.json'), read(path.join(dir, 'references.json'), [])) || [];
  return {
    ...meta,
    id: meta.id || path.basename(dir),
    skill: readText(path.join(dir, 'SKILL.md')),
    styleDoc,
    style,
    dialogues,
    constraints,
    casebook: readText(path.join(refDir, 'casebook.md')),
    voiceBook: readText(path.join(refDir, 'voice.md')),
    references,
  };
}

function writeIfChanged(file, content) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** 把 style 对象渲染成 style.md（人读与模型读都用这一份） */
export function renderStyleDoc(persona) {
  const s = persona.style || {};
  const c = persona.constraints || {};
  const bullets = [
    ['时代与母语', [c.era || persona.dynasty, c.motherTongue].filter(Boolean).join('，')],
    ['语言时代特征', s.eraLanguage || c.languageEra],
    ['常用词汇', s.vocabulary],
    ['称呼与自称', s.register],
    ['句式与节奏', s.syntax],
    ['修辞与语气', s.rhetoric],
    ['典型论证方式', s.argument || s.devices],
    ['怎么收尾', s.closing],
    ['篇幅', s.length],
    ['绝不像他的说法', s.forbidden],
  ];
  const lines = [`# ${persona.name} · 语言风格蒸馏`, '', `> 依据：${s.basis || '（见档案）'}`];
  if (c.knowledgeCutoff) lines.push(`> 知识截止：${c.knowledgeCutoff}`);
  lines.push('');
  for (const [label, value] of bullets) {
    if (!value) continue;
    lines.push(`- **${label}**：${value}`);
  }
  const anti = arr(s.antiExamples).filter(has);
  if (anti.length) {
    lines.push('', '## 反例（出现即失真）');
    anti.forEach((line) => lines.push(`- ${line}`));
  }
  lines.push('', '## 说明', '本文描述的是说话方式，不是史料；示范对白见 dialogues.json，属 AI 仿写，不是人物原话。');
  return lines.join('\n');
}

export function renderVoiceBook(persona) {
  const lines = [`# ${persona.name} · 原话库`, '', '> 只收有出处的句子；「待核」表示未经原书校勘，不得当作定本。', '', '## 可考原话'];
  const refs = arr(persona.references).filter((r) => has(r?.quote));
  if (!refs.length) lines.push('- （暂无可靠引文，运行时不得引用原话）');
  for (const r of refs) {
    const src = [r.source, r.title].filter(has).join('·');
    lines.push(`- 「${r.quote.trim()}」——${src || '出处待核'}${r.verified === false ? '（待核）' : ''}`);
  }
  lines.push('', '## 使用规则', '- 只能引用本节列出的句子；记不真切就说记不真切。', '- 不得把模拟对白、转述或后人评语说成他的原话。');
  return lines.join('\n');
}

/**
 * 写入人物包。generated=true 时写入数据目录，preset 直接写 personas/。
 * 目录内不再保留旧版扁平 JSON，避免两份档案打架。
 */
export function writePack(dir, persona) {
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  const meta = { ...persona };
  for (const key of ['skill', 'styleDoc', 'dialogues', 'constraints', 'casebook', 'voiceBook', 'references', 'style', 'source']) {
    delete meta[key];
  }
  writeIfChanged(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  writeIfChanged(path.join(dir, 'SKILL.md'), String(persona.skill || '').trim() + '\n');
  writeIfChanged(path.join(dir, 'style.md'), (persona.styleDoc || renderStyleDoc(persona)).trim() + '\n');
  if (persona.style) writeIfChanged(path.join(dir, 'voice.json'), JSON.stringify(persona.style, null, 2));
  // fictional 标记：这些是 AI 依史料仿写的台词，不是人物原话
  const dialogues = arr(persona.dialogues).map((d) => ({ ...d, fictional: true }));
  writeIfChanged(path.join(dir, 'dialogues.json'), JSON.stringify(dialogues, null, 2));
  writeIfChanged(path.join(dir, 'constraints.json'), JSON.stringify(persona.constraints || {}, null, 2));
  writeIfChanged(path.join(dir, 'references', 'references.json'), JSON.stringify(arr(persona.references), null, 2));
  writeIfChanged(path.join(dir, 'references', 'voice.md'), (persona.voiceBook || renderVoiceBook(persona)).trim() + '\n');
  if (persona.casebook) writeIfChanged(path.join(dir, 'references', 'casebook.md'), persona.casebook.trim() + '\n');
  return dir;
}
