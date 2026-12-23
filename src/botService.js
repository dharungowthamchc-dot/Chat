/**
 * Safe recursive-descent arithmetic expression evaluator supporting +, -, *, /, %, and parentheses.
 * Returns null if input is not a valid arithmetic expression.
 * @param {string} expr
 * @returns {number | null}
 */
export function evaluateMathExpression(expr) {
  const cleaned = String(expr || '').trim();
  if (!cleaned || !/^[0-9+\-*/().%\s]+$/.test(cleaned)) {
    return null;
  }

  let index = 0;

  function skipWhitespace() {
    while (index < cleaned.length && /\s/.test(cleaned[index])) {
      index += 1;
    }
  }

  function parseExpression() {
    let value = parseTerm();
    if (value === null) return null;

    while (true) {
      skipWhitespace();
      const op = cleaned[index];
      if (op === '+' || op === '-') {
        index += 1;
        const right = parseTerm();
        if (right === null) return null;
        value = op === '+' ? value + right : value - right;
      } else {
        break;
      }
    }
    return value;
  }

  function parseTerm() {
    let value = parseFactor();
    if (value === null) return null;

    while (true) {
      skipWhitespace();
      const op = cleaned[index];
      if (op === '*' || op === '/' || op === '%') {
        index += 1;
        const right = parseFactor();
        if (right === null) return null;
        if ((op === '/' || op === '%') && right === 0) return null;
        if (op === '*') value *= right;
        else if (op === '/') value /= right;
        else value %= right;
      } else {
        break;
      }
    }
    return value;
  }

  function parseFactor() {
    skipWhitespace();
    const ch = cleaned[index];
    if (ch === '+' || ch === '-') {
      index += 1;
      const inner = parseFactor();
      return inner === null ? null : ch === '-' ? -inner : inner;
    }
    if (ch === '(') {
      index += 1;
      const inner = parseExpression();
      skipWhitespace();
      if (inner === null || cleaned[index] !== ')') return null;
      index += 1;
      return inner;
    }
    const start = index;
    let seenDot = false;
    while (index < cleaned.length) {
      const c = cleaned[index];
      if (c >= '0' && c <= '9') {
        index += 1;
      } else if (c === '.' && !seenDot) {
        seenDot = true;
        index += 1;
      } else {
        break;
      }
    }
    if (start === index) return null;
    const num = Number(cleaned.slice(start, index));
    return Number.isFinite(num) ? num : null;
  }

  const result = parseExpression();
  skipWhitespace();
  if (result === null || index !== cleaned.length || !Number.isFinite(result)) {
    return null;
  }
  return Math.round(result * 1e10) / 1e10;
}

const JOKES = [
  'Why do programmers prefer dark mode? Because light attracts bugs!',
  'A SQL query walks into a bar, walks up to two tables, and asks: "Can I join you?"',
  'Why did the WebSocket go to therapy? It could not maintain a healthy connection without heartbeats.',
  'How many programmers does it take to change a light bulb? None — that is a hardware problem.',
  'At your service — unlike legacy polling loops, I only wake up when events emit.',
];

export function getJarvisCapabilities() {
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openaiKey = String(process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || '').trim();
  if (geminiKey) {
    return {
      name: 'J.A.R.V.I.S.',
      handle: '@jarvis',
      llmConfigured: true,
      provider: 'gemini',
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    };
  }
  if (openaiKey) {
    return {
      name: 'J.A.R.V.I.S.',
      handle: '@jarvis',
      llmConfigured: true,
      provider: 'openai',
      model: process.env.LLM_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
    };
  }
  return {
    name: 'J.A.R.V.I.S.',
    handle: '@jarvis',
    llmConfigured: false,
    provider: 'local-core',
    model: 'jarvis-built-in',
  };
}

function tryInstantToolCommand({ normalized, lower, senderId, senderName, store }) {
  if (!normalized || /^(help|commands|\/help|\?)$/i.test(lower)) {
    const caps = getJarvisCapabilities();
    const aiLine = caps.llmConfigured
      ? `• Live Neural Core (${caps.provider} / ${caps.model}) — ask any open question`
      : '• Conversational Core — greetings, security & app tips (set GEMINI_API_KEY or OPENAI_API_KEY for full cloud AI)';
    return [
      `At your service, ${senderName}. I am J.A.R.V.I.S. (@jarvis). Capabilities online:`,
      aiLine,
      '• "who is online" — live Socket.IO presence roster',
      '• "note <text>" / "notes" / "clear notes" — persistent personal notes',
      '• "calc <math>" (or type e.g. "24 * 7 + 12") — precision evaluator',
      '• "time" or "date" — system clock & date',
      '• "roll" or "flip" — dice or coin',
      '• "joke" — technical humor',
      'Tip: In any P2P chat, type "@jarvis <prompt>" or tap the mic to talk with me!',
    ].join('\n');
  }

  if (/\b(who is online|online users|active users|status)\b/i.test(lower)) {
    const contacts = store.listContactsForUser(senderId).filter((c) => !c.isBot);
    const online = contacts.filter((c) => c.online);
    if (online.length === 0) {
      return 'No other human users are online at the moment, though push-enabled contacts can still be rung cleanly.';
    }
    return `Active online contacts (${online.length}): ${online.map((u) => `${u.displayName} (@${u.username})`).join(', ')}.`;
  }

  const noteMatch = normalized.match(/^(?:note|remind(?:\s+me)?(?:\s+to)?)\s+(.+)/i);
  if (noteMatch) {
    const noteText = noteMatch[1].trim();
    const notes = store.addUserNote(senderId, noteText);
    return `Noted, ${senderName}. Saved memory #${notes.length}: "${noteText}".`;
  }

  if (/^(notes|my notes|reminders|summarize notes)$/i.test(lower)) {
    const notes = store.getUserNotes(senderId);
    if (notes.length === 0) {
      return 'Your memory bank is clear, no saved notes yet. Try "note Call Alice at 5 PM".';
    }
    return (
      `Saved notes (${notes.length}):\n` +
      notes.map((n, idx) => `${idx + 1}. ${n.text}`).join('\n')
    );
  }

  if (/^(clear notes|delete notes)$/i.test(lower)) {
    store.clearUserNotes(senderId);
    return 'All saved notes have been purged.';
  }

  if (/^(time|date|today|clock|what time is it|current time)$/i.test(lower)) {
    const now = new Date();
    return `Current server time: ${now.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium' })}.`;
  }

  if (/^(roll|dice|roll dice)$/i.test(lower)) {
    const value = Math.floor(Math.random() * 6) + 1;
    return `🎲 Dice rolled a ${value}.`;
  }

  if (/^(flip|coin|flip coin)$/i.test(lower)) {
    return Math.random() < 0.5 ? '🪙 Heads!' : '🪙 Tails!';
  }

  if (/\bjoke\b/i.test(lower)) {
    return JOKES[Math.floor(Math.random() * JOKES.length)];
  }

  const mathCandidate = lower.startsWith('calc ') ? normalized.slice(5) : normalized;
  if (/^[0-9+\-*/().%\s]+$/.test(mathCandidate) && /[0-9]/.test(mathCandidate)) {
    const mathResult = evaluateMathExpression(mathCandidate);
    if (mathResult !== null) {
      return `🧮 ${mathCandidate.trim()} = ${mathResult}`;
    }
  }

  return null;
}

async function queryCloudLlm({ prompt, senderId, senderName, store, conversationId, llmFetch }) {
  const caps = getJarvisCapabilities();
  const fetchFn = llmFetch || globalThis.fetch;
  if (!caps.llmConfigured || typeof fetchFn !== 'function') {
    return null;
  }

  const onlineList = store
    .listContactsForUser(senderId)
    .filter((c) => !c.isBot && c.online)
    .map((c) => `${c.displayName} (@${c.username})`);
  const notesCount = store.getUserNotes(senderId).length;

  const recentMsgs = conversationId
    ? store
        .getMessages(...conversationId.split(':'))
        .filter((m) => m.text && !m.encrypted && m.type !== 'system')
        .slice(-8)
    : [];

  const systemPrompt = [
    'You are J.A.R.V.I.S. (Just A Rather Very Intelligent System), the crisp, intelligent AI voice and chat assistant built into WhatsChat.',
    `The user talking to you is ${senderName} (@${senderId}).`,
    `Online human contacts right now: ${onlineList.length > 0 ? onlineList.join(', ') : 'none'}. Saved notes count: ${notesCount}.`,
    'Keep answers concise, clear, accurate, and conversational (around 1 to 4 sentences unless detailed steps are requested) so they read well in chat and sound natural spoken aloud.',
  ].join(' ');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    if (caps.provider === 'gemini') {
      const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
      const contents = recentMsgs.slice(-6).map((m) => ({
        role: m.isBotReply ? 'model' : 'user',
        parts: [{ text: m.text }],
      }));
      if (contents.length === 0 || contents[contents.length - 1]?.parts?.[0]?.text !== prompt) {
        contents.push({ role: 'user', parts: [{ text: prompt }] });
      }
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(caps.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: { temperature: 0.6, maxOutputTokens: 450 },
        }),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const reply = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      return reply || null;
    }

    const openaiKey = String(process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || '').trim();
    const baseUrl = String(process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const messages = [
      { role: 'system', content: systemPrompt },
      ...recentMsgs.slice(-6).map((m) => ({
        role: m.isBotReply ? 'assistant' : 'user',
        content: m.text,
      })),
    ];
    if (messages[messages.length - 1]?.content !== prompt) {
      messages.push({ role: 'user', content: prompt });
    }
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${openaiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: caps.model,
        messages,
        temperature: 0.6,
        max_tokens: 450,
      }),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const reply = json?.choices?.[0]?.message?.content?.trim();
    return reply || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function generateLocalConversationalFallback({ normalized, lower, senderName, store }) {
  if (/^(hi|hello|hey|yo|good morning|good evening|good afternoon|jarvis)\b/i.test(lower)) {
    return `Good to hear from you, ${senderName}. All WhatsChat systems, E2EE keys, and calls are standing by. Ask me a question, say "who is online", or say "help" anytime.`;
  }
  if (/\b(who are you|what are you|your name|introduce)\b/i.test(lower)) {
    return 'I am J.A.R.V.I.S. — Just A Rather Very Intelligent System — integrated into WhatsChat to assist with live status, notes, calculations, voice commands, and encrypted communication.';
  }
  if (/\b(how are you|systems check|diagnostics)\b/i.test(lower)) {
    const stats = store.getStats();
    return `All systems nominal, ${senderName}. ${stats.onlineUsers} user(s) online across ${stats.totalSockets} active socket(s), with E2EE and push services operational.`;
  }
  if (/\b(encrypt|e2ee|security|safe|privacy)\b/i.test(lower)) {
    return 'Human-to-human chats and call signals use ECDH P-256 + HKDF-SHA-256 + AES-256-GCM + ECDSA P-256 end-to-end encryption. Open any chat banner to verify your 60-digit Safety Number.';
  }
  if (/\bthank(s| you)?\b/i.test(lower)) {
    return `Always a pleasure, ${senderName}.`;
  }
  return `Understood, ${senderName}: "${normalized}". You can run commands like "who is online", "note ...", "calc 42 * 18", or set GEMINI_API_KEY / OPENAI_API_KEY on the backend to unlock full generative answers.`;
}

/**
 * Generates an intelligent J.A.R.V.I.S. reply for direct bot messages or @jarvis/@bot commands.
 * Supports instant local tools, optional Gemini/OpenAI LLM backend, and smart local fallback.
 * @param {object} params
 * @param {string} params.text
 * @param {any} [params.attachment]
 * @param {string} params.senderId
 * @param {string} params.senderName
 * @param {ReturnType<import('./store.js').createChatStore>} params.store
 * @param {string} [params.conversationId]
 * @param {typeof fetch} [params.llmFetch]
 * @returns {Promise<string>}
 */
export async function generateBotReply({
  text,
  attachment,
  senderId,
  senderName,
  store,
  conversationId = null,
  llmFetch = null,
}) {
  const raw = String(text || '').trim();
  if (!raw && attachment) {
    if (attachment.kind === 'audio') {
      const secs = attachment.durationSeconds ? ` (${attachment.durationSeconds}s)` : '';
      return `🎤 Voice note received${secs}, ${senderName}. Tap the J.A.R.V.I.S. Voice button (🎙) in the chat bar to speak commands directly with speech recognition!`;
    }
    return `📎 Received "${attachment.name || 'attachment'}", ${senderName}. Ask me a question or include a caption with any file anytime!`;
  }
  const normalized = raw.replace(/^@(?:jarvis|bot)\b[:,\s]*/i, '').trim();
  const lower = normalized.toLowerCase();

  const toolReply = tryInstantToolCommand({ normalized, lower, senderId, senderName, store });
  if (toolReply) {
    return toolReply;
  }

  const llmReply = await queryCloudLlm({
    prompt: normalized,
    senderId,
    senderName,
    store,
    conversationId,
    llmFetch,
  });
  if (llmReply) {
    return llmReply;
  }

  return generateLocalConversationalFallback({ normalized, lower, senderName, store });
}
