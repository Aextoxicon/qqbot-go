// AI客户端：调用OpenAI兼容接口（SenseNova/DeepSeek/OpenAI等），返回纯文本。
export interface AIConfig {
  base: string;
  key: string;
  model: string;
  system: string;
  timeoutMs: number;
}

export async function chat(cfg: AIConfig, userText: string): Promise<string> {
  const base = cfg.base.replace(/\/+$/, '');
  const resp = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.key}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages: [
        ...(cfg.system ? [{ role: 'system', content: cfg.system }] : []),
        { role: 'user', content: userText },
      ],
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`AI HTTP ${resp.status}: ${body.slice(0, 200)}`);
  }
  const data = (await resp.json()) as any;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('AI 返回空内容');
  }
  return content.trim();
}
