import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.js';
import type { ToolCall, ToolDef } from './ai.js';

export interface ResolvedTool {
  name: string;
  argv: string[];
  summary: string;
}

export interface ToolExecResult {
  ok: boolean;
  output: string;
  elapsedMs: number;
  sandboxed: boolean;
}

interface ExecOutcome {
  code: number;
  stdout: string;
  stderr: string;
  error: string;
}

const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MAX_OUTPUT = 4000;
const FALLBACK_TIMEOUT_MS = 10 * 1000;

// 不同系统二进制路径不同，按实际存在情况选取，避免硬编码单一路径。
function pickBin(...paths: string[]): string {
  for (const p of paths) if (existsSync(p)) return p;
  return paths[0];
}
const BIN_DF = pickBin('/bin/df', '/usr/bin/df');
const BIN_LAUNCHCTL = pickBin('/bin/launchctl', '/usr/sbin/launchctl');
const BIN_TAIL = pickBin('/usr/bin/tail', '/bin/tail');
const BIN_LS = pickBin('/bin/ls', '/usr/bin/ls');
const BIN_FIND = pickBin('/usr/bin/find', '/bin/find');

// AI可见的工具集：每个工具语义固定，参数用范围约束，杜绝任意shell字符串。
export const TOOL_DEFS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'get_status',
      description: '查询bot服务运行状态，返回launchctl列表',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_disk',
      description: '查询系统磁盘使用情况',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_log',
      description: '查看bot最近的日志，lines为要读取的行数',
      parameters: {
        type: 'object',
        properties: {
          lines: { type: 'integer', minimum: 1, maximum: 200, description: '行数，1到200之间' },
        },
        required: ['lines'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_downloads',
      description: '列出下载目录中已有文件及大小时间',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cleanup_downloads',
      description: '清理下载目录中5分钟前的过期文件，仅限此低风险运维操作',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
];

type Handler = (args: Record<string, unknown>, cfg: Config) => ResolvedTool;

function checkKeys(args: Record<string, unknown>, allowed: string[]): void {
  for (const k of Object.keys(args)) {
    if (!allowed.includes(k)) throw new Error(`不允许的参数:${k}`);
  }
}

// 工具名到固定argv的映射，AI只能选名字不能控制程序或参数拼接。
const HANDLERS: Record<string, Handler> = {
  get_status: (args) => {
    checkKeys(args, []);
    return {
      name: 'get_status',
      argv: [BIN_LAUNCHCTL, 'list', 'com.user.qqbot'],
      summary: '查询bot服务状态',
    };
  },
  get_disk: (args) => {
    checkKeys(args, []);
    return { name: 'get_disk', argv: [BIN_DF, '-h', '/'], summary: '查询磁盘使用情况' };
  },
  get_log: (args) => {
    checkKeys(args, ['lines']);
    const n = args.lines;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 200) {
      throw new Error('lines必须是1到200之间的整数');
    }
    const log = join(homedir(), 'Library/Logs/qqbot.err.log');
    return {
      name: 'get_log',
      argv: [BIN_TAIL, '-n', String(n), log],
      summary: `查看最近${n}行日志`,
    };
  },
  list_downloads: (args, cfg) => {
    checkKeys(args, []);
    return {
      name: 'list_downloads',
      argv: [BIN_LS, '-lt', cfg.dir],
      summary: '列出下载目录文件',
    };
  },
  cleanup_downloads: (args, cfg) => {
    checkKeys(args, []);
    return {
      name: 'cleanup_downloads',
      argv: [BIN_FIND, cfg.dir, '-maxdepth', '1', '-type', 'f', '-mmin', '+5', '-delete'],
      summary: '清理下载目录中5分钟前的文件',
    };
  },
};

export function resolveToolCall(call: ToolCall, cfg: Config): ResolvedTool {
  const name = call.function && call.function.name ? call.function.name : '';
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`未知工具:${name || '空'}`);
  let args: Record<string, unknown> = {};
  const raw = call.function ? call.function.arguments : '';
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('参数必须是JSON对象');
      }
      args = parsed as Record<string, unknown>;
    } catch (e) {
      throw new Error(`工具参数解析失败:${(e as Error).message}`);
    }
  }
  return handler(args, cfg);
}

function runExec(bin: string, args: string[], cwd: string, timeoutMs: number): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    execFile(bin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: homedir() },
    }, (err, stdout, stderr) => {
      const rawCode: unknown = err ? (err as NodeJS.ErrnoException).code : undefined;
      const code = typeof rawCode === 'number' ? rawCode : (err ? 1 : 0);
      resolve({
        code,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : '',
      });
    });
  });
}

let sandboxState: boolean | null = null;

// 沙箱可用性探测：agent自身被沙箱限制时无法嵌套apply，此时降级到应用层白名单。
export async function sandboxAvailable(cfg: Config): Promise<boolean> {
  if (sandboxState !== null) return sandboxState;
  if (!cfg.toolsSandbox || process.platform !== 'darwin') {
    sandboxState = false;
    return false;
  }
  const temp = join(tmpdir(), `qqbot-sb-probe-${randomUUID()}.sb`);
  try {
    await writeFile(temp, '(version 1)\n(deny default)\n(allow process-exec (literal "/bin/echo"))\n', { mode: 0o600 });
    const r = await runExec('/usr/bin/sandbox-exec', ['-f', temp, '/bin/echo', 'ok'], PROJECT_ROOT, 3000);
    sandboxState = r.code === 0 && r.stdout.includes('ok');
  } catch {
    sandboxState = false;
  } finally {
    await unlink(temp).catch(() => {});
  }
  if (sandboxState) console.log('[tool] sandbox-exec可用，工具将在内核沙箱中执行');
  else console.warn('[tool] sandbox-exec不可用，已降级到应用层白名单（execFile+cwd锁定+超时）');
  return sandboxState;
}

async function writeToolProfile(cfg: Config): Promise<string> {
  const template = await readFile(cfg.toolsProfile, 'utf8');
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const vars: Record<string, string> = {
    __PROJECT_DIR__: PROJECT_ROOT,
    __DOWNLOAD_DIR__: cfg.dir,
    __LOG_DIR__: join(homedir(), 'Library/Logs'),
    __LAUNCH_AGENTS_DIR__: join(homedir(), 'Library/LaunchAgents'),
    __SSH_DIR__: join(homedir(), '.ssh'),
    __KEYCHAIN_DIR__: join(homedir(), 'Library/Keychains'),
    __LAUNCHD_NAME__: `com.apple.launchd.peruser.${uid}`,
  };
  let content = template;
  for (const [k, v] of Object.entries(vars)) content = content.split(k).join(v);
  const path = join(tmpdir(), `qqbot-sb-${randomUUID()}.sb`);
  await writeFile(path, content, { mode: 0o600 });
  return path;
}

export async function executeTool(resolved: ResolvedTool, cfg: Config, owner: string): Promise<ToolExecResult> {
  const started = Date.now();
  const useSandbox = await sandboxAvailable(cfg);
  let bin = resolved.argv[0];
  let args = resolved.argv.slice(1);
  let profile = '';
  if (useSandbox) {
    try {
      profile = await writeToolProfile(cfg);
      bin = '/usr/bin/sandbox-exec';
      args = ['-f', profile, ...resolved.argv];
    } catch (e) {
      console.error(`[tool] 生成沙箱策略失败，降级执行:${(e as Error).message}`);
    }
  }
  try {
    const r = await runExec(bin, args, PROJECT_ROOT, cfg.toolsTimeoutMs || FALLBACK_TIMEOUT_MS);
    const elapsedMs = Date.now() - started;
    const raw = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
    let output = raw.length > MAX_OUTPUT ? `${raw.slice(0, MAX_OUTPUT)}\n...(输出已截断)` : (raw || '(无输出)');
    if (r.error && !output.includes(r.error)) output = `${r.error}\n${output}`;
    console.log(`[tool] 执行${resolved.name} owner=${owner} sandbox=${bin === '/usr/bin/sandbox-exec'} exit=${r.code} ${elapsedMs}ms`);
    return {
      ok: r.code === 0,
      output,
      elapsedMs,
      sandboxed: bin === '/usr/bin/sandbox-exec',
    };
  } finally {
    if (profile) await unlink(profile).catch(() => {});
  }
}
