import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ROOT, allPersonas, getPersona, getChats, appendChats, clearChats,
  getMemory, addMemories, deleteMemory, updateMemory, publicPersona,
  createRoundtable, getRoundtable, saveRoundtable, deleteRoundtable, listRoundtables,
} from './backend/store.js';
import { runChat } from './backend/chat.js';
import { runDistill } from './backend/distill.js';
import { runOpening, runTurn, runSummary } from './backend/roundtable.js';

const app = express();
app.disable('x-powered-by');

// 长流程（蒸馏、圆桌）里任何漏网的异步异常都不该让整个站点静默退出
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason));
process.on('uncaughtException', (error) => console.error('[uncaughtException]', error));

app.use(express.json({ limit: '24kb' }));
app.use((req, res, next) => {
  const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)echoes_session=([a-f0-9-]{36})(?:;|$)/i)?.[1];
  req.echoesSession = cookie || randomUUID();
  if (!cookie) {
    res.cookie('echoes_session', req.echoesSession, {
      httpOnly: true,
      sameSite: 'strict',
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });
  }
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.static(path.join(ROOT, 'public')));

const busy = new Set();
const scopedId = (req, id) => req.echoesSession + '-' + id;
const trimmed = (value) => typeof value === 'string' ? value.trim() : '';

app.param('id', (req, res, next, id) => {
  const persona = getPersona(id);
  if (!persona) return res.status(404).json({ error: '未找到该故人' });
  req.persona = persona;
  req.storageId = scopedId(req, persona.id);
  next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true, personas: allPersonas().length }));
app.get('/api/personas', (_req, res) => {
  const personas = allPersonas().map(({ skill, references, ...card }) => publicPersona(card));
  res.json({ personas });
});
app.get('/api/personas/:id', (req, res) => res.json({
  persona: {
    ...publicPersona(req.persona),
    memory: getMemory(req.storageId),
    chats: getChats(req.storageId),
  },
}));
/** 档案包预览：SKILL.md / style.md / dialogues / constraints 各自独立，前端可逐份查看 */
app.get('/api/personas/:id/archive', (req, res) => {
  const p = req.persona;
  res.json({
    archive: {
      skill: p.skill || '',
      style: p.styleDoc || '',
      casebook: p.casebook || '',
      voiceBook: p.voiceBook || '',
      dialogues: p.dialogues || [],
      constraints: p.constraints || {},
    },
  });
});
app.get('/api/personas/:id/memory', (req, res) => res.json({ memory: getMemory(req.storageId) }));
app.patch('/api/personas/:id/memory/:mid', (req, res) => {
  if (busy.has(req.storageId)) return res.status(409).json({ error: '请等待当前回复完成' });
  const text = trimmed(req.body?.text);
  if (!text || text.length > 120) return res.status(400).json({ error: '请输入 1–120 字的记忆' });
  const memory = updateMemory(req.storageId, req.params.mid, text);
  if (!memory) return res.status(404).json({ error: '这条记忆已不存在' });
  res.json({ memory });
});
app.delete('/api/personas/:id/memory/:mid', (req, res) => {
  if (busy.has(req.storageId)) return res.status(409).json({ error: '请等待当前回复完成' });
  res.json({ memory: deleteMemory(req.storageId, req.params.mid) });
});
app.delete('/api/personas/:id/chats', (req, res) => {
  if (busy.has(req.storageId)) return res.status(409).json({ error: '请等待当前回复完成' });
  clearChats(req.storageId);
  res.json({ ok: true });
});

function sse(res) {
  const controller = new AbortController();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const write = (text) => {
    if (!res.destroyed && !res.writableEnded) res.write(text);
  };
  const heartbeat = setInterval(() => write(': keep\n\n'), 15000);
  res.on('close', () => {
    clearInterval(heartbeat);
    if (!res.writableEnded) controller.abort();
  });
  return {
    send: (event) => write('data: ' + JSON.stringify(event) + '\n\n'),
    signal: controller.signal,
    abort: () => controller.abort(),
    close: () => {
      clearInterval(heartbeat);
      if (!res.destroyed && !res.writableEnded) res.end();
    },
  };
}

app.post('/api/chat', async (req, res) => {
  const { personaId, message, memoryEnabled } = req.body || {};
  const persona = getPersona(personaId);
  if (!persona) return res.status(404).json({ error: '未找到该故人' });
  const text = trimmed(message);
  if (!text || text.length > 2000) return res.status(400).json({ error: '请输入 1–2000 字的消息' });
  const storageId = scopedId(req, persona.id);
  if (busy.has(storageId)) return res.status(409).json({ error: '请等待当前回复完成' });
  busy.add(storageId);
  const { send, close, signal } = sse(res);
  try {
    const result = await runChat({
      persona,
      history: getChats(storageId),
      userText: text,
      memories: memoryEnabled === true ? getMemory(storageId).slice(-20) : [],
      memoryEnabled: memoryEnabled === true,
      emit: send,
      signal,
    });
    if (signal.aborted) return;
    const at = new Date().toISOString();
    appendChats(storageId, [
      { role: 'user', content: text, at },
      { role: 'assistant', content: result.answer, sources: result.sources, at },
    ]);
    if (result.memoryItems.length) {
      const items = addMemories(storageId, result.memoryItems);
      if (items.length) send({ type: 'memory', items });
    }
    send({ type: 'done', answer: result.answer });
  } catch (error) {
    if (!signal.aborted) {
      console.error('[chat]', error.message);
      send({ type: 'error', message: '对话暂时中断。请检查模型配置或网络后重试。' });
    }
  } finally {
    busy.delete(storageId);
    close();
  }
});

/* ---------------- 唤醒故人：服务端后台蒸馏任务 ----------------
   蒸馏要跑一两分钟。以前它挂在一条 SSE 连接上，页面一切走连接就断、任务跟着死。
   现在任务在服务端跑，页面只是「看客」：换页、刷新、关标签页都不影响进度，
   回来时用 /stream?from=N 补齐错过的事件即可复原界面。 */

const DISTILL_TTL = 30 * 60 * 1000;    // 结束后保留半小时，够重新连回来取结果
const DISTILL_LIMIT = 10 * 60 * 1000;  // 单次唤醒最长十分钟
const distillJobs = new Map();

const jobSnapshot = (job) => ({
  id: job.id,
  name: job.name,
  quick: job.quick,
  status: job.status,
  stage: job.stage,
  elapsed: job.elapsed,
  existing: job.existing,
  persona: job.persona,
  error: job.error,
  startedAt: job.startedAt,
  events: job.events,
});

function createDistillJob(session, { name, quick }) {
  const job = {
    id: randomUUID(),
    session,
    name,
    quick,
    status: 'running',
    stage: '',
    events: [],
    listeners: new Set(),
    persona: null,
    existing: false,
    error: '',
    elapsed: 0,
    startedAt: Date.now(),
    controller: new AbortController(),
    cancelled: false,
  };
  distillJobs.set(job.id, job);

  const emit = (event) => {
    if (job.status !== 'running') return; // 收尾之后的事件一律丢弃
    job.events.push(event);
    if (event.type === 'stage') job.stage = event.key;
    if (event.type === 'done') {
      job.status = 'done';
      job.persona = event.persona || null;
      job.existing = event.existing === true;
      job.elapsed = event.elapsed ?? 0;
    } else if (event.type === 'error') {
      job.status = 'error';
      job.error = event.message || '唤醒中断';
    }
    for (const listener of [...job.listeners]) listener(event);
    if (job.status === 'running') return;
    for (const listener of [...job.listeners]) listener.end();
    job.listeners.clear();
    const timer = setTimeout(() => distillJobs.delete(job.id), DISTILL_TTL);
    timer.unref?.();
  };

  const timeout = setTimeout(() => job.controller.abort(), DISTILL_LIMIT);
  timeout.unref?.();
  (async () => {
    try {
      await runDistill({ name, quick, emit, signal: job.controller.signal });
      if (job.status === 'running') emit({ type: 'error', message: '唤醒中断了，请重试。' });
    } catch (error) {
      if (job.status !== 'running') return;
      if (job.cancelled) return emit({ type: 'error', message: '这次唤醒已取消。' });
      if (job.controller.signal.aborted) return emit({ type: 'error', message: '唤醒超时了，请稍后再试一次。' });
      console.error('[distill]', error.message);
      emit({ type: 'error', message: '唤醒暂时中断。请检查模型配置或网络后重试。' });
    } finally {
      clearTimeout(timeout);
    }
  })();

  return job;
}

app.post('/api/distill', (req, res) => {
  const { name, quick = true } = req.body || {};
  const target = trimmed(name);
  if (!target || target.length > 40) return res.status(400).json({ error: '请输入 1–40 字的人物姓名' });
  // 同一位还在唤醒中：直接复用，避免连点两下开出两个任务
  const running = [...distillJobs.values()].find(
    (job) => job.session === req.echoesSession && job.status === 'running' && job.name === target
  );
  const job = running || createDistillJob(req.echoesSession, { name: target, quick: quick === true });
  res.status(202).json({ job: jobSnapshot(job) });
});

function pickJob(req, res) {
  const job = distillJobs.get(req.params.jid);
  if (!job || job.session !== req.echoesSession) {
    res.status(404).json({ error: '这次唤醒已结束' });
    return null;
  }
  return job;
}

app.get('/api/distill/:jid', (req, res) => {
  const job = pickJob(req, res);
  if (job) res.json({ job: jobSnapshot(job) });
});

/** from=N：先补齐第 N 条之后的旧事件，再接上后续。返回时页面已经「复原」 */
app.get('/api/distill/:jid/stream', (req, res) => {
  const job = pickJob(req, res);
  if (!job) return;
  const from = Math.max(0, Number(req.query.from) || 0);
  const { send, close } = sse(res);
  // 同步回放 + 挂监听之间不会有别的 tick 插入，因此不会漏掉收尾事件
  job.events.slice(from).forEach(send);
  if (job.status !== 'running') return close();
  const listener = (event) => {
    send(event);
    if (event.type === 'done' || event.type === 'error') close();
  };
  listener.end = close;
  job.listeners.add(listener);
  // 页面切走只会摘掉这条连接，任务本身继续跑
  res.on('close', () => job.listeners.delete(listener));
});

app.post('/api/distill/:jid/cancel', (req, res) => {
  const job = pickJob(req, res);
  if (!job) return;
  job.cancelled = true;
  job.controller.abort();
  res.json({ ok: true });
});

/* ---------------- 千年圆桌：一张可以随时插话的席 ---------------- */

const roundRuns = new Map();
const roundKey = (req, rid) => `${req.echoesSession}-rt-${rid}`;
const decorate = (session, personas) => ({
  ...session,
  personas: personas.map((p) => publicPersona(p)),
});

app.param('rid', (req, res, next, rid) => {
  const session = getRoundtable(req.echoesSession, rid);
  if (!session) return res.status(404).json({ error: '这一席已经散了' });
  const personas = (session.personaIds || []).map(getPersona).filter(Boolean);
  if (personas.length < 2) return res.status(409).json({ error: '席上的故人已不在故人阁' });
  req.rt = session;
  req.rtPersonas = personas;
  next();
});

app.get('/api/roundtables', (req, res) => {
  const sessions = listRoundtables(req.echoesSession).map((meta) => ({
    ...meta,
    personaNames: meta.personaIds.map((id) => getPersona(id)?.name).filter(Boolean),
  }));
  res.json({ sessions });
});

/** 每次接话的消息数上限 */
const clampDepth = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 3;
  return Math.min(4, Math.max(2, Math.round(n)));
};

app.post('/api/roundtables', (req, res) => {
  const { personaIds, topic, depth } = req.body || {};
  if (!Array.isArray(personaIds) || personaIds.length < 2 || personaIds.length > 3) {
    return res.status(400).json({ error: '请选择两到三位故人' });
  }
  const unique = [...new Set(personaIds)];
  const personas = unique.map(getPersona).filter(Boolean);
  if (personas.length < 2 || personas.length !== unique.length) return res.status(400).json({ error: '请选择不同的有效人物' });
  const text = trimmed(topic);
  if (!text || text.length > 400) return res.status(400).json({ error: '请输入 1–400 字的议题' });
  const session = createRoundtable(req.echoesSession, {
    personaIds: personas.map((p) => p.id),
    topic: text,
    depth: clampDepth(depth),
  });
  res.status(201).json({ session: decorate(session, personas) });
});

app.patch('/api/roundtables/:rid', (req, res) => {
  const { depth } = req.body || {};
  if (!Number.isFinite(Number(depth))) return res.status(400).json({ error: '接话上限需要是数字' });
  const session = roundRuns.get(roundKey(req, req.rt.id))?.session || req.rt;
  session.depth = clampDepth(depth);
  session.updatedAt = new Date().toISOString();
  saveRoundtable(req.echoesSession, session);
  res.json({ session: decorate(session, req.rtPersonas) });
});

app.get('/api/roundtables/:rid', (req, res) => {
  res.json({ session: decorate(req.rt, req.rtPersonas) });
});

app.delete('/api/roundtables/:rid', (req, res) => {
  if (roundRuns.has(roundKey(req, req.rt.id))) return res.status(409).json({ error: '他们还在说话' });
  deleteRoundtable(req.echoesSession, req.rt.id);
  res.json({ ok: true });
});

/** 用户的新消息可以打断当前发言；已完成的消息留在记录中 */
function roundStream(req, res, handler, { interrupt = false } = {}) {
  const session = req.rt;
  const key = roundKey(req, session.id);
  const previous = roundRuns.get(key);
  if (previous && !interrupt) return res.status(409).json({ error: '他们还在说话' });
  previous?.stop(session);

  const { send, close, signal, abort } = sse(res);
  const run = {
    session,
    stop(latest) {
      abort();
      send({ type: 'done', session: latest });
      close();
    },
  };
  roundRuns.set(key, run);
  const persist = (updated) => {
    signal.throwIfAborted();
    saveRoundtable(req.echoesSession, updated);
  };
  send({ type: 'history', messages: session.messages });
  Promise.resolve()
    .then(() => {
      signal.throwIfAborted();
      return handler({ send, signal, persist });
    })
    .catch((error) => {
      if (signal.aborted) return;
      console.error('[roundtable]', error.message);
      send({ type: 'error', message: error.message?.includes('模型') ? '席间暂时接不上话，请稍后再试。' : error.message });
    })
    .finally(() => {
      if (roundRuns.get(key) === run) roundRuns.delete(key);
      close();
    });
}

app.post('/api/roundtables/:rid/opening', (req, res) => {
  roundStream(req, res, ({ send, signal, persist }) =>
    runOpening({ session: req.rt, personas: req.rtPersonas, emit: send, signal, persist })
  );
});

app.post('/api/roundtables/:rid/turn', (req, res) => {
  const { text, mode, messageId } = req.body || {};
  const continued = mode === 'continue';
  const clean = continued ? '' : trimmed(text);
  if (!continued && (!clean || clean.length > 2000)) {
    return res.status(400).json({ error: '请输入 1–2000 字的话' });
  }
  if (messageId !== undefined && (typeof messageId !== 'string' || !/^[a-f0-9-]{36}$/i.test(messageId))) {
    return res.status(400).json({ error: '消息编号无效' });
  }
  roundStream(req, res, ({ send, signal, persist }) =>
    runTurn({
      session: req.rt,
      personas: req.rtPersonas,
      text: clean,
      mode: continued ? 'continue' : 'user',
      messageId,
      emit: send,
      signal,
      persist,
    }), { interrupt: !continued }
  );
});

app.post('/api/roundtables/:rid/summary', (req, res) => {
  roundStream(req, res, ({ send, signal, persist }) =>
    runSummary({ session: req.rt, personas: req.rtPersonas, emit: send, signal, persist })
  );
});

app.use('/api', (_req, res) => res.status(404).json({ error: '接口不存在' }));
app.use((error, _req, res, _next) => {
  const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
  res.status(status).json({ error: status === 500 ? '服务暂时不可用' : '请求格式或长度无效' });
});

const port = Number(process.env.PORT || 5173);
const host = process.env.HOST || '127.0.0.1';
const server = app.listen(port, host, () => {
  console.log('故人 · Echoes  →  http://' + host + ':' + server.address().port);
});
