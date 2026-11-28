import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const PERSONA_DIR = path.join(ROOT, 'personas');
export const DATA_DIR = process.env.ECHOES_DATA_DIR
  ? path.resolve(process.env.ECHOES_DATA_DIR)
  : path.join(ROOT, 'backend', 'data');
export const GEN_DIR = path.join(DATA_DIR, 'personas');

for (const dir of [DATA_DIR, GEN_DIR, path.join(DATA_DIR, 'chats'), path.join(DATA_DIR, 'memory')]) {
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

/** 读取预置人物（personas/<id>/meta.json + SKILL.md） */
export function loadPresetPersonas() {
  if (!fs.existsSync(PERSONA_DIR)) return [];
  return fs
    .readdirSync(PERSONA_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = path.join(PERSONA_DIR, d.name);
      const meta = readJSON(path.join(dir, 'meta.json'));
      if (!meta) return null;
      const skillPath = path.join(dir, 'SKILL.md');
      const skill = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, 'utf8') : '';
      const refs = readJSON(path.join(dir, 'references.json'), []);
      // voice.json 是手写的口吻档案（含语气示范与反例），比 SKILL.md 里的形容词更能约束模型
      const style = readJSON(path.join(dir, 'voice.json')) || meta.style;
      return { ...meta, id: meta.id || d.name, skill, style, references: refs, source: 'preset' };
    })
    .filter(Boolean);
}

/** 已唤醒（生成）的人物 */
export function loadGeneratedPersonas() {
  return fs
    .readdirSync(GEN_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJSON(path.join(GEN_DIR, f)))
    .filter(Boolean)
    .map((p) => ({ ...p, source: 'distilled' }));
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
  writeJSON(path.join(GEN_DIR, `${persona.id}.json`), persona);
  return persona;
}

export function deletePersona(id) {
  const p = path.join(GEN_DIR, `${id}.json`);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  const c = path.join(DATA_DIR, 'chats', `${id}.json`);
  if (fs.existsSync(c)) fs.unlinkSync(c);
  const m = path.join(DATA_DIR, 'memory', `${id}.json`);
  if (fs.existsSync(m)) fs.unlinkSync(m);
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
