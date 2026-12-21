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
];

/**
 * Generates an intelligent assistant reply for direct bot messages or @bot commands.
 * @param {object} params
 * @param {string} params.text
 * @param {string} params.senderId
 * @param {string} params.senderName
 * @param {ReturnType<import('./store.js').createChatStore>} params.store
 * @returns {string}
 */
export function generateBotReply({ text, attachment, senderId, senderName, store }) {
  const raw = String(text || '').trim();
  if (!raw && attachment?.kind === 'audio') {
    const secs = attachment.durationSeconds ? ` (${attachment.durationSeconds}s)` : '';
    return `🎤 Received your voice message${secs}, ${senderName}! Audio messages work in person-to-person chats too—send a text command anytime for bot help.`;
  }
  const normalized = raw.replace(/^@bot\b[:,\s]*/i, '').trim();
  const lower = normalized.toLowerCase();

  if (!normalized || /^(help|commands|\/help|\?)$/i.test(lower)) {
    return [
      `Hi ${senderName}! I am WhatsBot AI. Here is what I can do:`,
      '• "who is online" — see active users right now',
      '• "note <text>" / "notes" / "clear notes" — quick personal reminders',
      '• "calc <math>" (or just type e.g. "24 * 7 + 12") — quick calculator',
      '• "time" or "date" — current server time',
      '• "roll" or "flip" — roll a dice or flip a coin',
      '• "joke" — hear a dev joke',
      'Tip: In any person-to-person chat, type "@bot <command>" to summon me!',
    ].join('\n');
  }

  if (/^(hi|hello|hey|yo|good morning|good evening|good afternoon)\b/i.test(lower)) {
    return `Hey ${senderName}! 👋 Everything is connected via Socket.IO. Select any contact on the left to chat person-to-person in real time, or type "help" to see my commands.`;
  }

  if (/\b(who is online|online users|active users|status)\b/i.test(lower)) {
    const contacts = store.listContactsForUser(senderId).filter((c) => !c.isBot);
    const online = contacts.filter((c) => c.online);
    if (online.length === 0) {
      return 'No other human users are currently online. Open another browser tab and sign in as Bob or Alice to test live person-to-person chat!';
    }
    return `Currently online (${online.length}): ${online.map((u) => `${u.displayName} (@${u.username})`).join(', ')}.`;
  }

  if (/^note\s+(.+)/i.test(normalized)) {
    const match = normalized.match(/^note\s+(.+)/i);
    const noteText = match[1].trim();
    const notes = store.addUserNote(senderId, noteText);
    return `Saved note #${notes.length}: "${noteText}"`;
  }

  if (/^(notes|my notes|reminders)$/i.test(lower)) {
    const notes = store.getUserNotes(senderId);
    if (notes.length === 0) {
      return 'You have no saved notes yet. Send "note Buy coffee" to add one!';
    }
    return `Your notes (${notes.length}):\n` + notes.map((n, idx) => `${idx + 1}. ${n.text}`).join('\n');
  }

  if (/^(clear notes|delete notes)$/i.test(lower)) {
    store.clearUserNotes(senderId);
    return 'All your saved notes have been cleared.';
  }

  if (/\b(time|date|today|clock)\b/i.test(lower)) {
    const now = new Date();
    return `Current server time: ${now.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'medium' })}`;
  }

  if (/^(roll|dice|roll dice)$/i.test(lower)) {
    const value = Math.floor(Math.random() * 6) + 1;
    return `🎲 You rolled a ${value}!`;
  }

  if (/^(flip|coin|flip coin)$/i.test(lower)) {
    return Math.random() < 0.5 ? '🪙 Heads!' : '🪙 Tails!';
  }

  if (/\bjoke\b/i.test(lower)) {
    return JOKES[Math.floor(Math.random() * JOKES.length)];
  }

  const mathCandidate = lower.startsWith('calc ') ? normalized.slice(5) : normalized;
  if (/[+\-*/%]/.test(mathCandidate) || /^\(.*\)$/.test(mathCandidate)) {
    const mathResult = evaluateMathExpression(mathCandidate);
    if (mathResult !== null) {
      return `🧮 ${mathCandidate.trim()} = ${mathResult}`;
    }
  }

  if (/\bthank(s| you)?\b/i.test(lower)) {
    return `You're welcome, ${senderName}! Always here if you need me.`;
  }

  return `Got your message: "${normalized}". Type "help" to see commands, or start a live person-to-person chat with any contact on the left sidebar!`;
}
