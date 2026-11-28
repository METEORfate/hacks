/** 千年圆桌：用户和故人共享一段持久的对话。新消息可以打断尚未完成的发言。 */
import { randomUUID } from 'node:crypto';
import { completeJSON, stream, config } from './llm.js';
import { buildSystem, emitChunks, speakAsPersona } from './persona-voice.js';

const newId = () => randomUUID().slice(0, 8);

/** 篇幅：开口短，接话更短。太长的段落一进群聊就不像人说的话了 */
const LENGTH = { opening: '50–90', user: '40–110', continue: '40–110' };

export function speakerName(message) {
  if (!message) return '故人';
  if (message.role === 'user') return '提问者';
  if (message.role === 'moderator') return '主持人';
  return message.name || '故人';
}

/**
 * 把最近的发言拼成带名字的对话记录。从后往前攒，超预算就停，
 * 保证模型看到的永远是「刚刚发生了什么」。
 */
export function transcript(messages, { budget = 2600, limit = 16 } = {}) {
  const picked = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0 && picked.length < limit; i -= 1) {
    const message = messages[i];
    if (!message?.text) continue;
    const line = `【${speakerName(message)}】${message.text}`;
    if (picked.length && used + line.length > budget) break;
    picked.unshift(line);
    used += line.length;
  }
  return picked.join('\n');
}

/**
 * 模型偶尔会把别人的台词也写进来（"苏轼：……"）。这一段只留他自己说的。
 */
export function cutForeignSpeaker(text, selfName, others) {
  let out = String(text || '');
  for (const name of others) {
    if (!name || name === selfName) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\\n)\\s*【?${escaped}】?\\s*[：:]`);
    const hit = re.exec(out);
    if (hit && hit.index > 0) out = out.slice(0, hit.index).trim();
  }
  return out;
}

function eraOf(persona) {
  return [persona.dynasty, persona.years].filter(Boolean).join(' ');
}

/* ---------------- 调度 ---------------- */

/** 每次接话的消息数上限 */
export function depthOf(session) {
  const n = Number(session?.depth);
  if (!Number.isFinite(n)) return 3;
  return Math.min(4, Math.max(2, Math.round(n)));
}

function normalizePlan(data, personas, messages, want, seedReplyTo) {
  const ids = new Set(personas.map((p) => p.id));
  const hasSpoken = new Set(messages.filter((m) => m.personaId).map((m) => m.personaId));
  const raw = Array.isArray(data?.speakers) ? data.speakers : [];
  const plan = [];
  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!ids.has(id) || plan.at(-1)?.id === id) continue;
    const target = typeof item?.replyTo === 'string' ? item.replyTo.trim() : '';
    const previous = plan.at(-1)?.id || seedReplyTo;
    const replyTo = target === 'user' || (ids.has(target) && hasSpoken.has(target) && target !== id)
      ? target : previous === id ? 'user' : previous;
    plan.push({
      id,
      replyTo,
      intent: typeof item?.intent === 'string' ? item.intent.trim().slice(0, 80) : '',
    });
    hasSpoken.add(id);
    if (plan.length >= want) break;
  }
  return plan;
}

/** 寒暄、道谢这类话不值得让一桌人轮流接，其余内容才补足句数 */
const TRIVIAL = /^(你好|您好|hi|hello|在吗|谢谢|多谢|辛苦了|再见|拜拜|晚安|早安|早上好|晚上好|嗯|哦|好的|ok|收到)[。！!~～\s]*$/i;

function worthMore(mode, text) {
  if (mode === 'continue') return true;
  const t = String(text || '').trim();
  return t.length >= 8 && !TRIVIAL.test(t);
}

/**
 * 调度者常常只排一句。内容够聊时，按上限补足，并让人接着上一位说，
 * 免得"接话上限"只是个永远用不到的上限。
 */
function topUpPlan(plan, { personas, want, seedReplyTo, mode, text }) {
  if (plan.length >= want || personas.length < 2 || !worthMore(mode, text)) return plan;
  const filled = [...plan];
  while (filled.length < want) {
    const prev = filled.at(-1)?.id || seedReplyTo || 'user';
    const next = personas.find((p) => p.id !== prev && !filled.some((s) => s.id === p.id))
      || personas.find((p) => p.id !== prev);
    if (!next) break;
    filled.push({
      id: next.id,
      replyTo: prev,
      intent: '接着上一位刚说的，补充、追问或提出不同看法',
    });
  }
  return filled;
}

async function planSpeakers({ topic, personas, messages, mode, want, signal, seedReplyTo = 'user' }) {
  const roster = personas
    .map((p) => `- ${p.name}（id:${p.id}，${eraOf(p)}${p.title ? `，${p.title}` : ''}）`)
    .join('\n');
  const task = mode === 'continue'
    ? '提问者没有插话，席间安静了一小会儿。接下来这几句他们自己怎么接下去？'
    : '提问者刚说完一句。';
  const first = mode === 'continue'
    ? seedReplyTo === 'user'
      ? '第一句接提问者（replyTo 填 "user"）'
      : '第一句接上一位刚说话的人（replyTo 填他的 id）'
    : '第一句通常接提问者（replyTo 填 "user"），也可以接他明确提到的、已经说过话的故人';

  const system = `你是「千年圆桌」的调度者。你只安排接下来由谁回应。
在席：
${roster}

议题：${topic}

- 按 ${want} 句来排。${want} 是这一轮该凑到的目标，不是上限：只要席上还有话可接，就排满，让他们真的聊起来。
- 只有提问者只是打招呼、道谢、说"嗯"，或内容已经被说尽时，才排 1 句。
- ${first}；第二句起要接上一位说的话（replyTo 填上一位的 id），补充、反驳、追问都行，不要各说各的、各表一遍态。
- 尽量让不同的人交替开口，人少时可以来回接，但同一人不要连着发言。
- intent 用不超过 40 字给这一句作提示，写清回应哪一点，不要替人写台词。
只输出 JSON：{"speakers":[{"id":"...","replyTo":"user","intent":"..."}]}`;

  try {
    const data = await completeJSON({
      messages: [
        { role: 'system', content: system },
        {
          role: 'user',
          content: `${task}\n\n最近的对话：\n${transcript(messages, { budget: 1400, limit: 8 }) || '（还没有人说话）'}`,
        },
      ],
      temperature: 0.62,
      maxTokens: 600,
      signal,
    });
    const plan = normalizePlan(data, personas, messages, want, seedReplyTo);
    if (plan.length) return plan;
  } catch {
    signal?.throwIfAborted();
  }
  const speaker = personas.find((p) => p.id !== seedReplyTo) || personas[0];
  return [{ id: speaker.id, replyTo: seedReplyTo, intent: '' }];
}

/* ---------------- 提示词：席间的这一刻 ---------------- */

function sceneBlock({ topic, persona, personas, mode, replyTo, intent, forced }) {
  const others = personas.filter((p) => p.id !== persona.id);
  const roster = others.map((p) => `${p.name}（${eraOf(p)}）`).join('、') || '另一位故人';
  const target = replyTo === 'user' ? null : personas.find((p) => p.id === replyTo);
  const lines = [
    '【此刻】',
    `你与${roster}同坐一席，对面是一位现代提问者。桌上没有议程，只有一壶茶。议题是「${topic}」。`,
    '像同一张桌边的人那样聊天。接住对方刚说的具体内容，可以回答、追问、补充，也可以不同意。根据来话的语气和长度作答。',
    '避免从头表态，也别复述大家已经说过的话。',
    '不要复述他，也不要说"你说得对""确实如此"这类客套。',
  ];
  if (target) {
    lines.push(
      `这次你接${target.name}刚说的话。挑一句有内容的回应，可以补充，也可以说自己为何不同意。`
    );
  } else if (mode !== 'opening') {
    lines.push('直接回应提问者刚说的话。对方问什么就接什么，打招呼或简短追问时也可以只回一句。');
  }
  if (forced) lines.push('提问者点了你的名，你要正面回应他，不要绕开。');
  lines.push(
    `篇幅：${LENGTH[mode] || LENGTH.user} 字，一段，最多两段。可以只回一句、可以反问、可以承认刚被说动再补一个转折。`,
    '不要总结全场，不要给三步方案，不要用一句格言收尾。不要提"议题""圆桌""这一轮""发言"这些词。',
    '只写你自己要说的话；不要写别人的名字加冒号的对白；不要用括号写动作、神态、场景或语气（连"（笑了笑）"这样的一句也不行）。'
  );
  if (intent) lines.push(`【调度】${intent}`);
  return lines.join('\n');
}

function fidelityContext(session) {
  return `议题：${session.topic}\n${transcript(session.messages, { budget: 1400, limit: 10 })}`;
}

/**
 * 生成一段席间发言：先过保真审查，再分块下发（避免"显示了又清空"）。
 */
async function speakTurn({ session, persona, personas, step, mode, emit, signal, persist }) {
  const turnId = `t${newId()}`;
  const replyTo = step.replyTo || 'user';
  emit({ type: 'turn', turnId, id: persona.id, name: persona.name, replyTo });

  const system = [
    buildSystem({ persona, userText: fidelityContext(session), mode: 'roundtable' }),
    sceneBlock({
      topic: session.topic,
      persona,
      personas,
      mode,
      replyTo,
      intent: step.intent,
      forced: step.forced,
    }),
  ].join('\n\n');

  const prompt = `【席间已说的话】\n${transcript(session.messages) || '（还没人开口，你可以先说）'}\n\n${
    mode === 'opening'
      ? '请围绕议题简短开个头，给提问者留出接话的机会。'
      : `该你说话了：一段，${LENGTH[mode] || LENGTH.user} 字，写完这一句就停。超过这个长度，就说明你又在席上演讲了。`
  }`;

  const result = await speakAsPersona({
    persona,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    userText: fidelityContext(session),
    temperature: 0.82,
    maxTokens: 320,
    brief: true,
    signal,
  });

  const body = cutForeignSpeaker(result.body, persona.name, personas.map((p) => p.name)).trim();
  if (!body) throw new Error('模型没有接话');

  await emitChunks(body, (text) => {
    signal?.throwIfAborted();
    emit({ type: 'delta', turnId, id: persona.id, text });
  });
  saveMessage(session, {
    id: newId(),
    role: 'persona',
    personaId: persona.id,
    name: persona.name,
    text: body,
    replyTo,
    at: new Date().toISOString(),
  }, persist, signal);
  emit({ type: 'turn_end', turnId, id: persona.id, fidelity: result.fidelity });
}

function saveMessage(session, message, persist, signal) {
  signal?.throwIfAborted();
  session.messages.push(message);
  session.updatedAt = message.at;
  persist?.(session);
}

/* ---------------- 对外：开席 / 接话 / 收束 ---------------- */

export async function runOpening({ session, personas, emit, signal, persist }) {
  if (!session.messages.length && personas.length) {
    const want = depthOf(session);
    for (let i = 0; i < want; i += 1) {
      signal?.throwIfAborted();
      const persona = personas[i % personas.length];
      const previous = i === 0 ? 'user' : session.messages.at(-1)?.personaId || 'user';
      const step = i === 0
        ? { replyTo: 'user' }
        : { replyTo: previous, intent: '接住上一位刚说的，补充、追问或者不同意' };
      try {
        await speakTurn({
          session,
          persona,
          personas,
          step,
          mode: i === 0 ? 'opening' : 'continue',
          emit,
          signal,
          persist,
        });
      } catch (error) {
        signal?.throwIfAborted();
        console.error('[roundtable] 开场接话失败', persona.name, error.message);
        if (i === 0) throw error;
      }
    }
  }
  emit({ type: 'done', session });
  return session;
}

export async function runTurn({ session, personas, text, messageId, mode = 'user', emit, signal, persist }) {
  if (!personas.length) throw new Error('席上还没有人');
  const clean = typeof text === 'string' ? text.trim().slice(0, 2000) : '';
  if (mode !== 'continue' && !clean) throw new Error('先说一句话吧');

  if (clean) {
    const existing = messageId ? session.messages.findIndex((m) => m.role === 'user' && m.id === messageId) : -1;
    if (existing >= 0) {
      if (session.messages[existing].text !== clean) throw new Error('消息编号已被使用');
      emit({ type: 'message', message: session.messages[existing] });
      if (existing < session.messages.length - 1) {
        emit({ type: 'done', session });
        return session;
      }
    } else {
      const message = { id: messageId || newId(), role: 'user', text: clean, at: new Date().toISOString() };
      saveMessage(session, message, persist, signal);
      emit({ type: 'message', message });
    }
  }

  emit({ type: 'thinking' });
  const want = depthOf(session);
  const seedReplyTo = mode === 'continue'
    ? session.messages.findLast((m) => m.role !== 'moderator')?.personaId || 'user'
    : 'user';
  const mentionText = clean.replaceAll('＠', '@');
  const mentioned = personas
    .map((p) => ({ persona: p, at: mentionText.indexOf('@' + p.name) }))
    .filter((p) => p.at >= 0)
    .sort((a, b) => a.at - b.at);
  const plan = mentioned.length
    ? mentioned.slice(0, want).map(({ persona }) => ({ id: persona.id, replyTo: 'user', forced: true }))
    : topUpPlan(
        await planSpeakers({
          topic: session.topic, personas, messages: session.messages, mode, want, seedReplyTo, signal,
        }),
        { personas, want, seedReplyTo, mode, text: clean }
      );

  emit({
    type: 'plan',
    speakers: plan.map((step) => ({
      id: step.id,
      name: personas.find((p) => p.id === step.id)?.name || '',
      replyTo: step.replyTo,
    })),
  });

  let spoken = 0;
  for (const step of plan) {
    signal?.throwIfAborted();
    const persona = personas.find((p) => p.id === step.id);
    if (!persona) continue;
    try {
      await speakTurn({ session, personas, persona, step, mode, emit, signal, persist });
      spoken += 1;
    } catch (error) {
      signal?.throwIfAborted();
      console.error('[roundtable] 接话失败', persona.name, error.message);
    }
  }
  if (!spoken) throw new Error('这一轮没人接上话');
  emit({ type: 'done', session });
  return session;
}

/** 主持人收束：只由用户点，不再自动跑 */
export async function runSummary({ session, personas, emit, signal, persist }) {
  const roster = personas.map((p) => p.name).join('、');
  const lines = session.messages
    .filter((m) => m.text)
    .map((m) => `${speakerName(m)}：${m.text}`)
    .join('\n\n');
  if (!lines) throw new Error('还没人开口，没什么可收的');

  const turnId = `t${newId()}`;
  emit({ type: 'turn', turnId, id: 'moderator', name: '主持人', replyTo: 'user' });

  const prompt = `你是「千年圆桌」的主持人。下面是${roster}与一位现代提问者围绕「${session.topic}」的真实对话。

${lines}

请用中文写一段 180–260 字的总结，必须包含三层，且不要用编号：
第一层，指出他们在什么根本问题上其实一致；
第二层，指出最尖锐的一处分歧，说明分歧的根源是价值排序不同，而不是谁不懂；
第三层，把这个分歧还原成提问者自己必须做的选择，不要给出统一结论，也不要当和事佬。
语气克制、具体，不要"综上所述"这类套话。只写这段总结。`;

  const summary = await stream({
    messages: [
      { role: 'system', content: prompt },
      { role: 'user', content: '请写这段总结。' },
    ],
    temperature: 0.72,
    maxTokens: 620,
    model: config.UTILITY_MODEL,
    signal,
    onToken: (delta) => emit({ type: 'delta', turnId, id: 'moderator', text: delta }),
  });

  const body = String(summary || '').trim();
  if (!body) throw new Error('主持人没说出话');
  const message = {
    id: newId(),
    role: 'moderator',
    name: '主持人',
    text: body,
    at: new Date().toISOString(),
  };
  saveMessage(session, message, persist, signal);
  emit({ type: 'turn_end', turnId, id: 'moderator' });
  emit({ type: 'done', session });
  return session;
}
