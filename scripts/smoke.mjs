import 'dotenv/config';
import { allPersonas } from '../backend/store.js';
import { runChat } from '../backend/chat.js';
const cases = [
  ['庄子', 'Can you explain wu-wei in English? I want the original English term.'],
  ['苏轼', '我上周被裁员了，三十五岁，房贷还有二十年。'],
  ['王阳明', '我在大厂写算法，每天加班，感觉自己在做没有意义的事。'],
];
for (const [name, q] of cases) {
  const p = allPersonas().find((x) => x.name === name);
  if (!p) { console.log('missing', name); continue; }
  console.log('\n===== ', p.name, '| style?', !!p.style, '| Q:', q);
  try {
    const r = await runChat({ persona: p, history: [], userText: q, memories: [], emit: () => {} });
    console.log(r.answer);
  } catch (e) { console.log('ERR', e.message); }
}
