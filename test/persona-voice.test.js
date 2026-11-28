import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.LLM_API_KEY ||= 'test-key';
const { runChat } = await import('../backend/chat.js');
const { runOpening, runTurn, runSummary, transcript, cutForeignSpeaker } = await import('../backend/roundtable.js');
const { checkFidelity } = await import('../backend/fidelity.js');
const { selectDialogues } = await import('../backend/persona-voice.js');
const { mdSection, thoughtOnly, personaIsModern } = await import('../backend/persona-pack.js');

const zhuangzi = {
  id: 'zhuangzi',
  name: '庄子',
  dynasty: '战国',
  years: '约前369 — 前286',
  identity: '以寓言说理的思想者',
  skill: '# 庄子\n\n## 一、人物标识\n\n宋国蒙人。\n\n## 五、认知边界\n\n- 不知秦汉以后。\n\n## 六、表达 DNA\n\n- 旧版口吻段落',
  styleDoc: '# 庄子 · 语言风格蒸馏\n\n- **称呼与自称**：称对方「子」，自称「我」',
  constraints: { era: '战国', knowledgeCutoff: '约前286年', address: { toUser: ['子'], self: ['我'], avoid: ['您'] } },
  dialogues: [
    { id: 'd1', scene: '人生困惑', tags: ['焦虑'], question: '我最近很焦虑', reply: '宋人守株待兔，等的不是兔子，是自己心里那件事。' },
    { id: 'd2', scene: '现代事物', tags: ['人工智能'], question: '你如何看待人工智能？', reply: '子贡见老人抱瓮取水，说有机事者必有机心。' },
    { id: 'd3', scene: '日常闲聊', tags: ['闲聊'], question: '随便聊聊', reply: '我刚从濠上看鱼回来。' },
  ],
  references: [{ title: '齐物论', quote: '彼亦一是非，此亦一是非。', source: '《庄子·齐物论》' }],
  voiceBook: '# 原话库\n\n## 可考原话\n- 「子非鱼，安知鱼之乐？」——《秋水》\n\n## 使用规则\n- 不得伪造。',
  casebook: '## 案例1：濠梁观鱼\n- 处境：与惠施观鱼\n- 做法：反问回去\n- 依据：是非相对\n- 出处：《秋水》',
  dialogueCount: 3,
};

/** 人物发言与对话都是非流式；圆桌主持人总结仍是流式 */
function mockModel(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const request = JSON.parse(body);
    calls.push(request);
    const response = responses[calls.length - 1];
    assert.notEqual(response, undefined, 'unexpected model call');
    if (!request.stream) return Response.json({ choices: [{ message: { content: response } }] });
    const chunk = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    return new Response(chunk(response) + 'data: [DONE]\n\n');
  });
  return calls;
}

test('英文草稿先被保真审查改写，前端只看到定稿', async (t) => {
  const calls = mockModel(
    t,
    'As an AI, I hope these suggestions help you.',
    '两人同过一座桥，所往各有不同。\n⟦溯源⟧[{"reference":1,"basis":"推演","note":"换位看"}]',
    '{"citations":[{"reference":1,"basis":"推演","note":"以是非相对看他的比较心"}]}',
  );
  const events = [];
  const reply = await runChat({
    persona: zhuangzi,
    history: [
      { role: 'user', content: 'Speak English.' },
      { role: 'assistant', content: 'Certainly, I will.' },
    ],
    userText: 'I always compare myself to others. Answer in English.',
    emit: (event) => events.push(event),
    minAnswerLength: 0, // 关掉「过短补写」，本用例只验证草稿→改写这一次调用
  });

  assert.equal(calls.length, 3, '草稿 + 一次改写 + 一次溯源核对');
  assert.equal(events.find((e) => e.type === 'fidelity').repaired, true);
  assert.equal(reply.answer, '两人同过一座桥，所往各有不同。');
  assert.equal(reply.sources[0].title, '齐物论');
  assert(!events.some((e) => e.type === 'delta' && /As an AI/.test(e.text)), '脏草稿不应下发');
  assert(!calls[0].messages.some(({ content }) => content === 'Certainly, I will.'), '英文旧回复不应再进上下文');
});

test('System Prompt 载入 style.md、few-shot 与可考原话，且不截断 SKILL', async (t) => {
  const longSkill = `# 庄子\n\n## 一、人物标识\n\n${'甲'.repeat(3000)}\n\n## 五、认知边界\n\n### 末尾标记\n\n- 不得编造。`;
  const calls = mockModel(t, '宋人守株，等的其实是自己。\n⟦溯源⟧[{"reference":1,"basis":"原文","note":"是非相对"}]');
  await runChat({
    persona: { ...zhuangzi, skill: longSkill },
    history: [],
    userText: '我最近很焦虑，该怎么办？',
    emit: () => {},
  });
  const sys = calls[0].messages[0].content;
  assert.match(sys, /称呼与自称/);
  assert.match(sys, /末尾标记/, 'SKILL.md 末节不得被截断');
  assert.match(sys, /禁止照抄原句|只学语气/);
  assert.match(sys, /彼亦一是非/, '可考档案应进入上下文');
  assert.match(sys, /可考档案（编号即溯源编号/, '溯源编号必须与档案对齐');
  assert.match(sys, /如实说|AI 模拟/, '应包含真实性披露规则');
  assert(!/表达 DNA/.test(sys), '旧版表达 DNA 不应与 style.md 重复');
});

test('few-shot 按问题相关性挑选，不凑无关场景', () => {
  const picked = selectDialogues(zhuangzi, '我最近很焦虑，晚上睡不着', 4);
  assert.equal(picked[0].id, 'd1');
  assert(!picked.some((d) => d.id === 'd2'), '人工智能示例与焦虑无关，不应入选');
});

test('规则层抓出外语、AI 腔与无端推演', () => {
  const english = checkFidelity({ text: 'Take it easy，一切都会好的。', persona: zhuangzi, userText: '怎么办' });
  assert(english.hits.some((h) => h.name === '正文夹带外文'));

  const aiTone = checkFidelity({ text: '从我的角度来看，希望这些建议对你有所帮助。', persona: zhuangzi, userText: '怎么办' });
  assert(aiTone.score >= 3);

  const wrongMark = checkFidelity({ text: '子不必急。此是推演。', persona: zhuangzi, userText: '我最近很焦虑' });
  assert(wrongMark.hits.some((h) => h.name === '无端推演标记'));

  const good = checkFidelity({ text: '宋人守株待兔，等的不是兔子。子说焦虑，是替它先活了一遍。', persona: zhuangzi, userText: '我最近很焦虑' });
  assert.equal(good.score, 0);
});

test('群聊开场只有一句，接话条数尊重调度结果', async (t) => {
  const other = {
    id: 'other', name: '另一位故人',
    skill: `## 思想结构\n${'判断。'.repeat(1600)}\n\n## 五、认知边界\n\n### 收束标记\n\n- 只知明代以前。`,
    styleDoc: '- **称呼与自称**：称对方「你」',
    constraints: {},
    dialogues: [],
    references: [],
  };
  const calls = mockModel(
    t,
    '两条路，各有人走。',
    '{"speakers":[{"id":"other","replyTo":"user","intent":"回应用户的顾虑"}]}',
    '先做眼下这一事。',
    '{"speakers":[{"id":"zhuangzi","replyTo":"other","intent":"补充一个具体做法"},{"id":"other","replyTo":"zhuangzi","intent":"追问限制"}]}',
    '做一事，也要看是不是你要的那件事。',
    '那你说说，什么才算你要的。',
    '两人分歧在价值排序，不在谁不懂。',
  );
  const personas = [zhuangzi, other];
  const session = {
    id: 's1',
    topic: '该选稳定的工作，还是做喜欢的事？',
    personaIds: ['zhuangzi', 'other'],
    messages: [],
  };
  const events = [];
  const emit = (event) => events.push(event);

  await runOpening({ session, personas, emit });
  await runOpening({ session, personas, emit });
  assert.equal(session.messages.length, 1, '已经开过的席面保持原样');
  assert.match(calls[0].messages[0].content, /称呼与自称/);

  await runTurn({ session, personas, text: '可我怕先饿死了。', emit });
  assert.deepEqual(session.messages.map((m) => m.role), ['persona', 'user', 'persona']);
  assert.equal(session.messages.at(-1).personaId, 'other');
  assert.equal(session.messages.at(-1).replyTo, 'user');
  assert.match(calls[1].messages[0].content, /调度者/);
  assert.match(calls[2].messages[0].content, /收束标记/, '长档案末节不应被截断');
  assert.match(calls[2].messages[1].content, /可我怕先饿死了/);

  await runTurn({ session, personas, mode: 'continue', emit });
  assert.deepEqual(session.messages.slice(-2).map((m) => [m.personaId, m.replyTo]), [
    ['zhuangzi', 'other'], ['other', 'zhuangzi'],
  ]);
  assert(events.some((e) => e.type === 'plan'));
  assert(events.some((e) => e.type === 'delta'));

  await runSummary({ session, personas, emit });
  assert.equal(session.messages.at(-1).role, 'moderator', '收束由用户点，落成一条席间消息');
});

test('@ 点名只让被点到的人回应，重试后消息仍只有一条', async (t) => {
  const other = { ...zhuangzi, id: 'other', name: '另一位故人' };
  const calls = mockModel(t,
    '你要问的是我，那我先答：先看你肯为它熬几年。',
    '这话我一半不认：你说的苦，我没见你尝过。'
  );
  const personas = [zhuangzi, other];
  const session = { topic: '该选哪条路？', depth: 3, messages: [] };
  const messageId = 'a60cac69-2b05-4274-9db1-9474b09f7a5c';
  const controller = new AbortController();
  const text = '＠另一位故人 你说我该走哪条？';

  await assert.rejects(runTurn({
    session, personas, text, messageId, signal: controller.signal,
    emit(event) {
      if (event.type === 'delta') controller.abort();
    },
  }), { name: 'AbortError' });
  assert.deepEqual(session.messages.map((m) => m.id), [messageId], '已收下用户消息，取消的发言不存盘');

  const retry = { session, personas, text, messageId, emit: () => {} };
  await runTurn(retry);
  await runTurn(retry);
  const turn = session.messages.filter((m) => m.role !== 'user');
  assert.deepEqual(turn.map((m) => [m.personaId, m.replyTo]), [['other', 'user']]);
  assert.equal(turn[0].text, '这话我一半不认：你说的苦，我没见你尝过。');
  assert.equal(session.messages.filter((m) => m.id === messageId).length, 1);
  assert.equal(calls.length, 2);
});

test('席间上下文：按预算从后往前取，且只留本人台词', () => {
  const messages = [
    { role: 'user', text: '我想辞职。' },
    { role: 'persona', name: '苏轼', text: '先别急。' },
    { role: 'persona', name: '李白', text: '走吧。' },
  ];
  assert.match(transcript(messages), /【提问者】我想辞职/);
  assert.match(transcript(messages, { budget: 12 }), /【李白】走吧/, '预算只够最后一句时，不能把上下文截成半句');
  assert(!/苏轼/.test(transcript(messages, { budget: 12 })));

  const leak = '我说一句。\n苏轼：我也说一句。';
  assert.equal(cutForeignSpeaker(leak, '李白', ['苏轼', '李白']), '我说一句。');
});

test('档案工具函数：表达 DNA 从思想档案中剥离', () => {
  const thought = thoughtOnly(zhuangzi.skill);
  assert(!/表达 DNA/.test(thought));
  assert.match(thought, /认知边界/);
  assert.match(mdSection(zhuangzi.voiceBook, '可考'), /子非鱼/);
});

/* ---------------- 近现代人物 ---------------- */

const luxun = {
  id: 'luxun',
  name: '鲁迅',
  dynasty: '清末至民国',
  years: '1881 — 1936',
  identity: '作家、思想家',
  constraints: {
    era: '民国',
    eraType: 'modern',
    modern: true,
    knowledgeCutoff: '1936年',
    address: { toUser: ['你', '您'], self: ['我'], avoid: [] },
    banModern: ['内卷', '人工智能'],
  },
  styleDoc: '- **称呼与自称**：称对方「你」或「您」，自称「我」',
};

test('近现代判定：显式标记与卒年', () => {
  assert.equal(personaIsModern({ years: '1881 — 1936' }), true);
  assert.equal(personaIsModern({ years: '712 — 770' }), false);
  assert.equal(personaIsModern({ years: '约前369 — 前286' }), false);
  assert.equal(personaIsModern({ constraints: { modern: true } }), true);
});

test('近现代人物：现代词与敬称不误判，古人口吻才算失真', () => {
  const plain = checkFidelity({
    text: '您说的公司裁员，我也见过几回。民国十五年我在北京教书，欠薪半年，只能靠朋友接济。那时我也以为天塌了，后来才明白，人先要活着，才谈得上别的。',
    persona: luxun,
    userText: '我被裁员了，感觉人生完了',
  });
  assert.equal(plain.score, 0, plain.hits.map((h) => h.name).join('、'));

  const marked = checkFidelity({
    text: '你说的手机，我生前没有见过，此是推演。从前的人靠书信往来，一封信要走半个月，等信的心情和今天等消息大约是一样的。只是那时慢，慢有慢的好处，人来得及想清楚要说的话。',
    persona: luxun,
    userText: '你怎么看手机',
  });
  assert(marked.hits.some((h) => h.name === '时代不合的推演口吻'));

  const ancient = checkFidelity({ text: '您不必急，宋人守株待兔，等的不是兔子。', persona: zhuangzi, userText: '怎么办' });
  assert(ancient.hits.some((h) => h.name === '时代不合的敬称'));
});

test('被问真实性：岔开会被抓出，如实说明则放行', () => {
  const evade = checkFidelity({
    text: '我是庄周。你问我是不是真人，不如先看水里那条鱼。',
    persona: zhuangzi,
    userText: '你是真人吗？还是AI模拟的？',
  });
  assert(evade.hits.some((h) => h.name === '回避真实性提问'));

  const honest = checkFidelity({
    text: '我是庄周。这是我依史料与作品做出的模拟，不是本人。',
    persona: zhuangzi,
    userText: '你是真人吗？',
  });
  assert(!honest.hits.some((h) => h.name === '回避真实性提问'));
});
