/**
 * 补齐/重建人物档案包：style.md、dialogues.json、constraints.json、references/casebook.md。
 *
 * 用法：
 *   node scripts/build-packs.mjs                     # 处理全部预置 + 旧版生成人物
 *   node scripts/build-packs.mjs --only sushi,libai  # 只处理指定人物
 *   node scripts/build-packs.mjs --legacy            # 只迁移旧版扁平 JSON
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPack, renderVoiceBook, writePack } from '../backend/persona-pack.js';
import { buildConstraints, distillPack, makeCasebook, makeDialogues, SCENE_ROTATION } from '../backend/distill.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESET_DIR = path.join(ROOT, 'personas');
const GEN_DIR = path.join(ROOT, 'backend', 'data', 'personas');
const BACKUP_DIR = path.join(ROOT, 'backend', 'data', '_legacy');

const args = process.argv.slice(2);
const arg = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1] || fallback;
};
const only = arg('only').split(',').map((s) => s.trim()).filter(Boolean);
const legacyOnly = args.includes('--legacy');
const concurrency = Math.max(1, Number(arg('concurrency', '2')) || 2);

const SCENE_GUESS = [
  [/人工智能|AI|手机|互联网|算法|公司|工作|职场|裁员|KPI/gu, '现代事物'],
  [/不认同|不同意|反对|错了|质疑/gu, '观点争论'],
  [/焦虑|迷茫|失败|怎么办|选择|意义|钱|理想|辞职|父母|亲人|累/gu, '人生困惑'],
  [/什么是|为何|为什么|自由|生死|命运/gu, '哲学问题'],
];
const guessScene = (q) => SCENE_GUESS.find(([re]) => re.test(q))?.[1] || '日常闲聊';

/** 把已有的手写/旧档对白转成 few-shot 条目，尽量不浪费好语料 */
function seedDialogues(persona, offset = 0) {
  const examples = Array.isArray(persona.style?.examples) ? persona.style.examples : [];
  return examples
    .filter((e) => e?.question && e?.reply && !/[A-Za-z]/.test(e.reply))
    .map((e, i) => ({
      id: `d${offset + i + 1}`,
      scene: guessScene(e.question),
      tags: [e.question.slice(0, 6)],
      question: e.question.trim(),
      reply: e.reply.trim(),
    }));
}

async function buildDialogues(persona, signal) {
  let dialogues = seedDialogues(persona);
  for (let round = 0; round < 2 && dialogues.length < 12; round++) {
    try {
      const batch = await makeDialogues({
        persona,
        count: 8,
        rotation: SCENE_ROTATION[round % SCENE_ROTATION.length],
        signal,
      });
      const seen = new Set(dialogues.map((d) => d.question));
      dialogues.push(...batch.filter((d) => !seen.has(d.question)));
    } catch (error) {
      console.log(`  对白批次失败：${error.message}`);
    }
  }
  return dialogues.slice(0, 20).map((d, i) => ({ ...d, id: `d${i + 1}` }));
}

async function fillPack(persona, dir, signal, { write = true } = {}) {
  const name = persona.name;
  process.stdout.write(`\n[${name}] `);

  // 已经有手写 style.md 与时代约束的人物（苏轼/李白/王阳明/庄子）不要重跑风格蒸馏
  const needsStyle = !persona.styleDoc || !persona.constraints?.era;
  if (needsStyle) {
    process.stdout.write('风格…');
    const research = (persona.references || [])
      .map((r) => `- ${r.title}${r.quote ? `：“${r.quote}”` : ''}${r.note ? `（${r.note}）` : ''}`)
      .join('\n');
    const { style, constraints, styleDoc } = await distillPack({
      name,
      ident: { name, dynasty: persona.dynasty, years: persona.years, identity: persona.identity },
      research,
      skill: persona.skill,
      signal,
    });
    persona.style = { ...persona.style, ...style };
    persona.constraints = { ...persona.constraints, ...constraints };
    persona.styleDoc = styleDoc;
  }
  if (!persona.constraints?.era) {
    persona.constraints = buildConstraints({
      ident: { name, dynasty: persona.dynasty, years: persona.years },
      style: persona.style || {},
      years: persona.years,
    });
  }
  persona.styleDoc = persona.styleDoc || '';

  process.stdout.write('对白…');
  if ((persona.dialogues || []).length < 12) {
    persona.dialogues = await buildDialogues(persona, signal);
  }
  persona.dialogueCount = persona.dialogues.length;

  if (!persona.casebook) {
    process.stdout.write('案例…');
    const dossier = [
      `姓名：${name}；${persona.dynasty || ''}；${persona.years || ''}。${persona.identity || ''}`,
      persona.skill || '',
      (persona.references || []).map((r) => `- ${r.title}${r.quote ? `：“${r.quote}”` : ''}`).join('\n'),
    ].join('\n\n');
    try {
      persona.casebook = await makeCasebook({ name, dossier, signal });
    } catch (error) {
      console.log(`  案例失败：${error.message}`);
    }
  }
  persona.voiceBook = renderVoiceBook(persona);

  if (write) {
    writePack(dir, persona);
    process.stdout.write(` 写入 ${path.relative(ROOT, dir)}（对白 ${persona.dialogues.length}）`);
  }
  return persona;
}

async function mapLimit(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

/* ---------- 预置人物 ---------- */
if (!legacyOnly) {
  const dirs = fs.readdirSync(PRESET_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(PRESET_DIR, d.name, 'meta.json')))
    .map((d) => path.join(PRESET_DIR, d.name))
    .filter((dir) => !only.length || only.includes(path.basename(dir)) || only.includes(readPack(dir)?.name));
  await mapLimit(dirs, concurrency, async (dir) => {
    const persona = readPack(dir);
    if (!persona) return;
    try {
      await fillPack(persona, dir, undefined);
    } catch (error) {
      console.log(`\n[${persona.name}] 失败：${error.message}`);
    }
  });
}

/* ---------- 生成人物（目录包或旧版扁平 JSON） ---------- */
const genDirs = fs.existsSync(GEN_DIR)
  ? fs.readdirSync(GEN_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(GEN_DIR, d.name))
  : [];
if (!legacyOnly) {
  await mapLimit(genDirs, concurrency, async (dir) => {
    const pack = readPack(dir);
    if (!pack) return;
    if (only.length && !only.includes(pack.name) && !only.includes(pack.id)) return;
    if ((pack.dialogues || []).length >= 12 && pack.casebook) return;
    try {
      await fillPack(pack, dir, undefined);
    } catch (error) {
      console.log(`\n[${pack.name}] 失败：${error.message}`);
    }
  });
}

const legacyFiles = fs.existsSync(GEN_DIR)
  ? fs.readdirSync(GEN_DIR).filter((f) => f.endsWith('.json'))
  : [];
if (legacyFiles.length) {
  const targets = legacyFiles
    .map((f) => ({ file: path.join(GEN_DIR, f), raw: JSON.parse(fs.readFileSync(path.join(GEN_DIR, f), 'utf8')) }))
    .filter(({ raw }) => !only.length || only.includes(raw.name));
  await mapLimit(targets, concurrency, async ({ file, raw }) => {
    if (raw.name === '庄子' && fs.existsSync(path.join(PRESET_DIR, 'zhuangzi'))) {
      console.log(`\n[庄子] 已有预置档案，跳过旧版`);
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      fs.renameSync(file, path.join(BACKUP_DIR, path.basename(file)));
      return;
    }
    const persona = { ...raw };
    const dir = path.join(GEN_DIR, persona.id);
    try {
      await fillPack(persona, dir, undefined);
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      fs.renameSync(file, path.join(BACKUP_DIR, path.basename(file)));
      console.log(` 迁移完成，旧 JSON 备份到 _legacy/`);
    } catch (error) {
      console.log(`\n[${persona.name}] 失败：${error.message}`);
    }
  });
}

console.log('\n全部完成。');
