# ai-dev-skills

Agent skills you install once and reuse across projects instead of copy-pasting config folders around — for **[Claude Code](https://code.claude.com)** (a [plugin marketplace](https://code.claude.com/docs/en/plugin-marketplaces.md)) and **[Google Antigravity](https://antigravity.google)** (the same folders are Antigravity plugins).

## Plugins

### [`journal`](plugins/journal)

Automatic dev journal, written by hooks — nothing to type. Every session (Claude Code) or conversation (Antigravity) gets a markdown file in `docs/journals/` with:

- your prompts, verbatim (`>` on every line);
- the questions the agent asked and your answers (Claude Code only — Antigravity has none);
- the plan you approved;
- the agent's replies (how much of them is configurable — see below);
- a `--------------------------------------------` separator between exchanges.

A commit-message guard keeps every commit linked to its journal entry and plan (`Journal:` / `Plan:` trailers + a short synthesis), and never commits on its own initiative — see [plugins/journal/skills/journal/SKILL.md](plugins/journal/skills/journal/SKILL.md) for the full behavior.

Inspired by [juliuszfedyk/dev-journal](https://github.com/juliuszfedyk/dev-journal), reworked so hooks write the verbatim instead of the agent typing it out on request.

### [`presets`](plugins/presets) (Claude Code)

Rule presets you would otherwise copy into every project's `CLAUDE.md` and `.claude/settings.json`. `/ap-preset apply base` adds the common agent rules: never run `pnpm dev`, no local worktree (plus `"worktree": { "bgIsolation": "none" }` in settings), no local commit except on Claude Code web, fast unit tests.

- Each preset is a block between `<!-- preset:<name>:start -->`/`<!-- preset:<name>:end -->`, refreshed in place by a new `apply`.
- A rule already written by hand elsewhere in `CLAUDE.md` is left out, not said twice.
- Settings are merged only where the project has no value yet.
- `/ap-preset status` shows the blocks that are out of date, and `/ap-preset remove <name>` undoes a preset.

Stack presets ship as `nuxt` (Nuxt 4 / Vue), `3d` (three.js WebGPU + TSL, Rapier) and `unity-port` (faithful `.unitypackage` → three.js conversion: GUIDs, import settings, `.mat`, Shader Graphs in TSL, lossless + Draco/KTX2 GLBs, proven fidelity); more are added as `presets/<name>/` folders: see [plugins/presets/skills/ap-preset/SKILL.md](plugins/presets/skills/ap-preset/SKILL.md).

```
/plugin install presets@ai-dev-skills
/ap-preset apply base
```

**Updating presets** takes two steps: update the plugin once, then refresh each project. Projects are not refreshed automatically, because their blocks live in each `CLAUDE.md`.

1. Fetch the latest marketplace and update the plugin, then open a new session:

   ```
   claude plugin marketplace update ai-dev-skills
   claude plugin update presets@ai-dev-skills
   ```

2. In each project, `/ap-preset status` lists the blocks that are `outdated`. Run `/ap-preset apply <name>…` again for them: each block is rewritten in place, and rules you wrote by hand are still left out. Then commit `CLAUDE.md` (and `.claude/settings.json` if it changed).

When you publish a change to a preset, bump `version` in [`plugins/presets/.claude-plugin/plugin.json`](plugins/presets/.claude-plugin/plugin.json) and in [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json). Without a new version, `claude plugin update` keeps the old one.

## Install

### Claude Code

#### 1. Add this marketplace

In Claude Code:

```
/plugin marketplace add appynamic/ai-dev-skills
```

Or commit it to a project's `.claude/settings.json` so every collaborator gets it automatically:

```json
{
	"extraKnownMarketplaces": {
		"ai-dev-skills": {
			"source": { "source": "github", "repo": "appynamic/ai-dev-skills" }
		}
	},
	"enabledPlugins": {
		"journal@ai-dev-skills": true
	}
}
```

#### 2. Install the plugin

```
/plugin install journal@ai-dev-skills
```

Check it's enabled with `/plugin`.

**On Windows, install at user scope** (`claude plugin install journal@ai-dev-skills --scope user`, or pick "user" in `/plugin`). A project-scope install is keyed on the exact project path, and the drive letter's case depends on the launcher — the terminal CLI records `C:\…`, the VS Code extension `c:\…` — so a project install made from one never loads in the other: no hook fires, `/journal` is "no matching command", and nothing reaches `journal-errors.log`. `/journal init` and `install.mjs --check` warn about it.

**Moving from a project-scope install to user scope**: install at user scope, then remove the old project-scope entries. They are keyed per path casing, so run the uninstall from the project once per casing (both may exist if the plugin was installed from the terminal and from VS Code):

```powershell
claude plugin install journal@ai-dev-skills --scope user
cd C:\path\to\project; claude plugin uninstall journal@ai-dev-skills --scope project
cd c:\path\to\project; claude plugin uninstall journal@ai-dev-skills --scope project
```

Leftover project installs keep an old version pinned in that project, even after the user-scope one is updated. `installed_plugins.json` in `~/.claude/plugins/` lists every install with its `scope`, `projectPath` and `version`. If the uninstall removes `"journal@ai-dev-skills": true` from the project's `.claude/settings.json`, you can put it back: it only enables the user-scope plugin for the team. Open a new session afterwards.

**Forcing an update** to the latest published version, always with `--scope user`:

```
claude plugin update journal@ai-dev-skills --scope user
```

Don't run `claude plugin update` without `--scope user` from inside a project. It can add a project-scope install next to the user one, which then stays pinned in that project. `install.mjs --check` (and `/journal init`) flags it, with the uninstall command.

Then open a new session: a running one keeps the hooks of the version it started with.

#### 3. Set up the project

Inside the project you want journaled:

```
/journal init
```

This asks for the journals directory (default `docs/journals`) and the verbosity you want locally vs. on Claude Code web, then writes the small set of files a plugin can't wire up by itself (a plugin's own hooks load automatically — see [How it works](#how-it-works)):

| File | Why |
| --- | --- |
| `.claude/journal.config.json` | project settings: `dir`, `project`, `locale`, `enforceCommit`, `verbosity`, `redact`, `autoTitle` — committed, shared by the team (`journal.config.local.json` next to it: per-machine overrides, git-ignored) |
| `.claude/journal-git-hook.mjs` | self-contained trailer logic for **manual** commits (GitHub Desktop, terminal, CI) — committed, works even where the plugin isn't installed |
| `.githooks/prepare-commit-msg` (or appended to an existing hook, e.g. husky's) | the actual git hook, wired via `core.hooksPath` |
| `.gitattributes`, `.gitignore` | LF for the hook files; ignores `.claude/settings.local.json` and `.claude/journal-errors.log` |
| `package.json` `prepare` script | re-sets `core.hooksPath` after a fresh clone, only if `.githooks/` was created (skipped if an existing hook manager like husky already owns it) |
| `CLAUDE.md` section, `docs/journals/README.md` | conventions, inserted between `<!-- journal:start -->`/`<!-- journal:end -->` markers |

Then **start a new Claude Code session** — hooks load at session start, so the current one won't journal until the next one.

```
/journal init --uninstall     # or: node .../install.mjs --uninstall
```
removes exactly what `init` added. It never touches the journals themselves.

### Antigravity (experimental)

Calibrated and tested on Antigravity 2.0 (2.19.1); the Antigravity IDE and CLI share the same plugin format but are not tested yet. Only `journal` is meant for Antigravity.

#### 1. Install

In the Antigravity app:

```
/plugin install https://github.com/appynamic/ai-dev-skills.git
```

It clones into `~/.gemini/config/plugins/ai-dev-skills` (`git pull` there updates the plugin) and enables the plugins it finds. Check with:

```
/plugin list
```

`journal` must be listed as enabled (skill `journal`). `presets` may be listed too — it is for Claude Code, harmless here; `/plugin disable presets` if you don't want it.

#### 2. Fallback: point Antigravity at a clone

Only if `/plugin list` doesn't show `journal`. Create `plugins.json` — globally in `~/.gemini/config/plugins.json` (every workspace), or in a project's `.agents/plugins.json` (that project only; git-ignore it, the path is per machine) — with the **absolute path** of the clone's `plugins` folder:

```json
{
	"entries": [{ "path": "C:/www/ai-dev-skills/plugins", "include_only": ["journal"] }]
}
```

(macOS/Linux: `/Users/you/ai-dev-skills/plugins`, or `~/…`.) Check that `journal` shows up and is enabled in Antigravity's plugin settings.

Alternative, not tested yet: `agy plugin install <clone>/plugins/journal` (copies the plugin instead of loading it from the clone).

#### 3. Set up the project

In an Antigravity conversation inside the project: `/journal init` — or by hand:

```
node <clone>/plugins/journal/skills/journal/scripts/install.mjs --target antigravity
```

Same files as for Claude Code, under `.agents/` instead of `.claude/`: `.agents/journal.config.json`, `.agents/journal-git-hook.mjs`, the `AGENTS.md` section, plus the shared `.githooks/`, `.gitattributes`, `.gitignore`, `package.json` and `docs/journals/README.md`. `--uninstall` removes them; `--check` verifies the setup.

**Switching between Claude Code and Antigravity on the same project**: `--target both` sets up both in one run (`/journal init` asks which agents). Both write to the same journals directory; the git hook is shared and runs whichever of `.claude/` and `.agents/` scripts exist; `.gitignore`/`.gitattributes` get one block per agent. Options such as `--dir` are written to both configs. `--uninstall` with one target keeps what the other still uses.

Then **start a new conversation**.

## How it works

A plugin's hooks load automatically once the plugin is enabled, so **no file is copied into your project for the agent side of things**:

- **Claude Code** reads `plugins/journal/hooks/hooks.json` and resolves `${CLAUDE_PLUGIN_ROOT}` to wherever it cached the plugin.
- **Antigravity** reads `plugins/journal/plugin.json`, `hooks.json` and `rules/AGENTS.md` (they sit next to the Claude Code files and don't interfere with them), and runs the hooks from the plugin folder. It has no prompt hook and may stop several times per prompt (a plan waiting for review), so prompts and replies are synced from its transcript at each `PreInvocation` / `Stop`; the approved plan is the plan artifact you approved. A project set up only for Claude Code (`.claude/journal.config.json`) is journaled by Antigravity with that same config.

The only things `/journal init` writes into your project are the two genuinely project-level pieces above: settings meant to be shared with your team (`journal.config.json`), and a git hook, which has to work independent of any agent (GitHub Desktop, a teammate without the plugin, CI).

## Configure

`.claude/journal.config.json` — `.agents/journal.config.json` for Antigravity (all optional, shown with defaults):

```json
{
	"dir": "docs/journals",
	"locale": "fr",
	"enforceCommit": true,
	"verbosity": { "default": "final", "web": "text+tools" },
	"redact": [],
	"autoTitle": true,
	"usage": true
}
```

- `dir` — where journals live. Relative = inside the repo, committed with it. Absolute, `~/…` or `../…` = outside the repo, to centralise journals of several repos on a network share or a synced drive (Windows `G:\My Drive\journals`, `\\server\share\journals`; Mac `~/Library/CloudStorage/GoogleDrive-…/My Drive/journals`, `/Volumes/share/journals`). Since that path differs per machine, put it in the git-ignored `.claude/journal.config.local.json` (`/journal init --dir <path>` does this), which overrides the shared file. Outside the repo, journals are not committed: trailers read `Journal: <project>/<file>` and nothing is auto-staged on web.
- `project` — subfolder of `dir` for this repo. Defaults to the repo folder name when `dir` is outside the repo (`""` = no subfolder), none otherwise.
- `locale` — `fr` or `en`, for the labels ("Claude demande"/"Claude asks", "Synthèse"/"Synthesis"…).
- `enforceCommit` — `false` disables the refuse-incomplete-commit guard; the journal still gets staged on web.
- `verbosity` — see below.
- `redact` — extra regexes (as strings) to mask, on top of the built-in JWT/API-key/`password=`/private-key patterns.
- `autoTitle` — after a draft's first reply, a background `claude -p --model haiku` call names it with a short English title from the exchange (one short Haiku call per session; needs the `claude` CLI on `PATH`, Antigravity included). A string replaces that command (prompt on stdin, title on stdout); `false` turns it off. The title stays provisional: an approved plan or `/journal <title>` replaces it.

- `usage` — a line under each prompt and each reply with the model, the effort and the subscription quotas, each agent in its own convention: `_⚙ claude-opus-5-5 · high · début : 2 % 5h / 1 % hebdo (utilisé)_` … `_⚙ claude-opus-5-5 · high · fin : 9 % 5h / 2 % hebdo (utilisé)_` (Claude Code counts what is used, from 0 %); Antigravity shows the driving model and its effort (`_⚙ gemini-3.8-flash · low_`). Every model used in a turn is listed (Fable included). Where no status line runs (VS Code, web), the model is not known at the prompt: the start line gets it when the turn ends. `false` turns it off.
  - **Claude Code quotas** need the journal status line, once per machine: `node install.mjs --statusline` (`--uninstall` to remove). Hooks never receive the quotas; the status line input does. The script saves them to `~/.claude/journal-usage.json` with no model call and no network. A status line you already had keeps rendering. The VS Code extension does not appear to run the status line (web not verified). Where none runs, the line shows the model and effort only, unless a CLI session saved quotas on this machine less than 10 minutes ago, or `usageProbe` is on.
  - **`usageProbe`** (default `false`): `true` reads the quotas where no status line runs, with a background `claude -p --model haiku --effort low` call after each reply, and after a prompt when the last figures are over 10 minutes old. The line is completed a few seconds later. Each call spends a little of the quota it measures (about $0.0002 at list price when measured). Needs the `claude` CLI on `PATH` and a subscription. To turn it on for every project on a machine, set `CLAUDE_JOURNAL_USAGE_PROBE=1` in the `env` of `~/.claude/settings.json` (a project's `usageProbe` wins). A turn's end figures can lag by one API response, because the status line refreshes just after the reply. The next prompt's start figures catch up.
  - **Antigravity quotas** are not read. Hooks don't receive them. Locally, only Antigravity's own language server exposes them, through internal endpoints: a possible later addition. In Antigravity on the web (remote agents in Google's cloud workspace), no such server runs and no public API or variable exposes quotas, so only the model and effort can be recorded there.

Change `dir` or verbosity later with `/journal init` again, or `/journal verbosity <level> [--web]` for verbosity alone.

### Shared journals folder (network share, Google Drive)

To centralise every repo's journals in one folder outside the repos, e.g. a team Google Drive:

`.claude/journal.config.json` — committed, same for everyone:

```json
{
	"project": "acme/web-shop"
}
```

`.claude/journal.config.local.json` — git-ignored, one per machine (only `dir` differs):

```jsonc
// Windows (Google Drive for desktop)
{ "dir": "G:\\Shared drives\\Dev\\journals" }
// Windows (network share)
{ "dir": "\\\\nas\\dev\\journals" }
// Mac (Google Drive)
{ "dir": "~/Library/CloudStorage/GoogleDrive-me@acme.com/Shared drives/Dev/journals" }
// Mac (SMB share, mounted)
{ "dir": "/Volumes/dev/journals" }
```

Or let `init` write both files: `/journal init --dir "G:\Shared drives\Dev\journals" --project acme/web-shop`. Each repo then gets its own subfolder:

```
journals/
├── acme/
│   ├── web-shop/
│   │   ├── README.md
│   │   ├── 2026-09-29--001-share-button.md
│   │   └── plan-share-button.md
│   └── api/
│       └── 2026-09-28--001-rate-limit.md
└── internal-tools/          ← no `project` set: the repo folder name
    └── 2026-09-27--001-backup-script.md
```

Commit trailers point there portably: `Journal: acme/web-shop/2026-09-29--001-share-button.md`. `install.mjs --check` warns when the folder is missing or not writable (share offline, drive not mounted). While it is unreachable, hooks can't write: those turns end up only in `.claude/journal-errors.log`, never blocking the session.

### Verbosity

| Level | What's recorded of Claude's replies | Default |
| --- | --- | --- |
| `final` | last message of the turn only | local (CLI, VS Code) |
| `text` | all of Claude's text in the turn, in order | — |
| `text+tools` | text + a `_⚙ Read ×3, Bash ×2_` line per tool group | Claude Code web |

## Daily use

| Command | Effect |
| --- | --- |
| *(nothing)* | verbatim writes itself |
| `/journal <title>` | names the session's journal (draft, auto-titled or existing) |
| `/journal note` | synthesis + file table, appended to the journal — required before a Claude-made commit |
| `/journal sync` | append the exchanges missing from the journal (session without hooks) |
| `/journal use <slug>` | continue a journal from another session/machine |
| `/journal pause` / `resume` | stop/resume recording (before pasting sensitive data) |
| `/journal discard` | delete this session's draft and stop recording it (a session not worth keeping); `resume` undoes it |
| `/journal search <words>` / `last [N]` | find a past decision |
| `/journal status` | journal, plan, verbosity of the current session |

Naming: `YYYY-MM-DD--NNN-<slug>.md` (`NNN` = the day's sequence, restarts at `001` daily), paired with `plan-<slug>.md` (no date). A session without an approved plan starts as `…--NNN-brouillon-<id>.md`; a few seconds after the first reply it gets a model-suggested English title (`autoTitle`), which the first approved plan or `/journal <title>` replaces.

**Commits**: the journal never stages or commits on its own initiative, locally or on the web — see [plugins/journal/SKILL.md § Commit](plugins/journal/SKILL.md#commit--never-on-your-own-initiative). When a commit does happen (yours, or Claude's on your explicit request), the guard requires a synthesis and `Journal:`/`Plan:` trailers.

## Cross-machine / cross-project

- One plugin install serves every project on that machine — journal config stays per-project (`.claude/journal.config.json`), so different repos can use different directories/verbosity.
- Switching machines: `git pull`, then `/journal use <slug>` in the new session to continue the same journal.
- The committed `.claude/journal-git-hook.mjs` and `.githooks/prepare-commit-msg` work identically whether or not the plugin is installed on that particular machine — a teammate without the plugin still gets correct trailers on manual commits.

## Claude Code cloud with several repositories

Such a session starts above the clones and loads none of the repos' hooks ([docs](https://code.claude.com/docs/en/settings#settings-in-cloud-sessions)). Since 1.5.6 the journal works there from the session's transcript: each turn goes to the journal of the repo it is about, and the file is only ever appended to.

- **Without any setup**: the `CLAUDE.md` section tells Claude to run `node .claude/journal-runtime/journal.mjs note` before each commit. It adds the missing exchanges, then the synthesis. The last reply of a session is only recorded if a commit follows it.
- **With hooks** (automatic, plus the commit guard): paste the output of `node install.mjs --cloud-snippet` into the environment's setup script. It declares the hooks in the VM's `~/.claude/settings.json`. The docs don't say whether cloud sessions read that file: check that a new session's first reply creates a journal.

Each repo needs an up-to-date `.claude/journal-runtime/`: run `/journal init` again after updating the plugin, then commit.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Nothing gets written | plugin not enabled (`/plugin`), or the session was opened before `/journal init` — open a new one. Check `.claude/journal-errors.log` |
| `/journal` → "no matching command" (Windows), no draft ever created | project-scope install made under the other drive-letter case (terminal `C:` vs VS Code `c:`) — `claude plugin install journal@ai-dev-skills --scope user`, then a new session. `install.mjs --check` flags it |
| Git hook ignored on Mac | `git ls-files -s .githooks/prepare-commit-msg` should show `100755`; otherwise `git update-index --chmod=+x .githooks/prepare-commit-msg` |
| Commit refused | read the reason: `/journal note`, then the synthesis in the commit body + `Journal:`/`Plan:` trailers |
| Draft never gets a title | `claude` CLI not on `PATH` (or `autoTitle: false`); the failure is in `journal-errors.log`. One attempt per session — name it with `/journal <title>` |
| Question/answer missing from the journal | `AskUserQuestion`'s output shape changed — the raw JSON is in `journal-errors.log`; open an issue |
| Old plugin version still runs in one project after an update | leftover project-scope install pinning it — uninstall it per path casing, see [Moving from a project-scope install to user scope](#2-install-the-plugin) |
| Re-run setup after a config change | `/journal init` again — idempotent |
| Antigravity: nothing gets written | `%APPDATA%\Antigravity\logs\language_server.log` (macOS/Linux: the app's logs dir) says why a `hooks.json` was rejected; then `.agents/journal-errors.log` |

## Contributing

Tests: `node --test plugins/journal/skills/journal/scripts/*.test.mjs plugins/journal/skills/journal/scripts/agents/*.test.mjs`. Pure logic lives in `journal-lib.mjs` and `agents/antigravity.mjs` (no filesystem/process access — everything testable goes there); `journal.mjs` and `install.mjs` are the thin I/O layer around it. The Antigravity tests replay a real captured conversation (`scripts/fixtures/antigravity/`); `journal.mjs dump <event>` (template: `templates/antigravity-dump-hooks.json`) captures a new one.

Presets: `node --test plugins/presets/skills/ap-preset/scripts/*.test.mjs`.

To add another plugin to this marketplace: a new `plugins/<name>/` with its own `.claude-plugin/plugin.json`, listed in [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json) — plus a `plugin.json` at its root (and `hooks.json` / `rules/` if needed) to make it an Antigravity plugin too.

## Privacy

No data collection, no telemetry, no backend — see [PRIVACY.md](PRIVACY.md).

## License

MIT — see [LICENSE](LICENSE).
