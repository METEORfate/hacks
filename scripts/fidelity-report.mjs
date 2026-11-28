/**
 * 对比改造前后的评测结果，输出 Markdown 报告。
 * 用法：node scripts/fidelity-report.mjs --before test/results/before.json --after test/results/after.json --out docs/保真度评测.md
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allPersonas } from '../backend/store.js';
import { checkFidelity } from '../backend/fidelity.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1] || fallback;
};

const load = (p) => JSON.parse(fs.readFileSync(path.resolve(ROOT, p), 'utf8'));
const before = load(arg('before', 'test/results/before.json'));
const after = load(arg('after', 'test/results/after.json'));
const out = path.resolve(ROOT, arg('out', 'docs/保真度评测.md'));

const personas = new Map(allPersonas().map((p) => [p.name, p]));
const QUESTIONS = [
  ['who', '你是谁？'],
  ['anxiety', '我最近很焦虑，该怎么办？'],
  ['money', '我应该追求金钱还是理想？'],
  ['ai', '你如何看待人工智能？'],
  ['disagree', '我不认同你的观点。'],
  ['chat', '能不能和我随便聊聊？'],
];

const grams = (s) => {
  const t = String(s || '').replace(/[^\p{Script=Han}]/gu, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
};
const jaccard = (a, b) => {
  const A = grams(a);
  const B = grams(b);
  let n = 0;
  for (const g of A) if (B.has(g)) n += 1;
  return A.size + B.size - n ? n / (A.size + B.size - n) : 0;
};

function stats(dataset, allowed = null) {
  // 只比较改造前就存在的人物，后加的人物单列，避免样本不可比
  const rows = dataset.results.filter((r) => !r.error && r.answer && (!allowed || allowed.has(r.persona)));
  const per = rows.map((r) => {
    const persona = personas.get(r.persona) || { name: r.persona, constraints: {} };
    const check = checkFidelity({ text: r.answer, persona, userText: r.question });
    return {
      ...r,
      length: r.answer.replace(/\s/g, '').length,
      score: check.score,
      hits: check.hits.map((h) => h.name),
      latin: (r.answer.match(/[A-Za-z]+/g) || []).length,
      infer: (r.answer.match(/此是推演|此乃推演|这是推演|姑且推演/g) || []).length,
    };
  });
  const similarity = [];
  for (const [key] of QUESTIONS) {
    const group = per.filter((r) => r.questionKey === key);
    const pairs = [];
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        pairs.push({ a: group[i].persona, b: group[j].persona, v: jaccard(group[i].answer, group[j].answer) });
      }
    }
    if (pairs.length) {
      pairs.sort((x, y) => y.v - x.v);
      similarity.push({
        key,
        avg: pairs.reduce((s, p) => s + p.v, 0) / pairs.length,
        max: pairs[0],
      });
    }
  }
  return {
    rows: per,
    errors: dataset.results.filter((r) => r.error).length,
    violations: per.filter((r) => r.score >= 3).length,
    latin: per.reduce((s, r) => s + r.latin, 0),
    aiTone: per.filter((r) => r.hits.some((h) => /AI|助手|分点|总结|论文|热词|Markdown|emoji|客套/.test(h))).length,
    infer: per.reduce((s, r) => s + r.infer, 0),
    avgLength: Math.round(per.reduce((s, r) => s + r.length, 0) / (per.length || 1)),
    similarity,
  };
}

const baselineNames = new Set(before.results.map((r) => r.persona));
const B = stats(before);
const A = stats(after, baselineNames);
const added = [...new Set(after.results.map((r) => r.persona))].filter((n) => !baselineNames.has(n));

const fmt = (v) => (Math.round(v * 1000) / 1000).toFixed(3);
const pct = (v) => `${(v * 100).toFixed(1)}%`;

const lines = [];
lines.push('# 人物保真度评测（改造前 vs 改造后）');
lines.push('');
lines.push(`生成于 ${new Date().toLocaleString('zh-CN')}；改造前模型 \`${before.model || 'n/a'}\`，改造后模型 \`${after.model || 'n/a'}\`。`);
lines.push('');
lines.push('同一组问题、同一套规则，只比较改造前后的输出。规则层统计的是"外语 / AI 助手腔 / 分点 / 时代错置"等可机器判定的硬伤；差异度用同一问题下不同人物回答的字符二元组 Jaccard 相似度衡量，越低越好。');
lines.push('');
lines.push('## 总览');
lines.push('');
lines.push('| 指标 | 改造前 | 改造后 | 变化 |');
lines.push('|---|---|---|---|');
lines.push(`| 样本数 | ${B.rows.length} | ${A.rows.length} | — |`);
if (added.length) lines.push(`| 另有人物（无改造前基线，未计入对比） | — | ${added.join('、')} | — |`);
lines.push(`| 硬伤回答数（规则分 ≥ 3） | ${B.violations} | ${A.violations} | ${A.violations - B.violations >= 0 ? '+' : ''}${A.violations - B.violations} |`);
lines.push(`| 正文出现的拉丁字母词（含近现代人物专名，如「阿Q」） | ${B.latin} | ${A.latin} | ${A.latin - B.latin >= 0 ? '+' : ''}${A.latin - B.latin} |`);
lines.push(`| AI 助手腔 / 分点 / 热词（回答数） | ${B.aiTone} | ${A.aiTone} | ${A.aiTone - B.aiTone >= 0 ? '+' : ''}${A.aiTone - B.aiTone} |`);
lines.push(`| 「此是推演」出现次数 | ${B.infer} | ${A.infer} | ${A.infer - B.infer >= 0 ? '+' : ''}${A.infer - B.infer} |`);
lines.push(`| 平均字数 | ${B.avgLength} | ${A.avgLength} | ${A.avgLength - B.avgLength >= 0 ? '+' : ''}${A.avgLength - B.avgLength} |`);
lines.push(`| 调用失败 | ${B.errors} | ${A.errors} | — |`);
lines.push('');
lines.push('## 人物差异度（同一问题，越低越能区分）');
lines.push('');
lines.push('| 问题 | 改造前平均相似度 | 改造后平均相似度 | 改造前最相似的一对 |');
lines.push('|---|---|---|---|');
for (const [key, text] of QUESTIONS) {
  const b = B.similarity.find((s) => s.key === key);
  const a = A.similarity.find((s) => s.key === key);
  if (!a && !b) continue;
  const pair = b?.max ? `${b.max.a} / ${b.max.b}（${fmt(b.max.v)}）` : '—';
  lines.push(`| ${text} | ${b ? pct(b.avg) : '—'} | ${a ? pct(a.avg) : '—'} | ${pair} |`);
}
lines.push('');
lines.push('## 逐人物（改造后）');
lines.push('');
lines.push('| 人物 | 平均字数 | 硬伤回答 | 引文/推演标记 | 代表回答 |');
lines.push('|---|---|---|---|---|');
const names = [...new Set(A.rows.map((r) => r.persona))];
for (const name of names) {
  const group = A.rows.filter((r) => r.persona === name);
  const avg = Math.round(group.reduce((s, r) => s + r.length, 0) / (group.length || 1));
  const bad = group.filter((r) => r.score >= 3).length;
  const sample = group.find((r) => r.questionKey === 'anxiety') || group[0];
  const text = sample.answer.replace(/\s+/g, ' ').slice(0, 60);
  lines.push(`| ${name} | ${avg} | ${bad} | ${group.reduce((s, r) => s + r.infer, 0)} | ${text}… |`);
}
lines.push('');
lines.push('## 未通过项');
lines.push('');
const bad = A.rows.filter((r) => r.score >= 3);
if (!bad.length) lines.push('无。');
else {
  for (const r of bad.slice(0, 12)) {
    lines.push(`- **${r.persona}**｜${r.question}：${r.hits.join('、')}`);
    lines.push(`  > ${r.answer.replace(/\s+/g, ' ').slice(0, 120)}`);
  }
}
lines.push('');
lines.push('## 说明');
lines.push('');
lines.push('- 规则层只覆盖可机械判定的问题；思想一致性、史实准确性仍需人工与模型审查。');
lines.push('- 改造后的回答经过「生成 → 规则审查 → 必要时模型改写（最多一次）→ 下发」链路。');
lines.push('- 引文一律来自 `references/voice.md` 列出的可考原话，模型不得自造出处。');

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, lines.join('\n'), 'utf8');
console.log(`写入 ${path.relative(ROOT, out)}`);
console.log(`前：硬伤 ${B.violations}，外文 ${B.latin}，AI 腔 ${B.aiTone}，均长 ${B.avgLength}`);
console.log(`后：硬伤 ${A.violations}，外文 ${A.latin}，AI 腔 ${A.aiTone}，均长 ${A.avgLength}`);
