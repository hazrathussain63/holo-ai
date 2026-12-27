// Sirf Groq. Key: Vercel > Settings > Environment Variables > GROQ_API_KEY
// (ek se zyada keys: comma se alag karein)
const FIREBASE_WEB_KEY = 'AIzaSyDxQU5aWXz_u9gaOrG-QuJ57Hpq5OZC89E'; // public web key (secret nahi)
const MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']; // pehla fail ho to doosra
const MAX_INPUT_CHARS = 12000; // Groq free tier ki per-minute token limit chhoti hai
const MAX_OUTPUT_TOKENS = 4096;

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

function groq(key, model, system, msgs, signal) {
  return fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({
      model, stream: true, max_completion_tokens: MAX_OUTPUT_TOKENS, reasoning_effort: 'low', include_reasoning: false,
      messages: [{ role: 'system', content: system }, ...msgs.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }))]
    })
  });
}

// Naye messages pehle rakhta hai; purane ya bohat lambe hisse kat jate hain.
function trim(msgs) {
  const out = [];
  let room = MAX_INPUT_CHARS;
  for (let i = msgs.length - 1; i >= 0 && room > 0; i--) {
    const text = msgs[i].text.slice(0, room);
    out.unshift({ role: msgs[i].role, text });
    room -= text.length;
  }
  return out;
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
        const t = JSON.parse(line.slice(5)).choices?.[0]?.delta?.content;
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
    const recent = trim(msgs);

    const tries = [];
    for (const k of list(process.env.GROQ_API_KEY))
      for (const m of MODELS) tries.push(['Groq ' + m, () => groq(k, m, system, recent, request.signal)]);
    if (!tries.length) console.error('GROQ_API_KEY nahi mili. Vercel Environment Variables check karein, phir Redeploy karein.');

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
