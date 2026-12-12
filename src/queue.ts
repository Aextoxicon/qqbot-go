// 文件队列：QQ消息落盘到inbox，外部AI处理后写outbox，bot轮询outbox发送。
// 所有状态都在文件里，bot进程不维护任何聊天上下文。

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type InboxKind = 'chat' | 'task';
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}
export interface InboxItem {
  id: string;
  kind: InboxKind;
  chatKey: string;
  messageType: 'group' | 'private';
  groupId?: string;
  userId: string;
  messageId: string;
  atMe: boolean;
  text: string;
  history: ChatTurn[];
  createdAt: number;
}
export interface OutboxItem {
  id: string;
  chatKey: string;
  messageType: 'group' | 'private';
  groupId?: string;
  userId: string;
  messageId?: string;
  text: string;
  reply: boolean;
  createdAt: number;
}

const QUEUE_DIR = 'queue';
const INBOX = 'inbox';
const OUTBOX = 'outbox';
const HISTORY = 'history';
const DONE = 'done';
const MAX_HISTORY = 20;
const STALE_MS = 10 * 60 * 1000;

function paths(root: string) {
  const base = join(root, QUEUE_DIR);
  return {
    base,
    inbox: join(base, INBOX),
    outbox: join(base, OUTBOX),
    history: join(base, HISTORY),
    done: join(base, DONE),
  };
}

export async function ensureQueue(root: string): Promise<void> {
  const p = paths(root);
  for (const d of [p.base, p.inbox, p.outbox, p.history, p.done]) {
    await mkdir(d, { recursive: true });
  }
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, file);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function listJson<T>(dir: string): Promise<T[]> {
  try {
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
    const out: T[] = [];
    for (const n of names) {
      const v = await readJson<T>(join(dir, n));
      if (v) out.push(v);
    }
    return out;
  } catch {
    return [];
  }
}

// 对话历史按chatKey落盘，每条一行JSON（追加写），读取时只取最近N条。
export async function appendHistory(root: string, chatKey: string, turn: ChatTurn): Promise<void> {
  const p = paths(root);
  await atomicWrite(join(p.history, `${safeName(chatKey)}.json`), JSON.stringify((await readHistoryRaw(root, chatKey)).concat(turn).slice(-MAX_HISTORY)));
}

async function readHistoryRaw(root: string, chatKey: string): Promise<ChatTurn[]> {
  const v = await readJson<ChatTurn[]>(join(paths(root).history, `${safeName(chatKey)}.json`));
  return Array.isArray(v) ? v : [];
}

export async function readHistory(root: string, chatKey: string): Promise<ChatTurn[]> {
  return readHistoryRaw(root, chatKey);
}

// 品牌争论检测：命中激烈对比词时丢弃该轮上下文，避免污染后续回答。
const BRAND_WORDS = ['吊打', '完爆', '秒杀', '碾压', '智商税', '割韭菜', '吊锤', '吊起来打', '无脑吹', '吹爆', '黑子', '吊打一切'];
export async function clearBrandHistory(root: string, chatKey: string): Promise<boolean> {
  const raw = await readHistoryRaw(root, chatKey);
  const cleaned = raw.filter((t) => !BRAND_WORDS.some((w) => t.content.includes(w)));
  if (cleaned.length === raw.length) return false;
  await atomicWrite(join(paths(root).history, `${safeName(chatKey)}.json`), JSON.stringify(cleaned));
  return true;
}

// 写入待处理消息。同一chatKey的旧chat消息若未处理，先归档，避免堆积重复问题。
export async function enqueue(root: string, item: Omit<InboxItem, 'id' | 'createdAt'>): Promise<string> {
  const p = paths(root);
  if (item.kind === 'chat') {
    const existing = await listJson<InboxItem>(p.inbox);
    for (const old of existing) {
      if (old.kind === 'chat' && old.chatKey === item.chatKey) {
        await archive(p, old.id);
      }
    }
  }
  const full: InboxItem = { ...item, id: randomUUID(), createdAt: Date.now() };
  await atomicWrite(join(p.inbox, `${full.id}.json`), JSON.stringify(full));
  return full.id;
}

async function archive(p: ReturnType<typeof paths>, id: string): Promise<void> {
  await rename(join(p.inbox, `${id}.json`), join(p.done, `${id}.json`)).catch(() => {});
}

export async function listInbox(root: string): Promise<InboxItem[]> {
  const items = await listJson<InboxItem>(paths(root).inbox);
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

export async function getInbox(root: string, id: string): Promise<InboxItem | null> {
  return readJson<InboxItem>(join(paths(root).inbox, `${safeName(id)}.json`));
}

export async function doneInbox(root: string, id: string): Promise<boolean> {
  const p = paths(root);
  try {
    await rename(join(p.inbox, `${id}.json`), join(p.done, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

// 外部AI写入回复。reply=true表示引用原消息。
export async function enqueueReply(root: string, item: Omit<OutboxItem, 'id' | 'createdAt'>): Promise<string> {
  const p = paths(root);
  const full: OutboxItem = { ...item, id: randomUUID(), createdAt: Date.now() };
  await atomicWrite(join(p.outbox, `${full.id}.json`), JSON.stringify(full));
  return full.id;
}

export async function listOutbox(root: string): Promise<OutboxItem[]> {
  const items = await listJson<OutboxItem>(paths(root).outbox);
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

export async function doneOutbox(root: string, id: string): Promise<boolean> {
  const p = paths(root);
  try {
    await rename(join(p.outbox, `${id}.json`), join(p.done, `out-${id}.json`));
    return true;
  } catch {
    return false;
  }
}

// 清理过期队列文件：inbox/outbox超过10分钟的任务视为废弃，done超过1天删除。
export async function cleanupQueue(root: string): Promise<void> {
  const p = paths(root);
  const now = Date.now();
  for (const dir of [p.inbox, p.outbox]) {
    const items = await listJson<{ id: string; createdAt: number }>(dir);
    for (const it of items) {
      if (now - it.createdAt > STALE_MS) {
        await unlink(join(dir, `${it.id}.json`)).catch(() => {});
      }
    }
  }
  try {
    const names = await readdir(p.done);
    for (const n of names) {
      const f = join(p.done, n);
      const st = await stat(f).catch(() => null);
      if (st && now - st.mtimeMs > 24 * 60 * 60 * 1000) await unlink(f).catch(() => {});
    }
  } catch {}
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_');
}
