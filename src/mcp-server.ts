#!/usr/bin/env node
// MCP server：把QQ消息队列与受限运维工具暴露给外部AI（WorkBuddy会话）调用。
// 传输用stdio，由WorkBuddy的mcp.json拉起。bot进程负责收发，本server负责AI侧读写。

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { join } from 'node:path';
import { parseConfig, cwd } from './config.js';
import {
  ensureQueue, listInbox, getInbox, doneInbox, enqueueReply,
  readHistory, InboxItem,
} from './queue.js';
import {
  TOOL_DEFS, resolveToolCall, executeTool,
} from './tools.js';

const QUEUE_ROOT = join(cwd(), '..');

// 工具执行用的Config：只取工具相关字段，其余走parseConfig默认值。
// 注意不要用process.argv（那是MCP客户端传来的stdio参数），传空数组让commander用默认。
const cfg = parseConfig([]);

function text(payload: unknown): { content: [{ type: 'text'; text: string }] } {
  return { content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }] };
}

function err(e: unknown): { content: [{ type: 'text'; text: string }]; isError: true } {
  return { content: [{ type: 'text', text: `错误：${(e as Error).message || String(e)}` }], isError: true };
}

async function main() {
  await ensureQueue(QUEUE_ROOT);
  const server = new McpServer({
    name: 'qqbot-queue',
    version: '1.0.0',
  });

  // ---- 队列类工具 ----

  server.registerTool(
    'list_inbox',
    {
      title: '列出待处理的QQ消息',
      description: '列出inbox里等待AI回复的QQ消息。返回每条的id、类型、会话、用户、文本摘要和创建时间。先用它找到要处理的消息id，再调用get_inbox读全文。',
    },
    async () => {
      try {
        const items = await listInbox(QUEUE_ROOT);
        const brief = items.map((m) => ({
          id: m.id,
          kind: m.kind,
          chatKey: m.chatKey,
          messageType: m.messageType,
          userId: m.userId,
          atMe: m.atMe,
          text: m.text.slice(0, 120),
          createdAt: new Date(m.createdAt).toISOString(),
        }));
        return text({ count: brief.length, items: brief });
      } catch (e) { return err(e); }
    },
  );

  server.registerTool(
    'get_inbox',
    {
      title: '读取一条QQ消息全文',
      description: '按id读取一条inbox消息的完整内容，包括全文与该会话最近的对答历史。回复前调用它以获得上下文。',
      inputSchema: { id: z.string().describe('list_inbox返回的id') },
    },
    async ({ id }) => {
      try {
        const item = await getInbox(QUEUE_ROOT, id);
        if (!item) return err(new Error(`找不到消息 ${id}（可能已处理）`));
        return text(item);
      } catch (e) { return err(e); }
    },
  );

  server.registerTool(
    'send_reply',
    {
      title: '回复一条QQ消息',
      description: '把AI的回复写入outbox，bot进程会在2秒内发到对应QQ会话。reply=true时引用原消息。发送成功后该inbox消息自动标记为已处理。',
      inputSchema: {
        id: z.string().describe('要回复的inbox消息id'),
        reply_text: z.string().min(1).describe('回复正文（QQ消息，简洁明了、不用Markdown）'),
        reply: z.boolean().optional().default(false).describe('是否引用原消息'),
      },
    },
    async ({ id, reply_text, reply }) => {
      try {
        const item: InboxItem | null = await getInbox(QUEUE_ROOT, id);
        if (!item) return err(new Error(`找不到消息 ${id}（可能已处理）`));
        await enqueueReply(QUEUE_ROOT, {
          chatKey: item.chatKey,
          messageType: item.messageType,
          groupId: item.groupId,
          userId: item.userId,
          messageId: item.messageId,
          text: reply_text,
          reply: !!reply,
        });
        await doneInbox(QUEUE_ROOT, id);
        return text({ ok: true, sent: reply_text });

      } catch (e) { return err(e); }
    },
  );

  server.registerTool(
    'mark_handled',
    {
      title: '标记消息已处理（不回复）',
      description: '当判断某条消息不需要回复（如NO_REPLY、闲聊、无意义内容）时，调用它把消息移出inbox，避免反复出现在待处理列表。',
      inputSchema: {
        id: z.string().describe('inbox消息id'),
        reason: z.string().optional().describe('不回复的原因，便于记录'),
      },
    },
    async ({ id, reason }) => {
      try {
        const ok = await doneInbox(QUEUE_ROOT, id);
        return text({ ok, reason: reason || '' });
      } catch (e) { return err(e); }
    },
  );

  server.registerTool(
    'get_history',
    {
      title: '读取某会话的对话历史',
      description: '按chatKey读取落盘的对话历史（最近20条）。chatKey形如g群号或pQQ号。',
      inputSchema: { chat_key: z.string().describe('会话key，如g123456或p<OWNER_QQ>') },
    },
    async ({ chat_key }) => {
      try {
        return text(await readHistory(QUEUE_ROOT, chat_key));
      } catch (e) { return err(e); }
    },
  );

  // ---- 受限运维工具（复用tools.ts的白名单+参数校验+sandbox执行）----

  for (const def of TOOL_DEFS) {
    const name = def.function.name;
    const description = def.function.description;
    // 把已有的JSON Schema参数转成zod：本项目工具参数都很简单，这里按名字映射。
    const inputSchema = toolInputSchema(name);
    server.registerTool(name, { title: description, description, inputSchema }, async (args) => {
      try {
        const call = {
          id: `mcp-${name}`,
          type: 'function' as const,
          function: { name, arguments: JSON.stringify(args || {}) },
        };
        const resolved = resolveToolCall(call as any, cfg);
        const r = await executeTool(resolved, cfg, 'mcp');
        return text({
          ok: r.ok,
          tool: name,
          sandboxed: r.sandboxed,
          elapsedMs: r.elapsedMs,
          output: r.output,
        });
      } catch (e) { return err(e); }
    });
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[mcp] qqbot-queue server ready (stdio)');
}

function toolInputSchema(name: string): Record<string, z.ZodTypeAny> {
  if (name === 'get_log') {
    return { lines: z.number().int().min(1).max(200).describe('读取的行数，1到200') };
  }
  return {};
}

main().catch((e) => {
  console.error('[mcp] 启动失败:', e.stack || e.message);
  process.exit(1);
});
