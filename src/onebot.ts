import { EventEmitter } from 'node:events';
import http from 'node:http';
import { basename } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import type { Config } from './config.js';

export const errNoConn = new Error('napcat 未连接');
export const errTimeout = new Error('等待回执超时');

export class AmbiguousError extends Error {
  constructor() {
    super('发送结果未知：已发出但未收到回执，消息可能已送达，未做重试');
    this.name = 'AmbiguousError';
  }
}

export interface Segment { type: string; data: any }
export interface Event {
  post_type: string;
  message_type: 'group' | 'private';
  sub_type?: string;
  message_id: number;
  group_id: number;
  user_id: number;
  raw_message: string;
  message: Segment[];
  self_id: number;
}
export interface APIResp {
  status: string; retcode: number; data: any; echo: string; errmsg: string;
}

interface PendingCall {
  resolve: (r: APIResp) => void;
  reject: (e: Error) => void;
  timer?:ReturnType<typeof setTimeout>;
}

export class Bot extends EventEmitter {
  cfg: Config;
  conn: WebSocket | null = null;
  pending: Map<string, PendingCall> = new Map();
  private echoSeq = 0;
  private outbox: { ev: Event; text: string }[] = [];
  private outboxBusy = false;
  onMessage?: (bot: Bot, ev: Event) => void;

  constructor(cfg: Config) { super(); this.cfg = cfg; }

  setupWS(app: http.Server): WebSocketServer {
    const wss = new WebSocketServer({
      server: app, path: '/onebot/v11/ws', maxPayload: 1024 * 1024,
    });
    wss.on('connection', (ws, req) => {
      if (this.cfg.token !== '') {
        const auth = req.headers['authorization'] || '';
        let got = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        if (!got && req.url) {
          try { got = new URL(req.url, 'http://x').searchParams.get('access_token') || ''; } catch {}
        }
        if (got !== this.cfg.token) {
          console.error('[ws] 拒绝连接：token 不匹配');
          ws.close(1008, 'unauthorized'); return;
        }
      }
      console.log(`[ws] NapCat 已连接: ${req.socket.remoteAddress}`);
      this.conn = ws;
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        this.dispatch(data.toString('utf8'));
      });
      ws.on('close', (code) => {
        if (this.conn === ws) this.conn = null;
        console.error(`[ws] 连接断开(code=${code})，在 NapCat 重连前不会收到消息、命令全部失效`);
      });
      ws.on('error', (e) => console.error('[ws] 错误:', e.message));
    });
    return wss;
  }

  private dispatch(raw: string) {
    let probe: any;
    try { probe = JSON.parse(raw); }
    catch (e) { console.error('[ws] 无法解析消息:', (e as Error).message); return; }
    if (probe.echo) {
      const ch = this.pending.get(probe.echo);
      if (ch) {
        this.pending.delete(probe.echo);
        if (ch.timer) clearTimeout(ch.timer);
        try { ch.resolve(JSON.parse(raw) as APIResp); }
        catch (e) { ch.reject(e as Error); }
      }
      return;
    }
    if (probe.post_type === 'message' && this.onMessage) {
      try {
        this.onMessage(this, probe as Event);
      } catch (e) {
        console.error('[ws] 处理消息异常:', (e as Error).stack || (e as Error).message);
      }
    }
  }

  callTimeout(action: string, params: any, timeoutMs: number): Promise<APIResp> {
    return new Promise((resolve, reject) => {
      const conn = this.conn;
      if (!conn || conn.readyState !== WebSocket.OPEN) { reject(errNoConn); return; }
      const echo = `req-${++this.echoSeq}`;
      const ch: PendingCall = { resolve, reject };
      this.pending.set(echo, ch);
      ch.timer = setTimeout(() => { this.pending.delete(echo); reject(errTimeout); }, timeoutMs);
      conn.send(JSON.stringify({ action, params, echo }), (err) => {
        if (err) {
          if (ch.timer) clearTimeout(ch.timer);
          this.pending.delete(echo);
          reject(err);
        }
      });
    });
  }

  async call(action: string, params: any, timeoutMs = 15000): Promise<APIResp> {
    return this.callTimeout(action, params, timeoutMs);
  }

  async reply(ev: Event, text: string) {
    const seg = [{ type: 'text', data: { text } }];
    const isGroup = ev.message_type === 'group';
    const resp = await this.call(
      isGroup ? 'send_group_msg' : 'send_private_msg',
      isGroup ? { group_id: ev.group_id, message: seg } : { user_id: ev.user_id, message: seg },
    );
    if (resp.retcode !== 0) {
      throw new Error(`retcode=${resp.retcode} errmsg=${resp.errmsg || '无错误描述'}`);
    }
  }

  /** 引用回复原消息：先插入reply段，再插入text段。 */
  async replyTo(ev: Event, text: string) {
    const seg = [
      { type: 'reply', data: { id: ev.message_id } },
      { type: 'text', data: { text } },
    ];
    const isGroup = ev.message_type === 'group';
    const resp = await this.call(
      isGroup ? 'send_group_msg' : 'send_private_msg',
      isGroup ? { group_id: ev.group_id, message: seg } : { user_id: ev.user_id, message: seg },
    );
    if (resp.retcode !== 0) {
      throw new Error(`retcode=${resp.retcode} errmsg=${resp.errmsg || '无错误描述'}`);
    }
  }

  /** 在群里 @ 指定QQ（可选附加文字）。仅用于群聊。 */
  async at(ev: Event, qq: string, text = '') {
    const seg: any[] = [{ type: 'at', data: { qq } }];
    if (text) seg.push({ type: 'text', data: { text } });
    const resp = await this.call('send_group_msg', { group_id: ev.group_id, message: seg });
    if (resp.retcode !== 0) {
      throw new Error(`retcode=${resp.retcode} errmsg=${resp.errmsg || '无错误描述'}`);
    }
  }

  say(ev: Event, text: string) {
    this.outbox.push({ ev, text });
    if (!this.outboxBusy) this.flushOutbox();
  }

  private async flushOutbox() {
    this.outboxBusy = true;
    try {
      while (this.outbox.length > 0) {
        const m = this.outbox.shift()!;
        try {
          await this.reply(m.ev, m.text);
        } catch (e) {
          console.error(`[send] 发送失败: ${(e as Error).message}`);
        }
      }
    } finally { this.outboxBusy = false; }
  }

  fileSource(abs: string): string {
    if (this.cfg.fileMode !== 'local' && this.cfg.fileBaseURL !== '') {
      return `${this.cfg.fileBaseURL}/${basename(abs)}`;
    }
    return `file://${abs}`;
  }

  sendTimeoutMs(size: number): number {
    const overhead = 90_000;
    const slowRate = 300 * 1024;
    let t = overhead + Math.floor(size / slowRate) * 1000;
    if (t < 120_000) t = 120_000;
    if (t > 900_000) t = 900_000;
    return t;
  }

  chatLabel(ev: Event): string {
    return ev.message_type === 'group' ? '群' : '私聊';
  }

  segModes(): string[] {
    const out: string[] = [];
    for (const s of this.cfg.segMode.split(',')) {
      const v = s.trim().toLowerCase();
      if (v === 'file' || v === 'video') out.push(v);
    }
    return out.length ? out : ['file', 'video'];
  }

  async tryCall(
    label: string,
    action: string,
    timeoutMs: number,
    params: any,
  ): Promise<void> {
    let resp: APIResp;
    try { resp = await this.callTimeout(action, params, timeoutMs); }
    catch (e) {
      if (e === errTimeout) {
        const t = (timeoutMs / 1000).toFixed(0);
        console.error(`[send] ${label} 超时未收到回执(${t}s)：NapCat 可能仍在上传，结果未知`);
        throw new AmbiguousError();
      }
      console.error(`[send] ${label} 调用失败: ${(e as Error).message}`);
      throw e;
    }
    if (resp.retcode !== 0) {
      console.error(`[send] ${label} 失败(retcode=${resp.retcode} errmsg=${resp.errmsg})`);
      throw new Error(`${action} retcode=${resp.retcode} errmsg=${resp.errmsg}`);
    }
  }

  async sendVideo(ev: Event, abs: string, name: string): Promise<void> {
    let size = 0;
    try {
      const { statSync } = await import('node:fs');
      size = statSync(abs).size;
    } catch {}
    const fileURI = this.fileSource(abs);
    const timeout = this.sendTimeoutMs(size);
    const seg = (t: string) => [{ type: t, data: { file: fileURI, name } }];

    const isGroup = ev.message_type === 'group';
    const sendAction = isGroup ? 'send_group_msg' : 'send_private_msg';
    const sendParams = (t: string) =>
      isGroup
        ? { group_id: ev.group_id, message: seg(t) }
        : { user_id: ev.user_id, message: seg(t) };
    const upload = (): Promise<void> =>
      isGroup
        ? this.tryCall('上传群文件', 'upload_group_file', timeout, {
            group_id: ev.group_id, file: fileURI, name,
          })
        : this.tryCall('上传私聊文件', 'upload_private_file', timeout, {
            user_id: ev.user_id, file: fileURI, name,
          });

    let lastErr: Error | undefined;
    for (const t of this.segModes()) {
      try {
        await this.tryCall(`${this.chatLabel(ev)}${t}消息`, sendAction, timeout, sendParams(t));
        return;
      } catch (e) {
        if (e instanceof AmbiguousError) throw e;
        lastErr = e as Error;
      }
    }

    try {
      await upload();
      return;
    } catch (e) {
      if (e instanceof AmbiguousError) throw e;
      lastErr = e as Error;
    }
    throw lastErr ?? new Error('未知发送错误');
  }

  /**
   * 发送音频文件（mp3/flac等）。
   * QQ的record段只吃silk/amr，mp3只能当「文件」发，所以统一走file段，
   * 失败再退到upload_group_file / upload_private_file。
   */
  async sendAudio(ev: Event, abs: string, name: string): Promise<void> {
    let size = 0;
    try {
      const { statSync } = await import('node:fs');
      size = statSync(abs).size;
    } catch {}
    const fileURI = this.fileSource(abs);
    const timeout = this.sendTimeoutMs(size);
    const seg = [{ type: 'file', data: { file: fileURI, name } }];

    const isGroup = ev.message_type === 'group';
    const sendAction = isGroup ? 'send_group_msg' : 'send_private_msg';
    const sendParams = isGroup
      ? { group_id: ev.group_id, message: seg }
      : { user_id: ev.user_id, message: seg };
    const upload = (): Promise<void> =>
      isGroup
        ? this.tryCall('上传群文件', 'upload_group_file', timeout, {
            group_id: ev.group_id, file: fileURI, name,
          })
        : this.tryCall('上传私聊文件', 'upload_private_file', timeout, {
            user_id: ev.user_id, file: fileURI, name,
          });

    let lastErr: Error | undefined;
    try {
      await this.tryCall(`${this.chatLabel(ev)}文件消息`, sendAction, timeout, sendParams);
      return;
    } catch (e) {
      if (e instanceof AmbiguousError) throw e;
      lastErr = e as Error;
    }

    try {
      await upload();
      return;
    } catch (e) {
      if (e instanceof AmbiguousError) throw e;
      lastErr = e as Error;
    }
    throw lastErr ?? new Error('未知发送错误');
  }
}
