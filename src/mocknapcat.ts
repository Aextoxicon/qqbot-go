#!/usr/bin/env node
// mocknapcat模拟NapCat的反向WS行为，用来在没有QQ的情况下联调机器人。
//
//   tsx src/mocknapcat.ts --msg "/ping"
//   tsx src/mocknapcat.ts --msg "/dl https://example.com/a.mp4"
import { Command } from 'commander';
import WebSocket from 'ws';

const program = new Command();
program
  .option('--url <url>', '机器人 WS 地址', 'ws://127.0.0.1:8080/onebot/v11/ws')
  .option('--token <token>', 'access token', '')
  .option('--msg <text>', '要发送的消息文本', '/ping')
  .option('--msg2 <text>', '（可选）立刻再发一条消息，用于测试排队', '')
  .option('--group <n>', '群号', (v) => parseInt(v, 10), 123456789)
  .option('--group2 <n>', '第二条消息的群号，0 表示 group+1', (v) => parseInt(v, 10), 0)
  .option('--user <n>', '发送者 QQ', (v) => parseInt(v, 10), 10001)
  .option('--idle <duration>', '无活动多久后退出', parseDuration);

program.parse();
const o = program.opts<{
  url: string;
  token: string;
  msg: string;
  msg2: string;
  group: number;
  group2: number;
  user: number;
  idle: number;
}>();

function parseDuration(s: string): number {
  const m = /^(\d+)\s*([smhd]?)$/.exec(s);
  if (!m) { console.error(`无法解析时长: "${s}"`); process.exit(1); }
  const n = parseInt(m[1], 10);
  const unit = m[2] || 's';
  const mults: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return n * mults[unit]!;
}

const headers: Record<string, string> = {};
if (o.token !== '') headers['Authorization'] = 'Bearer ' + o.token;

const ws = new WebSocket(o.url, { headers });
ws.on('error', (e) => { console.error('连接失败:', e.message); process.exit(1); });

ws.on('open', () => {
  console.log(`已连接 ${o.url}`);

  const send = (id: number, gid: number, body: string) => {
    const ev = {
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: id,
      group_id: gid,
      user_id: o.user,
      self_id: 999999,
      raw_message: body,
      message: [{ type: 'text', data: { text: body } }],
    };
    ws.send(JSON.stringify(ev));
    console.log(`已发送消息: ${body}`);
  };

  send(1001, o.group, o.msg);

  if (o.msg2 !== '') {
    const g2 = o.group2 === 0 ? o.group + 1 : o.group2;
    send(1002, g2, o.msg2);
  }

  ws.on('message', (data) => {
    let m: any;
    try { m = JSON.parse(data.toString('utf8')); }
    catch { return; }
    if (!m.echo) return;
    let pretty = '';
    try { pretty = JSON.stringify(m.params); } catch {}
    console.log(`[action] ${m.action} ${pretty}`);
    ws.send(JSON.stringify({
      status: 'ok',
      retcode: 0,
      data: { message_id: 1 },
      echo: m.echo,
    }));
  });

  let last = Date.now();
  ws.on('message', () => { last = Date.now(); });
  ws.on('close', () => { console.log('连接已关闭'); process.exit(0); });

  setInterval(() => {
    if (Date.now() - last > o.idle) {
      console.log('空闲超时，退出');
      ws.close();
      process.exit(0);
    }
  }, 2000);
});
