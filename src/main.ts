#!/usr/bin/env node
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { hostname, totalmem, freemem, loadavg } from 'node:os';
import { mkdir, readdir, stat, unlink, utimes } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Config, parseConfig, logFatal, cwd } from './config.js';
import { Bot, Event, AmbiguousError } from './onebot.js';
import { fileHandler } from './filesrv.js';
import { Downloader, DownloadResult, fileSize, humanSize } from './download.js';
import {
  enqueue, listOutbox, doneOutbox, appendHistory, readHistory, ensureQueue,
  clearBrandHistory, cleanupQueue, ChatTurn,
} from './queue.js';

const reURL = /https?:\/\/[^\s"'<>，。；、）)]+/g;
const reURLOnce = /https?:\/\/[^\s"'<>，。；、）)]+/;
const reBV = /\bBV[0-9A-Za-z]{10}\b/g;

interface Job { ev: Event; target: string }

let seen: Map<string, number> = new Map();
let pending = 0;
let queue: Job[] = [];
let queueBusy = false;

// 队列当前是串行的（一次只跑一个processJob），同一时刻不会有两个下载写同一个
// "<id>.mp4"。同target再次出现时，yt-dlp检测到文件已存在会跳过下载、直接复用。
// 这张表是为将来把worker改成并发时防「同target同时写文件」预留的防御；
// 现在永远不会命中（同一时刻只有一个processJob在运行）。
const inflight = new Map<string, Promise<DownloadResult>>();

// 文件保留时长：发送成功后不再立即删除，改为定时清理「创建超过该时长的文件」。
const FILE_KEEP_MS = 5 * 60 * 1000;

// 被 @ 时的同群节流：同一群30秒内只回一次，防刷屏。
const mentionCooldown = new Set<string>();
const MENTION_COOLDOWN_MS = 30 * 1000;

// 群聊复读：同群、同纯文本在窗口内累计出现第2次时，延迟5秒后bot也在本群重发。
const ECHO_DELAY_MS = 5 * 1000;
const ECHO_WINDOW_MS = 60 * 1000;
const echoState = new Map<string, { count: number; lastAt: number; fired: boolean }>();

// 冷却与群开关：纯规则，不依赖AI，决定哪些消息写入inbox交给外部AI处理。
const aiCooldown = new Map<string, number>();
const AI_PRIVATE_COOLDOWN_MS = 10 * 1000;
const aiEnabledGroups = new Set<string>();

// 队列根目录（项目根/queue），所有聊天上下文落盘，bot进程不驻留历史。
const QUEUE_ROOT = join(cwd(), '..');

function onMessage(b: Bot, ev: Event) {
  if (b.cfg.dumpRaw && ev.message && ev.message.some((s) => s.type !== 'text')) {
    console.log(`[raw] 群=${ev.group_id} 用户=${ev.user_id} 段类型=[${(ev.message || []).map((s) => s.type).join(',')}]`);
    console.log(JSON.stringify(ev, null, 2));
  }

  // 群聊里有人 @ 机器人 → 在该群 @ 配置的账号（--mention-to 或 QQBOT_MENTION_TO，留空关闭）。
  // 放在最前，确保纯 @（无文本）也能触发；qq==='all'（@全体）不匹配数字self_id，天然排除。
  if (ev.message_type === 'group' && b.cfg.mentionTo && ev.self_id) {
    const atMe = isAtMe(ev);
    const gid = String(ev.group_id);
    // 只有 @ 机器人的人不是mentionTo本人时，才替他去 @ mentionTo；
    // 否则mentionTo自己 @ 机器人会触发「自己 @ 自己」的无意义回环。
    const senderIsTarget = String(ev.user_id) === b.cfg.mentionTo;
    if (atMe && !senderIsTarget && !mentionCooldown.has(gid)) {
      mentionCooldown.add(gid);
      setTimeout(() => mentionCooldown.delete(gid), MENTION_COOLDOWN_MS);
      b.at(ev, b.cfg.mentionTo, b.cfg.mentionText).catch((e) => {
        console.error(`[mention] @${b.cfg.mentionTo} 失败: ${(e as Error).message}`);
      });
    }
  }

  const text = plainText(ev);
  const trimmed = text.trim();
  if (handleRepeat(b, ev, trimmed)) return;
  handleEcho(b, ev, trimmed);
  if (trimmed === '') {
    const segTarget = extractFromSegments(ev);
    if (segTarget && hostAllowed(segTarget, b.cfg.hosts)) {
      dispatchDownload(b, ev, segTarget, true);
    }
    return;
  }

  const { cmd, rest, isCmd } = splitCommand(trimmed, b.cfg.prefixes);
  if (isCmd && cmd === 'ping') { b.say(ev, 'pong'); return; }
  if (isCmd && (cmd === 'sysinfo' || cmd === '系统')) {
    b.say(ev, sysInfoText()); return;
  }
  if (isCmd && cmd === 'ai') {
    if (!b.cfg.aiEnabled) { b.say(ev, 'AI 功能已关闭（启动时加 --ai 开启）'); return; }
    if (ev.message_type === 'group' && !aiEnabledGroups.has(String(ev.group_id))) {
      b.say(ev, '本群 AI 未启用（主人发 /enable 启用）'); return;
    }
    if (!rest.trim()) { b.say(ev, `用法：${b.cfg.prefixes[0]}ai <问题>`); return; }
    if (rest.trim() === 'summary' || rest.trim() === '记忆') {
      void showMemory(b, ev);
      return;
    }
    enqueueChat(b, ev, rest.trim(), 'chat');
    return;
  }
  if (isCmd && (cmd === 'task' || cmd === '任务')) {
    if (!b.cfg.aiEnabled) { b.say(ev, 'AI 功能已关闭（启动时加 --ai 开启）'); return; }
    if (ev.message_type !== 'private') { b.say(ev, '仅私聊可用'); return; }
    const owner = String(ev.user_id);
    if (!b.cfg.mentionTo || owner !== b.cfg.mentionTo) return; // 非主人静默忽略
    if (!rest.trim()) { b.say(ev, `用法：${b.cfg.prefixes[0]}task <任务（可调用工具）>`); return; }
    enqueueChat(b, ev, rest.trim(), 'task');
    b.say(ev, '任务已提交，AI 处理后将回复结果');
    return;
  }
  if (isCmd && (cmd === 'enable' || cmd === '启用')) {
    if (!b.cfg.aiEnabled) { b.say(ev, 'AI 功能已关闭（启动时加 --ai 开启）'); return; }
    if (ev.message_type !== 'group') { b.say(ev, '仅群聊可用'); return; }
    if (String(ev.user_id) !== b.cfg.mentionTo) return; // 非主人，静默忽略
    aiEnabledGroups.add(String(ev.group_id));
    console.log(`[ai] 群 ${ev.group_id} 已启用 AI（主人 ${ev.user_id}）`);
    return;
  }
  if (isCmd && (cmd === 'disable' || cmd === '关闭')) {
    if (!b.cfg.aiEnabled) { b.say(ev, 'AI 功能已关闭（启动时加 --ai 开启）'); return; }
    if (ev.message_type !== 'group') { b.say(ev, '仅群聊可用'); return; }
    if (String(ev.user_id) !== b.cfg.mentionTo) return;
    aiEnabledGroups.delete(String(ev.group_id));
    console.log(`[ai] 群 ${ev.group_id} 已关闭 AI（主人 ${ev.user_id}）`);
    return;
  }

  const explicit = isCmd && (cmd === 'dl' || cmd === '下载' || cmd === 'down');
  let target = findTarget(rest);
  if (!target) target = findTarget(trimmed);
  if (!target && explicit) {
    // 显式命令允许直接给网易云歌曲id：/dl 347208
    const nid = findNeteaseId(rest.trim() || trimmed);
    if (nid) target = `https://music.163.com/song?id=${nid}`;
  }
  if (!target) {
    if (explicit) {
      b.say(ev, `用法：${b.cfg.prefixes[0]}dl <链接或 BV 号>\n例如：${b.cfg.prefixes[0]}dl https://b23.tv/xxxx`);
    }
    // AI已移交：非命令、无下载目标的普通文本写入inbox，由外部AI轮询处理。
    // 开启 --ai-judge 时先启发式粗筛（纯规则，不调用AI）。
    if (b.cfg.aiEnabled && !isCmd && (!b.cfg.aiJudge || shouldConsiderReply(b, ev, trimmed))) {
      if (ev.message_type === 'group' && !aiEnabledGroups.has(String(ev.group_id))) return;
      enqueueChat(b, ev, trimmed, 'chat');
    }
    return;
  }
  dispatchDownload(b, ev, target, explicit);
}

// 群聊复读：同群、同纯文本在窗口内累计出现第2次，ECHO_DELAY_MS后由bot在本群重发。
// 排除命令前缀（避免复读 /ping之类）与自己发的消息（NapCat一般不回传，防御性排除）。
function handleEcho(b: Bot, ev: Event, text: string) {
  if (ev.message_type !== 'group' || text === '') return;
  for (const p of b.cfg.prefixes) {
    if (p && text.startsWith(p)) return;
  }
  if (String(ev.user_id) === String(ev.self_id)) return;

  const key = `${ev.group_id}|${text}`;
  const now = Date.now();
  let st = echoState.get(key);
  if (!st || now - st.lastAt > ECHO_WINDOW_MS) {
    st = { count: 0, lastAt: now, fired: false };
  }
  st.count++;
  st.lastAt = now;
  if (st.count >= 2 && !st.fired) {
    st.fired = true;
    console.log(`[echo] 群=${ev.group_id} 相同文本出现 ${st.count} 次，${ECHO_DELAY_MS / 1000}s 后复读: ${text}`);
    setTimeout(() => b.say(ev, text), ECHO_DELAY_MS);
  }
  echoState.set(key, st);
}

// 复述规则：仅群聊，防自循环；命中后短路，避免与复读/AI/下载重复处理。
// 规则一：以「大佬好」开头，且第4个字不是标点符号 → 复述整句。
// 规则二：整条消息只由同一个字构成（含单字），且该字属于 {区、强、棒、乐} 或数字1、5、6 → 复述整句。
const PUNCT_RE = /^[，。！？；：、""''（）【】《》—…·,.!?;:'"()\[\]{}<>|\\/`]+$/;
const REPEAT_CHARS = new Set(['区', '强', '棒', '乐']);
const REPEAT_DIGIT_RE = /^[156]$/;

function handleRepeat(b: Bot, ev: Event, text: string): boolean {
  if (ev.message_type !== 'group' || text === '') return false;
  if (String(ev.user_id) === String(ev.self_id)) return false;
  // 规则一：以「大佬好」开头，且第4个字（text[3]）不是标点；没有第4个字（正好"大佬好"）→ 复述。
  if (text.startsWith('大佬好') && (text.length <= 3 || !PUNCT_RE.test(text[3]))) {
    console.log(`[repeat] 群=${ev.group_id} 规则一 复述: ${text}`);
    b.say(ev, text);
    return true;
  }
  // 规则二：整条消息只由同一个字构成（含单字），且该字属于 {区、强、棒、乐} 或数字1、5、6。
  if (new Set(text).size === 1 && (REPEAT_CHARS.has(text[0]) || REPEAT_DIGIT_RE.test(text[0]))) {
    console.log(`[repeat] 群=${ev.group_id} 规则二 复述: ${text}`);
    b.say(ev, text);
    return true;
  }
  return false;
}

// 群聊消息是否 @ 了机器人自己。@全体(qq=all)不匹配数字self_id，天然排除。
function isAtMe(ev: Event): boolean {
  if (ev.message_type !== 'group' || !ev.self_id) return false;
  const me = String(ev.self_id);
  return (ev.message || []).some((s) => {
    if (s.type !== 'at') return false;
    const d = s.data as any;
    return d && d.qq != null && String(d.qq) === me;
  });
}

// 启发式粗筛：这条消息看起来值不值得回。被 @、带问号、含关键词 → 值得。
function shouldConsiderReply(b: Bot, ev: Event, text: string): boolean {
  if (isAtMe(ev)) return true;
  if (/[?？]/.test(text)) return true;
  const KW = ['帮我','你好','请问','谢谢','感谢','在吗','什么','怎么','为什么','多少','能不能','可不可以','推荐','解释','说明','介绍','是谁','哪里','如何','为啥','求','教','帮','建议','区别','对比','哪个','哪些','吗','呢'];
  return KW.some((k) => text.includes(k));
}

// 把一条消息写入inbox，交给外部AI处理。冷却、品牌争论等纯规则仍在这里把关。
function enqueueChat(b: Bot, ev: Event, text: string, kind: 'chat' | 'task') {
  if (String(ev.user_id) === String(ev.self_id)) return; // 防自循环
  const chatKey = ev.message_type === 'group' ? `g${ev.group_id}` : `p${ev.user_id}`;
  // 品牌争论：不回复，清理落盘上下文。
  void clearBrandHistory(QUEUE_ROOT, chatKey).then((changed) => {
    if (changed) console.log(`[ai] 品牌争论，已清理上下文: ${text.slice(0, 30)}`);
  }).catch(() => {});
  const cooldownMs = ev.message_type === 'group' ? b.cfg.aiCooldownMs : AI_PRIVATE_COOLDOWN_MS;
  const now = Date.now();
  const last = aiCooldown.get(chatKey);
  // 群聊被@时忽略冷却，保证点名必回；但仍刷新时间戳，避免连@刷屏。
  if (!isAtMe(ev) && last && now - last < cooldownMs) return;
  aiCooldown.set(chatKey, now);

  void (async () => {
    try {
      await enqueue(QUEUE_ROOT, {
        kind,
        chatKey,
        messageType: ev.message_type,
        groupId: ev.message_type === 'group' ? String(ev.group_id) : undefined,
        userId: String(ev.user_id),
        messageId: String(ev.message_id),
        atMe: isAtMe(ev),
        text,
        history: await readHistory(QUEUE_ROOT, chatKey),
      });
      console.log(`[inbox] ${kind} chat=${chatKey} text=${text.slice(0, 40)}`);
    } catch (e) {
      console.error(`[inbox] 写入失败: ${(e as Error).message}`);
    }
  })();
}

// /ai summary：从落盘历史里取最近若干轮展示（记忆即历史，不再单独摘要）。
async function showMemory(b: Bot, ev: Event) {
  const chatKey = ev.message_type === 'group' ? `g${ev.group_id}` : `p${ev.user_id}`;
  try {
    const history = await readHistory(QUEUE_ROOT, chatKey);
    if (history.length === 0) { b.say(ev, '暂无对话历史'); return; }
    const lines = history.slice(-10).map((t: ChatTurn) => `${t.role === 'user' ? '问' : '答'}: ${t.content}`);
    b.say(ev, `最近对话（${history.length}条）：\n${lines.join('\n')}`);
  } catch (e) {
    b.say(ev, `读取历史失败: ${(e as Error).message}`);
  }
}

function dispatchDownload(b: Bot, ev: Event, target: string, explicit: boolean) {
  if (b.cfg.noAuto && !explicit) return;
  if (!explicit && !hostAllowed(target, b.cfg.hosts)) return;

  const key = `${ev.group_id}|${target}`;
  const now = Date.now();
  const t = seen.get(key);
  if (t && now - t < 2 * 60 * 1000) return;
  seen.set(key, now);

  pending++;
  if (queue.length >= 64) {
    pending--;
    b.say(ev, '任务队列已满，稍后再试');
    return;
  }
  queue.push({ ev, target });
  if (!queueBusy) worker(b);
}

async function worker(b: Bot) {
  queueBusy = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift()!;
      try {
        await processJob(b, job);
      } catch (e) {
        console.error('[job] 异常:', (e as Error).message);
      }
    }
  } finally {
    queueBusy = false;
  }
}

async function processJob(b: Bot, job: Job) {
  try {
    const ev = job.ev;
    const dl = new Downloader({
      bin: b.cfg.ytdlp,
      dir: b.cfg.dir,
      cookies: b.cfg.cookies,
      sort: b.cfg.sort,
      insecure: b.cfg.insecure,
    });

    console.log(`[job] 群=${ev.group_id} 用户=${ev.user_id} 目标=${job.target}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('task timeout')), b.cfg.timeoutMs);
    const stderrBuf: string[] = [];
    let stderrLen = 0;
    try {
      const jobID = `${Date.now()}-${ev.message_id}`;
      let last = 0;
      let res: DownloadResult;
      const key = job.target;
      const running = inflight.get(key);
      if (running) {
        // 同一目标已在下载（如同一B站链接被转发进多个群）：等它完成，复用产物，不再重复下载。
        res = await running;
        console.log(`[job] 复用 ${res.path}（${key} 正在/刚完成下载）`);
      } else {
        const p = dl.run(job.target, jobID, controller.signal, (pct) => {
          if (pct < 0) return;
          const now = Date.now();
          if (now - last < 15000) return;
          last = now;
          console.log(`[job] ${pct.toFixed(0)}%`);
        }, (chunk) => {
          stderrBuf.push(chunk);
          stderrLen += chunk.length;
          if (stderrLen > 65536) {
            stderrBuf.shift();
            stderrLen = stderrBuf.reduce((a, b) => a + b.length, 0);
          }
        });
        inflight.set(key, p);
        try {
          res = await p;
        } catch (e) {
          if (stderrBuf.length) {
            const full = stderrBuf.join('');
            console.error(`[job] yt-dlp stderr 尾部:\n${full.slice(-1500)}`);
          }
          throw e;
        } finally {
          inflight.delete(key);
        }
      }
      const path = res.path;

      const size = await fileSize(path);
      if (size === 0) {
        throw new Error('下载结果为 0 字节，已丢弃');
      }
      console.log(`[job] 完成: ${path} (${humanSize(size)})`);

      // 发送前刷新mtime：文件从「发送这一刻」起再保留5分钟，
      // 发送中/被NapCat拉取中的文件不会被5分钟清理器误删。
      const touch = new Date();
      await utimes(path, touch, touch).catch(() => {});

      // 网易云音乐等纯音频站点：mp3不能当「视频」段发，统一走「文件」段。
      const isAudio = isNeteaseURL(job.target);
      let sentOk = false;
      try {
        if (isAudio) {
          await b.sendAudio(ev, path, basename(path));
        } else {
          await b.sendVideo(ev, path, basename(path));
        }
        sentOk = true;
      } catch (e) {
        console.error(`[job] 发送失败: ${(e as Error).message}`);
        // 群聊里不打扰，只在私聊里告诉用户。错误仍然写控制台。
        if (ev.message_type === 'private') {
          if (e instanceof AmbiguousError) {
            b.say(ev, '下载完成，但发送超时未收到确认（文件较大，可能已送达，请查看聊天窗口）');
          } else {
            b.say(ev, '下载完成但发送失败（文件较大或格式不支持）');
          }
        }
      }

      // 音乐类站点：补一条歌名/艺人信息（文件名只有id，可读性靠这条）。
      if (sentOk && isAudio && res.title) {
        const info = [res.title, res.artist].filter(Boolean).join(' - ');
        try {
          await b.reply(ev, `♪ ${info}`);
        } catch (e) {
          console.error(`[job] 发送歌曲信息失败: ${(e as Error).message}`);
        }
      }

      // 视频成功送达后，引用原消息回一句（默认 "..."）；回复失败不影响后续。
      // mentionTo 本人发起的下载不回 "..."（他有别的用途）。
      if (sentOk && b.cfg.replyText && String(ev.user_id) !== b.cfg.mentionTo) {
        try {
          await b.replyTo(ev, b.cfg.replyText);
        } catch (e) {
          console.error(`[job] 引用回复失败: ${(e as Error).message}`);
        }
      }
      // 不再发送后立即删除：文件由5分钟定时清理器统一回收。
    } finally {
      clearTimeout(timer);
    }
  } finally {
    pending--;
  }
}

function plainText(ev: Event): string {
  let out = '';
  for (const seg of ev.message || []) {
    if (seg.type !== 'text') continue;
    const d = seg.data as any;
    if (typeof d.text === 'string') out += d.text;
  }
  return out;
}

function findTarget(text: string): string {
  reURL.lastIndex = 0;
  const m = reURLOnce.exec(text);
  if (m) return m[0].replace(/[.,;:)）】]+$/, '');
  reBV.lastIndex = 0;
  const bv = reBV.exec(text);
  if (bv) return `https://www.bilibili.com/video/${bv[0]}`;
  return '';
}

// 网易云音乐歌曲页（网页版 / 老式 #/song / 移动端y.music.163.com）。
// 这些站点只有音频流，下载后要按「文件」而不是「视频」发送。
function isNeteaseURL(rawURL: string): boolean {
  let u: URL;
  try { u = new URL(rawURL); } catch { return false; }
  const h = u.hostname.toLowerCase();
  if (h !== 'music.163.com' && !h.endsWith('.music.163.com')) return false;
  const path = (u.pathname + (u.hash || '')).toLowerCase();
  return path.includes('/song');
}

// 显式命令里允许直接给网易云歌曲id（纯数字）。
function findNeteaseId(text: string): string {
  const m = /^\d{5,12}$/.exec(text.trim());
  return m ? m[0] : '';
}

const CARD_SEGS = new Set(['miniapp', 'json', 'markdown', 'xml', 'forward', 'node']);
const B_SITE_URL_KEYS = new Set(['qqdocurl', 'action', 'shareurl', 'b23url', 'videourl']);
const B_SITE_URL = /https?:\/\/(?:www\.|m\.|space\.|b23\.tv|bili2233\.cn|m\.q\.qq\.com\/a\/s\/)?[^\s"'<>，。；、）)]*bilibili\.com[^\s"'<>，。；、）)]*|https?:\/\/(?:b23\.tv|bili2233\.cn)\/[^\s"'<>，。；、）)]+/g;

function extractFromSegments(ev: Event): string {
  const strings: string[] = [];
  let payload: any = null;
  for (const seg of ev.message || []) {
    if (!CARD_SEGS.has(seg.type)) continue;
    collectStrings(seg.data, strings);
    if (seg.type === 'json' && typeof seg.data.data === 'string') {
      try { payload = JSON.parse(seg.data.data); } catch {}
    }
  }
  if (typeof ev.raw_message === 'string') strings.push(ev.raw_message);

  if (payload) {
    const keyURL = searchURLByKeys(payload, B_SITE_URL_KEYS);
    if (keyURL) return keyURL.replace(/[.,;:)）】]+$/, '');
  }

  for (const s of strings) {
    const u = unescapeHTML(s);
    B_SITE_URL.lastIndex = 0;
    const m = B_SITE_URL.exec(u);
    if (m) return m[0].replace(/[.,;:)）】]+$/, '');
    reBV.lastIndex = 0;
    const bv = reBV.exec(u);
    if (bv) return `https://www.bilibili.com/video/${bv[0]}`;
  }
  return '';
}

function searchURLByKeys(x: unknown, keys: Set<string>, seen: Set<unknown> = new Set()): string {
  if (x === null || x === undefined || typeof x !== 'object') return '';
  if (seen.has(x)) return '';
  seen.add(x);
  if (Array.isArray(x)) {
    for (const v of x) {
      const r = searchURLByKeys(v, keys, seen);
      if (r) return r;
    }
    return '';
  }
  for (const k of Object.keys(x as Record<string, unknown>)) {
    if (keys.has(k)) {
      const v = (x as Record<string, unknown>)[k];
      if (typeof v === 'string' && v.startsWith('http')) return v;
    }
    const r = searchURLByKeys((x as Record<string, unknown>)[k], keys, seen);
    if (r) return r;
  }
  return '';
}

function unescapeHTML(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#44;/g, ',')
    .replace(/&#34;/g, '"')
    .replace(/&#92;/g, '\\')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/\\\//g, '/');
}

function collectStrings(x: unknown, out: string[], seen: Set<unknown> = new Set()): void {
  if (x === null || x === undefined) return;
  if (typeof x === 'string') { if (x.length > 0) out.push(x); return; }
  if (typeof x === 'number' || typeof x === 'boolean') return;
  if (typeof x !== 'object') return;
  if (seen.has(x)) return;
  seen.add(x);
  if (Array.isArray(x)) { for (const v of x) collectStrings(v, out, seen); return; }
  for (const k of Object.keys(x as Record<string, unknown>)) {
    collectStrings((x as Record<string, unknown>)[k], out, seen);
  }
}

function firstLine(s: string): string {
  const i = s.indexOf('\n');
  return i >= 0 ? s.slice(0, i) : s;
}

function errLine(s: string): string {
  const lines = s.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l || l.startsWith('yt-dlp 失败') || l.startsWith('...')) continue;
    if (l.length > 200) return l.slice(0, 200) + '…';
    return l;
  }
  return firstLine(s);
}

function splitCommand(text: string, prefixes: string[]): { cmd: string; rest: string; isCmd: boolean } {
  for (const p of prefixes) {
    if (!p || !text.startsWith(p)) continue;
    const body = text.slice(p.length).trim();
    if (body === '') continue;
    const fields = body.split(/\s+/);
    const cmd = fields[0].toLowerCase();
    const rest = body.slice(fields[0].length).trim();
    return { cmd, rest, isCmd: true };
  }
  return { cmd: '', rest: text, isCmd: false };
}

function hostAllowed(rawURL: string, hosts: string[]): boolean {
  if (hosts.length === 0) return true;
  let u: URL;
  try { u = new URL(rawURL); } catch { return false; }
  const h = u.hostname.toLowerCase();
  for (const want of hosts) {
    const w = want.trim().toLowerCase();
    if (w === '*') return true;
    if (h === w || h.endsWith('.' + w)) return true;
  }
  return false;
}

// outbox轮询：外部AI把回复写进outbox，这里按顺序发到QQ并回填历史。
// reply=true时引用原消息；messageId为原消息id。
let outboxBusy = false;
async function flushOutbox(b: Bot) {
  if (outboxBusy) return;
  outboxBusy = true;
  try {
    const items = await listOutbox(QUEUE_ROOT);
    for (const it of items) {
      // 从outbox记录重建一个最小Event，仅用于发送（say/replyTo只读目标字段）。
      const ev: Event = {
        post_type: 'message',
        message_type: it.messageType,
        message_id: it.messageId ? Number(it.messageId) : 0,
        group_id: it.messageType === 'group' ? Number(it.groupId) : 0,
        user_id: Number(it.userId),
        raw_message: it.text,
        message: [],
        self_id: 0,
      };
      try {
        if (it.reply && it.messageId) await b.replyTo(ev, it.text);
        else await b.reply(ev, it.text);
        await appendHistory(QUEUE_ROOT, it.chatKey, { role: 'assistant', content: it.text });
        await doneOutbox(QUEUE_ROOT, it.id);
        console.log(`[outbox] 已发送 chat=${it.chatKey} text=${it.text.slice(0, 40)}`);
      } catch (e) {
        console.error(`[outbox] 发送失败 id=${it.id}: ${(e as Error).message}`);
      }
    }
  } finally {
    outboxBusy = false;
  }
}

// 每5分钟扫一遍下载目录，删除「创建（mtime）超过5分钟」的文件。
// 覆盖：发送完的产物、中断下载残留的 .part、未合并片段等。
async function cleanupOldFiles(dir: string, keep: boolean): Promise<void> {
  if (keep) return; // -k永久保留，不做自动清理
  let names: string[];
  try { names = await readdir(dir); } catch { return; }
  const now = Date.now();
  let removed = 0;
  for (const n of names) {
    if (n === '.' || n === '..') continue;
    const p = join(dir, n);
    try {
      const st = await stat(p);
      if (st.isDirectory()) continue;
      if (now - st.mtimeMs > FILE_KEEP_MS) {
        await unlink(p).catch(() => {});
        removed++;
        console.log(`[cleanup] 删除过期文件: ${n} (${humanSize(st.size)})`);
      }
    } catch {
      // 文件可能刚被其他清理/删除，忽略
    }
  }
  if (removed > 0) console.log(`[cleanup] 本轮清理 ${removed} 个文件`);
}

function sysInfoText(): string {
  const parts: string[] = [];
  parts.push(`主机: ${hostname()}`);
  parts.push(`系统: ${process.platform}/${process.arch} (${process.release.name})`);
  parts.push(`Node: ${process.version}`);
  parts.push(`V8: ${process.versions.v8}`);
  parts.push(`OpenSSL: ${process.versions.openssl}`);
  parts.push(`PID: ${process.pid}`);
  parts.push(`运行: ${process.uptime().toFixed(0)}s`);

  const mem = process.memoryUsage();
  parts.push(
    `进程内存: RSS ${humanSize(mem.rss)} / 堆 ${humanSize(mem.heapUsed)} / ${humanSize(mem.heapTotal)}`,
  );
  parts.push(
    `系统内存: ${humanSize(totalmem() - freemem())} / ${humanSize(totalmem())}`,
  );

  const load = loadavg();
  if (process.platform !== 'win32') {
    parts.push(`负载: ${load[0].toFixed(2)} ${load[1].toFixed(2)} ${load[2].toFixed(2)}`);
  }
  try {
    const df = execFileSync('df', ['-h', '/'], { encoding: 'utf8', timeout: 2000 });
    const lines = df.trim().split('\n');
    if (lines.length >= 2) parts.push(`磁盘: ${lines[lines.length - 1]}`);
  } catch (e) {
    parts.push(`磁盘: 读取失败 (${(e as Error).message.split('\n')[0]})`);
  }
  return parts.join('\n');
}

async function ensureBinary(name: string): Promise<void> {
  try {
    execFileSync('which', [name], { stdio: 'pipe' });
  } catch {
    if (name === 'ffmpeg') {
      logFatal('找不到 ffmpeg：B站/YouTube 的音视频是分离的，没有它只能拿到无声视频。请先安装：brew install ffmpeg（macOS）或 apt install ffmpeg（Linux）');
    }
    logFatal(`找不到 ${name}（请检查安装路径或 PATH）`);
  }
}

// 把 "127.0.0.1:8080" 拆成host/port给server.listen用。
// Node的listen把单参数字符串当成URL解析，host:port写法会直接挂掉。
function parseAddr(addr: string): { port: number; host: string } {
  if (addr.startsWith(':')) return { port: parseInt(addr.slice(1), 10), host: '127.0.0.1' };
  const idx = addr.lastIndexOf(':');
  if (idx < 0) return { port: parseInt(addr, 10), host: '127.0.0.1' };
  return { port: parseInt(addr.slice(idx + 1), 10), host: addr.slice(0, idx) };
}

async function main() {
  const cfg = parseConfig(process.argv);

  if (typeof cfg.timeoutMs !== 'number' || !isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0) {
    logFatal(`timeout 配置无效 (收到 ${typeof cfg.timeoutMs}: ${String(cfg.timeoutMs)})，请用 --timeout 15m 之类明确指定`);
  }
  console.log(`[cfg] timeout=${cfg.timeoutMs}ms (${(cfg.timeoutMs / 1000).toFixed(1)}s) sort=${cfg.sort} maxmb=${cfg.maxmb}`);

  if (cfg.fileMode === 'http' && cfg.noFilesrv) {
    console.warn('[cfg] 警告: filemode=http 但 -no-filesrv 已关闭文件服务器，退回 file:// 本机路径');
    cfg.fileBaseURL = '';
  }

  await ensureBinary(cfg.ytdlp);
  await ensureBinary('ffmpeg');

  await mkdir(cfg.dir, { recursive: true });
  await ensureQueue(QUEUE_ROOT);

  // 每5分钟扫一遍下载目录，删除创建超过5分钟的文件（替代原先「发送后立即删除」）。
  setInterval(() => {
    cleanupOldFiles(cfg.dir, cfg.keep).catch((e) => console.error('[cleanup] 异常:', (e as Error).message));
  }, FILE_KEEP_MS);
  // 每5分钟清理过期队列文件（inbox/outbox超过10分钟、done超过1天）。
  setInterval(() => {
    cleanupQueue(QUEUE_ROOT).catch((e) => console.error('[queue] 清理异常:', (e as Error).message));
  }, FILE_KEEP_MS);

  const bot = new Bot(cfg);
  bot.onMessage = onMessage;

  // 每2秒轮询outbox，把外部AI的回复发到QQ。
  setInterval(() => {
    flushOutbox(bot).catch((e) => console.error('[outbox] 轮询异常:', (e as Error).message));
  }, 2000);
  console.log(`[queue] AI队列已就绪: ${QUEUE_ROOT}/queue（inbox/outbox/history）`);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (!cfg.noFilesrv &&
        (url.pathname === cfg.filePrefix || url.pathname.startsWith(cfg.filePrefix + '/'))) {
      fileHandler(cfg.dir, cfg.filePrefix)(req, res);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  bot.setupWS(server);

  const { port: parsedPort, host: parsedHost } = parseAddr(cfg.addr);
  server.listen({ port: parsedPort, host: parsedHost }, () => {
    console.log(`监听 ${cfg.addr}，等待 NapCat 反向连接 → ws://${cfg.addr}/onebot/v11/ws`);
    if (!cfg.noFilesrv) {
      console.log(`文件服务器: ${cfg.fileBaseURL}/<文件名>（只读 GET，NapCat 从这取下载好的文件）`);
    }
  });

  server.on('error', (e) => logFatal(`HTTP 服务启动失败: ${e.message}`));

  const shutdown = () => {
    console.log('\n[shutdown] 收到退出信号');
    server.close();
    setTimeout(() => process.exit(0), 500);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => logFatal(e.stack || e.message));

