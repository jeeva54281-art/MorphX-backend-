export class Ollama {
  constructor({ baseUrl = 'http://127.0.0.1:11434', model = 'qwen3:1.7b', timeout = 120000 } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.model = model;
    this.timeout = timeout;
  }
  async status() {
    try {
      const response = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw new Error();
      const data = await response.json();
      return { provider: 'ollama', model: this.model, connected: true, ready: (data.models || []).some(item => item.name === this.model) };
    } catch { return { provider: 'ollama', model: this.model, connected: false, ready: false }; }
  }
  async chat(messages, { signal } = {}) {
    const timeout = AbortSignal.timeout(this.timeout);
    let response;
    try {
      response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, messages, stream: false, think: false, options: { num_ctx: 8192, num_predict: 600, temperature: 0.4 } }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw Object.assign(new Error(error.name === 'TimeoutError' ? 'The local AI took too long. Try a shorter message.' : 'Local AI is offline. Start Ollama on your laptop and try again.'), { status: 503 });
    }
    if (!response.ok) {
      throw Object.assign(new Error(response.status === 404 ? `The local AI model is not installed. Run ollama pull ${this.model} on your laptop.` : 'Ollama could not process this request. Try again.'), { status: 503 });
    }
    const data = await response.json();
    const reply = data.message?.content?.trim();
    if (!reply) throw Object.assign(new Error('The local AI returned an empty response. Try again.'), { status: 502 });
    return reply;
  }
}
