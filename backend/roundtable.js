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

/* ---------------- 调度：接下来这几句谁驳谁 ---------------- */

const DEPTH = { min: 2, max: 4, fallback: 3 };

/** 一张席的「交锋深度」：用户说完一句后，故人之间来回几句 */
export function depthOf(session) {
  const n = Number(session?.depth);
  if (!Number.isFinite(n)) return DEPTH.fallback;
  return Math.min(DEPTH.max, Math.max(DEPTH.min, Math.round(n)));
}

/** 谁最久没说话谁先上 */
function rotation(personas, messages) {
  const lastAt = new Map();
  messages.forEach((message, index) => {
    if (message.personaId) lastAt.set(message.personaId, index);
  });
  return personas.slice().sort((a, b) => (lastAt.get(a.id) ?? -1) - (lastAt.get(b.id) ?? -1));
}

/**
 * 排一条「接龙」：第一个人接 seedReplyTo，之后每个人都接前一个人的话。
 * 同一人不会连着说两句，所以两三个人的席也能真的来回顶。
 */
function buildChain({ personas, messages, want, seedReplyTo = 'user' }) {
  if (!personas.length) return [];
  const order = rotation(personas, messages);
  const plan = [];
  for (let i = 0; i < want; i += 1) {
    const prev = plan[plan.length - 1];
    const who = order.find((p) => !prev || p.id !== prev.id);
    if (!who || (prev && prev.id === who.id)) break;
    const replyTo = i === 0 ? seedReplyTo : prev.id;
    plan.push({ id: who.id, replyTo, intent: '' });
  }
  return plan;
}

function normalizePlan(data, personas, messages, want) {
  const ids = new Set(personas.map((p) => p.id));
  const raw = Array.isArray(data?.speakers) ? data.speakers : [];
  const plan = [];
  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!ids.has(id)) continue;
    const prev = plan[plan.length - 1];
    // 同一个人不连着说两句；说过的人后面还可以回来反驳
    if (prev && prev.id === id) continue;
    const target = typeof item?.replyTo === 'string' ? item.replyTo.trim() : '';
    let replyTo = 'user';
    if (ids.has(target) && target !== id) replyTo = target;
    else if (target !== 'user') replyTo = prev ? prev.id : 'user';
    // 第二句起一律接席上的人：否则又变成「每个人分别回答提问者」
    if (plan.length && replyTo === 'user') replyTo = prev.id;
    plan.push({
      id,
      replyTo,
      intent: typeof item?.intent === 'string' ? item.intent.trim().slice(0, 80) : '',
    });
    if (plan.length >= want) break;
  }
  void messages;
  return plan;
}

/** 调度模型失灵时：按轮换顺序硬排一条接龙，至少保证他们会互相接话 */
function fallbackPlan({ personas, messages, want, seedReplyTo = 'user' }) {
  return buildChain({ personas, messages, want, seedReplyTo });
}

async function planSpeakers({ topic, personas, messages, mode, want, signal, seedReplyTo = 'user' }) {
  const roster = personas
    .map((p) => `- ${p.name}（id:${p.id}，${eraOf(p)}${p.title ? `，${p.title}` : ''}）`)
    .join('\n');
  const task = mode === 'continue'
    ? '提问者没有插话，席间安静了一小会儿。接下来这几句他们自己怎么接下去？'
    : '提问者刚说完一句。';

  const system = `你是「千年圆桌」的调度者。你不说话，只安排接下来这几句由谁说、谁驳谁。
在席：
${roster}

议题：${topic}

这是席上的交锋，不是几个人分别回答提问者：
- 排 2 到 ${want} 句。第一句可以是回应提问者（replyTo 填 "user"），但从第二句起，replyTo 必须填席上某人的 id——后一个人要接前一个人的话，不要都回过头去答提问者。
- 第一句之后，下一句必须换一个人，并且立场要和他有摩擦：不同意、挑他的前提，或把他推到他自己没敢去的结论上。
- 同一个 id 不要连着出现两次；三个人都在场时，尽量让第三个人也接上话。
- 若最近有人被质疑、被点名，或提问者的话明显冲着某一人，由他先说。
- 若几个人已经在车轱辘话，换一个还没说话的人，逼他给一个新角度。
intent 用一句不超过 40 字的中文告诉他这一句干什么（驳谁哪一点、往哪儿推、要不要翻自己的立场），不要替他写台词。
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
    const plan = normalizePlan(data, personas, messages, want);
    if (!plan.length) throw new Error('empty plan');
    // 调度只排了一句时补成接龙，别让席面又变回一问一答
    if (plan.length < want && personas.length >= 2) {
      const tail = buildChain({
        personas,
        messages: [...messages, { personaId: plan[plan.length - 1].id }],
        want: want - plan.length,
        seedReplyTo: plan[plan.length - 1].id,
      });
      const lastId = plan[plan.length - 1].id;
      plan.push(...tail.filter((step) => step.id !== lastId));
    }
    if (plan.length) return plan.slice(0, want);
  } catch {
    signal?.throwIfAborted?.();
  }
  return fallbackPlan({ personas, messages, want, seedReplyTo });
}

/* ---------------- 提示词：席间的这一刻 ---------------- */

function sceneBlock({ topic, persona, personas, mode, replyTo, intent, forced }) {
  const others = personas.filter((p) => p.id !== persona.id);
  const roster = others.map((p) => `${p.name}（${eraOf(p)}）`).join('、') || '另一位故人';
  const target = replyTo === 'user' ? null : personas.find((p) => p.id === replyTo);
  const lines = [
    '【此刻】',
    `你与${roster}同坐一席，对面是一位现代提问者。桌上没有议程，只有一壶茶。议题是「${topic}」。`,
    '这是一场当面交锋，不是轮流回答问题：你要接住上一个人说的具体一句，反对就说出你反对的是哪一句，推进就把他没走到的那一步替他走完。',
    '你们是彼此在争，不是各自向提问者汇报观点——不要每个人都从头表一遍态，也不要复述别人说过的。',
    '不要复述他，也不要说"你说得对""确实如此"这类客套。',
  ];
  if (target) {
    lines.push(
      `这一轮你接${target.name}的话：先点出他哪一句你不认（或哪一步跳得太快），再给出你的道理；不必转述他。`
    );
  } else if (mode !== 'opening') {
    lines.push('这一轮你接提问者的话，但别把他的话当成只有你能答——答完就给席上留一个可争的口子。');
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

/** 开席：先各自立一句，然后立刻互相顶回去——不是一排独白 */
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

  // 立论之后补一轮交锋：让他们当场就着彼此的话争起来
  const rebut = buildChain({
    personas,
    messages: session.messages,
    want: Math.min(2, depthOf(session)),
    seedReplyTo: session.messages.at(-1)?.personaId || 'user',
  });
  for (const step of rebut) {
    signal?.throwIfAborted?.();
    const persona = personas.find((p) => p.id === step.id);
    const target = personas.find((p) => p.id === step.replyTo);
    if (!persona) continue;
    await sleep(320);
    try {
      const message = await speakTurn({
        session,
        persona,
        personas,
        step: {
          ...step,
          intent: target
            ? `接${target.name}的话：他刚说的哪一句你最不认，直接顶回去，别客套。`
            : step.intent,
        },
        mode: 'continue',
        emit,
        signal,
      });
      session.messages.push(message);
      persist?.(session);
      spoken += 1;
    } catch (error) {
      signal?.throwIfAborted?.();
      console.error('[roundtable] 开席交锋失败', persona.name, error.message);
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
  const want = depthOf(session);
  const seedReplyTo =
    mode === 'continue'
      ? session.messages.filter((m) => m.personaId).at(-1)?.personaId || 'user'
      : 'user';
  const mentioned = clean ? personas.filter((p) => clean.includes(`@${p.name}`)) : [];

  let plan;
  if (mentioned.length) {
    // 被点名的人先正面回应；但说完就交回席上，由别人来驳他——不然就是私聊
    const named = mentioned.slice(0, 2);
    plan = named.map((p, i) => ({
      id: p.id,
      replyTo: i === 0 ? 'user' : named[0].id,
      intent: '提问者点了你的名，先正面回应他，把话说满，别绕开。',
      forced: true,
    }));
    if (want > plan.length) {
      const lastNamed = plan[plan.length - 1];
      const rest = personas.filter((p) => !named.some((n) => n.id === p.id));
      const tail = buildChain({
        personas: rest,
        messages: [...session.messages, { personaId: lastNamed.id }],
        want: want - plan.length,
        seedReplyTo: lastNamed.id,
      });
      plan.push(
        ...tail.map((step, i) => ({
          ...step,
          intent:
            i === 0
              ? `接${named[named.length - 1].name}的话：他刚那番话你不一定认，挑一处直接顶回去。`
              : `驳${personas.find((p) => p.id === step.replyTo)?.name || '上一位'}，换一个新角度，别重复。`,
        }))
      );
    }
  } else {
    plan = await planSpeakers({
      topic: session.topic,
      personas,
      messages: session.messages,
      mode,
      want,
      seedReplyTo,
      signal,
    });
  }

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
