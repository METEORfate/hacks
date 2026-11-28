/**
 * 补全人物卡面：简介与标签为空时，依据已蒸馏的 SKILL.md 生成一次。
 * 只补空缺，不改已有文案，可重复执行。
 *
 * 用法：node scripts/backfill-cards.mjs [id...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { completeJSON } from '../backend/llm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const only = process.argv.slice(2);
const has = (v) => typeof v === 'string' && v.trim().length > 0;

const targets = [
  ...fs.readdirSync(path.join(ROOT, 'personas'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(ROOT, 'personas', d.name)),
  ...fs.readdirSync(path.join(ROOT, 'backend/data/personas'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(ROOT, 'backend/data/personas', d.name)),
].filter((dir) => fs.existsSync(path.join(dir, 'meta.json')));

for (const dir of targets) {
  const metaPath = path.join(dir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (only.length && !only.includes(meta.id) && !only.includes(path.basename(dir))) continue;
  const needIntro = !has(meta.intro);
  const needTags = !Array.isArray(meta.tags) || meta.tags.filter(has).length < 3;
  if (!needIntro && !needTags) continue;

  const skill = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').slice(0, 2600);
  const data = await completeJSON({
    messages: [
      {
        role: 'system',
        content:
          '你在为一张人物卡写卡面。依据给定档案，输出 JSON：{"intro":"一句 40–60 字的中文简介，写他凭什么值得今天的人来找他，不要形容词堆砌，不要「他是一位」开头","tags":["5 个 2–4 字的标签，名词短语，覆盖他的核心主张"]}',
      },
      { role: 'user', content: `人物：${meta.name}（${meta.dynasty || ''}）\n档案：\n${skill}` },
    ],
    temperature: 0.3,
    maxTokens: 400,
  });

  if (needIntro && has(data.intro)) meta.intro = String(data.intro).trim().slice(0, 90);
  if (needTags && Array.isArray(data.tags)) {
    meta.tags = data.tags.filter(has).map((t) => String(t).trim()).slice(0, 5);
  }
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  console.log(`${meta.name}：${meta.intro}\n  tags ${meta.tags.join('、')}`);
}
