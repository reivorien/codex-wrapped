// Codex Wrapped: reads a ChatGPT data export (Settings > Data controls > Export data).
// Accepts the downloaded .zip, the unzipped folder, or conversations.json itself
// (newer exports split it into conversations-000.json, -001.json, ...).
// Produces the same shape as claude-wrapped's chat-export.mjs. Read-only.
import fs from 'node:fs';
import path from 'node:path';
import { readZip } from './chat-export.mjs';
import { GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply } from './common.mjs';

const CONV_RE = /(^|\/)conversations(-\d+)?\.json$/;

function loadConversations(input) {
  const p = path.resolve(input);
  if (!fs.existsSync(p)) throw new Error(`can't find ${p}`);
  const parse = (b, what) => { try { return JSON.parse(b.toString('utf8')); } catch (e) { throw new Error(`${what} isn't valid JSON (${e.message})`); } };
  const flat = x => (Array.isArray(x) ? x : Array.isArray(x?.conversations) ? x.conversations : [x]);
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const found = [];
    const walk = (d, depth) => {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const f = path.join(d, e.name);
        if (e.isFile() && CONV_RE.test(e.name)) found.push(f);
        else if (e.isDirectory() && depth > 0) walk(f, depth - 1);
      }
    };
    walk(p, 3);
    if (!found.length) throw new Error(`no conversations.json inside ${p}`);
    return found.sort().flatMap(f => flat(parse(fs.readFileSync(f), path.basename(f))));
  }
  const head = Buffer.alloc(2); { const fd = fs.openSync(p, 'r'); fs.readSync(fd, head, 0, 2, 0); fs.closeSync(fd); }
  if (/\.zip$/i.test(p) || head.toString('latin1') === 'PK') {
    const z = readZip(p);
    const names = z.names.filter(n => CONV_RE.test(n)).sort();
    if (!names.length) throw new Error('this zip has no conversations.json. Is it the ChatGPT data export?');
    return names.flatMap(n => flat(parse(z.read(n), n)));
  }
  return flat(parse(fs.readFileSync(p), path.basename(p)));
}

// The visible branch of a conversation: walk back from current_node. Falls back to every node.
function branch(conv) {
  const map = conv.mapping || {};
  const out = [];
  let id = conv.current_node, guard = 0;
  while (id && map[id] && guard++ < 100000) { if (map[id].message) out.push(map[id].message); id = map[id].parent; }
  if (out.length) return out.reverse();
  return Object.values(map).map(n => n?.message).filter(Boolean);
}

function textOf(m) {
  const c = m.content || {};
  if (Array.isArray(c.parts)) return c.parts.filter(x => typeof x === 'string').join('\n');
  if (typeof c.text === 'string') return c.text;
  if (typeof m.text === 'string') return m.text;
  return '';
}

const CHAT_PROJECT = 'ChatGPT chats';

export function scanChatGPTExport(input, year) {
  const list = loadConversations(input);
  const A = newAgg();
  const YEAR_START = new Date(year, 0, 1).getTime();
  const minuteMap = new Uint8Array(367 * 1440);
  const mark = (from, to) => { const a = Math.max(0, Math.floor((from - YEAR_START) / 60000)), b = Math.min(minuteMap.length - 1, Math.floor((to - YEAR_START) / 60000)); for (let i = a; i <= b; i++) minuteMap[i] = 1; };
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
  const seen = { conversations: 0, messages: 0, inYear: 0, years: {}, convKeys: null, msgKeys: null };
  const chat = { conversations: 0, messages: 0, artifacts: 0, attachments: 0, webSearches: 0, projects: 0, canvases: 0, longest: null, firstDay: null, lastDay: null };
  const projects = new Set();

  for (const conv of list) {
    if (!conv || typeof conv !== 'object') continue;
    seen.conversations++; seen.convKeys ||= Object.keys(conv).slice(0, 12);
    const raw = branch(conv);
    seen.messages += raw.length; if (raw[0]) seen.msgKeys ||= Object.keys(raw[0]).slice(0, 12);
    const convTs = (conv.create_time || 0) * 1000;
    const all = raw.map(m => ({ m, ts: m.create_time ? m.create_time * 1000 : convTs })).filter(x => x.ts);
    for (const x of all) inc(seen.years, new Date(x.ts).getFullYear());
    const msgs = all.filter(x => new Date(x.ts).getFullYear() === year).sort((a, b) => a.ts - b.ts);
    seen.inYear += msgs.length;
    if (!msgs.length) continue;
    const S = { start: msgs[0].ts, end: msgs.at(-1).ts, activeMs: 0, prompts: 0, msgs: 0, text: '', textPrompts: 0, days: new Set() };
    let last = 0;
    for (const { m, ts } of msgs) {
      const role = m.author?.role;
      const name = String(m.author?.name || '');
      const hidden = m.metadata?.is_visually_hidden_from_conversation;
      if (role === 'system' || hidden) continue;
      const d = new Date(ts), dk = dayKey(d);
      if (last && ts > last) { const add = Math.min(ts - last, GAP_CAP_MS); S.activeMs += add; day(dk).minutes += add / 60000; mark(ts - add, ts); }
      else mark(ts, ts);
      if (ts > last) last = ts;
      S.days.add(dk);
      if (role === 'tool') {
        if (/dalle|image_gen|text2im|t2uay3k/i.test(name)) { chat.artifacts++; inc(A.tools, 'ImageGen'); }
        else if (/^(web|browser|web\.run|web\.search)/i.test(name)) { chat.webSearches++; A.webSearches++; inc(A.tools, 'WebSearch'); }
        else if (/^canmore/i.test(name)) { chat.canvases++; inc(A.tools, 'Canvas'); }
        else if (/^python/i.test(name)) inc(A.tools, 'Python');
        continue;
      }
      const text = textOf(m).trim();
      chat.attachments += m.metadata?.attachments?.length || 0;
      if (role === 'assistant') {
        if (m.content?.content_type === 'code' || m.recipient && m.recipient !== 'all') continue; // tool invocations, not replies
        chat.messages++; S.msgs++; A.assistantTurns++; day(dk).msgs++;
        if (text) scoreReply(A, text);
        const model = m.metadata?.model_slug || conv.default_model_slug;
        if (typeof model === 'string' && model) (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }).msgs++;
      } else if (role === 'user') {
        chat.messages++;
        if (!text) continue;
        A.prompts++; S.prompts++; day(dk).prompts++;
        A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
        inc(A.entrypoints, 'chatgpt');
        const words = scorePrompt(A, text);
        if (S.textPrompts < 3) { S.text += ' ' + text.slice(0, 1500); S.textPrompts++; }
        if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: text.replace(/\s+/g, ' ').slice(0, 160), project: 'ChatGPT' };
        if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
      }
    }
    if (!S.prompts) continue;
    chat.conversations++;
    if (typeof conv.gizmo_id === 'string' && conv.gizmo_id.startsWith('g-p-')) projects.add(conv.gizmo_id);
    for (const k of S.days) day(k).sessions++;
    if (!chat.longest || msgs.length > chat.longest.messages)
      chat.longest = { name: String(conv.title || '').trim().slice(0, 80) || 'Untitled chat', messages: msgs.length, date: dayKey(new Date(S.start)) };
    A.sessions.push({
      project: CHAT_PROJECT, cwd: null, start: S.start, end: S.end, activeMin: Math.round(S.activeMs / 60000),
      prompts: S.prompts, msgs: S.msgs, tokens: 0, entry: 'chatgpt', cat: categorize(S.text), weekday: new Date(S.start).getDay(),
    });
  }
  const dayKeys = Object.keys(A.days).sort();
  chat.firstDay = dayKeys[0] || null; chat.lastDay = dayKeys.at(-1) || null;
  chat.projects = projects.size;
  return { agg: A, minuteMap, chat, seen };
}
