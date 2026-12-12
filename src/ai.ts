// AI客户端：调用OpenAI兼容接口（SenseNova/DeepSeek/OpenAI等），支持纯文本与工具调用。
export interface AIConfig {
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

async function requestRaw(cfg: AIConfig, messages: ChatMessage[], tools?: ToolDef[]): Promise<any> {
  const base = cfg.base.replace(/\/+$/, '');
  const payload: Record<string, unknown> = { model: cfg.model, messages };
  if (tools && tools.length > 0) payload.tools = tools;
  const resp = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.key}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`AI HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  return await resp.json();
}

async function request(cfg: AIConfig, messages: ChatMessage[]): Promise<string> {
  const data = await requestRaw(cfg, messages);
  const content = data?.choices?.[0]?.message?.content;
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
