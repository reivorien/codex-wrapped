// Codex Wrapped: reads the local Codex history (Codex app + CLI) into the same aggregate
// shape claude-wrapped's scanner produces. Read-only, nothing leaves the computer.
//
// Sources, best first:
//   ~/.codex/thread_history_1.sqlite  every thread's items (prompts, replies, commands, file edits...)
//   ~/.codex/state_5.sqlite           thread metadata (model, cwd, project, tokens_used, source)
//   ~/.codex/sessions/**.jsonl         rollout logs: exact token usage, and the full history for
//                                      threads the databases don't have (CLI-only installs)
//   ~/.codex/history.jsonl             CLI prompt history, for days nothing else covers
import fs from 'node:fs';
import path from 'node:path';
import { GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply } from './common.mjs';

const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', luau: 'Luau', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text', tex: 'LaTeX',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};
const INTERNAL_MCP = new Set(['codexapp', 'noderepl']); // the app's own bookkeeping and JS runtime, not connectors the user picked
const mcpKey = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const MCP_NAMES = { codexapps: 'ChatGPT apps', cuarepl: 'Computer use', computeruse: 'Computer use', robloxstudio: 'Roblox Studio', t3code: 'T3 Code', blender: 'Blender' };
const mcpName = (k, raw) => MCP_NAMES[k] || String(raw);

// ---------- small helpers ----------
const lowerFirst = s => (s ? s[0].toLowerCase() + s.slice(1) : s);
const stripFileUrl = p => String(p || '').replace(/^file:\/\//, '');

// Codex wraps typed prompts in context blocks ("# In app browser:", "# Files mentioned by the user:").
export function cleanPrompt(t) {
  if (typeof t !== 'string') return '';
  let s = t;
  const i = s.lastIndexOf('## My request:');
  if (i !== -1) s = s.slice(i + 14);
  else if (/^\s*(#\s|<)/.test(s)) {
    const paras = s.trim().split(/\n\s*\n/);
    s = paras.at(-1) || '';
    if (/^\s*(#|<|-\s)/.test(s)) return '';
  }
  return s.trim();
}

function unwrapCmd(c) {
  if (Array.isArray(c)) c = c.at(-1);
  if (typeof c === 'string' && c.startsWith('[')) { try { const a = JSON.parse(c); if (Array.isArray(a)) c = a.at(-1); } catch {} }
  c = String(c || '');
  const m = c.match(/^\S*\/(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1\s*$/);
  return m ? m[2] : c;
}
function cmdTool(c) {
  const first = (c.trimStart().split(/\s+/)[0] || '').replace(/^.*\//, '');
  if (/^(rg|grep|ag|ack|git-grep)$/.test(first)) return 'Grep';
  if (/^(cat|sed|head|tail|nl|less|bat|wc|jq)$/.test(first)) return 'Read';
  if (/^(ls|find|tree|fd|pwd)$/.test(first)) return 'LS';
  return 'Bash';
}
function projectName(cwd) {
  cwd = stripFileUrl(cwd);
  if (!cwd) return null;
  if (/[\\/]Codex[\\/]\d{4}-\d{2}-\d{2}[\\/]|[\\/]task-workspaces[\\/]/.test(cwd)) return 'Codex chats'; // Codex app's per-chat scratch folders
  const root = cwd.split(/[\\/]\.(?:claude|codex)[\\/]worktrees[\\/]/)[0];
  const parts = root.split(/[\\/]/).filter(Boolean);
  // Skip folders named by an id (worktrees, temp checkouts) and credit the nearest real folder.
  while (parts.length > 1 && /^[0-9a-f]{8}-[0-9a-f-]{4,}$|^[0-9a-f]{12,}$/i.test(parts.at(-1))) parts.pop();
  return (parts.at(-1) || '').replace(/[-_][0-9a-f]{6,}$/i, '') || null;
}
// apply_patch text -> [{path, kind, diff}]
function parsePatch(patch) {
  const out = [];
  let cur = null;
  for (const line of String(patch || '').split('\n')) {
    const m = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (m) { cur = { path: m[2].trim(), kind: { type: m[1].toLowerCase() }, diff: '' }; out.push(cur); continue; }
    if (cur && !line.startsWith('*** ')) cur.diff += line + '\n';
  }
  return out;
}

// ---------- the scanner ----------
export async function scanCodex({ codexDir, year, log = () => {} }) {
  const A = newAgg();
  A.imagesGenerated = 0; A.compactions = 0;
  const YEAR_START = new Date(year, 0, 1).getTime(), YEAR_END = new Date(year + 1, 0, 1).getTime();
  const minuteMap = new Uint8Array(367 * 1440);
  const markMinutes = (from, to) => {
    const a = Math.max(0, Math.floor((from - YEAR_START) / 60000)), b = Math.min(minuteMap.length - 1, Math.floor((to - YEAR_START) / 60000));
    for (let i = a; i <= b; i++) minuteMap[i] = 1;
  };
  const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
  const fileSet = new Set();
  const meta = { threads: 0, fromDb: false, dbItems: 0, rollouts: 0, rolloutBytes: 0, rolloutOnly: 0, tokenThreads: 0, estimatedTokenThreads: 0, backfilled: 0, historyDays: 0 };

  // ---- thread metadata ----
  const threadInfo = new Map(); // id -> row
  let sqlite = null;
  try { sqlite = await import('node:sqlite'); } catch {}
  const openDb = f => {
    if (!sqlite || !fs.existsSync(f)) return null;
    try { return new sqlite.DatabaseSync('file:' + f.split(path.sep).map(encodeURIComponent).join('/') + '?immutable=1', { readOnly: true }); }
    catch (e) { log(`  couldn't open ${path.basename(f)}: ${e.message}`); return null; }
  };
  const rows = (db, sql, ...p) => { const st = db.prepare(sql); return typeof st.iterate === 'function' ? st.iterate(...p) : st.all(...p); };
  if (!sqlite) log('  Node has no built-in SQLite (needs Node 22.5+); reading rollout logs only.');

  const stateDb = openDb(path.join(codexDir, 'state_5.sqlite'));
  if (stateDb) {
    try {
      for (const r of rows(stateDb, `SELECT t.id, COALESCE(t.created_at_ms, t.created_at*1000) c, COALESCE(t.updated_at_ms, t.updated_at*1000) u, t.cwd, t.model, t.tokens_used tok,
          t.thread_source tsrc, t.source src, t.originator orig, t.cli_version v, t.first_user_message fum, t.rollout_path rp, p.name pname
          FROM threads t LEFT JOIN projects p ON p.id = t.project_id`)) {
        threadInfo.set(r.id, { ...r, sub: r.tsrc === 'subagent' || String(r.src || '').startsWith('{"subagent"') });
      }
    } catch (e) { log(`  couldn't read thread list: ${e.message}`); }
    stateDb.close();
  }

  // ---- per-thread state ----
  const threads = new Map();
  const T = id => {
    let S = threads.get(id);
    if (S) return S;
    const ti = threadInfo.get(id) || {};
    S = { id, sub: !!ti.sub, cwd: stripFileUrl(ti.cwd), project: ti.pname || null, model: ti.model || null, entry: ti.orig || null,
      start: 0, end: 0, last: 0, activeMs: 0, prompts: 0, msgs: 0, text: '', textPrompts: 0, days: new Set(), items: 0, seenSkills: new Set() };
    if (ti.v) A.versions[ti.v] = 1;
    threads.set(id, S);
    return S;
  };
  const touch = (S, ts) => {
    if (!ts || ts < YEAR_START || ts >= YEAR_END) return false;
    if (!S.start || ts < S.start) S.start = ts;
    if (ts > S.end) S.end = ts;
    if (S.last && ts > S.last) {
      const add = Math.min(ts - S.last, GAP_CAP_MS);
      S.activeMs += add;
      if (!S.sub) { day(dayKey(new Date(ts))).minutes += add / 60000; markMinutes(ts - add, ts); }
    } else if (!S.sub) markMinutes(ts, ts);
    if (ts > S.last) S.last = ts;
    if (!S.sub) S.days.add(dayKey(new Date(ts)));
    return true;
  };

  const userPrompt = (S, raw, ts) => {
    if (S.sub) return;
    let prompt = cleanPrompt(raw);
    if (!prompt) return;
    const d = new Date(ts), dk = dayKey(d);
    const sl = prompt.match(/^([/$])([\w:.-]+)/);
    if (sl) { A.slashPrompts++; if (sl[1] === '$') inc(A.skills, sl[2]); else inc(A.slash, sl[2]); }
    A.prompts++; S.prompts++; day(dk).prompts++;
    A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
    inc(A.entrypoints, S.entry || 'codex');
    const words = scorePrompt(A, prompt);
    if (S.textPrompts < 3) { S.text += ' ' + prompt.slice(0, 1500); S.textPrompts++; }
    const snippet = prompt.replace(/\s+/g, ' ').slice(0, 160);
    if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: snippet, project: S.project || projectName(S.cwd) };
    if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
  };
  const agentText = (S, text, ts) => {
    if (S.sub || !text) return;
    const dk = dayKey(new Date(ts));
    A.assistantTurns++; S.msgs++; day(dk).msgs++;
    if (S.model) (A.models[S.model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }).msgs++;
    scoreReply(A, text);
  };
  const command = (S, cmdRaw) => {
    const c = unwrapCmd(cmdRaw);
    inc(A.tools, cmdTool(c));
    if (/\bgit\b[^\n]*\bcommit\b/.test(c)) A.gitCommits++;
    if (/\bgit\b[^\n]*\bpush\b/.test(c)) A.gitPushes++;
    for (const m of c.matchAll(/[\\/]skills[\\/]([^\\/\s'"]+)[\\/]SKILL\.md/g)) {
      if (S.seenSkills.has(m[1])) continue;
      S.seenSkills.add(m[1]); inc(A.skills, m[1]); inc(A.tools, 'Skill');
    }
  };
  const fileChanges = changes => {
    const list = Array.isArray(changes) ? changes
      : Object.entries(changes || {}).map(([p, v]) => ({ path: p, kind: v, diff: v?.content ?? v?.unified_diff ?? v?.diff ?? '' }));
    for (const ch of list) {
      const fp = stripFileUrl(ch.path);
      const kind = ch.kind?.type || ch.type || 'update';
      if (kind === 'delete') continue;
      inc(A.tools, kind === 'add' ? 'Write' : 'Edit');
      const base = path.basename(fp).toLowerCase();
      const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
      if (LANGS[ext]) inc(A.langs, LANGS[ext], 3);
      if (fileSet.size < 200000) fileSet.add(fp);
      const diff = String(ch.diff || '');
      if (kind === 'add') A.linesWritten += diff.split('\n').length;
      else for (const l of diff.split('\n')) if (l.startsWith('+') && !l.startsWith('+++')) A.linesWritten++;
    }
  };
  // One item, in the shape Codex stores it (DB thread_items or rollout item_completed events).
  const handleItem = (S, type, it, ts) => {
    if (!touch(S, ts)) return;
    S.items++;
    switch (type) {
      case 'userMessage': {
        const c = it.content;
        const text = typeof c === 'string' ? c : (Array.isArray(c) ? c : []).filter(b => b && /^text$/i.test(b.type) && typeof b.text === 'string').map(b => b.text).join('\n');
        userPrompt(S, text, ts); break;
      }
      case 'agentMessage': {
        const text = typeof it.text === 'string' ? it.text : (Array.isArray(it.content) ? it.content : []).map(b => b?.text || '').join('\n');
        agentText(S, text, ts); break;
      }
      case 'commandExecution': command(S, it.command); break;
      case 'fileChange': fileChanges(it.changes); break;
      case 'mcpToolCall': { const k = mcpKey(it.server); if (k && !INTERNAL_MCP.has(k)) { inc(A.mcp, mcpName(k, it.server)); inc(A.tools, 'MCP'); } break; }
      case 'webSearch': inc(A.tools, 'WebSearch'); A.webSearches++; break;
      case 'extension': if (/search/i.test(it.kind || '')) { inc(A.tools, 'WebSearch'); A.webSearches++; } break;
      case 'imageView': inc(A.tools, 'ImageView'); break;
      case 'imageGeneration': inc(A.tools, 'ImageGen'); A.imagesGenerated++; break;
      case 'subAgentActivity': if (it.kind === 'started') { A.subagentsSpawned++; inc(A.tools, 'Agent'); inc(A.agentTypes, 'subagent'); } break;
      case 'contextCompaction': A.compactions++; break;
    }
  };

  // ---- 1. thread items database ----
  const histDb = openDb(path.join(codexDir, 'thread_history_1.sqlite'));
  const dbThreads = new Set();
  if (histDb) {
    try {
      const sql = `SELECT thread_id t, created_at_ms ts, item_type ty,
        CASE item_type
          WHEN 'userMessage' THEN json_extract(item_json, '$.content')
          WHEN 'agentMessage' THEN COALESCE(json_extract(item_json, '$.text'), json_extract(item_json, '$.content'))
          WHEN 'commandExecution' THEN json_extract(item_json, '$.command')
          WHEN 'fileChange' THEN json_extract(item_json, '$.changes')
          WHEN 'mcpToolCall' THEN json_extract(item_json, '$.server')
          WHEN 'subAgentActivity' THEN json_extract(item_json, '$.kind')
          ELSE NULL END v
        FROM thread_items WHERE created_at_ms >= ? AND created_at_ms < ? ORDER BY thread_id, created_at_ms, rollout_ordinal`;
      for (const r of rows(histDb, sql, YEAR_START, YEAR_END)) {
        const S = T(r.t); dbThreads.add(r.t); meta.dbItems++;
        let v = r.v;
        const it = {};
        if (r.ty === 'userMessage' || r.ty === 'fileChange' || r.ty === 'agentMessage' && typeof v === 'string' && v.startsWith('[')) { try { v = JSON.parse(v); } catch {} }
        if (r.ty === 'userMessage') it.content = v;
        else if (r.ty === 'agentMessage') { if (typeof v === 'string') it.text = v; else it.content = v; }
        else if (r.ty === 'commandExecution') it.command = v;
        else if (r.ty === 'fileChange') it.changes = v;
        else if (r.ty === 'mcpToolCall') it.server = v;
        else if (r.ty === 'subAgentActivity') it.kind = v;
        handleItem(S, r.ty, it, Number(r.ts));
      }
      // Interrupted turns: the user stopped Codex mid-answer.
      for (const r of rows(histDb, `SELECT COUNT(*) n FROM thread_turns WHERE status = 'interrupted' AND COALESCE(started_at, 0) * 1000 >= ? AND COALESCE(started_at, 0) * 1000 < ?`, YEAR_START, YEAR_END)) A.interrupts += Number(r.n) || 0;
      meta.fromDb = meta.dbItems > 0;
    } catch (e) { log(`  couldn't read thread history: ${e.message}`); }
    histDb.close();
  }

  // ---- 2. rollout logs: exact token usage, plus full history for threads the DB lacks ----
  const rolloutFiles = [];
  const walk = dir => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl') && e.name.startsWith('rollout-')) { try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() >= year) rolloutFiles.push({ p, size: st.size }); } catch {} }
    }
  };
  walk(path.join(codexDir, 'sessions')); walk(path.join(codexDir, 'archived_sessions'));
  meta.rollouts = rolloutFiles.length; meta.rolloutBytes = rolloutFiles.reduce((a, f) => a + f.size, 0);
  const tokenByThread = new Map(); // thread id -> { model -> {input, output, cacheRead, cacheWrite} }
  const ratio = { input: 0, cached: 0, output: 0, cacheWrite: 0 };

  for (const { p } of rolloutFiles) {
    const idFromName = (path.basename(p, '.jsonl').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/) || [])[1];
    let threadId = idFromName;
    const full = !dbThreads.has(threadId); // no DB items for it: read everything
    if (full) meta.rolloutOnly++;
    let S = null, model = null, sawItems = false, sub = false;
    const seenResp = new Set();
    const tok = {};
    const onLine = line => {
      const head = line.subarray(0, 100).toString('latin1');
      const typ = (head.match(/"type":"([a-z_]+)"/) || [])[1];
      if (!typ) return;
      if (!full && typ !== 'token_usage_record' && typ !== 'turn_context' && typ !== 'session_meta') return;
      if (typ === 'response_item' && full && sawItems) return; // new-format logs: items carry everything
      let o; try { o = JSON.parse(line.toString('utf8')); } catch { return; }
      const pl = o.payload || {};
      const ts = Date.parse(o.timestamp);
      if (typ === 'session_meta') {
        threadId = pl.id || threadId;
        sub = !!(pl.source && typeof pl.source === 'object' && pl.source.subagent);
        if (full) { S = T(threadId); S.sub ||= sub; S.cwd ||= stripFileUrl(pl.cwd); S.entry ||= pl.originator; if (pl.cli_version) A.versions[pl.cli_version] = 1; }
        return;
      }
      if (typ === 'turn_context') { model = pl.model || model; if (S && model) S.model = model; return; }
      if (typ === 'token_usage_record') {
        if (!ts || ts < YEAR_START || ts >= YEAR_END) return;
        if (pl.response_id) { if (seenResp.has(pl.response_id)) return; seenResp.add(pl.response_id); }
        const u = pl.usage || {};
        const m = model || threadInfo.get(threadId)?.model || 'unknown';
        const t = (tok[m] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
        const cached = u.cached_input_tokens || 0;
        t.input += Math.max(0, (u.input_tokens || 0) - cached); t.cacheRead += cached;
        t.output += u.output_tokens || 0; t.cacheWrite += u.cache_write_input_tokens || 0;
        day(dayKey(new Date(ts))).tokens += (u.input_tokens || 0) + (u.output_tokens || 0);
        return;
      }
      if (!full) return;
      S ||= T(threadId);
      if (typ === 'event_msg' && pl.type === 'item_completed' && pl.item) { sawItems = true; handleItem(S, lowerFirst(pl.item.type), pl.item, ts); return; }
      if (sawItems) return;
      // Older CLI logs
      if (typ === 'event_msg' && pl.type === 'user_message') handleItem(S, 'userMessage', { content: pl.message }, ts);
      else if (typ === 'event_msg' && pl.type === 'agent_message') handleItem(S, 'agentMessage', { text: pl.message }, ts);
      else if (typ === 'event_msg' && pl.type === 'turn_aborted') { if (touch(S, ts)) A.interrupts++; }
      else if (typ === 'response_item' && (pl.type === 'function_call' || pl.type === 'local_shell_call' || pl.type === 'custom_tool_call')) {
        const name = pl.name || pl.type;
        if (/^(shell|container\.exec|exec_command|local_shell_call)$/.test(name)) {
          let args = {}; try { args = typeof pl.arguments === 'string' ? JSON.parse(pl.arguments) : pl.arguments || pl.action || {}; } catch {}
          handleItem(S, 'commandExecution', { command: args.command || args.cmd }, ts);
        } else if (name === 'apply_patch') {
          let patch = pl.input; try { if (typeof pl.arguments === 'string') patch = JSON.parse(pl.arguments).input; } catch {}
          handleItem(S, 'fileChange', { changes: parsePatch(patch) }, ts);
        } else if (pl.type === 'function_call' && /^mcp__|\./.test(name)) handleItem(S, 'mcpToolCall', { server: name.split(/__|\./)[name.startsWith('mcp__') ? 1 : 0] }, ts);
      } else if (typ === 'response_item' && pl.type === 'web_search_call') handleItem(S, 'webSearch', {}, ts);
    };
    // Stream the file line by line (some logs are hundreds of MB).
    let fd;
    try { fd = fs.openSync(p, 'r'); } catch { continue; }
    const CHUNK = 1 << 22, buf = Buffer.allocUnsafe(CHUNK);
    let carry = null, pos = 0;
    try {
      for (;;) {
        const n = fs.readSync(fd, buf, 0, CHUNK, pos);
        if (n <= 0) break;
        pos += n;
        let data = buf.subarray(0, n);
        if (carry) { data = Buffer.concat([carry, data]); carry = null; }
        let start = 0;
        for (;;) {
          const nl = data.indexOf(10, start);
          if (nl === -1) { carry = Buffer.from(data.subarray(start)); break; }
          if (nl > start) onLine(data.subarray(start, nl));
          start = nl + 1;
        }
      }
      if (carry && carry.length) onLine(carry);
    } catch {} finally { fs.closeSync(fd); }
    if (Object.keys(tok).length) {
      tokenByThread.set(threadId, tok);
      for (const t of Object.values(tok)) { ratio.input += t.input; ratio.cached += t.cacheRead; ratio.output += t.output; ratio.cacheWrite += t.cacheWrite; }
    }
  }

  // ---- 3. tokens: exact where a rollout survives, else thread totals split by the observed mix ----
  const rsum = ratio.input + ratio.cached + ratio.output + ratio.cacheWrite;
  const mix = rsum > 0 ? { input: ratio.input / rsum, cacheRead: ratio.cached / rsum, output: ratio.output / rsum, cacheWrite: ratio.cacheWrite / rsum }
    : { input: 0.12, cacheRead: 0.86, output: 0.02, cacheWrite: 0 };
  const addTok = (model, t) => {
    const mm = (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    mm.input += t.input; mm.output += t.output; mm.cacheRead += t.cacheRead; mm.cacheWrite += t.cacheWrite;
  };
  for (const [id, tok] of tokenByThread) { meta.tokenThreads++; for (const [m, t] of Object.entries(tok)) addTok(m, t); }
  for (const [id, ti] of threadInfo) {
    if (tokenByThread.has(id) || !ti.tok || !ti.model) continue;
    if (!(ti.c >= YEAR_START && ti.c < YEAR_END)) continue;
    meta.estimatedTokenThreads++;
    const n = Number(ti.tok);
    addTok(ti.model, { input: Math.round(n * mix.input), cacheRead: Math.round(n * mix.cacheRead), output: Math.round(n * mix.output), cacheWrite: Math.round(n * mix.cacheWrite) });
    const k = dayKey(new Date(ti.c));
    if (A.days[k]) A.days[k].tokens += n;
  }

  // ---- 4. threads with no items anywhere: count their first prompt from the thread list ----
  for (const [id, ti] of threadInfo) {
    if (ti.sub || threads.has(id) || !(ti.c >= YEAR_START && ti.c < YEAR_END)) continue;
    const S = T(id);
    touch(S, ti.c);
    if (ti.fum) userPrompt(S, ti.fum, ti.c);
    if (S.prompts) meta.backfilled++;
  }

  // ---- session summaries ----
  for (const S of threads.values()) {
    if (S.sub) { if (S.start) A.subagentFiles++; continue; }
    if (!S.start) continue;
    A.files++;
    for (const k of S.days) day(k).sessions++;
    A.sessions.push({
      project: S.project || projectName(S.cwd) || 'unknown', cwd: S.cwd, start: S.start, end: S.end,
      activeMin: Math.round(S.activeMs / 60000), prompts: S.prompts, msgs: S.msgs, tokens: 0,
      entry: S.entry, cat: categorize(S.text), weekday: new Date(S.start).getDay(),
    });
  }
  // Subagent threads the parent never logged as spawned still count.
  const subThreads = [...threads.values()].filter(S => S.sub && S.start).length;
  if (subThreads > A.subagentsSpawned) { const extra = subThreads - A.subagentsSpawned; A.subagentsSpawned += extra; inc(A.tools, 'Agent', extra); inc(A.agentTypes, 'subagent', extra); }

  // ---- 5. CLI prompt history for days nothing else covers ----
  const covered = new Set(Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs));
  try {
    for (const l of fs.readFileSync(path.join(codexDir, 'history.jsonl'), 'utf8').split('\n')) {
      if (!l) continue;
      let o; try { o = JSON.parse(l); } catch { continue; }
      const ts = (o.ts || 0) * (o.ts > 1e12 ? 1 : 1000);
      const d = new Date(ts);
      if (d.getFullYear() !== year) continue;
      const k = dayKey(d);
      if (covered.has(k)) continue;
      const t = String(o.text || '').trim();
      if (!t) continue;
      const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
      dd.prompts++; A.prompts++; A.hours[d.getHours()]++; A.weekdays[d.getDay()]++; scorePrompt(A, t);
      if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: t.replace(/\s+/g, ' ').slice(0, 160), project: null };
    }
    meta.historyDays = Object.keys(A.days).filter(k => A.days[k].history).length;
  } catch {}

  A.filesTouched = fileSet.size;
  meta.threads = A.sessions.length;
  return { agg: A, minuteMap, meta };
}
