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
