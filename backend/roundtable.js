import { stream, config } from './llm.js';
import { buildSystem, emitChunks, speakAsPersona } from './persona-voice.js';

function systemFor(persona, all, topic) {
  const others = all.filter((x) => x.id !== persona.id).map((x) => x.name).join('、');
  return buildSystem({ persona, userText: topic, mode: 'roundtable' })
    + `\n\n【本场】你正与${others || '其他学者'}同席，讨论一个现代议题。立场要鲜明，与在场的人形成真实差异：别人说过的，你要么反对，要么推进到他没到的地方。第一轮 120–180 字，第二轮 80–130 字。`;
}

async function speak(persona, all, topic, prompt, maxTokens, emit, signal) {
  const result = await speakAsPersona({
    persona,
    messages: [
      { role: 'system', content: systemFor(persona, all, topic) },
      { role: 'user', content: prompt },
    ],
    userText: prompt,
    temperature: 0.78,
    maxTokens,
    signal,
  });
  await emitChunks(result.body, (text) => emit({ type: 'delta', id: persona.id, text }));
  return result.body.trim();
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
      ? `\n\n目前已发言的内容：\n${transcript.map((t) => `${t.name}：${t.text}`).join('\n')}\n\n请表明你的立场；若前面有人已说过，可以直接针对他。`
      : '\n\n你是第一位发言者，请直接给出你的判断。';
    const text = await speak(p, all, topic, `议题：${topic}${prior}`, 520, emit, signal);
    transcript.push({ id: p.id, name: p.name, text });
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
    const text = await speak(p, all, topic, ask, 420, emit, signal);
    transcript.push({ id: p.id, name: p.name, text, round: 2 });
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
    model: config.UTILITY_MODEL,
    onToken: (delta) => emit({ type: 'delta', id: 'moderator', text: delta }),
  });
  emit({ type: 'done', transcript, summary });
}
