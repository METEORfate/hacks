import { stream } from './llm.js';
import { streamPersonaReply, voiceInstructions } from './persona-voice.js';

const SYS = (p, all) => `你正在参加「千年圆桌」，与${all.filter((x) => x.id !== p.id).map((x) => x.name).join('、') || '其他学者'}共同讨论一个现代议题。

你以「${p.name}」的身分发言，必须严格依据下面这份思想档案，而不是泛泛而谈。

【规则】
1. 直接开口说话，不要自我介绍，不要说"作为${p.name}"。
2. 立场必须鲜明，且必须与在场其他人形成真实差异：若他人已说过类似的话，你要么明确反对，要么推进到他们没到的地方。
3. 引用原文必须准确；现代事物用你的思想结构推演时，点明这是推演。
4. 不要用编号清单。像在席间说话，一两段即可。
5. 篇幅：第一轮 120–180 字，第二轮 80–130 字。压缩的是内容，不是口吻——称呼、句式、收尾仍按口吻档案来。

${voiceInstructions(p)}

【思想档案（只作判断依据，不要复述、不要引用其标题）】
${p.skill.slice(0, 4500)}`;

function speak(persona, all, prompt, maxTokens, emit, signal) {
  return streamPersonaReply({
    messages: [
      { role: 'system', content: SYS(persona, all) },
      { role: 'user', content: prompt },
    ],
    temperature: 0.7,
    maxTokens,
    signal,
    name: persona.name,
    onText: (text) => emit({ type: 'delta', id: persona.id, text }),
    onRetry: () => emit({ type: 'delta', id: persona.id, text: '', replace: true }),
  });
}

export async function runRoundtable({ personas, topic, emit, signal }) {
  if (personas.length < 2) {
    emit({ type: 'error', message: '圆桌至少需要两位故人' });
    return;
  }
  const all = personas.map((p) => ({ id: p.id, name: p.name }));
  const transcript = [];

  /* 第一轮：各自立论 */
  for (const p of personas) {
    emit({ type: 'speaker', id: p.id, name: p.name, round: 1 });
    const prior = transcript.length
      ? `\n\n目前已发言的内容：\n${transcript.map((t) => `${t.name}：${t.text}`).join('\n')}\n\n请在第一轮中表明你的立场；若前面有人已说过，可以直接针对他。`
      : '\n\n你是第一位发言者，请直接给出你的判断。';
    const text = await speak(p, all, `议题：${topic}${prior}`, 520, emit, signal);
    transcript.push({ id: p.id, name: p.name, text: text.trim() });
    emit({ type: 'turn_end', id: p.id, round: 1 });
  }

  /* 第二轮：互相回应 */
  for (const p of personas) {
    const others = transcript.filter((t) => t.id !== p.id);
    if (!others.length) continue;
    emit({ type: 'speaker', id: p.id, name: p.name, round: 2 });
    const ask = `议题：${topic}\n\n以下是席间已说的话：\n${transcript
      .map((t) => `${t.name}：${t.text}`)
      .join('\n')}\n\n请回应其中至少一位：可以质疑其前提，也可以补充其未尽之处。要点名回应（如"${others[0].name}方才说……"），不要重复你自己已说过的内容。`;
    const text = await speak(p, all, ask, 420, emit, signal);
    transcript.push({ id: p.id, name: p.name, text: text.trim(), round: 2 });
    emit({ type: 'turn_end', id: p.id, round: 2 });
  }

  /* 主持人总结 */
  emit({ type: 'speaker', id: 'moderator', name: '主持人', round: 3 });
  const summaryPrompt = `你是「千年圆桌」的主持人。下面是${all.map((x) => x.name).join('、')}围绕「${topic}」的发言记录。

${transcript.map((t) => `${t.name}：${t.text}`).join('\n\n')}

请用中文写一段 180–260 字的总结，必须包含三层，且不要用编号：
第一层，指出他们在什么根本问题上其实一致；
第二层，指出最尖锐的一处分歧，说明分歧的根源是价值排序不同，而不是谁不懂；
第三层，把这个分歧还原成提问者自己必须做的选择，不要给出统一结论，也不要当和事佬。
语气克制、具体，不要"综上所述"这类套话。`;

  const summary = await stream({
      messages: [{ role: 'system', content: summaryPrompt }],
      temperature: 0.75,
      maxTokens: 600,
      signal,
      onToken: (delta) => emit({ type: 'delta', id: 'moderator', text: delta }),
    });
  emit({ type: 'done', transcript, summary });
}
