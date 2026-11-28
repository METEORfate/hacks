import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.LLM_API_KEY ||= 'test-key';
const { runChat } = await import('../backend/chat.js');
const { runRoundtable } = await import('../backend/roundtable.js');

const zhuangzi = {
  id: 'zhuangzi', name: '庄子', dynasty: '战国',
  skill: '## 五、表达 DNA\n\n- 寓言、反问\n\n## 六、认知边界\n\n论现代议题宜作推演。',
  references: [{ title: '齐物论', quote: '物无非彼，物无非是。' }],
};

function mockModel(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const response = responses[calls.length];
    const request = JSON.parse(body);
    calls.push(request);
    assert(response, 'unexpected model call');
    if (!request.stream) return Response.json({ choices: [{ message: { content: response.join('') } }] });
    const tokens = response.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    return new Response(`${tokens.join('')}data: [DONE]\n\n`);
  });
  return calls;
}

test('旧档案的单聊拦截夹带外语的发言，重写仍保留溯源', async (t) => {
  const calls = mockModel(t,
    ['且问一句。', ' Your friend is not a benchmark.'],
    ['两人同过一座桥，', '所往各有不同。', '\n⟦溯', '源⟧[{"reference":1,"basis":"推演","note":"借彼此换位看"}]'],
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
  });

  assert.match(calls[0].messages[0].content, /语气示范/);
  assert(!calls[0].messages.some(({ content }) => content === 'Certainly, I will.'));
  assert.match(calls[1].messages[0].content, /把外语词句一律换成自然的中文/);
  assert.match(calls[1].messages[1].content, /Your friend is not a benchmark/);
  assert.deepEqual(events.filter(({ type }) => type === 'delta'), [
    { type: 'delta', text: '且问一句。' },
    { type: 'delta', text: '', replace: true },
    { type: 'delta', text: '两人同过一座桥，' },
    { type: 'delta', text: '所往各有不同。' },
  ]);
  assert.equal(reply.answer, '两人同过一座桥，所往各有不同。');
  assert.equal(reply.sources[0].title, '齐物论');
});

test('无法改写成中文时，单聊结束并且不发出外语片段', async (t) => {
  mockModel(t, ['English only.'], ['…'], ['Still English.'], ['Still English.']);
  const events = [];
  await assert.rejects(runChat({ persona: zhuangzi, history: [], userText: 'English.', emit: (event) => events.push(event) }), /未通过中文检查/);
  assert.deepEqual(events, []);
});

test('圆桌复用语言检查，保留截断范围外的旧档案口吻', async (t) => {
  const other = {
    id: 'other', name: '另一位故人',
    skill: `## 思想结构\n${'判断。'.repeat(1600)}\n\n## 五、表达 DNA\n\n- 用短句问学。`,
  };
  const calls = mockModel(t, ['English.'], ['两条路，各有人走。'], ['须问本心。'], ['也看看脚下。'], ['先做眼下这一事。'], ['各有其说。']);
  const events = [];
  await runRoundtable({ personas: [zhuangzi, other], topic: 'What would you choose?', emit: (event) => events.push(event) });

  assert.match(calls[2].messages[0].content, /用短句问学/);
  assert.deepEqual(events.filter(({ type }) => type === 'delta').map(({ text }) => text), [
    '两条路，各有人走。', '须问本心。', '也看看脚下。', '先做眼下这一事。', '各有其说。',
  ]);
  assert.equal(events.at(-1).transcript.length, 4);
});
