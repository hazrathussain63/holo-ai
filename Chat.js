// API keys Vercel > Settings > Environment Variables se aati hain.
// GEMINI_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY (ek se zyada keys: comma se alag karein)
const FIREBASE_WEB_KEY = 'AIzaSyDxQU5aWXz_u9gaOrG-QuJ57Hpq5OZC89E'; // public web key (secret nahi)
const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
const CODE_MODEL = 'gemini-3.1-pro-preview';

const list = v => String(v || '').split(/[\s,]+/).filter(Boolean);
const reply = (status, error) => Response.json({ error }, { status });

// Sirf login kiye hue users, warna koi bhi aap ka quota istemal kar sakta hai.
async function loggedIn(request) {
  const idToken = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!idToken) return false;
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  return r.ok;
}

function gemini(key, model, system, msgs, signal) {
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: msgs.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.text }] })),
      generationConfig: { temperature: 0.7, maxOutputTokens: 16384 }
    })
  });
}

function openaiStyle(url, key, model, system, msgs, signal) {
  return fetch(url, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model, stream: true, max_tokens: 8192,
      messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }))]
    })
  });
}

// Provider ke SSE ko ek simple format mein badalta hai: data: {"t":"..."}
async function* textChunks(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      try {
        const d = JSON.parse(line.slice(5));
        const t = d.choices?.[0]?.delta?.content ?? (d.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
        if (t) yield t;
      } catch { /* [DONE] ya adhoori line */ }
    }
  }
}

export default {
  async fetch(request) {
    if (request.method !== 'POST') return reply(405, 'POST only');
    if (!(await loggedIn(request))) return reply(401, 'login');

    let input;
    try { input = await request.json(); } catch { return reply(400, 'bad request'); }
    const msgs = (Array.isArray(input.messages) ? input.messages : []).slice(-16)
      .filter(m => m && typeof m.text === 'string').map(m => ({ role: m.role, text: m.text.slice(0, 90000) }));
    if (!msgs.length) return reply(400, 'bad request');
    const system = String(input.system || '').slice(0, 8000);
    const provider = input.provider;
    const want = p => !['gemini', 'openai', 'openrouter'].includes(provider) || provider === p;
    const isCode = /\b(code|html|css|javascript|python|react|api|function|bug|error|script|website|app)\b|```/i.test(msgs.at(-1).text);

    const tries = [];
    const env = process.env;
    if (want('gemini')) for (const k of list(env.GEMINI_API_KEY))
      for (const m of [...(isCode ? [CODE_MODEL] : []), ...GEMINI_MODELS]) tries.push(['Gemini ' + m, () => gemini(k, m, system, msgs, request.signal)]);
    if (want('openai')) for (const k of list(env.OPENAI_API_KEY))
      tries.push(['OpenAI', () => openaiStyle('https://api.openai.com/v1/chat/completions', k, 'gpt-4o-mini', system, msgs, request.signal)]);
    if (want('openrouter')) for (const k of list(env.OPENROUTER_API_KEY))
      tries.push(['OpenRouter', () => openaiStyle('https://openrouter.ai/api/v1/chat/completions', k, 'openai/gpt-4o-mini', system, msgs, request.signal)]);
    if (!tries.length) console.error('Koi API key nahi mili. Vercel Environment Variables check karein, phir Redeploy karein.');

    for (const [name, run] of tries) {
      try {
        const res = await run();
        if (!res.ok) { console.error(name, res.status, (await res.text()).slice(0, 300)); continue; }
        const chunks = textChunks(res.body);
        const first = await chunks.next();
        if (first.done) { console.error(name, 'empty answer'); continue; }
        const enc = new TextEncoder();
        const send = t => enc.encode('data: ' + JSON.stringify({ t }) + '\n\n');
        const stream = new ReadableStream({
          start(c) { c.enqueue(send(first.value)); },
          async pull(c) {
            try {
              const n = await chunks.next();
              n.done ? c.close() : c.enqueue(send(n.value));
            } catch (e) { c.error(e); }
          },
          cancel() { chunks.return(); }
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
      } catch (e) {
        console.error(name, e.message);
      }
    }
    return reply(429, 'limit'); // asli wajah Vercel Logs mein hai
  }
};
