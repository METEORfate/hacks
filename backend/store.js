import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readPack, renderStyleDoc, renderVoiceBook, writePack } from './persona-pack.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const PERSONA_DIR = path.join(ROOT, 'personas');
export const DATA_DIR = process.env.ECHOES_DATA_DIR
  ? path.resolve(process.env.ECHOES_DATA_DIR)
  : path.join(ROOT, 'backend', 'data');
export const GEN_DIR = path.join(DATA_DIR, 'personas');

export const ROUND_DIR = path.join(DATA_DIR, 'roundtables');

for (const dir of [DATA_DIR, GEN_DIR, path.join(DATA_DIR, 'chats'), path.join(DATA_DIR, 'memory'), ROUND_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const readJSON = (p, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
};

const writeJSON = (p, data) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const temp = `${p}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(temp, p);
  } finally {
    fs.rmSync(temp, { force: true });
  }
};

/** 读取预置人物（personas/<id>/ 完整档案包） */
export function loadPresetPersonas() {
  if (!fs.existsSync(PERSONA_DIR)) return [];
  return fs
    .readdirSync(PERSONA_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const pack = readPack(path.join(PERSONA_DIR, d.name));
      if (!pack) return null;
      return { ...pack, id: pack.id || d.name, source: 'preset' };
    })
    .filter(Boolean);
}

/** 兼容早期只有一份扁平 JSON 的旧档案 */
function normalizeLegacy(raw) {
  const persona = { ...raw };
  persona.style = persona.style || null;
  persona.dialogues = Array.isArray(persona.dialogues) ? persona.dialogues : [];
  persona.constraints = persona.constraints || {};
  persona.styleDoc = persona.styleDoc || (persona.style ? renderStyleDoc({ ...persona, constraints: persona.constraints }) : '');
  persona.voiceBook = persona.voiceBook || renderVoiceBook(persona);
  persona.casebook = persona.casebook || '';
  return persona;
}

/** 已唤醒（生成）的人物：新格式为目录包，旧格式为扁平 JSON */
export function loadGeneratedPersonas() {
  return fs
    .readdirSync(GEN_DIR, { withFileTypes: true })
    .map((entry) => {
      const full = path.join(GEN_DIR, entry.name);
      if (entry.isDirectory()) {
        const pack = readPack(full);
        return pack ? { ...pack, source: 'distilled' } : null;
      }
      if (!entry.name.endsWith('.json')) return null;
      const raw = readJSON(full);
      return raw ? { ...normalizeLegacy(raw), source: 'distilled' } : null;
    })
    .filter(Boolean);
}

export function allPersonas() {
  const presets = loadPresetPersonas();
  const generated = loadGeneratedPersonas();
  const seen = new Set();
  return [...presets, ...generated].filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
}

export function getPersona(id) {
  return allPersonas().find((p) => p.id === id) || null;
}

export function savePersona(persona) {
  const dir = path.join(GEN_DIR, persona.id);
  writePack(dir, persona);
  // 清掉旧版同名扁平 JSON，避免两份档案并存
  const legacy = path.join(GEN_DIR, `${persona.id}.json`);
  if (fs.existsSync(legacy)) fs.rmSync(legacy, { force: true });
  return persona;
}

export function deletePersona(id) {
  if (!/^[\w-]+$/.test(id)) return;
  const dir = path.join(GEN_DIR, id);
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) fs.rmSync(dir, { recursive: true, force: true });
  const p = path.join(GEN_DIR, `${id}.json`);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  const c = path.join(DATA_DIR, 'chats', `${id}.json`);
  if (fs.existsSync(c)) fs.unlinkSync(c);
  const m = path.join(DATA_DIR, 'memory', `${id}.json`);
  if (fs.existsSync(m)) fs.unlinkSync(m);
}

/** 下发给前端的人物卡：去掉几份只给服务端用的大档案 */
export function publicPersona(persona) {
  const { dialogues, constraints, casebook, voiceBook, styleDoc, style, ...card } = persona;
  return card;
}

/* ---------------- 对话记录 ---------------- */

export function getChats(personaId) {
  return readJSON(path.join(DATA_DIR, 'chats', `${personaId}.json`), []);
}

export function saveChats(personaId, messages) {
  writeJSON(path.join(DATA_DIR, 'chats', `${personaId}.json`), messages.slice(-200));
}

export function appendChats(personaId, newMessages) {
  const list = getChats(personaId);
  saveChats(personaId, [...list, ...newMessages]);
}

export function clearChats(personaId) {
  writeJSON(path.join(DATA_DIR, 'chats', `${personaId}.json`), []);
}

/* ---------------- 长期记忆 ---------------- */

export function getMemory(personaId) {
  return readJSON(path.join(DATA_DIR, 'memory', `${personaId}.json`), []);
}

export function addMemories(personaId, items) {
  const list = getMemory(personaId);
  const existing = new Set(list.map((m) => m.text));
  const added = [];
  for (const item of items) {
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!text || text.length > 120 || existing.has(text)) continue;
    existing.add(text);
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text,
      kind: item.kind || '其他',
      createdAt: new Date().toISOString(),
    };
    list.push(entry);
    added.push(entry);
  }
  writeJSON(path.join(DATA_DIR, 'memory', `${personaId}.json`), list);
  return added;
}

export function deleteMemory(personaId, memoryId) {
  const list = getMemory(personaId).filter((m) => m.id !== memoryId);
  writeJSON(path.join(DATA_DIR, 'memory', `${personaId}.json`), list);
  return list;
}

export function updateMemory(personaId, memoryId, text) {
  const list = getMemory(personaId);
  const entry = list.find((item) => item.id === memoryId);
  if (!entry) return null;
  entry.text = text;
  writeJSON(path.join(DATA_DIR, 'memory', `${personaId}.json`), list);
  return list;
}

/* ---------------- 千年圆桌：持续的一席 ---------------- */

const SAFE_ID = /^[\w-]{1,64}$/;
const roundFile = (scope, id) => path.join(ROUND_DIR, `${scope}__${id}.json`);

/**
 * 一张席面就是一份对话记录：谁在席上、议题是什么、说过哪些话。
 * 存盘后刷新页面还能接着聊，和普通群聊一样。
 */
export function createRoundtable(scope, { personaIds, topic, depth }) {
  const at = new Date().toISOString();
  const session = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    topic,
    personaIds: [...personaIds],
    depth: Number.isFinite(Number(depth)) ? Number(depth) : 3,
    messages: [],
    createdAt: at,
    updatedAt: at,
  };
  writeJSON(roundFile(scope, session.id), session);
  return session;
}

export function getRoundtable(scope, id) {
  if (!SAFE_ID.test(String(id || ''))) return null;
  return readJSON(roundFile(scope, id), null);
}

export function saveRoundtable(scope, session) {
  writeJSON(roundFile(scope, session.id), session);
  return session;
}

export function deleteRoundtable(scope, id) {
  if (!SAFE_ID.test(String(id || ''))) return false;
  const file = roundFile(scope, id);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

/** 侧栏用的席面摘要：不带全文，只留最后一句做个预览 */
export function listRoundtables(scope) {
  const prefix = `${scope}__`;
  return fs
    .readdirSync(ROUND_DIR)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
    .map((name) => readJSON(path.join(ROUND_DIR, name), null))
    .filter((session) => session && session.id && Array.isArray(session.messages))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 20)
    .map((session) => {
      const last = [...session.messages].reverse().find((m) => m.text);
      return {
        id: session.id,
        topic: session.topic,
        personaIds: session.personaIds,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        turns: session.messages.filter((m) => m.role !== 'moderator').length,
        preview: last ? `${last.role === 'user' ? '你' : last.name || '故人'}：${String(last.text).slice(0, 46)}` : '',
      };
    });
}
