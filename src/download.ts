import { spawn, ChildProcess } from 'node:child_process';
import { mkdir, readdir, readFile, stat, realpath, unlink } from 'node:fs/promises';
import { dirname, join, basename, extname } from 'node:path';
import { tmpdir } from 'node:os';

const reUnmerged = /\.f\d+\./;

export interface DownloaderOptions {
  bin: string;
  dir: string;
  cookies?: string;
  sort?: string;
  insecure?: boolean;
}

export interface DownloadResult {
  path: string;
  title: string;
  artist: string;
  album: string;
}

export class Downloader {
  private opt: DownloaderOptions;
  constructor(opt: DownloaderOptions) { this.opt = opt; }

  async run(
    target: string,
    jobID: string,
    signal: AbortSignal,
    onProgress?: (pct: number) => void,
    onStderr?: (chunk: string) => void,
  ): Promise<DownloadResult> {
    const dir = this.opt.dir;
    await mkdir(dir, { recursive: true });

    // 用平台视频id做文件名（如BV1i7HV69EmA.mp4、youtube 11位id.mp4）。
    // 同id已存在且完整时yt-dlp默认跳过下载直接复用，天然去重。
    const outTpl = join(dir, '%(id)s.%(ext)s');
    // 让yt-dlp把「合并后的最终文件路径」写到临时文件，避免再按前缀扫目录猜。
    const pathFile = join(tmpdir(), `qqbot-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
    // 元数据（歌名/艺人/专辑）：网易云音乐等纯音频站点发送时要用。
    const metaFile = join(tmpdir(), `qqbot-meta-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
    const args: string[] = [
      '--no-playlist',
      '--newline',
      '--no-warnings',
      '--progress-template', 'download:##P %(progress.downloaded_bytes)s %(progress.total_bytes)s',
      '-o', outTpl,
      '--print-to-file', 'after_move:filepath', pathFile,
      '--print-to-file', 'before_dl:%(title)s|%(artist,uploader,creator)s|%(album)s', metaFile,
      // bv*+ba：B站/YouTube走「视频+音频合并」；
      // ba：纯音频站点（如网易云音乐）没有视频流时退到最佳音频；
      // b：最后的通用兜底。
      '-f', 'bv*+ba/ba/b',
      '--merge-output-format', 'mp4',
    ];
    if (this.opt.sort) args.push('-S', this.opt.sort);
    if (this.opt.cookies) args.push('--cookies', this.opt.cookies);
    if (this.opt.insecure) args.push('--no-check-certificates');
    args.push(target);

    const child: ChildProcess = spawn(this.opt.bin, args, {
      signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr?.on('data', (b) => {
      const s = b.toString('utf8');
      stderr += s;
      if (onStderr) onStderr(s);
    });

    await new Promise<void>((resolve, reject) => {
      let buf = '';
      child.stdout?.on('data', (b) => {
        buf += b.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.startsWith('##P ')) {
            const pct = parseProgress(line);
            if (pct !== null && onProgress) onProgress(pct);
          }
        }
      });
      child.on('error', (e) => reject(e));
      child.on('close', (code, sig) => {
        // 被信号终止（SIGTERM/SIGKILL，包括AbortController触发的超时）不当成功，
        // 否则可能拿到0字节产物继续往下走。
        if (sig) { reject(new Error(`yt-dlp 被信号终止 ${sig}`)); return; }
        if (code === 0) resolve();
        else reject(new Error(`yt-dlp 退出码 ${code}`));
      });
    }).catch((e) => {
      if (signal.aborted) {
        throw new Error(`yt-dlp 超时: ${signal.reason || 'task timeout'}`);
      }
      throw new Error(`yt-dlp 失败: ${e.message}\n${tail(stderr, 600)}`);
    });

    // 优先用yt-dlp报的最终路径；老版本不支持after_move时退回扫目录（找最近修改）。
    let finalPath = '';
    try { finalPath = (await readFile(pathFile, 'utf8')).trim().split('\n').pop() || ''; }
    catch {}
    await unlink(pathFile).catch(() => {});

    // 元数据：title|artist|album
    let title = '';
    let artist = '';
    let album = '';
    try {
      const raw = (await readFile(metaFile, 'utf8')).trim();
      const line = raw.split('\n').find((l) => l.trim() !== '') || '';
      const parts = line.split('|');
      title = (parts[0] || '').trim();
      artist = (parts[1] || '').trim();
      album = (parts[2] || '').trim();
    } catch {}
    await unlink(metaFile).catch(() => {});

    if (!finalPath) finalPath = await fallbackFind(dir);

    if (!finalPath) throw new Error('yt-dlp 结束但没找到输出文件');
    const st = await stat(finalPath).catch(() => null);
    if (!st || st.size === 0) {
      throw new Error('yt-dlp 产出 0 字节文件（下载被中断或链接失效）');
    }
    if (reUnmerged.test(basename(finalPath))) {
      throw new Error('音视频未合并（缺少 ffmpeg），已得到无声视频；请安装 ffmpeg 后重试');
    }
    return { path: await realpath(finalPath), title, artist, album };
  }
}

function parseProgress(line: string): number | null {
  const stripped = line.slice(4);
  const fields = stripped.trim().split(/\s+/);
  if (fields.length < 2) return null;
  const got = parseFloat(fields[0]);
  const total = parseFloat(fields[1]);
  if (isNaN(got) || isNaN(total) || total <= 0) return -1;
  return (got / total) * 100;
}

function tail(s: string, n: number): string {
  const t = s.trim();
  if (t.length <= n) return t;
  return '...' + t.slice(-n);
}

export async function fileSize(path: string): Promise<number> {
  try { return (await stat(path)).size; } catch { return 0; }
}

export function humanSize(n: number): string {
  const unit = 1024;
  if (n < unit) return `${n}B`;
  let div = unit;
  let exp = 0;
  while (n / div >= unit) { div *= unit; exp++; }
  const exps = ['K', 'M', 'G', 'T', 'P', 'E'];
  return `${(n / div).toFixed(1)}${exps[exp]}B`;
}

// 兜底：`--print-to-file` 不受支持的老版本yt-dlp，只能扫目录。
// 这里按「最近修改的非临时、非合并片段文件」猜，仅作降级，不追求精确。
async function fallbackFind(dir: string): Promise<string> {
  const names = await readdir(dir).catch(() => [] as string[]);
  let best = '';
  let bestTime = -1;
  for (const n of names) {
    if (n.endsWith('.part') || n.endsWith('.ytdl') || n.endsWith('.temp')) continue;
    if (reUnmerged.test(n)) continue;
    const p = join(dir, n);
    try {
      const st = await stat(p);
      if (st.isDirectory()) continue;
      if (st.mtimeMs > bestTime) { bestTime = st.mtimeMs; best = p; }
    } catch {}
  }
  return best;
}
