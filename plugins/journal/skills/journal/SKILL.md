---
name: journal
description: Automatic dev journal in docs/journals (prompts, questions/answers, plan, Claude's replies, written by hooks). Use to name the session's journal, write the synthesis, set verbosity, pause, resume a journal on another machine, search past journals, or set up the journal in a project. Use when the user types /journal, when the user explicitly asks Claude to commit in a repo where the journal is installed (never on Claude's own initiative), and when asked what was decided in a past session.
argument-hint: "[title | note | sync | use <slug> | verbosity <final|text|text+tools> [--web] | pause | resume | discard | search <words> | last [N] | status | init]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/skills/journal/scripts/journal.mjs":*) Bash(node "${CLAUDE_PLUGIN_ROOT}/skills/journal/scripts/install.mjs":*) Bash(git diff:*) Bash(git log:*) Bash(git status:*) Read Grep Glob Edit
---

# /journal

The verbatim is written **by hooks**, not by you: prompts, questions/answers, the approved plan and your own replies land in the journal on their own. Your job is only what needs judgment: naming, summarizing, searching.

CLI: `node "${CLAUDE_PLUGIN_ROOT}/skills/journal/scripts/journal.mjs" <command>`. The current session is read from `$CLAUDE_CODE_SESSION_ID`; don't pass `--session`.

**In Antigravity** (no `${CLAUDE_PLUGIN_ROOT}`): the CLI is `scripts/journal.mjs` next to this SKILL.md — run `node "<absolute path of this skill's dir>/scripts/journal.mjs" <command>`, same for `scripts/install.mjs`. The conversation is read from `$ANTIGRAVITY_CONVERSATION_ID`; config and logs live in `.agents/` instead of `.claude/`. Hooks journal prompts, replies and the approved plan artifact; there are no questions/answers to journal.

Arguments received: `$ARGUMENTS` (in Antigravity: whatever follows `/journal` in the user's message)

## Commands

Take the first word of the arguments:

| Argument | What you do |
| --- | --- |
| *(empty)* or `status` | `journal.mjs status`, then say in one line: journal, plan, draft / auto title / named, verbosity. |
| `note` | Write the synthesis (see "Synthesis"). |
| `sync` | `journal.mjs sync`. Appends the exchanges missing from the journal, read from the transcript. Only for a session without hooks (see "Several repositories"). |
| `use <slug>` | `journal.mjs use <slug>`. Attaches the session to an existing journal — continuing a feature started in another session or on another machine. |
| `verbosity <level> [--web]` | `journal.mjs verbosity <level> [--web]`. Levels: `final` (last message only), `text` (all your text), `text+tools` (text + one line per tool group). `--web` sets the level used on Claude Code web. Takes effect next turn. |
| `pause` / `resume` | `journal.mjs pause` / `resume`. Nothing is journaled while paused. |
| `discard` | `journal.mjs discard`. Deletes the session's **draft** (or auto-titled) journal and stops journaling this session for good — a session not worth keeping (a quick question, an export, a false start). Refused on a named journal (it may hold other sessions and a plan): offer `pause` instead, or let the user delete it by hand. `resume`, `use` or a title lifts it; journaling restarts in a new draft at the next prompt. Only run it on an explicit request — it deletes a file. |
| `search <words>` | See "Search". |
| `last [N]` | List the N (default 5) most recent journals in the journals dir with their title (`# …`); for N=1, read it in full and summarize it. |
| `init` | Set up the journal in this project (see "Setup"). |
| anything else | It's a title: `journal.mjs rename <title>`. Date and NNN are kept, only the slug changes (the plan file follows). Replaces an auto title, which then becomes final. |

**Usage line** (`usage` in the config, default on): under each prompt and reply, `_⚙ model · effort · début|fin : X % 5h / Y % hebdo (utilisé)_`. Claude Code quotas need the user-level status line `install.mjs --statusline`; offer it when the user asks about quotas or credits. VS Code runs no status line: there, `usageProbe: true` (or env `CLAUDE_JOURNAL_USAGE_PROBE=1`) reads them with a small background Haiku call. Antigravity: model and effort only.

**Auto title**: a few seconds after a draft's first reply, a background `claude -p` (Haiku) call renames it with a short English title from the exchange (`autoTitle` in the config; `status` → `autoTitle: true`). That title is provisional: the first approved plan or `/journal <title>` replaces it, `discard` still deletes it. Failures (no `claude` CLI…) land in the error log and leave the draft as is — one attempt per session.

The journals directory is `dir` in `.claude/journal.config.json` (project-level, optional; default `docs/journals`), plus the optional `project` subfolder. `dir` may also live outside the repo (network share, Google Drive) — then it is set per machine in `.claude/journal.config.local.json` and `project` defaults to the repo name. Wherever this skill says `<dir>`, use the absolute `dir` from `journal.mjs status`.

## Setup (`/journal init`)

Run once per project (idempotent — safe to run again after a config change).

1. Ask: which agents will journal this project — **both** Claude Code and Antigravity (default: the user switches between them; use it when the user doesn't answer or says nothing about agents), Claude Code only, or Antigravity only → `--target both|claude|antigravity` on every install.mjs call below; journals directory (default `docs/journals`; or a shared folder outside the repo — network share `\\server\share\journals` / `/Volumes/share/journals`, Google Drive `G:\My Drive\journals` / `~/Library/CloudStorage/GoogleDrive-…/My Drive/journals`), for a shared folder the project subfolder (default: repo name), default verbosity locally (default `final`) and on Claude Code web (default `text+tools`).
2. `node "${CLAUDE_PLUGIN_ROOT}/skills/journal/scripts/install.mjs" --dry-run [--dir <path>] [--project <name>] [--verbosity <v>] [--verbosity-web <v>]`, show the result. A shared `dir` is written to the git-ignored `.claude/journal.config.local.json`: each teammate/machine runs `init --dir <their path>` once.
3. Same command without `--dry-run`, then `install.mjs --check`. If it warns about the install scope, relay the fix as-is (`claude plugin install journal@ai-dev-skills --scope user`): on Windows a project-scope install is invisible to sessions opened with the other drive-letter case (terminal `C:` vs VS Code `c:`).
4. Remind: `.claude/settings.json` and `.claude/journal-runtime/` must be **committed**. Cloud sessions (Claude Code web) don't install plugins enabled by a repo's settings, so install.mjs adds project hooks gated on `CLAUDE_CODE_REMOTE` that run the committed runtime copy instead (no double journaling locally). After a plugin update (`claude plugin update journal@ai-dev-skills --scope user`; without `--scope user` from inside a project it can add a pinned project-scope install), re-run install.mjs to refresh that copy (`--check` flags drift). Then verify the plugin is enabled with `/plugin`, then start a **new session** — hooks load at session start, so the current one won't journal until the next one.
5. Windows only: install.mjs prints a `Add-MpPreference -ExclusionPath '<project>'` tip. Offer it: excluding the project (node_modules included) from Microsoft Defender speeds up installs, builds and tests. Never run it yourself — it needs PowerShell **as admin** and lowers protection; the user runs it (check with `Get-MpPreference | Select -Expand ExclusionPath`, admin too).

With `--target both`, both sides are set up in one run (shared git hook, one .gitignore/.gitattributes block per agent, options written to both configs). In Antigravity alone, pass `--target antigravity` to every `install.mjs` call: config in `.agents/journal.config.json`, instructions in `AGENTS.md`, git hook script in `.agents/`. Skip the install-scope step; remind instead to check the plugin is enabled (Settings › Plugins) and to start a **new conversation**.

## Synthesis

Write it on `/journal note`, and **always before a commit you make yourself**.

1. `journal.mjs status`: journal and plan paths.
2. `git add` the commit's files if not staged yet, then `journal.mjs table`: markdown table of staged files.
3. Pipe the synthesis to `journal.mjs note`: it adds the `### Synthèse · date` heading and **appends** it at the end of the journal. Never edit the file for that, never replace an earlier synthesis, never keep one in the header:

   ```bash
   node "<journal.mjs>" note <<'EOF'
   Résumé : one paragraph, factual, past tense: what was done and why.
   Décisions : the choices made and why (one line each).
   Suites : what's left to do or verify.

   | Fichier | Changement |
   | --- | --- |
   | `path` | modified — what changed, briefly |
   EOF
   ```

   Fill in the "Changement" column of the table produced by `table` with a few words per file.
4. Cover what happened since the previous synthesis, not the whole session.

## Several repositories in one session (Claude Code cloud)

A cloud session with several repositories starts **above** the clones: no repo hook is loaded, unless the environment's setup script declares them (`install.mjs --cloud-snippet` prints it). The journal then comes from the transcript, by appending only, and each turn goes to the repo it is about.

- Before each commit, from the repo you commit in: `node .claude/journal-runtime/journal.mjs note <<'EOF' … EOF`. It catches up the missing exchanges, appends the synthesis and prints the `Journal:` / `Plan:` trailers. It is safe with hooks too: nothing is written twice.
- Then `git add` the journals directory yourself (without hooks, nothing stages it) and commit.
- **Never** use `backfill --force` to update a journal, nor a script of your own: it rebuilds the whole file.
- The reply of the turn in progress lands in the journal at the next `note`, `sync` or Stop hook.
- `pause` / `resume` / `discard` apply to every repo of the session.

## Commit — never on your own initiative

**You only run `git add` or `git commit` when the user explicitly asks for it in this turn.** This isn't specific to the journal: it's the general rule ("commit or push only when the user asks"). The journal doesn't change that — it prepares, it never pushes a commit on its own.

**Locally**: write/update the journal (`/journal note` if asked) in the working tree, that's it. Don't stage anything for the journal, don't branch for it, stay on the current branch. The commit is made by hand by the user, who'll see the journal like any other modified file.

**On Claude Code web**: the sandbox is ephemeral — anything uncommitted disappears with it. The `precommit` hook auto-stages the journal and plan whenever a `git commit` happens (yours on request, or otherwise triggered), so they travel with it. But you still don't commit without being asked — if a session is ending with uncommitted work, say so clearly instead of committing silently.

**If asked to commit** (local or web), the `precommit` hook refuses until the message has this shape:

```
type(scope): subject, Conventional Commits

Résumé : … (from the synthesis)
Décisions : …

Journal: docs/journals/YYYY-MM-DD--NNN-slug.md
Plan: docs/journals/plan-slug.md
Co-Authored-By: …
```

- `Plan:` only if a plan exists (`status` says so).
- Use a heredoc (`git commit -m "$(cat <<'EOF' … EOF)"`) so the hook can read the message.
- If the commit is refused, read the reason, fix the message, retry. Never bypass the hook.

## Pull request

The PR body holds the session's (or branch's) syntheses, then links to the journal and plan. This is a guideline — no hook checks it.

## Search

1. Glob `<dir>/*<word>*.md`: file names carry the feature's slug.
2. If fewer than 3 results: full-text Grep (`-i`, a few lines of context) in `<dir>/`.
3. Answer with a `Journal | Date | Relevance` table, then quote the useful passages (decisions, question answers).
4. Related commits: `git log --oneline --grep "Journal: <dir>/<file>"`.

## Rules

- At the end of implementation work, if the journal is still a draft (`status` → `draft: true`), propose a title and run `/journal <title>` if the user agrees. If it carries an auto title (`autoTitle: true`) that no longer fits the work done, propose a better one the same way.
- At the start of a session, the `SessionStart` hook lists recent journals: if the request clearly continues one of them, propose `/journal use <slug>`.
- Never edit verbatim content already written, or the `<!-- journal:… -->` markers.
- If the user is about to paste sensitive data, suggest `/journal pause`.
- Never propose `/journal discard` on your own for a session with real work in it; if the user says the session isn't worth journaling, it's the command to run.
- A hook problem shows up in `.claude/journal-errors.log` (Antigravity: `.agents/journal-errors.log`).
- Never stage or commit without being explicitly asked in the turn — the journal is prepared, not committed on its own (see "Commit").
