/**
 * 千年圆桌：一张用户可以随时插话的茶席。
 *
 * 旧实现是「两轮固定串行发言 + 自动总结」，用户只能看完。现在改成持续的多人对话：
 * 用户每说一句，由调度器决定这一轮谁接话、接谁的话、说什么方向；
 * 故人可以只回一句、可以互相顶回去，也可以被用户 @点头名。
 * 席面存盘，刷新后还能接着聊。
 */
import { randomUUID } from 'node:crypto';
import { completeJSON, stream, config } from './llm.js';
import { buildSystem, emitChunks, speakAsPersona } from './persona-voice.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

/* ---------------- 调度：这一轮谁说话 ---------------- */

function normalizePlan(data, personas, messages) {
  const ids = new Set(personas.map((p) => p.id));
  const raw = Array.isArray(data?.speakers) ? data.speakers : [];
  const seen = new Set();
  const plan = [];
  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!ids.has(id) || seen.has(id)) continue;
    seen.add(id);
    const target = typeof item?.replyTo === 'string' ? item.replyTo.trim() : '';
    const replyTo = target === 'user' || (ids.has(target) && target !== id) ? target : 'user';
    plan.push({
      id,
      replyTo,
      intent: typeof item?.intent === 'string' ? item.intent.trim().slice(0, 80) : '',
    });
    if (plan.length >= 2) break;
  }
  void messages;
  return plan;
}

/** 调度模型失灵时退回到「谁最久没说话就谁说」 */
function fallbackPlan(personas, messages) {
  const lastAt = new Map();
  messages.forEach((message, index) => {
    if (message.personaId) lastAt.set(message.personaId, index);
  });
  const last = messages[messages.length - 1];
  const pool = personas.filter((p) => !last || last.personaId !== p.id);
  const list = (pool.length ? pool : personas).slice().sort(
    (a, b) => (lastAt.get(a.id) ?? -1) - (lastAt.get(b.id) ?? -1)
  );
  const who = list[0] || personas[0];
  if (!who) return [];
  const replyTo = last?.personaId && last.personaId !== who.id ? last.personaId : 'user';
  return [{ id: who.id, replyTo, intent: '' }];
}

async function planSpeakers({ topic, personas, messages, mode, signal }) {
  const roster = personas
    .map((p) => `- ${p.name}（id:${p.id}，${eraOf(p)}${p.title ? `，${p.title}` : ''}）`)
    .join('\n');
  const task = mode === 'continue'
    ? '提问者没有插话，席间安静了一小会儿。谁自然地接下去？'
    : '提问者刚说完话。';

  const system = `你是「千年圆桌」的调度者。你不说话，只决定这一轮由谁开口。
在席：
${roster}

议题：${topic}

规则：
- 只安排 1 到 2 人。多数情况一个人就够；只有当某人的话很可能激起另一位反驳时，才安排第二个人。
- 刚说完话的人这一轮不要接自己；同一人不要连着三轮先开口。
- 若最近有人被质疑、被点名，或提问者的话明显冲着某一人，由他回应。
- 若几个人已经开始车轱辘话，换一个还没说话的人，逼他给一个新角度。
- 不要每轮都把所有人叫上；有人一直沉默是正常的。
replyTo 填 "user" 表示回应提问者，填某个 id 表示回应席上那个人。
intent 用一句不超过 40 字的中文告诉他这一轮该干什么（接谁的话、质疑什么、推进到哪），不要替他写台词。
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
      temperature: 0.5,
      maxTokens: 500,
      signal,
    });
    const plan = normalizePlan(data, personas, messages);
    if (plan.length) return plan;
  } catch {
    signal?.throwIfAborted?.();
  }
  return fallbackPlan(personas, messages);
}

/* ---------------- 提示词：席间的这一刻 ---------------- */

function sceneBlock({ topic, persona, personas, mode, replyTo, intent, forced }) {
  const others = personas.filter((p) => p.id !== persona.id);
  const roster = others.map((p) => `${p.name}（${eraOf(p)}）`).join('、') || '另一位故人';
  const target = replyTo === 'user' ? null : personas.find((p) => p.id === replyTo);
  const lines = [
    '【此刻】',
    `你与${roster}同坐一席，对面是一位现代提问者。桌上没有议程，只有一壶茶。议题是「${topic}」。`,
    '这是一场连续的谈话，不是轮流演讲：别人说过的，你要么反对，要么推进到他没有到的地方；不要复述他，也不要说"你说得对"这类客套。',
  ];
  if (target) lines.push(`这一轮你接${target.name}的话——不必转述他，直接顶回去或者补上他没说的那一层。`);
  else if (mode !== 'opening') lines.push('这一轮你接提问者的话。');
  if (forced) lines.push('提问者点了你的名，你要正面回应他，不要绕开。');
  lines.push(
    `篇幅：${LENGTH[mode] || LENGTH.user} 字，一段，最多两段。可以只回一句、可以反问、可以承认刚才被说动再补一个转折。`,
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
async function speakTurn({ session, persona, personas, step, mode, emit, signal }) {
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
      ? '请你就着议题开口，一两句就够，别铺陈。'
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

  await emitChunks(body, (text) => emit({ type: 'delta', turnId, id: persona.id, text }));
  emit({ type: 'turn_end', turnId, id: persona.id, fidelity: result.fidelity });

  return {
    id: newId(),
    role: 'persona',
    personaId: persona.id,
    name: persona.name,
    text: body,
    replyTo,
    at: new Date().toISOString(),
  };
}

/* ---------------- 对外：开席 / 接话 / 收束 ---------------- */

/** 开席：每人先应一声，后者接前者的话，不是各说各的独白 */
export async function runOpening({ session, personas, emit, signal, persist }) {
  let spoken = 0;
  for (const [index, persona] of personas.entries()) {
    signal?.throwIfAborted?.();
    const previous = index ? personas[index - 1] : null;
    const step = {
      replyTo: previous ? previous.id : 'user',
      intent: previous
        ? `接${previous.name}刚说的那一句：同意就往前推一步，不同意就直接顶回去，别客套。`
        : '席上刚坐定，你先就议题给出你的判断，只开个头，不要展开成一篇。',
    };
    if (index) await sleep(280);
    try {
      const message = await speakTurn({ session, persona, personas, step, mode: 'opening', emit, signal });
      session.messages.push(message);
      persist?.(session);
      spoken += 1;
    } catch (error) {
      signal?.throwIfAborted?.();
      console.error('[roundtable] 开席发言失败', persona.name, error.message);
    }
  }
  if (!spoken) throw new Error('席上没人开口');
  session.updatedAt = new Date().toISOString();
  persist?.(session);
  emit({ type: 'done', session });
  return session;
}

/** 一轮接话：用户说了一句，或者只是让他们自己继续 */
export async function runTurn({ session, personas, text, mode = 'user', emit, signal, persist }) {
  if (!personas.length) throw new Error('席上还没有人');
  const clean = typeof text === 'string' ? text.trim().slice(0, 2000) : '';
  if (mode !== 'continue' && !clean) throw new Error('先说一句话吧');

  if (clean) {
    const message = { id: newId(), role: 'user', text: clean, at: new Date().toISOString() };
    session.messages.push(message);
    emit({ type: 'message', message });
    persist?.(session);
  }

  emit({ type: 'thinking' });
  const mentioned = clean ? personas.filter((p) => clean.includes(`@${p.name}`)) : [];
  const plan = mentioned.length
    ? mentioned.slice(0, 2).map((p) => ({
      id: p.id,
      replyTo: 'user',
      intent: '提问者点了你的名，正面回应他。',
      forced: true,
    }))
    : await planSpeakers({ topic: session.topic, personas, messages: session.messages, mode, signal });

  emit({
    type: 'plan',
    speakers: plan.map((step) => ({
      id: step.id,
      name: personas.find((p) => p.id === step.id)?.name || '',
      replyTo: step.replyTo,
    })),
  });

  let spoken = 0;
  for (const [index, step] of plan.entries()) {
    signal?.throwIfAborted?.();
    const persona = personas.find((p) => p.id === step.id);
    if (!persona) continue;
    if (index) await sleep(300);
    try {
      const message = await speakTurn({ session, personas, persona, step, mode, emit, signal });
      session.messages.push(message);
      persist?.(session);
      spoken += 1;
    } catch (error) {
      signal?.throwIfAborted?.();
      console.error('[roundtable] 接话失败', persona.name, error.message);
    }
  }

  session.updatedAt = new Date().toISOString();
  persist?.(session);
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
  session.messages.push(message);
  session.updatedAt = new Date().toISOString();
  persist?.(session);
  emit({ type: 'turn_end', turnId, id: 'moderator' });
  emit({ type: 'done', session });
  return session;
}
