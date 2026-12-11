import { ConfigStore } from './configStore';
import { FreeModelItem } from './types';

export interface StreamCallbacks {
  onStatus: (text: string, progress: number) => void;
  onLog: (text: string) => void;
  onDelta: (delta: string) => void;
  onFailover?: (reason: string) => void;
}

export class LlmService {
  public freePool: FreeModelItem[] = [];
  private store: ConfigStore;

  constructor(store: ConfigStore) {
    this.store = store;
    this.initDefaultFreePool();
  }

  private initDefaultFreePool() {
    this.freePool = [
      { id: 'gemini-2.5-flash', name: 'Google Gemini 2.5 Flash (官方免费层)', provider: 'gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', status: 'UNTESTED' },
      { id: 'Qwen/Qwen2.5-7B-Instruct', name: 'Qwen2.5-7B (硅基流动官方永久免费)', provider: 'siliconflow', endpoint: 'https://api.siliconflow.cn/v1/chat/completions', status: 'UNTESTED' },
      { id: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B', name: 'DeepSeek-R1-7B (硅基流动官方永久免费)', provider: 'siliconflow', endpoint: 'https://api.siliconflow.cn/v1/chat/completions', status: 'UNTESTED' },
      { id: 'deepseek/deepseek-chat-v3-0324:free', name: 'DeepSeek V3 (OpenRouter 官方免费)', provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions', status: 'UNTESTED' },
      { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 70B (OpenRouter 官方免费)', provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions', status: 'UNTESTED' },
      { id: 'google/gemma-3-27b-it:free', name: 'Gemma 3 27B (OpenRouter 官方免费)', provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions', status: 'UNTESTED' }
    ];
  }

  public async discoverOllamaModels(): Promise<number> {
    try {
      const host = this.store.config.ollamaHost;
      const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return 0;
      const data: any = await res.json();
      const models = data.models || [];
      let added = 0;
      for (const m of models) {
        if (!this.freePool.some(f => f.provider === 'ollama' && f.id === m.name)) {
          this.freePool.unshift({
            id: m.name,
            name: `[本地 Ollama 免费] ${m.name}`,
            provider: 'ollama',
            endpoint: `${host}/api/chat`,
            status: 'HEALTHY'
          });
          added++;
        }
      }
      return models.length;
    } catch {
      return 0;
    }
  }

  public async syncOpenRouterFreeModels(): Promise<number> {
    const res = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json: any = await res.json();
    const all: any[] = json.data || [];

    const freeOnes: FreeModelItem[] = all
      .filter(m => m.pricing && String(m.pricing.prompt) === '0' && String(m.pricing.completion) === '0')
      .slice(0, 14)
      .map(m => ({
        id: m.id,
        name: `${m.name || m.id} (OpenRouter 官方免费)`,
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/chat/completions',
        status: this.store.config.apiKeys.openrouter ? 'UNTESTED' : 'NO_KEY'
      }));

    const others = this.freePool.filter(m => m.provider !== 'openrouter');
    this.freePool = [...others, ...freeOnes];
    return freeOnes.length;
  }

  // 一键并发测活测速
  public async testFreePoolHealth(): Promise<{ healthy: number; tested: number }> {
    let healthy = 0;
    let tested = 0;

    await Promise.all(
      this.freePool.map(async model => {
        if (!this.hasKeyForProvider(model.provider)) {
          model.status = 'NO_KEY';
          model.latencyMs = undefined;
          return;
        }
        tested++;
        const start = Date.now();
        try {
          await this.callSingleModelStream(model.provider, model.endpoint, model.id, 'Reply OK', () => {}, 8000);
          model.latencyMs = Date.now() - start;
          model.status = 'HEALTHY';
          model.cooldownUntil = undefined;
          healthy++;
        } catch {
          model.status = 'COOLDOWN';
          model.cooldownUntil = Date.now() + 60_000;
          model.latencyMs = undefined;
        }
      })
    );
    return { healthy, tested };
  }

  private hasKeyForProvider(provider: FreeModelItem['provider']): boolean {
    const keys = this.store.config.apiKeys;
    if (provider === 'ollama') return true;
    if (provider === 'openrouter') return Boolean(keys.openrouter);
    if (provider === 'siliconflow') return Boolean(keys.siliconflow);
    if (provider === 'gemini') return Boolean(keys.gemini);
    return false;
  }

  // 免费算力池调用（真流式 SSE + 429 自动秒切）
  public async runOnFreePool(prompt: string, cb: StreamCallbacks): Promise<string> {
    const now = Date.now();
    this.freePool.forEach(m => {
      if (m.status === 'COOLDOWN' && m.cooldownUntil && now > m.cooldownUntil) {
        m.status = 'HEALTHY';
      }
    });

    const usable = this.freePool.filter(m => this.hasKeyForProvider(m.provider) && m.status !== 'COOLDOWN');
    // 优先选延迟低的已测活模型
    usable.sort((a, b) => (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999));

    for (const model of usable) {
      const start = Date.now();
      cb.onStatus(`流式调用: ${model.name}`, 40);
      cb.onLog(`⚡ [官方免费池] 正在流式连接 [${model.provider.toUpperCase()}] ${model.id}...`);

      try {
        const result = await this.callSingleModelStream(model.provider, model.endpoint, model.id, prompt, delta => {
          cb.onDelta(delta);
        });
        model.latencyMs = Date.now() - start;
        model.status = 'HEALTHY';
        cb.onStatus(`完成 (${model.id} / ${model.latencyMs}ms)`, 100);
        return result;
      } catch (err: any) {
        model.status = 'COOLDOWN';
        model.cooldownUntil = Date.now() + 60_000;
        const reason = `[${model.id}] 异常/限流 (${err.message})，冷却60s并自动切换下一免费模型`;
        cb.onFailover?.(reason);
        cb.onLog(`⚠️ ${reason}`);
      }
    }

    const demo =
      `[官方免费池提示] 当前尚未配置 OpenRouter / 硅基流动 / Gemini 免费 Key，且本机未运行 Ollama。\n` +
      `已按演练模式生成结构化拆解：\n1. 核心目标：${prompt.slice(0, 100)}\n` +
      `2. 建议动作：点击右上角【⚙️ API与CLI设置】填入任意一个免费平台 Key（例如 Google Gemini 或硅基流动免费 Key）即可立刻开启真流式调用！`;
    cb.onDelta(demo);
    cb.onStatus('无Key演练模式完成', 100);
    return demo;
  }

  // DeepSeek 主力引擎（真流式 SSE + 支持 R1 思考流）
  public async runOnDeepSeek(prompt: string, cb: StreamCallbacks): Promise<string> {
    const keys = this.store.config.apiKeys;
    const apiKey = keys.deepseek || keys.siliconflow;
    if (!apiKey) {
      cb.onLog('⚠️ 未配置 DeepSeek API Key，自动降级至【官方免费算力池】执行...');
      return this.runOnFreePool(prompt, cb);
    }

    const isSilicon = !keys.deepseek && Boolean(keys.siliconflow);
    const endpoint = isSilicon ? 'https://api.siliconflow.cn/v1/chat/completions' : 'https://api.deepseek.com/chat/completions';
    const model = isSilicon ? 'deepseek-ai/DeepSeek-V3' : 'deepseek-chat';
    cb.onStatus(`DeepSeek 流式推理 (${model})...`, 40);
    cb.onLog(`🚀 [DeepSeek] 正在流式调用 ${model}...`);

    const output = await this.callOpenAICompatStream(endpoint, apiKey, model, prompt, cb.onDelta);
    cb.onStatus('推理完成', 100);
    return output;
  }

  // 自定义 OpenAI 兼容模型节点调用
  public async runOnCustomEndpoint(endpoint: string, model: string, apiKey: string, prompt: string, cb: StreamCallbacks): Promise<string> {
    cb.onStatus(`调用自定义模型: ${model}`, 40);
    cb.onLog(`⚡ [自定义节点] 流式请求 ${endpoint} (${model})...`);
    const output = await this.callOpenAICompatStream(endpoint, apiKey, model, prompt, cb.onDelta);
    cb.onStatus('完成', 100);
    return output;
  }

  private async callSingleModelStream(
    provider: FreeModelItem['provider'],
    endpoint: string,
    modelId: string,
    prompt: string,
    onDelta: (text: string) => void,
    timeoutMs = 90_000
  ): Promise<string> {
    const keys = this.store.config.apiKeys;
    if (provider === 'ollama') {
      return this.callOllamaStream(endpoint, modelId, prompt, onDelta, timeoutMs);
    }
    if (provider === 'gemini') {
      return this.callGeminiStream(endpoint, keys.gemini, prompt, onDelta, timeoutMs);
    }
    const apiKey = provider === 'openrouter' ? keys.openrouter : keys.siliconflow;
    const extraHeaders: Record<string, string> =
      provider === 'openrouter' ? { 'HTTP-Referer': 'http://127.0.0.1:3000', 'X-Title': 'AgentNexus' } : {};
    return this.callOpenAICompatStream(endpoint, apiKey, modelId, prompt, onDelta, extraHeaders, timeoutMs);
  }

  private async callOpenAICompatStream(
    endpoint: string,
    apiKey: string,
    model: string,
    prompt: string,
    onDelta: (text: string) => void,
    extraHeaders: Record<string, string> = {},
    timeoutMs = 90_000
  ): Promise<string> {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...extraHeaders
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.25,
        stream: true
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${errText.slice(0, 100)}`);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('无流式响应体');

    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let full = '';
    let thinkingStarted = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;
        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed.choices?.[0]?.delta;
          if (delta?.reasoning_content) {
            if (!thinkingStarted) {
              thinkingStarted = true;
              onDelta('[思考过程] ');
            }
            onDelta(delta.reasoning_content);
          }
          if (delta?.content) {
            if (thinkingStarted) {
              thinkingStarted = false;
              onDelta('\n\n[正式回答]\n');
            }
            full += delta.content;
            onDelta(delta.content);
          }
        } catch {}
      }
    }
    return full;
  }

  private async callGeminiStream(
    endpoint: string,
    apiKey: string,
    prompt: string,
    onDelta: (text: string) => void,
    timeoutMs = 90_000
  ): Promise<string> {
    const url = `${endpoint}&key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }]
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini HTTP ${res.status} ${errText.slice(0, 100)}`);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error('无响应体');
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let full = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        try {
          const parsed = JSON.parse(line.slice(5).trim());
          const text = parsed.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('') || '';
          if (text) {
            full += text;
            onDelta(text);
          }
        } catch {}
      }
    }
    return full;
  }

  private async callOllamaStream(
    endpoint: string,
    model: string,
    prompt: string,
    onDelta: (text: string) => void,
    timeoutMs = 120_000
  ): Promise<string> {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: true
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) throw new Error('无响应体');

    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let full = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          const content = parsed.message?.content || '';
          if (content) {
            full += content;
            onDelta(content);
          }
        } catch {}
      }
    }
    return full;
  }
}