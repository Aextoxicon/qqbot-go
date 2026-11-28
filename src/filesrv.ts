import http, { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, stat } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { humanSize } from './download.js';

export function fileHandler(absDir: string, prefix: string) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('method not allowed');
      return;
    }
    const url = new URL(req.url || '/', 'http://x');
    const rest = url.pathname.startsWith(prefix)
      ? url.pathname.slice(prefix.length)
      : url.pathname;
    const name = basename(rest);
    if (!name || name === '.' || name === '/') {
      res.writeHead(404); res.end('not found'); return;
    }
    const full = resolve(join(absDir, name));
    const prefixDir = absDir + sep;
    if (full !== absDir && !full.startsWith(prefixDir)) {
      res.writeHead(404); res.end('not found'); return;
    }
    stat(full, (err, st) => {
      if (err || st.isDirectory()) {
        console.error(`[filesrv] 文件不存在: ${name}`);
        res.writeHead(404); res.end('not found'); return;
      }
      console.log(`[filesrv] NapCat 拉取 ${name} (${humanSize(st.size)})`);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(st.size),
        'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"`,
      });
      createReadStream(full).pipe(res);
    });
  };
}

