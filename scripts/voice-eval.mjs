/**
 * 口吻体检：同一道题问不同人物，检查「像不像他」和「彼此像不像」。
 * 用法：node scripts/voice-eval.mjs [人物名...]
 * 只看三项硬指标：AI 腔命中、外文残留、同题相似度。
 */
import 'dotenv/config';
import { allPersonas } from '../backend/store.js';
import { runChat } from '../backend/chat.js';
import { checkStyle } from '../backend/persona-voice.js';

const only = process.argv.slice(2);
const personas = allPersonas().filter((p) => !only.length || only.includes(p.name)).slice(0, 5);
const PROBES = [
  '同事靠关系升职了，我还有必要继续拼吗？',
  '我做的这份工作，说不出有什么意义，还要不要干下去？',
];

const bigrams = (text) => {
  const clean = text.replace(/[\s\p{P}]/gu, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
};
const similarity = (a, b) => {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const gram of A) if (B.has(gram)) hit += 1;
  return hit / new Set([...A, ...B]).size;
};

const rows = [];
for (const persona of personas) {
  for (const [index, question] of PROBES.entries()) {
    const started = Date.now();
    let answer = '';
    let error = '';
    try {
      const result = await runChat({ persona, history: [], userText: question, memories: [], emit: () => {} });
      answer = result.answer;
    } catch (e) {
      error = e.message;
    }
    const problems = checkStyle(answer);
    rows.push({
      name: persona.name,
      probe: index + 1,
      chars: answer.length,
      score: problems.score,
      hits: problems.hits.map((h) => h.name).join('、'),
      latin: /[A-Za-z]/.test(answer),
      secs: Math.round((Date.now() - started) / 100) / 10,
      answer,
      error,
    });
    console.log(`· ${persona.name}｜题${index + 1}｜${answer.length} 字｜${Date.now() - started}ms｜问题分 ${problems.score}${error ? `｜失败：${error}` : ''}`);
  }
}

console.log('\n人物        题  字数  口吻分  外文  耗时   主要问题');
for (const row of rows) {
  console.log(
    `${row.name.padEnd(6, '　')}  ${row.probe}  ${String(row.chars).padStart(4)}  ${String(row.score).padStart(5)}  ${(row.latin ? '有' : '无').padStart(3)}  ${String(row.secs).padStart(5)}s  ${row.hits || '—'}`
  );
}

for (const [index] of PROBES.entries()) {
  const same = rows.filter((r) => r.probe === index + 1 && r.answer);
  let worst = null;
  for (let i = 0; i < same.length; i++) {
    for (let j = i + 1; j < same.length; j++) {
      const sim = similarity(same[i].answer, same[j].answer);
      if (!worst || sim > worst.sim) worst = { a: same[i].name, b: same[j].name, sim };
    }
  }
  if (worst) {
    const pct = (worst.sim * 100).toFixed(1);
    const verdict = worst.sim > 0.22 ? '⚠ 太像，两个人的说法要分开' : '✓ 有区分度';
    console.log(`\n题${index + 1} 同题相似度最高：${worst.a} vs ${worst.b} = ${pct}%  ${verdict}`);
  }
}

const total = rows.reduce((sum, r) => sum + r.score, 0);
const avg = rows.length ? (total / rows.length).toFixed(2) : '0';
const latinCount = rows.filter((r) => r.latin).length;
console.log(`\n合计：${rows.length} 段，平均口吻问题分 ${avg}，外文残留 ${latinCount} 段，失败 ${rows.filter((r) => r.error).length} 段`);
process.exit(rows.some((r) => r.error || r.latin) ? 1 : 0);
