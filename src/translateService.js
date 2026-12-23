const MAX_CACHE_ENTRIES = 400;
const translationCache = new Map();
const MAX_TTS_CACHE_ENTRIES = 150;
const ttsCache = new Map();

export const SUPPORTED_CALL_LANGUAGES = [
  { code: 'en-US', short: 'en', label: 'English' },
  { code: 'ta-IN', short: 'ta', label: 'Tamil (தமிழ்)' },
  { code: 'hi-IN', short: 'hi', label: 'Hindi (हिन्दी)' },
  { code: 'te-IN', short: 'te', label: 'Telugu (తెలుగు)' },
  { code: 'ml-IN', short: 'ml', label: 'Malayalam (മലയാളം)' },
  { code: 'kn-IN', short: 'kn', label: 'Kannada (ಕನ್ನಡ)' },
  { code: 'mr-IN', short: 'mr', label: 'Marathi (मराठी)' },
  { code: 'bn-IN', short: 'bn', label: 'Bengali (বাংলা)' },
  { code: 'es-ES', short: 'es', label: 'Spanish (Español)' },
  { code: 'fr-FR', short: 'fr', label: 'French (Français)' },
  { code: 'de-DE', short: 'de', label: 'German (Deutsch)' },
  { code: 'ar-SA', short: 'ar', label: 'Arabic (العربية)' },
  { code: 'pt-BR', short: 'pt', label: 'Portuguese (Português)' },
  { code: 'ja-JP', short: 'ja', label: 'Japanese (日本語)' },
  { code: 'ko-KR', short: 'ko', label: 'Korean (한국어)' },
  { code: 'zh-CN', short: 'zh-CN', label: 'Chinese (中文)' },
  { code: 'ru-RU', short: 'ru', label: 'Russian (Русский)' },
  { code: 'it-IT', short: 'it', label: 'Italian (Italiano)' },
];

export function normalizeLangShortCode(lang) {
  const raw = String(lang || '').trim();
  if (!raw || raw.toLowerCase() === 'auto') return 'auto';
  const lower = raw.toLowerCase();
  if (lower.startsWith('zh')) {
    return lower.includes('tw') || lower.includes('hk') || lower.includes('hant') ? 'zh-TW' : 'zh-CN';
  }
  const base = lower.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(base) ? base : 'en';
}

function getCache(key) {
  if (!translationCache.has(key)) return null;
  const val = translationCache.get(key);
  translationCache.delete(key);
  translationCache.set(key, val);
  return val;
}

function setCache(key, value) {
  if (translationCache.has(key)) {
    translationCache.delete(key);
  }
  translationCache.set(key, value);
  if (translationCache.size > MAX_CACHE_ENTRIES) {
    const oldest = translationCache.keys().next().value;
    if (oldest !== undefined) translationCache.delete(oldest);
  }
}

async function translateWithConfiguredLlm({ text, sourceShort, targetShort, fetchFn }) {
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const openaiKey = String(process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || '').trim();
  if (!geminiKey && !openaiKey) return null;

  const srcHint = sourceShort === 'auto' ? 'auto-detected language' : `language code "${sourceShort}"`;
  const prompt = `Translate the following spoken chat/call phrase from ${srcHint} into language code "${targetShort}". Return ONLY the translated sentence with no quotes, markdown, or extra commentary:\n\n${text}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    if (geminiKey) {
      const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 256 },
        }),
      });
      if (!res.ok) return null;
      const json = await res.json();
      const out = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      return out ? { translatedText: out, provider: 'gemini' } : null;
    }

    const baseUrl = String(process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const model = process.env.OPENAI_MODEL || process.env.LLM_MODEL || 'gpt-4o-mini';
    const res = await fetchFn(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${openaiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        max_tokens: 256,
      }),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const out = json?.choices?.[0]?.message?.content?.trim();
    return out ? { translatedText: out, provider: 'openai' } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithPublicGtx({ text, sourceShort, targetShort, fetchFn }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const sl = sourceShort || 'auto';
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(targetShort)}&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
    const joined = data[0]
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('')
      .trim();
    if (!joined) return null;
    return {
      translatedText: joined,
      detectedSourceLang: typeof data[2] === 'string' ? data[2] : sourceShort,
      provider: 'google-gtx',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function translateWithMyMemory({ text, sourceShort, targetShort, fetchFn }) {
  if (!sourceShort || sourceShort === 'auto' || sourceShort === targetShort) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(`${sourceShort}|${targetShort}`)}`;
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const out = String(data?.responseData?.translatedText || '').trim();
    if (!out || Number(data?.responseStatus) >= 400) return null;
    return {
      translatedText: out,
      detectedSourceLang: sourceShort,
      provider: 'mymemory',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Translates spoken call phrases between languages using configured LLM or free web translators.
 */
export async function translateCallText({
  text,
  sourceLang = 'auto',
  targetLang = 'en',
  fetchFn = globalThis.fetch,
}) {
  const cleanText = String(text || '').trim().slice(0, 600);
  if (!cleanText) {
    throw new Error('Text to translate is required.');
  }
  const sourceShort = normalizeLangShortCode(sourceLang);
  const targetShort = normalizeLangShortCode(targetLang);
  if (!targetShort || targetShort === 'auto') {
    throw new Error('Target language is required.');
  }
  if (sourceShort === targetShort) {
    return {
      ok: true,
      translatedText: cleanText,
      sourceLang: sourceShort,
      targetLang: targetShort,
      provider: 'passthrough',
    };
  }

  const cacheKey = `${sourceShort}|${targetShort}|${cleanText}`;
  const cached = getCache(cacheKey);
  if (cached) {
    return cached;
  }

  if (typeof fetchFn !== 'function') {
    throw new Error('Translation transport unavailable.');
  }

  const result =
    (await translateWithConfiguredLlm({ text: cleanText, sourceShort, targetShort, fetchFn })) ||
    (await translateWithPublicGtx({ text: cleanText, sourceShort, targetShort, fetchFn })) ||
    (await translateWithMyMemory({ text: cleanText, sourceShort, targetShort, fetchFn }));

  if (!result || !result.translatedText) {
    throw new Error('Could not translate phrase right now.');
  }

  const payload = {
    ok: true,
    translatedText: result.translatedText,
    sourceLang: result.detectedSourceLang || sourceShort,
    targetLang: targetShort,
    provider: result.provider,
  };
  setCache(cacheKey, payload);
  return payload;
}

/**
 * Transcribes and translates an encoded microphone audio clip when an AI speech/LLM key is configured.
 */
export async function translateSpokenAudio({
  audioBase64,
  mimeType = 'audio/webm',
  sourceLang = 'en-US',
  targetLang = 'en-US',
  fetchFn = globalThis.fetch,
}) {
  const cleanB64 = String(audioBase64 || '').trim();
  if (!cleanB64 || cleanB64.length > 2 * 1024 * 1024) {
    throw new Error('Valid audio clip under 2 MB is required.');
  }
  const sourceShort = normalizeLangShortCode(sourceLang);
  const targetShort = normalizeLangShortCode(targetLang);
  if (!targetShort || targetShort === 'auto') {
    throw new Error('Target language is required.');
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Audio translation transport unavailable.');
  }

  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (geminiKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const prompt = [
        `Listen to this spoken audio clip (expected spoken language code "${sourceShort}").`,
        `Respond ONLY with valid JSON: {"originalText":"...","translatedText":"..."} where translatedText is translated cleanly into language code "${targetShort}".`,
        'If there is silence or no speech, return {"originalText":"","translatedText":""}.',
      ].join(' ');
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                {
                  inlineData: {
                    mimeType: String(mimeType || 'audio/webm').split(';')[0],
                    data: cleanB64,
                  },
                },
              ],
            },
          ],
          generationConfig: { temperature: 0.1, maxOutputTokens: 300 },
        }),
      });
      if (res.ok) {
        const json = await res.json();
        const rawText = String(json?.candidates?.[0]?.content?.parts?.[0]?.text || '')
          .replace(/^```json\s*/i, '')
          .replace(/```$/i, '')
          .trim();
        if (rawText) {
          const parsed = JSON.parse(rawText);
          return {
            ok: true,
            originalText: String(parsed.originalText || '').trim(),
            translatedText: String(parsed.translatedText || '').trim(),
            sourceLang: sourceShort,
            targetLang: targetShort,
            provider: 'gemini-audio',
          };
        }
      }
    } catch {
      // Fall through cleanly if parsing or Gemini fails
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    unavailable: true,
    error: 'Cloud audio transcription key is not configured on backend.',
  };
}

/**
 * Synthesizes natural spoken MP3 audio for translated call phrases across all supported languages.
 */
export async function synthesizeCallSpeech({
  text,
  lang = 'en',
  fetchFn = globalThis.fetch,
}) {
  const cleanText = String(text || '').trim().slice(0, 200);
  if (!cleanText) {
    throw new Error('Text for speech synthesis is required.');
  }
  const tl = normalizeLangShortCode(lang);
  const targetCode = tl === 'auto' ? 'en' : tl;
  const cacheKey = `${targetCode}|${cleanText}`;
  if (ttsCache.has(cacheKey)) {
    const val = ttsCache.get(cacheKey);
    ttsCache.delete(cacheKey);
    ttsCache.set(cacheKey, val);
    return val;
  }
  if (typeof fetchFn !== 'function') {
    throw new Error('Speech synthesis transport unavailable.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(targetCode)}&q=${encodeURIComponent(cleanText)}`;
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) {
      throw new Error(`TTS upstream returned ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0) {
      throw new Error('Empty TTS audio response.');
    }
    const payload = {
      ok: true,
      mimeType: 'audio/mpeg',
      lang: targetCode,
      audioDataUrl: `data:audio/mpeg;base64,${buf.toString('base64')}`,
    };
    ttsCache.set(cacheKey, payload);
    if (ttsCache.size > MAX_TTS_CACHE_ENTRIES) {
      const oldest = ttsCache.keys().next().value;
      if (oldest !== undefined) ttsCache.delete(oldest);
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}
