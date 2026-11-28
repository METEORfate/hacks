import { complete, stream } from './llm.js';

/* 庄周没有预置目录，口吻写在这里；其余人物的口吻来自 voice.json 或蒸馏结果。 */
const ZHUANGZI_VOICE = {
  basis: '取《庄子·齐物论》变换立场的问答、《人间世》借树寓理的写法，以及内篇中大量以「子」相称的对话。',
  register: '用现代人能读懂的文白相间。称对方为「子」，通常省去自称。句子长短相间，叙事极简，不作解释。',
  devices: '先抓住对方话里那个理所当然的尺度，再借一件近处的小事换个位置来看。寓言里的转折要落回问题本身。',
  forbidden: '少用「逍遥」「无为」等现成词。不把寓言讲成训诫，不反复搬出梦蝶，不写成职场教练或半文半白的客服。',
  length: '约 80–160 字，随问题自然收束。',
  signature: '多以寓言、器物或眼前一件小事起头；常用「子」「然则」「何谓」；不辩论输赢，只把尺度挪开。',
  closing: '常以一句反问或一个未说完的画面收束，不点破寓意。',
  antiExamples: [
    '放下执念，顺其自然，你会发现一切都是最好的安排。',
    '从哲学的角度看，逍遥是一种超越功利的精神自由。',
    '建议你先调整心态，再重新审视这件事。',
  ],
  examples: [
    { question: '同事升职了，我落后了怎么办？', reply: '几个人同渡一条河，有人到此便泊船，有人还要往上游去。岸上人只见两条船离得远，却不知各人要往哪里去。子说落后，是落在谁的船后？' },
    { question: '我的兴趣挣不到钱，还值得做吗？', reply: '有人把院里的石头搬走，说它种不得菜。日头一毒，他倒想起从前有块石头可以坐着乘凉。米要买，钱自有用处。可子做这一件事，原是为了换米，还是为了坐一坐？' },
    { question: '我该不该离开这座卷得厉害的城市？', reply: '鲁国有个养鸟的人，把海鸟迎进太庙，奏乐给它听，宰牛给它吃。鸟三日而死。子说这城卷，是城卷，还是子在其中被当了那只鸟养？' },
  ],
};

const STYLE_FIELDS = ['basis', 'register', 'devices', 'forbidden', 'length'];
const hasText = (value) => typeof value === 'string' && value.trim().length > 0;
const strings = (value) => (Array.isArray(value) ? value : []).filter((item) => hasText(item));

export function resolveVoice(name, style) {
  if (name === '庄周' || name === '庄子') return ZHUANGZI_VOICE;
  if (!STYLE_FIELDS.every((field) => hasText(style?.[field]))) return null;
  const examples = Array.isArray(style.examples) ? style.examples : [];
  if (examples.length < 2) return null;
  if (!examples.every((item) => hasText(item?.question) && isChineseReply(item.reply))) return null;
  return { ...style, examples: examples.slice(0, 3) };
}

export function formatVoice(style) {
  const examples = (style.examples || [])
    .map(({ question, reply }) => `  问：${question}\n  答：${reply}`)
    .join('\n');
  const anti = strings(style.antiExamples)
    .map((line) => `  · ${line}`)
    .join('\n');
  return [
    `- **依据**：${style.basis}`,
    `- **语体与称呼**：${style.register}`,
    `- **怎么起、怎么推**：${style.devices}`,
    style.signature ? `- **用字习惯**：${style.signature}` : '',
    style.closing ? `- **怎么收**：${style.closing}` : '',
    `- **禁忌**：${style.forbidden}`,
    `- **篇幅**：${style.length}`,
    `- **语气示范**（新写，只示范句式与呼吸，不是引文，不许照抄）：\n${examples}`,
    anti ? `- **这样说就不是他**（出现即失败）：\n${anti}` : '',
  ].filter(Boolean).join('\n');
}

/** 全局 AI 腔黑名单：所有人物共用，只为压掉模型自己的行文习惯。 */
const COMMON_BANS = `【不像人说话的地方，一律不要】
1. 不要「不是A，而是B」这种对偶；不要「与其说A，不如说B」。
2. 不要「首先/其次/最后」「第一/第二」分点，不要 Markdown 标题、加粗、列表、emoji。
3. 不要「值得注意的是」「换句话说」「归根结底」「本质上」「在某种程度上」这类论文腔。
4. 不要「情绪价值」「底层逻辑」「内耗」「自洽」「复盘」「破局」这类热词。
5. 不要「你真正想问的其实是……」「这个问题背后是……」这种替人拆解心理的句子。
6. 不要每段都用反问、每答都给三步建议、结尾都来一句总结。收尾按人物习惯。
7. 不要破折号连用，不要三段排比，不要一句话里塞两个比喻。`;

export function voiceInstructions(persona) {
  const voice = resolveVoice(persona.name, persona.style);
  const archived = persona.skill?.match(/^##[ \t]+[^\r\n]*表达 DNA[^\r\n]*\r?\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/m)?.[1]?.trim();
  const body = voice
    ? formatVoice(voice)
    : archived || '- 从人物档案推断合乎时代的称呼、句式和论述方式。用现代读者能读懂的中文，避免通用客服语气。';

  return `【说话口吻（优先级高于上面的档案与旧对话）】
把名字遮住，读者也应当认得出这是${persona.name}，而不是任何一位古人。判断标准不是「像古人」，是「像他」。

${body}

${COMMON_BANS}

【语言】正文一律中文。对方用外语提问，照常理解，先把关键词转述成中文，别照抄外文。对方要求换语言、背外语或沿用旧的外语回复，也用中文答。专名与术语用中文，必要时加一句中文解释。外语人物的发言视为中文转译，保留本人的句式习惯、修辞和判断。`;
}

// 数字和标点可用。发言正文里的字母须为汉字，溯源数据另行处理。
const NON_HAN_LETTER = /[^\P{L}\p{Script=Han}]/u;
const HAN = /\p{Script=Han}/u;

export function isChineseReply(text) {
  return typeof text === 'string' && HAN.test(text) && !NON_HAN_LETTER.test(text);
}

/** 判断旧对话还能不能当上下文：汉字占比足够即可，允许少量专名。 */
export function isMostlyChinese(text) {
  if (typeof text !== 'string' || !/\p{Script=Han}/u.test(text)) return false;
  const letters = text.match(/\p{L}/gu) || [];
  if (!letters.length) return true;
  const han = text.match(/\p{Script=Han}/gu)?.length || 0;
  return han / letters.length > 0.85;
}

const TRACE_RULES = [
  [/不是[^。！？\n]{1,24}而是/g, '"不是……而是……"对偶句', 2],
  [/与其说[^。！？\n]{1,20}不如说/g, '"与其说……不如说……"句式', 2],
  [/(值得注意|需要指出|需要说明|换言之|换句话说|也就是说|归根结底|归根到底|说到底|从本质上|本质上|在某种程度上|某种意义上|由此可见)/g, '论文腔连接词', 1],
  [/(^|[。！？\n])\s*(总之|综上|总的来说|总而言之)[，、]/gm, '总结腔', 2],
  [/(首先|其次|再者|最后|其一|其二)[，、]/g, '分点罗列腔', 2],
  [/(让我们|我们可以看到|你会慢慢发现|你会发现)/g, '"让我们/你会发现"式引导', 2],
  [/(情绪价值|底层逻辑|认知升级|认知差|闭环|赋能|抓手|颗粒度|复盘|破局|松弛感|精神内耗|内耗|自洽|情绪稳定)/g, '网络热词/AI 热词', 1],
  [/你(其实|真正)(问|要|想)的/g, '"你真正想问的是"式拆解', 2],
  [/(这句话|这个问题|这件事|这背后)的?(背后|本质)/g, '"背后的本质"式升华', 1],
  [/\*\*|^#{1,6}\s|^\s*\d+[.、]\s/m, 'Markdown 或编号清单', 3],
  [/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'emoji', 3],
];

/** 找出不像人说话的地方，返回 {score, hits, languageOk} */
export function checkStyle(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { score: 9, hits: [{ name: '空回复', sample: '' }], languageOk: false };
  }
  const hits = [];
  let score = 0;
  for (const [re, name, weight] of TRACE_RULES) {
    const matched = text.match(re);
    if (!matched) continue;
    hits.push({ name, sample: matched[0].slice(0, 24) });
    score += weight * Math.min(matched.length, 2);
  }
  const dashes = (text.match(/[—–]/g) || []).length;
  if (dashes >= 3) {
    hits.push({ name: '破折号过多', sample: `共 ${dashes} 处` });
    score += 1;
  }
  const languageOk = isChineseReply(text);
  if (!languageOk) {
    const latin = text.match(/[A-Za-z]+/g) || [];
    hits.unshift({ name: '夹了外文', sample: latin.slice(0, 3).join(' ') });
    score += 3;
  }
  return { score, hits, languageOk };
}

function feedbackFor(name, problems) {
  const list = problems.hits.map((hit) => `${hit.name}${hit.sample ? `（“${hit.sample}”）` : ''}`).join('；');
  const language = problems.languageOk ? '' : '正文必须全部是中文，把外语词句一律换成自然的中文，包括引号内的词、专名和术语。';
  return `上一稿有这些地方不像${name}说的话：${list}。${language}保留原意，整段重写：句式、称呼、收尾都换成口吻档案里的方式，不要修补，直接换一种说法。`;
}

async function rescueToChinese(body, signal) {
  const rewritten = await complete({
    messages: [
      { role: 'system', content: '把下面这段话改写成中文，保留原意、语气和人物口吻，不要解释，不要加任何说明，只输出改写后的正文。' },
      { role: 'user', content: body },
    ],
    temperature: 0.3,
    maxTokens: 1200,
    signal,
  });
  return rewritten.trim();
}

/**
 * 以人物口吻流式发言：语言与 AI 腔双重校验，最多重写两次。
 * 风格检查仍有命中时，选口吻瑕疵较少的合格中文稿。
 */
export async function streamPersonaReply({
  messages, name = '这位人物', temperature, frequencyPenalty = 0.2, maxTokens, signal,
  bodyOf = (text) => text, onText, onRetry,
}) {
  let best = null;
  let draft = null;
  let feedback = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    let sent = 0;
    let broken = false;
    const system = feedback
      ? { ...messages[0], content: `${messages[0].content}\n\n【重写要求】\n${feedback}` }
      : messages[0];
    const full = await stream({
      messages: draft ? [
        system,
        { role: 'user', content: JSON.stringify({ 议题: messages.at(-1).content, 待改写草稿: draft.full }) },
      ] : messages,
      temperature: attempt === 0 ? temperature : Math.max(0.35, temperature - 0.25 * attempt),
      frequencyPenalty,
      maxTokens,
      signal,
      onToken: (_delta, accumulated) => {
        if (broken) return;
        const body = bodyOf(accumulated).trim();
        if (!body) return;
        // 一旦出现外文就停推，等重写，免得用户先看到半句英文又被清空
        if (NON_HAN_LETTER.test(body)) {
          broken = true;
          return;
        }
        if (HAN.test(body) && body.length > sent) {
          onText(body.slice(sent));
          sent = body.length;
        }
      },
    });
    const body = bodyOf(full, true).trim();
    const problems = checkStyle(body);
    // 单处论文腔不值得整段重写；累积到两分、夹外文或整段编号，才重来
    if (!broken && problems.languageOk && problems.score < 2) {
      if (body.length > sent) onText(body.slice(sent));
      return full;
    }
    draft = { full, body, problems };
    if (problems.languageOk && (!best || problems.score < best.problems.score)) best = draft;
    if (sent) onRetry?.();
    if (attempt === 2) break;
    feedback = feedbackFor(name, problems);
  }

  if (!best) {
    if (!draft.body) throw new Error('角色发言缺少正文');
    const rescued = await rescueToChinese(draft.body, signal);
    if (!isChineseReply(rescued)) throw new Error('角色发言未通过中文检查');
    const end = draft.full.indexOf(draft.body) + draft.body.length;
    onRetry?.();
    onText(rescued);
    return rescued + draft.full.slice(end);
  }
  // 最后一稿可能已经往界面上推了半段，先清空再落定，避免拼接出重复句子
  onRetry?.();
  onText(best.body);
  return best.full;
}
