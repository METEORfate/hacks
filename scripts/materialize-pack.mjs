/**
 * 把早期「扁平 JSON」形态的人物档案补齐为 Nuwa.skill 结构。
 * 只补缺失文件，不覆盖已有内容；可重复执行。
 *
 * 用法：node scripts/materialize-pack.mjs [人物 id...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPack, writePack, renderVoiceBook, renderStyleDoc } from '../backend/persona-pack.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const only = process.argv.slice(2);
const has = (v) => typeof v === 'string' && v.trim().length > 0;

const SCENES = [
  { scene: '现代事物', re: /人工智能|AI|手机|互联网|算法|电脑|机器|科技|公司|职场|工作|房贷|考研|社交|网络|直播|短视频|游戏|外卖|简历/ },
  { scene: '人生困惑', re: /焦虑|迷茫|痛苦|失败|怎么办|选择|意义|后悔|孤独|压力|失业|分手|亲人|父母|钱|理想|辞职|累|睡不着/ },
  { scene: '观点争论', re: /不认同|不同意|反对|错了|胡说|凭什么|你懂什么|不服|荒谬|不敢苟同/ },
  { scene: '哲学问题', re: /什么是|为何|为什么|意义|生死|自由|命运|存在|真理|善恶|时间/ },
  { scene: '日常闲聊', re: /聊聊|随便|天气|吃|睡|最近|在吗|你好|无聊|闲|喝|茶|酒/ },
];
const sceneOf = (text) => SCENES.find((s) => s.re.test(String(text || '')))?.scene || '人生困惑';

const dirs = fs.readdirSync(path.join(ROOT, 'personas'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((id) => !only.length || only.includes(id));

for (const id of dirs) {
  const dir = path.join(ROOT, 'personas', id);
  const pack = readPack(dir);
  if (!pack) {
    console.log(`跳过 ${id}（无 meta.json）`);
    continue;
  }

  // 模拟对白：从已校准的口吻示范转成带场景标注的 few-shot 语料
  if (!pack.dialogues.length) {
    pack.dialogues = (pack.style?.examples || [])
      .filter((e) => has(e?.question) && has(e?.reply))
      .map((e, i) => ({
        id: `d${i + 1}`,
        scene: sceneOf(e.question),
        tags: [],
        question: e.question.trim(),
        reply: e.reply.trim(),
        note: '据史料与作品由 AI 仿写，非人物原话',
      }));
  }

  // 案例卡：档案里已有的事迹与评注，直接转成可引用的旧事，避免模型临时编经历
  if (!pack.casebook) {
    pack.casebook = pack.references
      .filter((r) => has(r?.title) && has(r?.note))
      .map((r) => {
        const src = [r.source, r.title].filter(has).join('·');
        const quote = has(r.quote) ? `\n\n原话：「${r.quote.trim()}」` : '';
        return `## ${r.title}\n\n${r.note.trim()}${quote}\n\n出处：${src}`;
      })
      .join('\n\n');
  }

  // 原话库：只含有出处的引文
  pack.voiceBook = renderVoiceBook(pack);
  pack.styleDoc = pack.styleDoc || renderStyleDoc(pack);

  writePack(dir, pack);
  const after = readPack(dir);
  console.log(
    `${after.name}：对白 ${after.dialogues.length} 组，引文 ${after.references.filter((r) => has(r.quote)).length} 条`,
    `| 原话库 ${after.voiceBook.length} 字 | 旧事 ${after.casebook.length} 字 | 风格 ${after.styleDoc.length} 字`,
  );
}
