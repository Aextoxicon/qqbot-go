// AI客户端：支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 三种协议，并保留 OpenAI 兼容工具调用。
export type AIProtocol = 'chat' | 'responses' | 'anthropic';

export const AI_PROTOCOLS: readonly AIProtocol[] = ['chat', 'responses', 'anthropic'];
export interface AIConfig {
  protocol: AIProtocol;
  base: string;
  key: string;
  model: string;
  system: string;
  timeoutMs: number;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolChatResult {
  content: string;
  tool_calls: ToolCall[];
}

interface Request {
  path: string;
  headers: Record<string, string>;
  body: unknown;
  extract: (data: any) => unknown;
}

function buildRequest(cfg: AIConfig, userText: string): Request {
  switch (cfg.protocol) {
    case 'responses':
      return {
        path: '/responses',
        headers: { Authorization: `Bearer ${cfg.key}` },
        body: {
          model: cfg.model,
          ...(cfg.system ? { instructions: cfg.system } : {}),
          input: userText,
        },
        extract: (d) =>
          typeof d?.output_text === 'string'
            ? d.output_text
            : (d?.output ?? [])
                .filter((o: any) => o?.type === 'message')
                .flatMap((o: any) => o.content ?? [])
                .filter((c: any) => c?.type === 'output_text')
                .map((c: any) => c.text)
                .join(''),
      };
    case 'anthropic':
      return {
        path: '/messages',
        headers: { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' },
        body: {
          model: cfg.model,
          max_tokens: 4096,
          ...(cfg.system ? { system: cfg.system } : {}),
          messages: [{ role: 'user', content: userText }],
        },
        extract: (d) =>
          (d?.content ?? [])
            .filter((c: any) => c?.type === 'text')
            .map((c: any) => c.text)
            .join(''),
      };
    default:
      return {
        path: '/chat/completions',
        headers: { Authorization: `Bearer ${cfg.key}` },
        body: {
          model: cfg.model,
          messages: [
            ...(cfg.system ? [{ role: 'system', content: cfg.system }] : []),
            { role: 'user', content: userText },
          ],
        },
        extract: (d) => d?.choices?.[0]?.message?.content,
      };
  }
}

export async function chat(cfg: AIConfig, userText: string): Promise<string> {
  const base = cfg.base.replace(/\/+$/, '');
  const req = buildRequest(cfg, userText);
  const resp = await fetch(`${base}${req.path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...req.headers },
    body: JSON.stringify(req.body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`AI HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  const content = req.extract(await resp.json());
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('AI 返回空内容');
  }
  return content.trim();
}

export async function chat(cfg: AIConfig, messages: ChatMessage[]): Promise<string> {
  return request(cfg, [
    ...(cfg.system ? [{ role: 'system' as const, content: cfg.system }] : []),
    ...messages,
  ]);
}

// 带工具定义的一轮调用：AI只返回tool_calls提案，本地校验后才可能执行。
export async function chatWithTools(
  cfg: AIConfig,
  messages: ChatMessage[],
  tools: ToolDef[],
): Promise<ToolChatResult> {
  const data = await requestRaw(cfg, [
    ...(cfg.system ? [{ role: 'system' as const, content: cfg.system }] : []),
    ...messages,
  ], tools);
  const msg = data?.choices?.[0]?.message;
  if (!msg) throw new Error('AI 返回空消息');
  return {
    content: typeof msg.content === 'string' ? msg.content.trim() : '',
    tool_calls: Array.isArray(msg.tool_calls) ? (msg.tool_calls as ToolCall[]) : [],
  };
}

// 把一段对话提炼成记忆概要，供长期上下文使用。
export async function summarize(cfg: AIConfig, memory: string, messages: ChatMessage[]): Promise<string> {
  const lines = messages
    .filter((m) => m.role !== 'system')
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`)
    .join('\n');
  const text = [
    ...(memory ? [`已有记忆概要：${memory}`] : []),
    `对话：\n${lines}`,
    '请输出记忆概要。',
  ].join('\n\n');
  return request(cfg, [
    { role: 'system' as const, content: '你是记忆整理助手。请总结下面的对话，提取值得长期记住的关键信息（人名、偏好、约定、事实、待办），输出一段简洁的中文要点。不要复述，只输出要点。' },
    { role: 'user' as const, content: text },
  ]);
}
