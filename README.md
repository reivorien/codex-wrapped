# Codex Wrapped

A Spotify Wrapped style recap of your year with **Codex** (app and CLI), plus your **ChatGPT** chats if you add a data export. One command builds a full-screen story with music, a guess-the-number quiz, a personality, and a shareable 1080x1920 card. Everything runs on your computer. Nothing is uploaded.

Built on [claude-wrapped](https://github.com/nateherkai/claude-wrapped) by Nate Herk (MIT). This repo keeps its story player, stats engine and personality scoring, and adds new readers for Codex's local history and the ChatGPT export.

## Try it

Paste this into Codex:

```text
Install the Codex Wrapped skill from https://github.com/reivorien/codex-wrapped into ~/.codex/skills/codex-wrapped (clone it there). Before running anything, read SKILL.md and every file in scripts/ and tell me in a couple of lines what they do and which files on my computer they read. Then check that Node is installed: 22.5 or newer is needed to read the Codex databases, and older versions only read the session logs. Once it's installed, run node ~/.codex/skills/codex-wrapped/scripts/wrapped.mjs to build my Wrapped and open it in my browser. Don't change any of my settings or config files. When it's done, read the JSON file it writes next to the page and give me a short teaser (hours and top model) without spoiling the personality at the end.
```

Or by hand:

```bash
git clone https://github.com/reivorien/codex-wrapped ~/.codex/skills/codex-wrapped
node ~/.codex/skills/codex-wrapped/scripts/wrapped.mjs
```

Add your ChatGPT chats with an export (ChatGPT → Settings → Data controls → Export data):

```bash
node ~/.codex/skills/codex-wrapped/scripts/wrapped.mjs --chat ~/Downloads/<export>.zip
```

Options: `--year 2025`, `--name Alex`, `--out <dir>` (default `~/codex-wrapped/`), `--no-open`. The page also takes `?demo=1` and `?mute=1`.

## What it reads (read-only)

- `~/.codex/thread_history_1.sqlite`: every thread's prompts, replies, commands, file edits, connector calls and web searches
- `~/.codex/state_5.sqlite`: the thread list (model, folder, project, token totals)
- `~/.codex/sessions/**/rollout-*.jsonl`: exact token usage, and full history for CLI-only installs
- `~/.codex/history.jsonl`: CLI prompt history
- your ChatGPT export, only if you pass `--chat`

See [SKILL.md](SKILL.md) for how hours and the dollar value are estimated.

## Privacy

The story page shows your first prompt of the year, project folder names and your longest chat's title. The share card shows none of them, so it's safe to post.

An unofficial fan project. Not affiliated with OpenAI, Anthropic or Spotify.
