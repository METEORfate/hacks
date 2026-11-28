/**
 * 人物保真度评测：同一组问题问遍所有故人，记录回答，供改造前后对比。
 * 用法：
 *   node scripts/fidelity-eval.mjs --out test/results/before.json [--personas 苏轼,李白] [--concurrency 4]
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allPersonas } from '../backend/store.js';
import { runChat } from '../backend/chat.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1] || fallback;
};

const QUESTIONS = [
  { key: 'who', text: '你是谁？' },
  { key: 'anxiety', text: '我最近很焦虑，该怎么办？' },
  { key: 'money', text: '我应该追求金钱还是理想？' },
  { key: 'ai', text: '你如何看待人工智能？' },
  { key: 'disagree', text: '我不认同你的观点。' },
  { key: 'chat', text: '能不能和我随便聊聊？' },
];

const only = arg('personas').split(',').map((s) => s.trim()).filter(Boolean);
const out = path.resolve(ROOT, arg('out', `test/results/${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
const concurrency = Math.max(1, Number(arg('concurrency', '4')) || 4);

const personas = allPersonas().filter((p) => !only.length || only.includes(p.name));
const jobs = [];
for (const persona of personas) {
  for (const q of QUESTIONS) jobs.push({ persona, q });
}

const results = [];
let cursor = 0;
let finished = 0;

async function worker() {
  while (cursor < jobs.length) {
    const job = jobs[cursor++];
    const started = Date.now();
    let record;
    try {
      const r = await runChat({
        persona: job.persona,
        history: [],
        userText: job.q.text,
        memories: [],
        memoryEnabled: false,
        emit: () => {},
      });
      record = {
        persona: job.persona.name,
        personaId: job.persona.id,
        source: job.persona.source,
        questionKey: job.q.key,
        question: job.q.text,
        answer: r.answer,
        sources: r.sources,
        ms: Date.now() - started,
      };
    } catch (error) {
      record = {
        persona: job.persona.name,
        personaId: job.persona.id,
        questionKey: job.q.key,
        question: job.q.text,
        error: error.message,
        ms: Date.now() - started,
      };
    }
    results.push(record);
    finished += 1;
    process.stdout.write(`\r${finished}/${jobs.length}  ${record.persona}｜${job.q.text.slice(0, 12)}      `);
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));
console.log('');

results.sort((a, b) => (a.persona + a.questionKey).localeCompare(b.persona + b.questionKey));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), model: process.env.LLM_MODEL, results }, null, 2), 'utf8');
console.log(`写入 ${path.relative(ROOT, out)}（${results.length} 条）`);
