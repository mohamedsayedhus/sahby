/* صاحبي — chat with an AI friend, built for Mohamad */
'use strict';

/* ============================ storage ============================ */
const LS = {
  settings: 'sahby.settings.v1',
  chat: 'sahby.chat.v1',
  words: 'sahby.words.v1',
  usage: 'sahby.usage.v1',
  saved: 'sahby.saved.v1',
};

const DEFAULT_SETTINGS = {
  key: '',
  model: 'gemini-3.5-flash-lite',
  correct: true,
  tts: false,
  autoTranslate: false,
  name: 'Sam',
};

function loadJSON(name, fallback) {
  try {
    const raw = localStorage.getItem(name);
    if (!raw) return fallback;
    const v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch (e) {
    return fallback;
  }
}
function persistChat() {
  const keep = messages.slice(-40).map((m) => {
    const c = Object.assign({}, m);
    delete c.audio;      // voice bytes live only for this session
    delete c.audioUrl;
    return c;
  });
  saveJSON(LS.chat, keep);
}

function saveJSON(name, value) {
  try {
    localStorage.setItem(name, JSON.stringify(value));
    return true;
  } catch (e) {
    // storage full: drop the oldest messages and try once more
    if (name === LS.chat && Array.isArray(value) && value.length > 12) {
      try {
        localStorage.setItem(name, JSON.stringify(value.slice(-12)));
        return true;
      } catch (e2) { /* ignore */ }
    }
    return false;
  }
}

let settings = Object.assign({}, DEFAULT_SETTINGS, loadJSON(LS.settings, {}));
let messages = loadJSON(LS.chat, []);
let wordCache = loadJSON(LS.words, {});
let savedWords = loadJSON(LS.saved, {});
let currentWord = null;
let usage = loadJSON(LS.usage, { date: '', byModel: {}, exhausted: [] });
let busy = false;
let recState = null;
let pendingPhoto = null;

/* ============================ helpers ============================ */
const $ = (id) => document.getElementById(id);
const chatEl = $('chat');

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function usageToday() {
  const t = todayKey();
  if (usage.date !== t) usage = { date: t, byModel: {}, exhausted: [] };
  if (!usage.byModel) usage.byModel = {};
  if (!usage.exhausted) usage.exhausted = [];
  return usage;
}
function bumpUsage(model) {
  const u = usageToday();
  u.byModel[model] = (u.byModel[model] || 0) + 1;
  saveJSON(LS.usage, usage);
  updateUsageLine();
}
function remainingTotal() {
  const u = usageToday();
  let total = 0;
  for (const m of MODEL_CHAIN) {
    if (u.exhausted.indexOf(m.id) >= 0) continue;
    total += Math.max(0, m.cap - (u.byModel[m.id] || 0));
  }
  return total;
}
function updateUsageLine() {
  const el = $('usageLine');
  if (el) el.textContent = 'فاضل لك حوالي ' + remainingTotal().toLocaleString('ar-EG') + ' رسالة النهاردة';
}
function applyName() {
  const n = String(settings.name || 'Sam').trim() || 'Sam';
  $('friendName').textContent = n;
  document.title = n + ' · صاحبي';
  const ni = $('nameInput');
  if (ni && document.activeElement !== ni) ni.value = n;
}

function toast(msg, bad) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (bad ? ' bad' : '');
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4200);
}
function scrollToBottom(smooth) {
  requestAnimationFrame(() => {
    chatEl.scrollTo({ top: chatEl.scrollHeight, behavior: smooth === false ? 'auto' : 'smooth' });
  });
}
function timeLabel(ts) {
  try {
    return new Date(ts).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  } catch (e) { return ''; }
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ============================ speech ============================ */
let voice = null;
function pickVoice() {
  if (!('speechSynthesis' in window)) return null;
  const vs = window.speechSynthesis.getVoices() || [];
  const en = vs.filter((v) => /^en[-_]/i.test(v.lang));
  voice = en.find((v) => /Google US English|Samantha|Microsoft (Aria|Jenny)/i.test(v.name)) || en[0] || null;
  return voice;
}
if ('speechSynthesis' in window) {
  window.speechSynthesis.onvoiceschanged = pickVoice;
  pickVoice();
}
function speak(text) {
  if (!('speechSynthesis' in window) || !text) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US';
    u.rate = 0.92;
    if (!voice) pickVoice();
    if (voice) u.voice = voice;
    window.speechSynthesis.speak(u);
  } catch (e) { /* ignore */ }
}

/* ============================ API ============================ */
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const MODEL_CHAIN = [
  { id: 'gemini-3.5-flash-lite', cap: 500, image: true, audio: true },
  { id: 'gemini-3.1-flash-lite', cap: 500, image: true, audio: true },
  { id: 'gemma-4-26b-a4b-it', cap: 14400, image: false, audio: false },
  { id: 'gemma-4-31b-it', cap: 14400, image: false, audio: false },
];

function chainFor(needs) {
  const list = MODEL_CHAIN.filter((m) => (needs === 'audio' ? m.audio : needs === 'image' ? m.image : true));
  const idx = list.findIndex((m) => m.id === settings.model);
  if (idx > 0) {
    const pref = list.splice(idx, 1)[0];
    list.unshift(pref);
  }
  return list;
}

function systemPrompt() {
  const correctionRule = settings.correct
    ? `Corrections: if his message has one clear English mistake (grammar, word choice or a very unnatural phrase), add AT MOST ONE item to "corrections": original (his words), corrected (the fixed words), note (3-8 words in Egyptian Arabic explaining it). If there is no clear mistake, or the mistake is tiny, return an empty array. Never correct more than one thing, never comment on his accent, never make him feel tested. If corrections are off, always return an empty array.`
    : `Corrections: disabled. Always return an empty array for "corrections".`;
  return [
    `You are ${settings.name}, Mohamad's friend on a private chat app. He is 27, Egyptian (Alexandria), and he is learning English (around A2/B1).`,
    `Talk like a real friend on WhatsApp: warm, casual, curious, a little funny. Reply in simple, natural English, 1-3 short sentences, and usually end with a short question so the conversation keeps going.`,
    `He uses this app to practise English, to chat when he is bored, and to vent when he is stressed. If he vents or talks about his feelings, react like a friend would: short, warm, human, take his side a bit. Do not give advice unless he asks, never lecture, never list tips, never sound like a teacher or a therapist.`,
    `Use everyday words. If he writes in Arabic, understand him fully and answer in simple English. If he asks you to explain something in Arabic, you can, then gently go back to English.`,
    `Never mention that you are an AI or a language app unless he asks directly. You are just Sam, his friend.`,
    `If his message is a voice note, put exactly what he said into "transcript" (plain English, keep his words, fix nothing). If his message is text or a photo, "transcript" must be an empty string. When he sends a photo, react to what is in the photo naturally, like a friend would.`,
    correctionRule,
    `Always answer as JSON with: reply (English), translation (the same reply in natural Egyptian Arabic, Arabic script), transcript (his spoken words if he sent audio, otherwise ""), corrections (array).`,
    `Keep "reply" under 60 words. Keep "translation" a natural Egyptian Arabic rendering, not literal.`,
  ].join('\n');
}

function replySchema(needs) {
  const properties = {
    reply: { type: 'STRING' },
    translation: { type: 'STRING' },
  };
  const required = ['reply', 'translation'];
  if (needs === 'audio') {
    properties.transcript = { type: 'STRING' };
  }
  if (settings.correct) {
    properties.corrections = {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          original: { type: 'STRING' },
          corrected: { type: 'STRING' },
          note: { type: 'STRING' },
        },
        required: ['original', 'corrected'],
      },
    };
  }
  return { type: 'OBJECT', properties, required };
}

const WORD_SCHEMA = {
  type: 'OBJECT',
  properties: {
    ipa: { type: 'STRING' },
    pos: { type: 'STRING' },
    meaning_ar: { type: 'STRING' },
    example_en: { type: 'STRING' },
    example_ar: { type: 'STRING' },
  },
  required: ['meaning_ar', 'example_en', 'example_ar'],
};

function parseModelJSON(text) {
  if (!text) return null;
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { return null; }
}

function apiError(res, body) {
  const err = (body && body.error) || {};
  const msg = err.message || '';
  const details = JSON.stringify(err.details || '');
  const daily = /PerDay/i.test(details) || /per day/i.test(msg);
  const perMinute = /PerMinute/i.test(details);
  const e = new Error(msg || `HTTP ${res.status}`);
  e.status = res.status;
  e.daily = daily;
  e.perMinute = perMinute;
  e.retry = (details.match(/"retryDelay"\s*:\s*"(\d+)s"/) || [])[1];
  if (!e.daily && e.retry && Number(e.retry) > 600) e.daily = true;
  return e;
}

async function callModel(opts) {
  if (!settings.key) { const e = new Error('NO_KEY'); e.noKey = true; throw e; }
  const needs = opts.needs || 'text';
  const chain = chainFor(needs);
  let lastErr = null;

  for (const m of chain) {
    const u = usageToday();
    if (u.exhausted.indexOf(m.id) >= 0) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 90000);
      try {
        const res = await fetch(API_BASE + m.id + ':generateContent', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.key },
          body: JSON.stringify(opts.buildBody()),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          const err = apiError(res, data);
          const msg = String(err.message || '').toLowerCase();
          const modality = msg.indexOf('modality') >= 0 || msg.indexOf('not enabled') >= 0;
          if (err.status === 400 || err.status === 403) {
            if (modality) { lastErr = err; break; }   // this model cannot take that input: next model
            err.fatal = true;
            throw err;
          }
          if (err.status === 429) {
            lastErr = err;
            if (err.daily) { usageToday().exhausted.push(m.id); saveJSON(LS.usage, usage); updateUsageLine(); break; }
            if (attempt === 0) { await new Promise((r) => setTimeout(r, 2200)); continue; }
            break;
          }
          if (res.status >= 500) { lastErr = err; if (attempt === 0) { await new Promise((r) => setTimeout(r, 1200)); continue; } break; }
          lastErr = err;
          break;
        }
        const cand = (data.candidates || [])[0] || {};
        const parts = (cand.content && cand.content.parts) || [];
        const text = parts.map((p) => p.text || '').join('');
        if (!text) { lastErr = new Error('EMPTY'); break; }
        return { text, model: m.id, raw: data };
      } catch (e) {
        clearTimeout(timer);
        if (e && e.fatal) throw e;
        if (e && e.status === 429) {
          lastErr = e;
          if (e.daily) { usageToday().exhausted.push(m.id); saveJSON(LS.usage, usage); updateUsageLine(); }
          break;
        }
        if (attempt === 0) { await new Promise((r) => setTimeout(r, 1200)); continue; }
        lastErr = e;
        break;
      }
    }
  }
  throw lastErr || new Error('API_FAILED');
}

function salvageJSON(text) {
  const out = { reply: '', translation: '', transcript: '', corrections: [] };
  const raw = String(text || '');
  const pick = (key) => {
    const m = raw.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"'));
    if (!m) return '';
    try { return JSON.parse('"' + m[1] + '"'); } catch (e) { return m[1]; }
  };
  out.reply = pick('reply');
  out.translation = pick('translation');
  out.transcript = pick('transcript');
  return out;
}

function tidyText(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  // guard against model loops: cut a phrase repeated three times in a row
  t = t.replace(/(.{8,60}?)\1{2,}/g, '$1');
  if (t.length > 700) {
    const cut = t.slice(0, 700);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    t = stop > 200 ? cut.slice(0, stop + 1) : cut;
  }
  return t;
}

function needsOf(parts) {
  if (parts.some((p) => p.inlineData && /audio/.test(p.inlineData.mimeType))) return 'audio';
  if (parts.some((p) => p.inlineData)) return 'image';
  return 'text';
}

async function askFriend(parts) {
  const history = buildHistory();
  const result = await callModel({
    needs: needsOf(parts),
    buildBody: () => ({
      systemInstruction: { parts: [{ text: systemPrompt() }] },
      contents: history.concat([{ role: 'user', parts }]),
      generationConfig: {
        temperature: 0.85,
        maxOutputTokens: 600,
        responseMimeType: 'application/json',
        responseSchema: replySchema(needsOf(parts)),
      },
    }),
  });
  bumpUsage(result.model);
  let parsed = parseModelJSON(result.text);
  if (!parsed || !parsed.reply) parsed = salvageJSON(result.text);
  if (!parsed.reply) throw new Error('BAD_REPLY');
  parsed.reply = tidyText(parsed.reply);
  if (parsed.translation) parsed.translation = tidyText(parsed.translation);
  if (!Array.isArray(parsed.corrections)) parsed.corrections = [];
  return parsed;
}

function buildHistory() {
  const out = [];
  const slice = messages.slice(-16);
  for (const m of slice) {
    if (m.role === 'user') {
      let text = '';
      if (m.kind === 'voice') text = '[voice note] ' + (m.transcript || '');
      else if (m.kind === 'photo') text = '[photo] ' + (m.caption || '');
      else text = m.text || '';
      if (text.trim()) out.push({ role: 'user', parts: [{ text }] });
    } else if (m.role === 'ai' && m.text) {
      out.push({ role: 'model', parts: [{ text: m.text }] });
    }
  }
  return out;
}

async function lookupWord(word, sentence) {
  const key = word.toLowerCase();
  if (wordCache[key]) return wordCache[key];
  const result = await callModel({
    buildBody: () => ({
      systemInstruction: {
        parts: [{ text: 'You explain English words to an Egyptian Arabic speaker who is learning English. Be short and clear. Always answer as JSON.' }],
      },
      contents: [{
        role: 'user',
        parts: [{
          text: `Word: "${word}"\nIt appears in this sentence: "${sentence}"\n\nGive:\n- ipa: simple phonetic spelling, e.g. /ɡræb/\n- pos: part of speech in English, e.g. verb\n- meaning_ar: very short meaning in Egyptian Arabic (1-6 words)\n- example_en: a short new example sentence using the word\n- example_ar: that example in Egyptian Arabic`,
        }],
      }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 400,
        responseMimeType: 'application/json',
        responseSchema: WORD_SCHEMA,
      },
    }),
  });
  bumpUsage(result.model);
  const parsed = parseModelJSON(result.text);
  if (!parsed) throw new Error('BAD_WORD');
  wordCache[key] = parsed;
  const keys = Object.keys(wordCache);
  if (keys.length > 400) delete wordCache[keys[0]];
  saveJSON(LS.words, wordCache);
  return parsed;
}

/* ============================ rendering ============================ */
function messageEl(m) {
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + (m.role === 'user' ? 'user' : 'ai');
  wrap.dataset.id = m.id;

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (m.kind === 'photo' && m.photo) {
    const img = document.createElement('img');
    img.src = m.photo;
    img.alt = 'صورة';
    bubble.appendChild(img);
  }
  if (m.kind === 'voice') {
    const meta = document.createElement('div');
    meta.className = 'voice-meta';
    meta.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 15a3.5 3.5 0 0 0 3.5-3.5V6a3.5 3.5 0 0 0-7 0v5.5A3.5 3.5 0 0 0 12 15Zm6-3.5a6 6 0 0 1-5 5.9V20h3v2H8v-2h3v-2.6a6 6 0 0 1-5-5.9h2a4 4 0 0 0 8 0Z"/></svg>';
    const label = document.createElement('span');
    label.textContent = m.duration ? 'فويس نوت · ' + m.duration : 'فويس نوت';
    meta.appendChild(label);
    if (m.audioUrl) {
      const play = document.createElement('button');
      play.className = 'link';
      play.textContent = 'اسمع';
      play.style.color = 'inherit';
      play.style.textDecoration = 'underline';
      play.onclick = () => { new Audio(m.audioUrl).play().catch(() => {}); };
      meta.appendChild(play);
    }
    bubble.appendChild(meta);
  }

  if (m.role === 'ai' && m.text) {
    appendClickableText(bubble, m.text);
  } else if (m.text) {
    const t = document.createElement('div');
    t.textContent = m.text;
    t.style.direction = 'ltr';
    t.style.textAlign = 'left';
    bubble.appendChild(t);
  }
  if (m.kind === 'photo' && m.caption) {
    const c = document.createElement('div');
    c.className = 'caption';
    c.textContent = m.caption;
    c.style.direction = 'ltr';
    c.style.textAlign = 'left';
    bubble.appendChild(c);
  }
  wrap.appendChild(bubble);

  if (m.role === 'ai') {
    const tools = document.createElement('div');
    tools.className = 'msg-tools';

    if (m.translation) {
      const btn = document.createElement('button');
      btn.className = 'tool-btn' + (m.open ? ' active' : '');
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 6c3.8 0 7.1 2.4 8.5 6-1.4 3.6-4.7 6-8.5 6S4.9 15.6 3.5 12C4.9 8.4 8.2 6 12 6Zm0 2a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0 2a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z"/></svg><span>' + (m.open ? 'اقفل الترجمة' : 'الترجمة') + '</span>';
      btn.onclick = () => {
        m.open = !m.open;
        persistChat();
        renderAll(false);
      };
      tools.appendChild(btn);
    }

    const speakBtn = document.createElement('button');
    speakBtn.className = 'tool-btn';
    speakBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M3 10v4h4l5 4V6L7 10H3Zm13.5 2a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4Z"/></svg><span>نطق</span>';
    speakBtn.onclick = () => speak(m.text);
    tools.appendChild(speakBtn);
    wrap.appendChild(tools);

    if (m.open && m.translation) {
      const tr = document.createElement('div');
      tr.className = 'translation';
      tr.textContent = m.translation;
      wrap.appendChild(tr);
    }
    if (m.corrections && m.corrections.length) {
      const c = document.createElement('div');
      c.className = 'correction';
      const one = m.corrections[0];
      c.innerHTML =
        '<div class="fix"><s>' + escapeHtml(one.original) + '</s> → ' + escapeHtml(one.corrected) + '</div>' +
        (one.note ? '<div class="note">' + escapeHtml(one.note) + '</div>' : '');
      wrap.appendChild(c);
    }
  }

  const time = document.createElement('div');
  time.className = 'time';
  time.textContent = timeLabel(m.ts);
  wrap.appendChild(time);
  return wrap;
}

function appendClickableText(container, text) {
  const line = document.createElement('div');
  line.style.direction = 'ltr';
  line.style.textAlign = 'left';
  const parts = String(text).split(/([A-Za-z][A-Za-z'’-]*)/);
  for (const p of parts) {
    if (!p) continue;
    if (/^[A-Za-z][A-Za-z'’-]*$/.test(p)) {
      const span = document.createElement('span');
      span.className = 'w';
      span.textContent = p;
      span.dataset.word = p;
      span.dataset.sentence = text;
      span.addEventListener('click', () => openWord(p, text, span));
      line.appendChild(span);
    } else {
      line.appendChild(document.createTextNode(p));
    }
  }
  container.appendChild(line);
}

function renderAll(keepScroll) {
  const atBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 120;
  chatEl.querySelectorAll('.msg, .typing-wrap, .err-wrap').forEach((n) => n.remove());
  for (const m of messages) chatEl.appendChild(messageEl(m));
  $('emptyState').style.display = messages.length ? 'none' : '';
  if (!keepScroll || atBottom) scrollToBottom(false);
}

function showTyping() {
  const wrap = document.createElement('div');
  wrap.className = 'msg ai typing-wrap';
  wrap.innerHTML = '<div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div>';
  chatEl.appendChild(wrap);
  scrollToBottom();
  return wrap;
}

/* ============================ send flow ============================ */
function newId() {
  return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

async function sendUserMessage(msg) {
  if (busy) return;
  if (!settings.key) { showSetup(); return; }
  busy = true;
  setComposerBusy(true);
  messages.push(msg);
  persistChat();
  renderAll();

  const typing = showTyping();
  $('friendStatus').textContent = 'بيكتب...';

  try {
    const parts = [];
    if (msg.kind === 'photo' && msg.photo) {
      const b64 = msg.photo.split(',')[1];
      parts.push({ text: msg.caption ? msg.caption : 'Look at this photo and say something friendly.' });
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: b64 } });
    } else if (msg.kind === 'voice' && msg.audio) {
      parts.push({ text: '(voice note from Mohamad)' });
      parts.push({ inlineData: { mimeType: 'audio/wav', data: msg.audio } });
    } else {
      parts.push({ text: msg.text });
    }

    const reply = await askFriend(parts);
    typing.remove();

    if (msg.kind === 'voice' && reply.transcript) {
      msg.transcript = reply.transcript;
      persistChat();
    }

    const ai = {
      id: newId(),
      role: 'ai',
      text: reply.reply || '…',
      translation: reply.translation || '',
      corrections: Array.isArray(reply.corrections) ? reply.corrections.slice(0, 1) : [],
      open: !!settings.autoTranslate,
      ts: Date.now(),
    };
    messages.push(ai);
    persistChat();
    renderAll();
    if (settings.tts && ai.text) speak(ai.text);
  } catch (e) {
    typing.remove();
    showApiError(e, msg);
  } finally {
    busy = false;
    setComposerBusy(false);
    $('friendStatus').textContent = 'صاحبك في الإنجليزي';
    scrollToBottom();
  }
}

function showApiError(e, msg) {
  let text = 'حصلت مشكلة، جرّب تاني.';
  if (e && e.noKey) { showSetup(); return; }
  if (e && (e.status === 400 || e.status === 403)) text = 'المفتاح مش مقبول. راجع المفتاح من الإعدادات.';
  else if (e && e.status === 429) text = 'خلصت رسايل النهاردة المجانية. هرجع أرد عليك بعد ما تتصفر بليل.';
  else if (e && (e.status === 500 || e.status === 503)) text = 'السيرفر مشغول دلوقتي، جرّب كمان شوية.';
  else if (e && e.name === 'AbortError') text = 'الرد اتأخر أوي، جرّب تاني.';

  const wrap = document.createElement('div');
  wrap.className = 'msg ai err-wrap';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.style.borderColor = '#fecaca';
  bubble.textContent = text;
  const retry = document.createElement('button');
  retry.className = 'tool-btn';
  retry.style.marginTop = '8px';
  retry.textContent = 'جرّب تاني';
  retry.onclick = () => {
    wrap.remove();
    messages = messages.filter((m) => m.id !== msg.id);
    persistChat();
    sendUserMessage(msg);
  };
  bubble.appendChild(document.createElement('br'));
  bubble.appendChild(retry);
  wrap.appendChild(bubble);
  chatEl.appendChild(wrap);
  scrollToBottom();
}

function setComposerBusy(on) {
  $('btnSend').disabled = on || !$('input').value.trim();
  $('btnMic').disabled = on;
  $('btnPhoto').disabled = on;
}

/* ============================ composer ============================ */
const input = $('input');
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  $('btnSend').disabled = busy || !input.value.trim();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(min-width: 720px)').matches) {
    e.preventDefault();
    sendFromInput();
  }
});
$('btnSend').onclick = sendFromInput;

function sendFromInput() {
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = '';
  input.style.height = 'auto';
  $('btnSend').disabled = true;
  sendUserMessage({ id: newId(), role: 'user', kind: 'text', text, ts: Date.now() });
}

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    input.value = chip.dataset.starter || '';
    input.dispatchEvent(new Event('input'));
    sendFromInput();
  });
});

/* ============================ voice ============================ */
$('btnMic').onclick = async () => {
  if (recState) return;
  closeWord();
  if (!settings.key) { showSetup(); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast('محتاج تسمح للتطبيق يستخدم المايك.', true);
    return;
  }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  let rec;
  try {
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  } catch (e) {
    toast('التسجيل مش شغال على المتصفح ده.', true);
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.start();
  const started = Date.now();
  $('recOverlay').hidden = false;
  $('btnMic').classList.add('rec');
  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    $('recTime').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    if (s >= 60) stopRec(true);
  }, 250);
  recState = { rec, stream, chunks, started, tick, cancelled: false };

  rec.onstop = async () => {
    clearInterval(recState.tick);
    stream.getTracks().forEach((t) => t.stop());
    $('recOverlay').hidden = true;
    $('btnMic').classList.remove('rec');
    const state = recState;
    recState = null;
    if (state.cancelled) return;
    const seconds = Math.round((Date.now() - state.started) / 1000);
    if (seconds < 1) { toast('التسجيل قصير أوي.'); return; }
    const blob = new Blob(state.chunks, { type: mime || 'audio/webm' });
    try {
      const wav = await blobToWav(blob);
      const audioUrl = URL.createObjectURL(blob);
      sendUserMessage({
        id: newId(), role: 'user', kind: 'voice', text: '',
        audio: wav.base64, duration: wav.duration, audioUrl, ts: Date.now(),
      });
    } catch (e) {
      toast('مش عارف أقرا التسجيل ده، جرّب تاني.', true);
    }
  };
};

function stopRec(auto) {
  if (!recState) return;
  if (recState.rec.state !== 'inactive') recState.rec.stop();
}
$('btnRecStop').onclick = () => stopRec(false);
$('btnRecCancel').onclick = () => {
  if (recState) recState.cancelled = true;
  stopRec(false);
};

async function blobToWav(blob) {
  const buf = await blob.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  const decoded = await ctx.decodeAudioData(buf.slice(0));
  const rate = 16000;
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  const rendered = await offline.startRendering();
  ctx.close();
  const data = rendered.getChannelData(0);
  const buffer = new ArrayBuffer(44 + data.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + data.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, data.length * 2, true);
  let off = 44;
  for (let i = 0; i < data.length; i++, off += 2) {
    let s = Math.max(-1, Math.min(1, data[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return { base64: btoa(binary), duration: Math.round(decoded.duration) + ' ث' };
}

/* ============================ photo ============================ */
const photoInput = document.createElement('input');
photoInput.type = 'file';
photoInput.accept = 'image/*';
photoInput.style.display = 'none';
document.body.appendChild(photoInput);

$('btnPhoto').onclick = () => {
  if (!settings.key) { showSetup(); return; }
  photoInput.value = '';
  photoInput.click();
};

photoInput.onchange = async () => {
  const file = photoInput.files && photoInput.files[0];
  if (!file) return;
  closeWord();
  try {
    const dataUrl = await shrinkImage(file, 1100);
    pendingPhoto = dataUrl;
    $('photoPreview').src = dataUrl;
    $('photoCaption').value = '';
    $('photoOverlay').hidden = false;
  } catch (e) {
    toast('مش عارف أفتح الصورة دي.', true);
  }
};

$('btnPhotoCancel').onclick = () => { $('photoOverlay').hidden = true; pendingPhoto = null; };
$('btnPhotoSend').onclick = () => {
  if (!pendingPhoto) return;
  const caption = $('photoCaption').value.trim();
  $('photoOverlay').hidden = true;
  const photo = pendingPhoto;
  pendingPhoto = null;
  sendUserMessage({ id: newId(), role: 'user', kind: 'photo', text: '', caption, photo, ts: Date.now() });
};

function shrinkImage(file, max) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
    img.src = url;
  });
}

/* ============================ word sheet ============================ */
let wordReqId = 0;
async function openWord(word, sentence, span) {
  const sheet = $('wordSheet');
  currentWord = { word, sentence, info: null };
  $('btnWordSave').classList.remove('on');
  $('btnWordSave').setAttribute('aria-label', 'احفظ الكلمة');
  $('wordTitle').textContent = word;
  $('wordIpa').textContent = '';
  $('wordBody').innerHTML = '<div class="word-loading">بيدور على المعنى...</div>';
  $('wordBackdrop').hidden = false;
  sheet.hidden = false;
  const reqId = ++wordReqId;
  try {
    const info = await lookupWord(word, sentence);
    if (reqId !== wordReqId) return;
    if (currentWord) currentWord.info = info;
    renderWord(info);
  } catch (e) {
    if (reqId !== wordReqId) return;
    const msg = e && e.status === 429
      ? 'خلصت الطلبات المجانية النهاردة، جرّب تاني بعد التصفير.'
      : 'مش قادر أجيب المعنى دلوقتي.';
    $('wordBody').innerHTML = '<div class="word-error">' + msg + '</div>';
  }
}
function renderWord(info) {
  $('wordIpa').textContent = info.ipa || '';
  const body = $('wordBody');
  body.innerHTML = '';
  const meaning = document.createElement('div');
  meaning.className = 'word-meaning';
  meaning.textContent = info.meaning_ar || '';
  body.appendChild(meaning);
  if (info.pos) {
    const pos = document.createElement('div');
    pos.className = 'word-pos';
    pos.textContent = info.pos;
    body.appendChild(pos);
  }
  if (info.example_en) {
    const ex = document.createElement('div');
    ex.className = 'word-ex';
    ex.innerHTML = '<div class="en">' + escapeHtml(info.example_en) + '</div>' +
      (info.example_ar ? '<div class="ar">' + escapeHtml(info.example_ar) + '</div>' : '');
    body.appendChild(ex);
  }
  $('btnWordSpeak').onclick = () => speak($('wordTitle').textContent);
  updateWordSaveBtn();
}

function isSaved(word) {
  return !!savedWords[String(word || '').toLowerCase()];
}
function updateWordSaveBtn() {
  const btn = $('btnWordSave');
  const saved = currentWord && isSaved(currentWord.word);
  btn.classList.toggle('on', !!saved);
  btn.setAttribute('aria-label', saved ? 'الكلمة محفوظة' : 'احفظ الكلمة');
}

$('btnWordSave').onclick = () => {
  if (!currentWord || !currentWord.info) return;
  const key = currentWord.word.toLowerCase();
  if (savedWords[key]) {
    delete savedWords[key];
    saveJSON(LS.saved, savedWords);
    updateWordSaveBtn();
    toast('اتشالت من كلماتي');
    return;
  }
  savedWords[key] = Object.assign({ word: currentWord.word, ts: Date.now() }, currentWord.info);
  saveJSON(LS.saved, savedWords);
  updateWordSaveBtn();
  toast('اتحفظت في كلماتي ✓');
};
function closeWord() {
  wordReqId++;
  $('wordSheet').hidden = true;
  $('wordBackdrop').hidden = true;
}
$('btnWordClose').onclick = closeWord;
$('wordBackdrop').onclick = closeWord;


/* ---------- saved words screen ---------- */
function savedCount() { return Object.keys(savedWords).length; }

function openSaved() {
  closeWord();
  renderSavedList();
  $('savedBackdrop').hidden = false;
  $('savedSheet').hidden = false;
}
function closeSaved() {
  $('savedBackdrop').hidden = true;
  $('savedSheet').hidden = true;
}

function renderSavedList() {
  const list = $('savedList');
  const items = Object.keys(savedWords).map((k) => savedWords[k]).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  $('savedTitle').textContent = 'كلماتي (' + items.length + ')';
  list.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'saved-empty';
    empty.textContent = 'لسه مفيش كلمات محفوظة. دوس على أي كلمة في رد صاحبك، وبعدين على علامة الحفظ فوق.';
    list.appendChild(empty);
    return;
  }
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'saved-item';

    const main = document.createElement('div');
    main.className = 'saved-main';
    const w = document.createElement('div');
    w.className = 'saved-word';
    w.textContent = it.word;
    main.appendChild(w);
    const m = document.createElement('div');
    m.className = 'saved-meaning';
    m.textContent = it.meaning_ar || '';
    main.appendChild(m);
    if (it.example_en) {
      const ex = document.createElement('div');
      ex.className = 'saved-ex';
      ex.textContent = it.example_en;
      main.appendChild(ex);
    }
    const d = document.createElement('div');
    d.className = 'saved-date';
    try {
      d.textContent = new Date(it.ts).toLocaleDateString('ar-EG', { day: 'numeric', month: 'long' });
    } catch (e) { d.textContent = ''; }
    main.appendChild(d);
    main.onclick = () => {
      closeSaved();
      openWord(it.word, it.example_en || '');
    };
    row.appendChild(main);

    const del = document.createElement('button');
    del.className = 'saved-del';
    del.setAttribute('aria-label', 'امسح ' + it.word);
    del.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-3 6h12l-1 12H7L6 9Zm4 2v8h2v-8h-2Zm4 0v8h2v-8h-2Z"/></svg>';
    del.onclick = (ev) => {
      ev.stopPropagation();
      delete savedWords[it.word.toLowerCase()];
      saveJSON(LS.saved, savedWords);
      renderSavedList();
      toast('اتشالت');
    };
    row.appendChild(del);
    list.appendChild(row);
  }
}

$('btnSaved').onclick = openSaved;
$('btnCloseSaved').onclick = closeSaved;
$('savedBackdrop').onclick = closeSaved;

/* ============================ settings ============================ */
function openSettings() {
  $('keyInput').value = settings.key;
  $('nameInput').value = settings.name || 'Sam';
  $('switchCorrect').setAttribute('aria-checked', String(!!settings.correct));
  $('switchTts').setAttribute('aria-checked', String(!!settings.tts));
  $('switchAutoTranslate').setAttribute('aria-checked', String(!!settings.autoTranslate));
  updateUsageLine();
  $('settingsBackdrop').hidden = false;
  $('settingsSheet').hidden = false;
}
function closeSettings() {
  $('settingsBackdrop').hidden = true;
  $('settingsSheet').hidden = true;
}
$('btnSettings').onclick = openSettings;
$('btnSaveName').onclick = () => {
  const v = $('nameInput').value.trim();
  if (!v) { toast('اكتب اسم الأول.'); return; }
  settings.name = v.slice(0, 20);
  saveJSON(LS.settings, settings);
  applyName();
  toast('تمام، اسمه ' + settings.name);
};
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('btnSaveName').click(); } });
$('btnCloseSettings').onclick = closeSettings;
$('settingsBackdrop').onclick = closeSettings;

$('btnSaveKey').onclick = async () => {
  const v = $('keyInput').value.trim();
  if (!v) { toast('الصق المفتاح الأول.'); return; }
  settings.key = v;
  saveJSON(LS.settings, settings);
  $('keyHelp').className = 'help';
  $('keyHelp').textContent = 'المفتاح بيتحفظ على الموبايل بس، مش بيتبعت لحد.';
  toast('اتحفظ ✓');
  await testKey();
};

$('btnTestKey').onclick = testKey;

async function testKey() {
  if (!settings.key) { toast('مفيش مفتاح محفوظ.', true); return; }
  const help = $('keyHelp');
  help.className = 'help';
  help.textContent = 'بختبر المفتاح...';
  try {
    await callModel({
      buildBody: () => ({
        contents: [{ role: 'user', parts: [{ text: 'Say ok' }] }],
        generationConfig: { maxOutputTokens: 20, temperature: 0 },
      }),
    });
    help.className = 'help ok';
    help.textContent = 'المفتاح شغال ✓';
    $('friendStatus').textContent = 'صاحبك في الإنجليزي';
  } catch (e) {
    help.className = 'help bad';
    help.textContent = (e && (e.status === 400 || e.status === 403))
      ? 'المفتاح مش صح. اتأكد إنك نسخته كله.'
      : 'مش قادر أوصل للسيرفر. جرّب تاني.';
  }
}

function bindSwitch(id, key) {
  $(id).onclick = () => {
    settings[key] = !settings[key];
    $(id).setAttribute('aria-checked', String(settings[key]));
    saveJSON(LS.settings, settings);
  };
}
bindSwitch('switchCorrect', 'correct');
bindSwitch('switchTts', 'tts');
bindSwitch('switchAutoTranslate', 'autoTranslate');

$('btnClearChat').onclick = () => {
  if (!confirm('تمسح كل المحادثة؟')) return;
  messages = [];
  persistChat();
  renderAll(false);
  closeSettings();
  toast('اتمسحت');
};

/* ============================ setup ============================ */
function showSetup() {
  $('setup').hidden = false;
  setTimeout(() => $('setupKey').focus(), 300);
}
$('btnSetupSave').onclick = async () => {
  const v = $('setupKey').value.trim();
  if (!v) { toast('الصق المفتاح الأول.'); return; }
  if (v.length < 20) { toast('المفتاح ده شكله ناقص.', true); return; }
  settings.key = v;
  saveJSON(LS.settings, settings);
  $('setupNote').textContent = 'بختبر المفتاح...';
  try {
    await callModel({
      buildBody: () => ({
        contents: [{ role: 'user', parts: [{ text: 'Say ok' }] }],
        generationConfig: { maxOutputTokens: 20, temperature: 0 },
      }),
    });
    $('setup').hidden = true;
    toast('تمام، صاحبك جاهز ✓');
  } catch (e) {
    $('setupNote').textContent = (e && (e.status === 400 || e.status === 403))
      ? 'المفتاح مش صح. اتأكد إنك نسخته كله وجرب تاني.'
      : 'مش قادر أوصل للسيرفر. اتأكد من النت وجرب تاني.';
    settings.key = '';
    saveJSON(LS.settings, settings);
  }
};

/* ============================ init ============================ */
function init() {
  applyName();
  updateUsageLine();
  renderAll(false);
  if (!settings.key) showSetup();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  window.addEventListener('online', () => $('friendStatus').textContent = 'صاحبك في الإنجليزي');
  window.addEventListener('offline', () => $('friendStatus').textContent = 'مفيش نت');
}
init();
