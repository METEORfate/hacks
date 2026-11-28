/**
 * 给早期蒸馏出来、没有口吻档案的人物补写 voice。
 * 用法：node scripts/revoice.mjs [人物名...]（不给名字则处理全部）
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { distillVoice } from '../backend/distill.js';
import { formatVoice } from '../backend/persona-voice.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'backend', 'data', 'personas');
const only = process.argv.slice(2);

function parseSkill(skill) {
  const values = [...skill.matchAll(/\d+\.\s+\*\*(.+?)\*\*（强度\s*([\d.]+)）/g)]
    .map((m) => ({ name: m[1], weight: Number(m[2]) }));
  const models = [...skill.matchAll(/^###\s+\d+\.\s+(.+)$/gm)].map((m) => ({ name: m[1].trim() }));
  const section = skill.match(/^##\s*四、[\s\S]*?(?=^##\s|(?![\s\S]))/m)?.[0] || '';
  const heuristics = [...section.matchAll(/^\d+\.\s+(.+)$/gm)].map((m) => m[1].trim());
  const draftRegister = skill.match(/-\s*\*\*语体\*\*：(.+)/)?.[1]?.trim() || '';
  return {
    values,
    models,
    heuristics,
    style: { register: draftRegister },
  };
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json'));
let done = 0;
for (const file of files) {
  const full = path.join(DIR, file);
  const persona = JSON.parse(fs.readFileSync(full, 'utf8'));
  if (only.length && !only.includes(persona.name)) continue;
  if (persona.style?.examples?.length >= 2) {
    console.log(`跳过 ${persona.name}（已有口吻档案）`);
    continue;
  }
  process.stdout.write(`校准 ${persona.name} … `);
  const voice = await distillVoice({
    name: persona.name,
    research: persona.skill,
    profile: {
      identity: persona.identity,
      references: persona.references,
      ...parseSkill(persona.skill || ''),
    },
  });
  if (!voice) {
    console.log('失败');
    continue;
  }
  persona.style = voice;
  const block = `## 五、表达 DNA\n\n${formatVoice(voice)}\n`;
  persona.skill = /^##\s*五、[\s\S]*?(?=^##\s|(?![\s\S]))/m.test(persona.skill)
    ? persona.skill.replace(/^##\s*五、[\s\S]*?(?=^##\s|(?![\s\S]))/m, block + '\n')
    : `${persona.skill}\n\n${block}`;
  fs.writeFileSync(full, JSON.stringify(persona, null, 2), 'utf8');
  console.log(`ok（${voice.examples.length} 段示范）`);
  done += 1;
}
console.log(`完成 ${done} 位。`);
