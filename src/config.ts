import { Command } from 'commander';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_PROTOCOLS, type AIProtocol } from './ai.js';

export interface Config {
  addr: string;
  token: string;
  ytdlp: string;
  dir: string;
  cookies: string;
  sort: string;
  maxmb: number;
  timeoutMs: number;
  keep: boolean;
  insecure: boolean;
  prefixes: string[];
  noAuto: boolean;
  hosts: string[];

  noFilesrv: boolean;
  filePrefix: string;
  fileMode: 'http' | 'local';
  segMode: string;
  fileHost: string;
  fileBaseURL: string;
  dumpRaw: boolean;
  replyText: string;
  mentionTo: string;
  mentionText: string;

  aiProtocol: AIProtocol;
  aiBase: string;
  aiKey: string;
  aiModel: string;
  aiSystem: string;
  aiTimeoutMs: number;
  aiCooldownMs: number;
  aiJudge: boolean;
  aiEnabled: boolean;
  toolsEnabled: boolean;
  toolsSandbox: boolean;
  toolsProfile: string;
  toolsTimeoutMs: number;
  toolConfirmMs: number;
}

const DEFAULT_HOSTS =
  'bilibili.com,b23.tv,bili2233.cn,youtube.com,youtu.be,douyin.com,tiktok.com,xiaohongshu.com,weibo.com,163.com';

const DEFAULT_SEG_MODES = new Set(['file', 'video']);

const DEFAULT_AI_SYSTEM =
  '你是QQ群里的智能助手，用简洁明了的中文回答问题，追求最高信息量：只给结论和关键点，不寒暄、不铺垫、不复述问题。严禁使用Markdown格式（不要用#、**、```、-列表等标记），一律纯文本分点。你可以看到之前的对话历史，请记住并利用上下文回答，不要说自己没有记忆。';

export function parseConfig(argv: string[]): Config {
  const program = new Command();
  program
    .option('-a, --addr <addr>', '反向 WS 监听地址', '127.0.0.1:8080')
    .option('-t, --token <token>', '与 NapCat 约定的 access token，留空不校验', '')
    .option('-y, --ytdlp <path>', 'yt-dlp 可执行文件路径', 'yt-dlp')
    .option('-d, --dir <dir>', '下载目录', './downloads')
    .option('--cookies <path>', 'cookies.txt 路径（B站 720P+ 必需）', '')
    .option('--sort <sort>', 'yt-dlp -S 排序规则', 'res:480,vcodec:h264')
    .option('--maxmb <n>', '超过该体积只发文件不再尝试视频消息', (v) => parseInt(v, 10), 95)
    .option('--timeout <duration>', '单任务超时，如 15m / 30s / 90s', (v: string) => parseDuration(v), 15 * 60 * 1000)
    .option('-k, --keep', '发送后保留文件', false)
    .option('--insecure', '关闭 yt-dlp 证书校验（仅调试）', false)
    .option('-p, --prefix <prefixes>', '命令前缀，可多个用逗号分隔', '/')
    .option('--no-auto', '只响应带前缀的命令，不自动识别裸链接', false)
    .option('--hosts <hosts>', '自动识别允许的域名白名单，逗号分隔；* 表示不限', DEFAULT_HOSTS)
    .option('--no-filesrv', '关闭本地文件服务器（仅当 NapCat 非沙箱、能直读本机路径时才需要）', true)
    .option('--fileprefix <p>', '文件服务器 URL 前缀', '/dl')
    .option('--filemode <mode>', 'http 或 local', 'http')
    .option('--segmode <modes>', '依次尝试的消息分段类型，逗号分隔', 'video,file')
    .option('--filehost <host>', 'NapCat 访问文件服务器用的 host:port', '')
    .option('--dump-raw', '遇到含非 text 段的入站消息时把完整事件打印到 stdout（默认开启，用 --no-dump-raw 关闭）', true)
  .option('--reply-text <text>', '发送视频成功后引用原消息回复的文字；传空字符串则不回复', '...')
  .option('--mention-to <qq>', '群聊里有人 @ 机器人时，在本群 @ 该 QQ（留空关闭此功能；也可用环境变量 QQBOT_MENTION_TO）', process.env.QQBOT_MENTION_TO || '')
  .option('--mention-text <text>', '被 @ 时 @ 目标后面附加的文字（默认无）', '')
  .option('--ai-key <key>', 'AI API key（留空关闭 AI 智能回复；也可用环境变量 AI_API_KEY）', '')
  .option('--ai', '启用 AI 相关功能（消息入队、/ai、/task、群开关）；默认关闭', false)
  .option('--ai-key <key>', 'AI API key（留空关闭 AI 智能回复；也可用环境变量 AI_API_KEY）', '')
  .option('--ai-protocol <name>', 'AI 接口协议：chat（OpenAI Chat Completions）、responses（OpenAI Responses）、anthropic（Anthropic Messages）', parseAIProtocol, 'chat')
  .option('--ai-base <url>', 'AI 接口 base URL（如 https://api.openai.com/v1、https://api.anthropic.com/v1）', 'https://token.sensenova.cn/v1')
  .option('--ai-model <model>', 'AI 模型 ID', 'sensenova-6.8-flash-lite')
  .option('--ai-system <text>', 'AI 系统提示词', DEFAULT_AI_SYSTEM)
  .option('--ai-timeout <duration>', 'AI 单次调用超时', (v: string) => parseDuration(v), 30 * 1000)
  .option('--ai-cooldown <duration>', '同一会话 AI 回复冷却时间', (v: string) => parseDuration(v), 60 * 1000)
  .option('--no-ai-judge', '关闭 AI 回复前的内部判断（启发式粗筛 + AI 判断）', true)
  .option('--no-tools', '关闭 AI 任务执行工具（默认开启，仅私聊主人可用）', true)
  .option('--no-tools-sandbox', '关闭内核沙箱加固，仅保留应用层白名单（默认开启）', true)
  .option('--tools-profile <path>', 'sandbox 策略模板路径')
  .option(
    '--tools-timeout <duration>',
    '单个工具执行超时',
    (v: string) => parseDuration(v),
    10 * 1000,
  )
  .option(
    '--tool-confirm <duration>',
    '工具执行确认码有效期',
    (v: string) => parseDuration(v),
    60 * 1000,
  );

  program.parse(argv, { from: 'user' });
  const o = program.opts<{
    addr: string;
    token: string;
    ytdlp: string;
    dir: string;
    cookies: string;
    sort: string;
    maxmb: number;
    timeout: number;
    keep: boolean;
    insecure: boolean;
    prefix: string;
    noAuto: boolean;
    hosts: string;
    filesrv: boolean;
    fileprefix: string;
    filemode: string;
    segmode: string;
    filehost: string;
    dumpRaw: boolean;
    replyText: string;
    mentionTo: string;
    mentionText: string;
    aiKey: string;
    aiProtocol: AIProtocol;
    aiBase: string;
    aiModel: string;
    aiSystem: string;
    aiTimeout: number;
    aiCooldown: number;
    aiJudge: boolean;
    ai: boolean;
    tools: boolean;
    toolsSandbox: boolean;
    toolsProfile: string | undefined;
    toolsTimeout: number;
    toolConfirm: number;
  }>();

  const prefixes = splitCsv(o.prefix);
  const hosts = splitCsv(o.hosts);
  const segMode = splitCsv(o.segmode).map((s) => s.toLowerCase()).join(',');

  let fileMode: Config['fileMode'] = 'http';
  if (o.filemode === 'http' || o.filemode === 'local') {
    fileMode = o.filemode;
  } else {
    logFatal(`-filemode 只支持 http 或 local，收到 "${o.filemode}"`);
  }

  const segParts = splitCsv(o.segmode);
  let hasSeg = false;
  for (const s of segParts) {
    const v = s.toLowerCase();
    if (v === '') continue;
    if (!DEFAULT_SEG_MODES.has(v)) {
      logFatal(`-segmode 只支持 file 和 video（逗号分隔），收到 "${o.segmode}"`);
    }
    hasSeg = true;
  }
  if (!hasSeg) logFatal(`-segmode 至少指定一种（file 或 video），收到 "${o.segmode}"`);

  const noFilesrv = !o.filesrv;
  const computedFileBaseURL = fileBaseURL(o.addr, o.filehost, o.fileprefix);

  return {
    addr: o.addr,
    token: o.token,
    ytdlp: o.ytdlp,
    dir: resolve(process.cwd(), o.dir),
    cookies: o.cookies,
    sort: o.sort,
    maxmb: o.maxmb,
    timeoutMs: o.timeout,
    keep: o.keep,
    insecure: o.insecure,
    prefixes,
    noAuto: o.noAuto,
    hosts,
    noFilesrv,
    filePrefix: o.fileprefix,
    fileMode,
    segMode,
    fileHost: o.filehost,
    fileBaseURL: computedFileBaseURL,
    dumpRaw: !!o.dumpRaw,
    replyText: o.replyText,
    mentionTo: o.mentionTo.trim(),
    mentionText: o.mentionText,
    aiProtocol: o.aiProtocol,
    aiBase: o.aiBase || process.env.API_URL || '',
    aiKey: o.aiKey || process.env.AI_API_KEY || '',
    aiModel: o.aiModel || process.env.AI_MODEL_ID || '',
    aiSystem: o.aiSystem,
    aiTimeoutMs: o.aiTimeout,
    aiCooldownMs: o.aiCooldown,
    aiJudge: !!o.aiJudge,
    aiEnabled: !!o.ai,
    toolsEnabled: !!o.tools,
    toolsSandbox: !!o.toolsSandbox,
    toolsProfile: o.toolsProfile
      ? resolve(process.cwd(), o.toolsProfile)
      : resolve(dirname(cwd()), 'sandbox-profile.sb'),
    toolsTimeoutMs: o.toolsTimeout,
    toolConfirmMs: o.toolConfirm,
  };
}

function splitCsv(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
}

function parseAIProtocol(v: string): AIProtocol {
  if (!AI_PROTOCOLS.includes(v as AIProtocol)) logFatal(`不支持的 AI 协议: "${v}"（可选: ${AI_PROTOCOLS.join(' / ')}）`);
  return v as AIProtocol;
}

export function parseDuration(s: string): number {
  if (!s) return 0;
  const re = /^(\d+)\s*([smhd]?)$/;
  const m = re.exec(s);
  if (!m) logFatal(`无法解析超时时长: "${s}"（示例: 15m / 30s / 90s）`);
  const n = parseInt(m[1], 10);
  const unit = m[2] || 's';
  const mults: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const mult = mults[unit]!;
  return n * mult;
}

export function fileBaseURL(listenAddr: string, fileHost: string, prefix: string): string {
  let host = fileHost;
  if (host === '') {
    host = listenAddr.replace(/^http:\/\//, '');
    if (host.startsWith(':')) host = '127.0.0.1' + host;
  }
  const p = prefix.replace(/^\/+|\/+$/g, '');
  return `http://${host}${p ? '/' + p : ''}`;
}

export function cwd(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export function logFatal(msg: string): never {
  console.error(`[fatal] ${msg}`);
  process.exit(1);
}
