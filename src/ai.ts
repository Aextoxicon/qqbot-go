// AI客户端：支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 三种协议，返回纯文本。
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
    const body = await resp.text().catch(() => '');
    throw new Error(`AI HTTP ${resp.status}: ${body.slice(0, 200)}`);
  }
  const content = req.extract(await resp.json());
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('AI 返回空内容');
  }
  return content.trim();
}
