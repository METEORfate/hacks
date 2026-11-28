import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  ROOT, allPersonas, getPersona, getChats, appendChats, clearChats,
  getMemory, addMemories, deleteMemory, updateMemory, publicPersona,
} from './backend/store.js';
import { runChat } from './backend/chat.js';
import { runDistill } from './backend/distill.js';
import { runRoundtable } from './backend/roundtable.js';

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

app.post('/api/distill', async (req, res) => {
  const { name, quick = true } = req.body || {};
  const target = trimmed(name);
  if (!target || target.length > 40) return res.status(400).json({ error: '请输入 1–40 字的人物姓名' });
  const { send, close, signal } = sse(res);
  try {
    await runDistill({ name: target, quick: quick === true, emit: send, signal });
  } catch (error) {
    if (!signal.aborted) {
      console.error('[distill]', error.message);
      send({ type: 'error', message: '唤醒暂时中断。请检查模型配置或网络后重试。' });
    }
  } finally {
    close();
  }
});

app.post('/api/roundtable', async (req, res) => {
  const { personaIds, topic } = req.body || {};
  if (!Array.isArray(personaIds) || personaIds.length < 2 || personaIds.length > 3) {
    return res.status(400).json({ error: '请选择两到三位故人' });
  }
  const personas = [...new Set(personaIds)].map(getPersona).filter(Boolean);
  if (personas.length !== personaIds.length) return res.status(400).json({ error: '请选择不同的有效人物' });
  const text = trimmed(topic);
  if (!text || text.length > 400) return res.status(400).json({ error: '请输入 1–400 字的议题' });
  const { send, close, signal } = sse(res);
  try {
    await runRoundtable({ personas, topic: text, emit: send, signal });
  } catch (error) {
    if (!signal.aborted) {
      console.error('[roundtable]', error.message);
      send({ type: 'error', message: '圆桌暂时中断。请检查模型配置或网络后重试。' });
    }
  } finally {
    close();
  }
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
