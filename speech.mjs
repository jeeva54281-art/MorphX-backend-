import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { childEnv } from './http-guards.mjs';

const failure = (status, message) => Object.assign(new Error(message), { status });
const workerPath = fileURLToPath(new URL('./speech-worker.py', import.meta.url));
export const AUDIO_LIMIT = 8 * 1024 * 1024;
export function readAudio(request) {
  const type = (request.headers['content-type'] || '').split(';')[0].toLowerCase();
  if (!['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav'].includes(type)) throw failure(415, 'This audio recording format is not supported.');
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    request.on('data', chunk => { size += chunk.length; if (size <= AUDIO_LIMIT) chunks.push(chunk); });
    request.on('end', () => {
      if (size > AUDIO_LIMIT) reject(failure(413, 'Keep recordings under one minute.'));
      else if (!size) reject(failure(400, 'No audio was captured. Hold the orb and speak again.'));
      else resolve(Buffer.concat(chunks));
    });
    request.on('error', () => reject(failure(400, 'The recording was interrupted.')));
    request.on('aborted', () => reject(failure(400, 'The recording was interrupted.')));
  });
}

export function createLocalSpeech({ configPath = fileURLToPath(new URL('../.studio/speech-runtime.json', import.meta.url)), launch = spawn } = {}) {
  let config = null, child = null, pending = null, sequence = 0;
  try {
    const value = JSON.parse(readFileSync(configPath, 'utf8'));
    if (existsSync(value.python) && existsSync(value.tools) && existsSync(value.model)) config = value;
  } catch { /* Local speech is optional on a fresh checkout. */ }
  function reset(error) {
    const active = pending; pending = null;
    if (active) { clearTimeout(active.timer); active.signal?.removeEventListener('abort', active.cancel); active.reject(error); }
  }
  function stop() { const previous = child; child = null; previous?.kill(); }
  function startWorker() {
    if (child) return;
    const process = launch(config.python, ['-u', workerPath, config.tools, config.model], { env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child = process;
    // Keep stderr private; never return paths or decoder logs to the browser.
    process.stderr.on('data', () => {});
    const lines = createInterface({ input: process.stdout });
    lines.on('line', line => {
      if (child !== process || !pending) return;
      let result; try { result = JSON.parse(line); } catch { return; }
      if (result.id !== pending.id) return;
      const active = pending; pending = null; clearTimeout(active.timer);
      active.signal?.removeEventListener('abort', active.cancel);
      if (result.error) active.reject(failure(422, result.error));
      else active.resolve({ text: String(result.text || '').slice(0, 12000), engine: 'local' });
    });
    const ended = () => {
      if (child !== process) return;
      child = null; reset(failure(503, 'Local speech-to-text stopped. Hold the orb to try again.'));
    };
    process.on('error', ended); process.on('exit', ended);
    process.stdin.on('error', ended);
  }
  return {
    status: () => ({ available: Boolean(config), engine: config ? 'local' : 'browser' }),
    warm() { if (config) { try { startWorker(); } catch { stop(); } } },
    transcribe(audio, language, { signal } = {}) {
      if (!config) return Promise.reject(failure(503, 'Local speech-to-text is not set up on this laptop.'));
      if (pending) return Promise.reject(failure(429, 'A recording is still being transcribed. Please wait.'));
      if (signal?.aborted) return Promise.reject(failure(499, 'Voice input was cancelled.'));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const cancel = () => { reset(failure(499, 'Voice input was cancelled.')); stop(); };
        const timer = setTimeout(() => { reset(failure(504, 'Local speech-to-text took too long. Try a shorter recording.')); stop(); }, 90000);
        pending = { id, resolve, reject, timer, signal, cancel };
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          startWorker();
          child.stdin.write(JSON.stringify({ id, audio: audio.toString('base64'), language: language === 'hi-IN' ? 'hi' : 'en' }) + '\n');
        } catch { reset(failure(503, 'Local speech-to-text could not start. Restart the preview.')); stop(); }
      });
    },
    close() { reset(failure(503, 'The preview is restarting.')); stop(); }
  };
}
