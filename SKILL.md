---
name: codex-wrapped
description: Use when someone says "codex wrapped", "/codex-wrapped", "chatgpt wrapped", "my year with Codex", "my year in ChatGPT", or asks for a Spotify Wrapped style recap of how they used Codex or ChatGPT. Reads the local Codex history on this computer (Codex app and CLI: threads, prompts, models, commands, file edits, connectors, skills, hours), plus a ChatGPT data export if they give one, and builds a Wrapped-style story page with music, a quiz, a personality, and a shareable 1080x1920 card. Nothing is uploaded. Built on claude-wrapped.
argument-hint: [path to ChatGPT export zip] [--year 2026] [--name Alex]
---

# Codex Wrapped

A port of [claude-wrapped](https://github.com/nateherkai/claude-wrapped) for OpenAI's tools. It reuses that repo's story player (`assets/template.html`, rebranded), stats engine and personality scoring (`scripts/wrapped.mjs`), scoring rules (`scripts/common.mjs`) and zip reader (`scripts/chat-export.mjs`). Only the readers are new.

## Run it

1. `node --version`. Needs Node 22.5+ to read the Codex databases (built-in `node:sqlite`). On 18–22.4 it still runs, from the rollout logs alone.
2. If they gave a ChatGPT export (`.zip`, unzipped folder, or `conversations.json`), pass it with `--chat`. If they say they downloaded it but give no path, look for the newest ChatGPT export zip in Downloads, name it, and confirm before using it: it holds their private chats. Otherwise run without `--chat`.
3. Build it (takes seconds; prints the page path, then opens it):

   ```bash
   node "<this skill folder>/scripts/wrapped.mjs" [--chat "<export path>"] [--year 2026] [--name Alex]
   ```

   `--no-open` skips the browser, `--out <dir>` changes the folder (default `~/codex-wrapped/`). `CODEX_HOME` is honoured.
4. Read `codex-wrapped-<year>.json` next to the page and give a short teaser (hours, top model, a personality waiting at the end) without spoiling it.

## Sources (all read-only)

- `~/.codex/thread_history_1.sqlite`: every thread's items (prompts, replies, shell commands, file changes, MCP calls, web searches, subagents). The main source; it keeps the whole history.
- `~/.codex/state_5.sqlite`: thread list (model, folder, project, total tokens, app vs CLI vs subagent).
- `~/.codex/sessions/**/rollout-*.jsonl`: exact per-response token usage, and the full history for any thread the databases don't hold (CLI-only installs).
- `~/.codex/history.jsonl`: CLI prompt history, only for days nothing else covers.
- ChatGPT export: `conversations*.json` (visible branch of each chat), images generated, web searches, canvases, projects.

## Estimates

- Hours: wall-clock time with Codex working or being prompted, gaps over 10 minutes cut, parallel threads counted once.
- Value: tokens times OpenAI's GPT-5 API list rates ($1.25 / $10 / $0.125 cached per million). Newer models get the same rates. Where a thread's rollout log is gone, its `tokens_used` total is split using the input/cached/output mix of the logs that remain.
- No top-percent slide: OpenAI publishes no Codex usage benchmark to rank against.
- One-off chats in the Codex app's dated scratch folders are grouped as "Codex chats" and kept off the Top Projects slide.

## Privacy

The page shows the first prompt of the year, project folder names and (with an export) the longest chat's title. The share card shows none of those, so it's safe to post.
