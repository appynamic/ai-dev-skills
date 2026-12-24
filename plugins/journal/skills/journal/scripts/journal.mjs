#!/usr/bin/env node
// @ts-check
// Entry point of the journal skill (github.com/appynamic/ai-dev-skills), for Claude Code and
// Antigravity (`--agent antigravity`, see agents/antigravity.mjs). Two families of commands:
//   hooks (read a JSON payload on stdin): session | prompt | stop | tool | precommit
//   CLI   (called by /journal or by hand): note | sync | status | rename | use | pause | resume | discard | verbosity | table | backfill | autotitle | usageprobe | help
// Hook commands must never break a Claude Code session: every error is swallowed into
// .claude/journal-errors.log and the process exits 0. Only `precommit` may deny, on purpose.
//
// This plugin ships no per-project code (hooks load from hooks/hooks.json via ${CLAUDE_PLUGIN_ROOT},
// so nothing needs copying into a consuming repo). The only thing that's per project is
// `.claude/journal.config.json` (optional — `{ dir, project, locale, enforceCommit, verbosity, redact, autoTitle }`,
// see DEFAULT_CONFIG in journal-lib.mjs), written by `install.mjs`/`/journal init`, and its git-ignored
// per-machine override `.claude/journal.config.local.json` (typically a `dir` on a network share or
// a Google Drive, whose absolute path differs between Windows and Mac).
import { execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as agy from './agents/antigravity.mjs';
import * as lib from './journal-lib.mjs';

// ─── Context ──────────────────────────────────────────────────────────────────

/** @typedef {'claude' | 'antigravity'} Agent */

/**
 * `--agent` wins (the hooks pass it); otherwise the payload or the environment tells: Antigravity
 * hooks receive a `conversationId`, and its shells carry ANTIGRAVITY_CONVERSATION_ID.
 * @param {string | undefined} flag @param {any} [input] @returns {Agent}
 */
function detectAgent(flag, input) {
	if (flag === 'claude' || flag === 'antigravity') return flag;
	if (input?.conversationId) return 'antigravity';
	if (!process.env.CLAUDE_CODE_SESSION_ID && process.env.ANTIGRAVITY_CONVERSATION_ID) return 'antigravity';
	return 'claude';
}

/**
 * Where the project config (and the hooks' local state) lives: `.claude/` for Claude Code,
 * `.agents/` for Antigravity — unless the project was only set up for Claude Code, in which case
 * Antigravity shares that config rather than journaling with defaults.
 * @param {string} root @param {Agent} agent
 */
function configDirFor(root, agent) {
	if (agent === 'claude') return '.claude';
	const has = (/** @type {string} */ d) => fs.existsSync(path.join(root, d, 'journal.config.json'));
	return !has('.agents') && has('.claude') ? '.claude' : '.agents';
}

/** Error log location, set once the context is known (hooks may fail before that). */
let errorConfigDir = '.claude';

/** @param {string} cwd */
function gitRoot(cwd) {
	try {
		return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch {
		return null;
	}
}

/** @param {any} [input] */
function projectRoot(input) {
	// Claude's project dir is where it was launched, maybe a subfolder of the repo: the journal lives at the repo root.
	if (process.env.CLAUDE_PROJECT_DIR) {
		const dir = path.resolve(process.env.CLAUDE_PROJECT_DIR);
		return gitRoot(dir) ?? dir;
	}
	// Antigravity runs hooks from the dir holding hooks.json (the plugin's, possibly): only the payload knows the workspace.
	const ws = Array.isArray(input?.workspacePaths) ? input.workspacePaths[0] : undefined;
	if (typeof ws === 'string' && ws) return gitRoot(ws) ?? path.resolve(ws);
	return gitRoot(input?.cwd ?? process.cwd()) ?? process.cwd();
}

/** @param {string} root @param {string} configDir */
function projectConfigPath(root, configDir) {
	return path.join(root, configDir, 'journal.config.json');
}

/** @param {string} file @returns {Record<string, any>} */
function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return {};
	}
}

/** Shared config, then this machine's own overrides on top. @param {string} root @param {string} configDir @returns {lib.JournalConfig} */
function loadConfig(root, configDir) {
	const shared = readJson(projectConfigPath(root, configDir));
	const local = readJson(path.join(root, configDir, 'journal.config.local.json'));
	const raw = { ...shared, ...local };
	const obj = (/** @type {unknown} */ v) => (typeof v === 'object' && v ? v : {});
	const verbosity = typeof raw.verbosity === 'string' ? raw.verbosity : { ...obj(lib.DEFAULT_CONFIG.verbosity), ...obj(shared.verbosity), ...obj(local.verbosity) };
	return { ...lib.DEFAULT_CONFIG, ...raw, verbosity };
}

/** @param {string} dir */
function hasJournal(dir) {
	return ['.claude', '.agents'].some((d) => fs.existsSync(path.join(dir, d, 'journal.config.json'))) || fs.existsSync(path.join(dir, lib.CLOUD_RUNTIME_DIR, 'journal.mjs'));
}

/**
 * A session opened above several repos (Claude Code cloud with several repositories): the journaled
 * repos right under that folder. Empty when the session belongs to one repo.
 * @param {any} [input] @returns {string[]}
 */
function workspaceRepos(input) {
	const dir = path.resolve(process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd());
	if (gitRoot(dir) || hasJournal(dir)) return [];
	try {
		return fs
			.readdirSync(dir)
			.sort()
			.map((n) => path.join(dir, n))
			.filter((d) => fs.existsSync(path.join(d, '.git')) && hasJournal(d));
	} catch {
		return [];
	}
}

/**
 * The repo a CLI command is about: `--repo`, the launch folder's, the current folder's, the one this
 * committed runtime sits in, or the workspace's only one.
 * @param {string | undefined} repo @returns {string}
 */
function cliRoot(repo) {
	if (repo) {
		const dir = path.resolve(repo);
		const top = fs.existsSync(dir) ? gitRoot(dir) : null;
		if (!top) throw new Error(`--repo: not a git repository: ${dir}`);
		return top;
	}
	const launch = process.env.CLAUDE_PROJECT_DIR;
	if (launch && (gitRoot(launch) || hasJournal(launch))) return projectRoot();
	const here = gitRoot(process.cwd());
	if (here) return here;
	const own = path.resolve(import.meta.dirname, '..', '..');
	if (path.basename(import.meta.dirname) === 'journal-runtime' && gitRoot(own)) return own;
	const repos = workspaceRepos();
	if (repos.length > 1) throw new Error(`several repositories here, pass --repo <path>: ${repos.join(', ')}`);
	return repos[0] ?? projectRoot();
}

/** @param {any} [input] @param {Agent} [agent] @param {string} [forcedRoot] */
function context(input, agent = 'claude', forcedRoot) {
	const root = forcedRoot ?? projectRoot(input);
	const configDir = configDirFor(root, agent);
	errorConfigDir = configDir;
	const config = loadConfig(root, configDir);
	const { dir, dirRel, label, external } = lib.resolveJournalDir(root, config, os.homedir());
	const labels = lib.labelsFor(config.locale);
	const verbosity = lib.resolveVerbosity(config, process.env);
	// Journals edited by Claude are not "files touched" by the turn; outside the repo they can't be anyway.
	const excludeDirs = dirRel ? [dirRel] : [];
	return { agent, root, configDir, config, dirRel, dir, label, external, excludeDirs, labels, verbosity };
}
/** @typedef {ReturnType<typeof context>} Ctx */

function machine() {
	if (lib.isWebEnv(process.env)) return 'web';
	return { win32: 'windows', darwin: 'mac', linux: 'linux' }[process.platform] ?? process.platform;
}

/** @param {Ctx} ctx */
function listJournalNames(ctx) {
	try {
		return fs.readdirSync(ctx.dir).filter((n) => lib.JOURNAL_RE.test(n));
	} catch {
		return [];
	}
}

/** Most recently modified first: the session's journal is almost always the newest file. @param {Ctx} ctx @param {string} sessionId */
function findJournal(ctx, sessionId) {
	const names = listJournalNames(ctx)
		.map((name) => ({ name, mtime: fs.statSync(path.join(ctx.dir, name)).mtimeMs }))
		.sort((a, b) => b.mtime - a.mtime);
	const marker = lib.sessionMarker(sessionId);
	for (const { name } of names) if (read(path.join(ctx.dir, name)).includes(marker)) return name;
	return null;
}

/** @param {Ctx} ctx */
function discardedPath(ctx) {
	return path.join(ctx.root, ctx.configDir, 'journal-discarded');
}

/** @param {Ctx} ctx @param {string} sessionId */
function isDiscarded(ctx, sessionId) {
	return lib.parseDiscarded(read(discardedPath(ctx))).includes(sessionId);
}

/** @param {Ctx} ctx @param {string} sessionId @param {boolean} discarded @returns {boolean} changed */
function markDiscarded(ctx, sessionId, discarded) {
	const file = discardedPath(ctx);
	const prev = read(file);
	if (!discarded && !prev) return false;
	const next = lib.setDiscarded(prev, sessionId, discarded);
	if (next === prev) return false;
	if (next) write(file, next);
	else fs.rmSync(file, { force: true });
	return true;
}

/** What was typed while paused or discarded must not come back through a later sync. @param {Ctx} ctx @param {string} name @param {string} sid */
function markResumed(ctx, name, sid) {
	appendBlock(path.join(ctx.dir, name), lib.resumedMarker(sid, new Date().toISOString()));
}

/** @param {string} file */
function read(file) {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return '';
	}
}

/** @param {string} file @param {string} content */
function write(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content.normalize('NFC'), 'utf8');
}

/** Appends a block separated from the previous content by exactly one blank line. @param {string} file @param {string} block */
function appendBlock(file, block) {
	const current = read(file).replace(/\s+$/, '');
	write(file, `${current}\n\n${block.replace(/\s+$/, '')}\n`);
}

/** @param {Ctx} ctx @param {string} sessionId */
function ensureJournal(ctx, sessionId) {
	const existing = findJournal(ctx, sessionId);
	if (existing) return existing;
	const date = lib.localDate();
	const name = lib.journalFileName(date, lib.nextSeq(listJournalNames(ctx), date), lib.draftSlug(sessionId));
	const header = lib.renderHeader({ title: `${ctx.labels.draft} ${sessionId.slice(0, 8)}`, sessionId, date, machine: machine(), labels: ctx.labels });
	write(path.join(ctx.dir, name), `${header}\n${lib.renderSessionHeading({ date, sessionId, machine: machine(), labels: ctx.labels })}\n`);
	return name;
}

/** @param {string | undefined} file */
function readTranscript(file) {
	if (!file) return [];
	return lib.parseTranscript(read(file));
}

/** @param {Ctx} ctx @param {string} name */
function rel(ctx, name) {
	return ctx.label ? `${ctx.label}/${name}` : name;
}

/** @param {Ctx} ctx @param {string} name */
function planOf(ctx, name) {
	const p = lib.parseJournalFileName(name);
	if (!p) return null;
	const plan = lib.planFileName(p.slug);
	return fs.existsSync(path.join(ctx.dir, plan)) ? plan : null;
}

/** @param {string} root @param {unknown} err @param {unknown} [extra] */
function logError(root, err, extra) {
	try {
		const line = `[${new Date().toISOString()}] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}${extra ? `\n  payload: ${JSON.stringify(extra).slice(0, 4000)}` : ''}\n`;
		fs.mkdirSync(path.join(root, errorConfigDir), { recursive: true });
		fs.appendFileSync(path.join(root, errorConfigDir, 'journal-errors.log'), line, 'utf8');
	} catch {
		// nowhere left to report
	}
}

function readStdin() {
	try {
		return fs.readFileSync(0, 'utf8');
	} catch {
		return '';
	}
}

/** @param {string} root @param {string[]} args */
function git(root, args) {
	return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** @param {string[]} args @param {string} flag */
function takeFlag(args, flag) {
	const i = args.indexOf(flag);
	if (i === -1) return undefined;
	const v = args[i + 1];
	args.splice(i, 2);
	return v;
}

/** @param {string[]} args */
function sessionFrom(args) {
	const sid = takeFlag(args, '--session') ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.ANTIGRAVITY_CONVERSATION_ID;
	if (!sid) throw new Error('unknown session: pass --session <id> (or run from Claude Code / Antigravity, which set CLAUDE_CODE_SESSION_ID / ANTIGRAVITY_CONVERSATION_ID)');
	return sid;
}

// ─── Sync from the transcript ─────────────────────────────────────────────────

/** @param {string} sid */
function transcriptOf(sid) {
	const base = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
	try {
		return fs.readdirSync(base).map((d) => path.join(base, d, `${sid}.jsonl`)).find((f) => fs.existsSync(f));
	} catch {
		return undefined;
	}
}

/** Answered questions and the last approved plan of a turn. @param {Ctx} ctx @param {any[]} turn */
function turnDecisions(ctx, turn) {
	/** @type {Map<string, any>} */
	const results = new Map();
	for (const e of turn) {
		if (e.type !== 'user' || !Array.isArray(e.message?.content)) continue;
		for (const b of e.message.content) if (b?.type === 'tool_result') results.set(b.tool_use_id, { block: b, entry: e });
	}
	const questions = [];
	let plan = '';
	for (const b of turn.flatMap((e) => (e.type === 'assistant' && !e.isSidechain ? (e.message?.content ?? []) : []))) {
		const r = b?.type === 'tool_use' ? results.get(b.id) : null;
		if (!r || r.block.is_error) continue;
		if (b.name === 'AskUserQuestion') questions.push(lib.renderQuestions(b.input, r.entry.toolUseResult ?? (typeof r.block.content === 'string' ? r.block.content : ''), ctx.labels));
		if (b.name === 'ExitPlanMode') plan = r.entry.toolUseResult?.plan ?? b.input?.plan ?? plan;
	}
	return { questions: questions.filter(Boolean), plan };
}

/**
 * Brings the session's journals up to date from its transcript, by appending only. Each turn goes to
 * the repo(s) it is about. The last turn stays open (prompt without reply) unless `done`.
 * @param {Ctx[]} ctxs journaled repos @param {string} sid @param {string | undefined} transcript
 * @param {{ done?: boolean, lastMessage?: string, current?: string[] }} [o] `current`: roots the last turn belongs to for sure
 */
function syncSession(ctxs, sid, transcript, o = {}) {
	const turns = lib.splitTurns(readTranscript(transcript));
	if (!turns.length) return;
	const own = ctxs.map((ctx) => {
		const name = findJournal(ctx, sid);
		return name ? read(path.join(ctx.dir, name)) : '';
	});
	// Paused or discarded in one repo: the same conversation must not leak into another one.
	if (ctxs.some((ctx, i) => isDiscarded(ctx, sid) || lib.isPaused(own[i], sid))) return;
	const since = Math.max(0, ...own.map((c) => lib.resumedAt(c, sid)));
	const targets = lib.assignTurns(turns, ctxs.map((c) => c.root), o.current);
	for (const ctx of ctxs) {
		try {
			syncRepo(ctx, sid, turns, targets.map((t) => t.includes(ctx.root)), since, o);
		} catch (err) {
			logError(ctx.root, err, { cmd: 'sync', session: sid });
		}
	}
}

/** @param {Ctx} ctx @param {string} sid @param {lib.Turn[]} turns @param {boolean[]} mine @param {number} since @param {{ done?: boolean, lastMessage?: string }} o */
function syncRepo(ctx, sid, turns, mine, since, o) {
	const prompts = turns.map((t) => lib.redactSecrets(t.text, ctx.config.redact));
	const existing = findJournal(ctx, sid);
	const last = existing ? lib.locatePrompts(read(path.join(ctx.dir, existing)), prompts, sid).findLastIndex((at) => at !== -1) : -1;
	let name = existing;
	for (let i = Math.max(0, last); i < turns.length; i++) {
		const turn = turns[i];
		if (i !== last) {
			if (!mine[i] || turn.at < since || lib.isJournalCommand(turn.text)) continue;
			name ??= ensureJournal(ctx, sid);
			const text = turn.image ? `${prompts[i]}\n\n_[${ctx.labels.image}]_` : prompts[i];
			const file = path.join(ctx.dir, name);
			appendBlock(file, lib.renderPrompt(text, lib.needsSeparator(read(file))));
		}
		const closing = i === turns.length - 1;
		if (name && (!closing || o.done)) name = closeTurn(ctx, name, prompts[i], turn, sid, closing ? o.lastMessage : undefined);
	}
}

/**
 * Appends what the journal lacks of a finished turn: questions, plan, reply. A reply already there
 * (Stop hook, earlier sync) is only completed with what came after it.
 * @param {Ctx} ctx @param {string} name @param {string} prompt @param {lib.Turn} turn @param {string} sid @param {string} [lastMessage]
 * @returns {string} the journal's name (an approved plan may rename it)
 */
function closeTurn(ctx, name, prompt, turn, sid, lastMessage) {
	let file = path.join(ctx.dir, name);
	const from = Math.max(0, lib.locatePrompts(read(file), [prompt], sid)[0]);
	const written = () => read(file).slice(from);
	const { questions, plan } = turnDecisions(ctx, turn.entries);
	for (const q of questions) if (!written().includes(q)) appendBlock(file, q);
	const planFile = planOf(ctx, name);
	if (plan && !(planFile && read(path.join(ctx.dir, planFile)).includes(lib.normalizeText(plan).normalize('NFC')))) {
		name = recordPlan(ctx, name, plan) ?? name;
		file = path.join(ctx.dir, name);
	}
	let blocks = redactBlocks(ctx, lib.reconcileLastMessage(lib.extractAssistantBlocks(turn.entries, ctx.verbosity), lastMessage, ctx.verbosity));
	const pending = lib.hasPendingReply(read(file));
	if (!pending) {
		const known = blocks.findLastIndex((b) => b.type === 'text' && written().includes(lib.demoteHeadings(lib.escapeMarkers(lib.normalizeText(b.text)))));
		blocks = blocks.slice(known + 1);
		if (!blocks.some((b) => b.type === 'text')) return name;
	}
	const used = lib.turnModels(turn.entries);
	const usage = ctx.config.usage === false ? '' : lib.renderUsageLine({ phase: 'end', models: used.models, effort: used.effort }, ctx.labels);
	const ts = turn.entries.findLast((e) => e.type === 'assistant' && e.timestamp)?.timestamp;
	const interrupted = turn.entries.some((e) => e.type === 'user' && /\[Request interrupted/.test(JSON.stringify(e.message?.content ?? '')));
	appendBlock(file, lib.renderReply({ time: lib.localTime(ts ? new Date(ts) : new Date()), blocks, files: lib.turnTouchedFiles(turn.entries, ctx.root, ctx.excludeDirs), interrupted: interrupted && blocks.length > 0, labels: ctx.labels, usage }));
	return name;
}

/** Hooks of a session opened above several repos. Prompts and tools need nothing: Stop reads them in the transcript. @param {string} cmd @param {string[]} repos @param {any} input */
function hookWorkspace(cmd, repos, input) {
	const ctxs = repos.map((r) => context(input, 'claude', r));
	const sid = input?.session_id;
	if (cmd === 'session') process.stdout.write(`Journal auto actif, un journal par dépôt concerné : ${repos.map((r) => path.basename(r)).join(', ')}.\n`);
	if (!sid) return;
	const transcript = input.transcript_path ?? transcriptOf(sid);
	if (cmd === 'stop') {
		syncSession(ctxs, sid, transcript, { done: true, lastMessage: input.last_assistant_message });
		for (const ctx of ctxs) {
			const name = isDiscarded(ctx, sid) ? null : findJournal(ctx, sid);
			if (name && !lib.isPaused(read(path.join(ctx.dir, name)), sid)) startAutoTitle(ctx, sid, name);
		}
	} else if (cmd === 'precommit') {
		const command = String(input?.tool_input?.command ?? '');
		if (!lib.isGitCommit(command)) return;
		const here = ctxs.filter((ctx) => commitsHere(ctx, command, input?.cwd));
		if (!here.length) return;
		syncSession(ctxs, sid, transcript, { current: here.map((c) => c.root) });
		const reasons = here.map((ctx) => precommitReason(ctx, { command, cwd: input?.cwd, sid })).filter(Boolean);
		if (reasons.length) denyTool(reasons.join('\n\n'));
	}
}

/** @param {string} reason */
function denyTool(reason) {
	process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

// ─── Hooks ────────────────────────────────────────────────────────────────────

/** @param {Ctx} ctx @param {any} input */
async function hookSession(ctx, input) {
	try {
		const { installGitHook } = await import('./install.mjs');
		installGitHook(ctx.root, { quiet: true });
	} catch (err) {
		logError(ctx.root, err);
	}
	const sid = input?.session_id;
	const own = sid ? findJournal(ctx, sid) : null;
	const recent = listJournalNames(ctx)
		.map((name) => ({ name, mtime: fs.statSync(path.join(ctx.dir, name)).mtimeMs }))
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, 5)
		.map((f) => `- ${f.name} — ${(read(path.join(ctx.dir, f.name)).match(/^# (.*)$/m) ?? [])[1] ?? ''}`);
	const lines = [`Journal auto actif (${ctx.external ? ctx.dir : ctx.dirRel}, verbosité ${ctx.verbosity}).`];
	if (sid && isDiscarded(ctx, sid)) lines.push('Session écartée du journal (`/journal discard`) : rien n’est journalisé — `/journal resume` pour reprendre.');
	else if (own) lines.push(`Journal de cette session : ${rel(ctx, own)}.`);
	else if (recent.length) lines.push('Journaux récents — si cette session continue une de ces features, propose `/journal use <slug>` :', ...recent);
	process.stdout.write(`${lines.join('\n')}\n`);
}

/** @param {Ctx} ctx @param {any} input */
function hookPrompt(ctx, input) {
	const sid = input?.session_id;
	if (!sid) return;
	const text = lib.cleanPrompt(input.prompt ?? input.user_input ?? '');
	if (!text || lib.isJournalCommand(text)) return;
	const name = ensureJournal(ctx, sid);
	const file = path.join(ctx.dir, name);
	let content = read(file);
	if (lib.isPaused(content, sid)) return;
	// A turn interrupted by the user never reaches Stop: recover its text now, before the next prompt.
	if (lib.hasPendingReply(content)) {
		const turn = lib.previousTurn(readTranscript(input.transcript_path), text);
		const blocks = lib.extractAssistantBlocks(turn, ctx.verbosity);
		const files = lib.turnTouchedFiles(turn, ctx.root, ctx.excludeDirs);
		completeStartLine(ctx, file, turn);
		appendBlock(file, lib.renderReply({ time: lib.localTime(), blocks: redactBlocks(ctx, blocks), files, interrupted: blocks.length > 0, labels: ctx.labels }));
		content = read(file);
	}
	appendBlock(file, lib.renderPrompt(lib.redactSecrets(text, ctx.config.redact), lib.needsSeparator(content), claudeUsageLine(ctx, sid, input, 'start')));
	if (needsProbe(ctx, sid, 'start')) startProbe(ctx, sid, file, 'start');
}

// ─── Model / effort / quotas ──────────────────────────────────────────────────

/** How long another session's quotas stay meaningful (ms). */
const SNAPSHOT_MAX_AGE = 10 * 60_000;

/** Written by journal-statusline.mjs (`install.mjs --statusline`): hooks never see the quotas. */
function usageSnapshot() {
	return readJson(snapshotPath());
}

function snapshotPath() {
	return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'journal-usage.json');
}

/** This session's own status line wrote the snapshot (a CLI session resumed in VS Code no longer has one). @param {any} snap @param {string} sid */
function fromOwnStatusLine(snap, sid) {
	return snap.session_id === sid && !snap.probe && process.env.CLAUDE_CODE_ENTRYPOINT !== 'claude-vscode';
}

/** @param {any} snap */
function isFresh(snap) {
	return Date.now() - (snap.at ?? 0) < SNAPSHOT_MAX_AGE;
}

/** A prompt can reuse a fresh snapshot; a reply has just spent quota, so it needs a new one. @param {Ctx} ctx @param {string} sid @param {'start' | 'end'} phase */
function needsProbe(ctx, sid, phase) {
	if (ctx.config.usage === false || !probeSetting(ctx)) return false;
	const snap = usageSnapshot();
	return !fromOwnStatusLine(snap, sid) && (phase === 'end' || !isFresh(snap));
}

/** @param {Ctx} ctx */
function probeSetting(ctx) {
	return ctx.config.usageProbe ?? process.env.CLAUDE_JOURNAL_USAGE_PROBE === '1';
}

/** Detached like `autotitle`: the call takes several seconds. @param {Ctx} ctx @param {string} sid @param {string} file @param {'start' | 'end'} phase */
function startProbe(ctx, sid, file, phase) {
	const nth = lib.countMarker(read(file), phase === 'start' ? lib.TURN_MARKER : lib.REPLY_MARKER);
	const child = spawn(process.execPath, [import.meta.filename, 'usageprobe', '--session', sid, '--phase', phase, '--nth', String(nth), '--agent', ctx.agent], {
		cwd: ctx.root,
		env: { ...process.env, CLAUDE_PROJECT_DIR: ctx.root },
		...lib.autoTitleSpawnOptions(),
	});
	child.on('error', (err) => logError(ctx.root, err));
	child.unref();
}

/** The cheapest call that makes the CLI report the quotas (`rate_limit_event`): Haiku, low effort, no tools, settings or MCP. */
const PROBE_COMMAND = 'claude -p --model haiku --effort low --setting-sources= --strict-mcp-config --tools= --no-session-persistence --system-prompt "Reply ok." --output-format stream-json --verbose';

/**
 * Claude Code: `_⚙ model · effort · début|fin : X % 5h / Y % hebdo (utilisé)_`. The quotas are
 * account-wide, so another session's snapshot is valid while fresh; past that it is dropped: clients
 * that run no status line (VS Code extension) would otherwise repeat the CLI's last figures forever.
 * Model/effort come from this session only.
 * @param {Ctx} ctx @param {string} sid @param {any} input @param {'start' | 'end'} phase @param {any[]} [turn]
 */
function claudeUsageLine(ctx, sid, input, phase, turn) {
	if (ctx.config.usage === false) return '';
	const snap = usageSnapshot();
	const own = snap.session_id === sid;
	// A pending probe fills the quotas in a few seconds later.
	const live = !needsProbe(ctx, sid, phase) && (fromOwnStatusLine(snap, sid) || isFresh(snap));
	const fromTurn = turn ? lib.turnModels(turn) : { models: [] };
	const models = fromTurn.models.length ? fromTurn.models : [own ? snap.model : input?.model?.id ?? input?.model].filter((m) => typeof m === 'string' && m);
	const effort = fromTurn.effort ?? input?.effort?.level ?? process.env.CLAUDE_EFFORT ?? (own ? snap.effort : undefined);
	return lib.renderUsageLine({ phase, models, effort, usage: live ? lib.usageFromRateLimits(snap.rate_limits) : undefined }, ctx.labels);
}

/** @param {Ctx} ctx @param {string} file @param {any[]} turn */
function completeStartLine(ctx, file, turn) {
	if (ctx.config.usage === false) return;
	const content = read(file);
	const next = lib.setStartModel(content, lib.turnModels(turn));
	if (next !== content) write(file, next);
}

/** Antigravity: the model (and its effort suffix) comes with every hook payload. @param {Ctx} ctx @param {any} input @param {'start' | 'end'} phase */
function agyUsageLine(ctx, input, phase) {
	if (ctx.config.usage === false) return '';
	const { model, effort } = lib.parseAgyModel(input?.modelName);
	return lib.renderUsageLine({ phase, models: model ? [model] : [], effort }, ctx.labels);
}

/** @param {Ctx} ctx @param {lib.AssistantBlock[]} blocks */
function redactBlocks(ctx, blocks) {
	return blocks.map((b) => (b.type === 'text' ? { ...b, text: lib.redactSecrets(b.text, ctx.config.redact) } : b));
}

/** @param {Ctx} ctx @param {any} input */
function hookStop(ctx, input) {
	const sid = input?.session_id;
	if (!sid) return;
	const name = findJournal(ctx, sid);
	if (!name) return;
	const file = path.join(ctx.dir, name);
	const content = read(file);
	if (lib.isPaused(content, sid)) return;
	const entries = readTranscript(input.transcript_path);
	// No open turn = the prompt was a /journal command, or the turn was started by the harness itself
	// (a background agent's notification): the latter's reply is appended after the previous one.
	const turn = lib.hasPendingReply(content) ? lib.currentTurn(entries) : lib.continuationTurn(entries);
	if (!turn) return;
	if (!lib.hasPendingReply(content) && !lib.extractAssistantBlocks(turn, 'text').length) return;
	const blocks = lib.reconcileLastMessage(lib.extractAssistantBlocks(turn, ctx.verbosity), input.last_assistant_message, ctx.verbosity);
	const files = lib.turnTouchedFiles(turn, ctx.root, ctx.excludeDirs);
	if (lib.hasPendingReply(content)) completeStartLine(ctx, file, turn);
	appendBlock(file, lib.renderReply({ time: lib.localTime(), blocks: redactBlocks(ctx, blocks), files, labels: ctx.labels, usage: claudeUsageLine(ctx, sid, input, 'end', turn) }));
	if (needsProbe(ctx, sid, 'end')) startProbe(ctx, sid, file, 'end');
	startAutoTitle(ctx, sid, name);
}

// ─── Auto title ───────────────────────────────────────────────────────────────
// A draft gets a model-suggested English title after its first reply, so `brouillon-<id>` doesn't
// linger. Hooks can't wait on a model (they'd hold the session), hence a detached `autotitle`
// process. The title stays provisional (AUTO_TITLE_MARKER): an approved plan or `/journal <title>`
// replaces it, `/journal discard` still deletes the journal.

/** Sessions whose draft already got its one auto-title attempt. @param {Ctx} ctx */
function autoTitledPath(ctx) {
	return path.join(ctx.root, ctx.configDir, 'journal-autotitled');
}

/** @param {Ctx} ctx @param {string} sessionId @param {string} name */
function startAutoTitle(ctx, sessionId, name) {
	if (ctx.config.autoTitle === false || !lib.parseJournalFileName(name)?.draft) return;
	// A reply with no text (tools only, interrupted) gives the model nothing to name.
	if (!/^\*\*[^*\n]+\*\* · \d{2}:\d{2}/m.test(read(path.join(ctx.dir, name)))) return;
	const file = autoTitledPath(ctx);
	const prev = read(file);
	if (lib.parseDiscarded(prev).includes(sessionId)) return;
	// One attempt per session, even a failed one: no model call on every turn when the CLI is missing.
	write(file, lib.setDiscarded(prev, sessionId, true));
	const child = spawn(process.execPath, [import.meta.filename, 'autotitle', '--session', sessionId, '--agent', ctx.agent], {
		cwd: ctx.root,
		env: { ...process.env, CLAUDE_PROJECT_DIR: ctx.root },
		...lib.autoTitleSpawnOptions(),
	});
	child.on('error', (err) => logError(ctx.root, err));
	child.unref();
}

/** Default title command: Haiku, no settings (no plugins, hooks or CLAUDE.md), no tools, no saved session. */
const TITLE_COMMAND = 'claude -p --model haiku --setting-sources= --tools= --no-session-persistence';

/** @param {string | boolean | undefined} setting @param {string} prompt */
function generateTitle(setting, prompt) {
	const command = typeof setting === 'string' && setting.trim() ? setting : TITLE_COMMAND;
	// CLAUDE_JOURNAL_DISABLED: a title command that loads this plugin must not journal itself.
	const out = execSync(command, { input: prompt, encoding: 'utf8', cwd: os.tmpdir(), env: { ...process.env, CLAUDE_JOURNAL_DISABLED: '1' }, timeout: 90_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	return lib.parseTitleOutput(out);
}

/** @param {Ctx} ctx @param {any} input */
function hookTool(ctx, input) {
	const sid = input?.session_id;
	if (!sid) return;
	if (input.tool_name === 'AskUserQuestion') {
		const name = findJournal(ctx, sid);
		if (!name) return;
		const file = path.join(ctx.dir, name);
		if (lib.isPaused(read(file), sid)) return;
		const block = lib.renderQuestions(input.tool_input, input.tool_response, ctx.labels);
		if (!block) return logError(ctx.root, 'AskUserQuestion: unrecognised answer shape', input);
		appendBlock(file, block);
		return;
	}
	if (input.tool_name === 'ExitPlanMode') {
		const resp = typeof input.tool_response === 'object' && input.tool_response ? input.tool_response : {};
		const planText = resp.plan ?? input.tool_input?.plan ?? (resp.filePath ? read(resp.filePath) : '');
		if (!planText) return logError(ctx.root, 'ExitPlanMode: plan text not found', input);
		const name = ensureJournal(ctx, sid);
		if (lib.isPaused(read(path.join(ctx.dir, name)), sid)) return;
		recordPlan(ctx, name, planText);
	}
}

/** Provisional journals (draft, auto title) take their name from the first approved plan; the plan file always follows the journal's slug. @param {Ctx} ctx @param {string} name @param {string} planText */
function recordPlan(ctx, name, planText) {
	let current = name;
	if (!lib.parseJournalFileName(current)) return;
	const title = planTitle(planText);
	// A plan titled only "Plan" (or punctuation) would rename a meaningful draft title to `journal`.
	if (lib.hasSlugWords(title) && lib.isProvisional(current, read(path.join(ctx.dir, current)))) current = renameJournal(ctx, current, title);
	const slug = /** @type {NonNullable<ReturnType<typeof lib.parseJournalFileName>>} */ (lib.parseJournalFileName(current)).slug;
	const planName = lib.planFileName(slug);
	write(path.join(ctx.dir, planName), `> ${ctx.labels.journal} : [${current}](${current})\n\n${lib.normalizeText(planText)}\n`);
	const file = path.join(ctx.dir, current);
	const content = lib.setPlanLink(read(file), planName, ctx.labels);
	const version = (content.match(new RegExp(`_${ctx.labels.planValidated}`, 'g')) ?? []).length + 1;
	write(file, content);
	appendBlock(file, `_${ctx.labels.planValidated}${version > 1 ? ` (v${version})` : ''} — [${planName}](${planName})_`);
	return current;
}

/** @param {string} planText */
function planTitle(planText) {
	return lib.shortTitle(lib.planTitle(planText));
}

/**
 * Keeps date + NNN, changes the slug, carries the plan file along (git mv when tracked so history follows).
 * The title is now a chosen one: a previous auto title's marker goes (autotitle sets it back).
 * @param {Ctx} ctx @param {string} name @param {string} title @param {string} [forcedSlug]
 */
function renameJournal(ctx, name, title, forcedSlug) {
	const parsed = lib.parseJournalFileName(name);
	if (!parsed) throw new Error(`invalid journal file name: ${name}`);
	const slug = lib.uniqueSlug(forcedSlug ?? lib.slugify(title), listJournalNames(ctx), name);
	const next = lib.journalFileName(parsed.date, parsed.seq, slug);
	if (next !== name) move(ctx, name, next);
	const oldPlan = lib.planFileName(parsed.slug);
	const newPlan = lib.planFileName(slug);
	const file = path.join(ctx.dir, next);
	let content = lib.setAutoTitled(lib.setTitle(read(file), lib.shortTitle(title)), false);
	if (oldPlan !== newPlan && fs.existsSync(path.join(ctx.dir, oldPlan))) {
		move(ctx, oldPlan, newPlan);
		content = lib.setPlanLink(content, newPlan, ctx.labels).replaceAll(`](${oldPlan})`, `](${newPlan})`).replaceAll(`[${oldPlan}]`, `[${newPlan}]`);
		const planFile = path.join(ctx.dir, newPlan);
		write(planFile, read(planFile).replaceAll(name, next));
	}
	write(file, content);
	return next;
}

/** @param {Ctx} ctx @param {string} from @param {string} to */
function move(ctx, from, to) {
	const a = path.join(ctx.dir, from);
	const b = path.join(ctx.dir, to);
	if (!ctx.external) {
		try {
			git(ctx.root, ['ls-files', '--error-unmatch', rel(ctx, from)]);
			git(ctx.root, ['mv', rel(ctx, from), rel(ctx, to)]);
			return;
		} catch {
			// untracked: plain rename
		}
	}
	fs.renameSync(a, b);
}

/** @param {string} p */
function samePath(p) {
	const r = path.resolve(p);
	return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
}

/**
 * Does one of the command's commits land in this project's repo? A `cd other-repo && git commit`
 * (or `git -C other-repo commit`) is none of this journal's business. An unresolvable target
 * (unknown variable) counts as elsewhere: better miss a trailer than block a foreign commit.
 * @param {Ctx} ctx @param {string} command @param {string | undefined} cwd
 */
function commitsHere(ctx, command, cwd) {
	const own = samePath(ctx.root);
	return lib.commitDirs(command, process.env).some((parts) => {
		if (!parts) return false;
		const target = path.resolve(cwd ?? ctx.root, ...parts);
		const top = fs.existsSync(target) ? gitRoot(target) : null;
		if (top) return samePath(top) === own;
		// Not created yet (mkdir + git init in the same command): judge by the path itself.
		const rel = path.relative(own, samePath(target));
		return !rel.startsWith('..') && !path.isAbsolute(rel);
	});
}

/** @param {Ctx} ctx @param {any} input */
function hookPrecommit(ctx, input) {
	const reason = precommitReason(ctx, { command: String(input?.tool_input?.command ?? ''), cwd: input?.cwd, sid: input?.session_id });
	if (reason) denyTool(reason);
}

/**
 * Agent-neutral commit guard: why this command must be refused, or null to let it run.
 * @param {Ctx} ctx @param {{ command: string, cwd: string | undefined, sid: string | undefined }} o
 * @returns {string | null}
 */
function precommitReason(ctx, { command, cwd, sid }) {
	if (!lib.isGitCommit(command) || !commitsHere(ctx, command, cwd)) return null;
	const name = sid ? findJournal(ctx, sid) : null;
	if (!name || lib.isPaused(read(path.join(ctx.dir, name)), /** @type {string} */ (sid))) return null;
	const journalRel = rel(ctx, name);
	const plan = planOf(ctx, name);
	const planRel = plan ? rel(ctx, plan) : null;
	// Auto-staging is only for the web sandbox, where anything left uncommitted dies with it.
	// Locally this skill never runs `git add`/`git commit` on its own initiative — this hook is a
	// safety net for whatever commit ends up happening (yours, or Claude's on your explicit request).
	if (lib.isWebEnv(process.env) && !ctx.external) {
		try {
			git(ctx.root, ['add', '--', journalRel, ...(planRel ? [planRel] : [])]);
		} catch (err) {
			logError(ctx.root, err);
		}
	}
	if (!ctx.config.enforceCommit || lib.isAmendNoEdit(command)) return null;
	const msg = lib.extractCommitMessage(command, (f) => read(path.resolve(ctx.root, f)) || null);
	if (msg === null) return null;
	const missing = lib.checkCommitMessage(msg, { journalRel, planRel });
	if (!missing.length) return null;
	return [
		`Commit blocked by the journal: missing ${missing.join(', ')}.`,
		'1. Run `/journal note` (synthesis + file table in the journal).',
		'2. Reuse that synthesis in the commit BODY (after the subject line).',
		`3. End with the trailers: Journal: ${journalRel}${planRel ? ` then Plan: ${planRel}` : ''}, before Co-Authored-By.`,
		'Nothing in the blocked command ran: redo any step chained before the commit (edits, `git add`…), and run the commit as a command of its own.',
		'Then retry the commit.',
	].join('\n');
}

// ─── Antigravity hooks ────────────────────────────────────────────────────────
// Antigravity has no prompt hook and may stop several times per prompt (plan review): the journal
// is synced from the transcript instead — see agents/antigravity.mjs. Its hooks must always answer
// with JSON on stdout (a broken PreToolUse blocks every tool), so main() writes the answer itself.

/** Per conversation: last journaled step and the plan artifact awaiting approval. Local, git-ignored. @param {Ctx} ctx */
function statePath(ctx) {
	return path.join(ctx.root, ctx.configDir, 'journal-state.json');
}

/** Conversations kept in journal-state.json; older ones will never come back. */
const STATE_KEEP = 100;

/**
 * Journals the transcript steps the previous hooks haven't: the new prompt (PreInvocation of a new
 * turn), the agent's replies, the approved plan (Stop).
 * @param {Ctx} ctx @param {any} input @param {'prompt' | 'stop'} mode
 * @returns {boolean} whether the conversation's journal was just created
 */
function agySync(ctx, input, mode) {
	const sid = String(input.conversationId);
	const file = statePath(ctx);
	/** @type {Record<string, { last: number, plan?: string, at?: number }>} */
	const state = readJson(file);
	const st = state[sid] ?? { last: -1 };
	const { events, last } = agy.syncEvents(agy.parseSteps(read(input.transcriptPath ?? '')), { from: st.last, mode });
	if (last === st.last && !events.length) return false;
	try {
		return isDiscarded(ctx, sid) ? false : applyAgyEvents(ctx, sid, events, st, input);
	} finally {
		// Advance even when nothing was written (paused, discarded): resuming must not replay the gap.
		st.last = last;
		st.at = Date.now();
		state[sid] = st;
		const kept = Object.entries(state)
			.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
			.slice(0, STATE_KEEP);
		write(file, `${JSON.stringify(Object.fromEntries(kept), null, '\t')}\n`);
	}
}

/**
 * @param {Ctx} ctx @param {string} sid @param {agy.JournalEvent[]} events @param {{ plan?: string }} st @param {any} [input] hook payload (modelName)
 * @returns {boolean} whether the conversation's journal was just created
 */
function applyAgyEvents(ctx, sid, events, st, input) {
	let name = findJournal(ctx, sid);
	let created = false;
	if (name && lib.isPaused(read(path.join(ctx.dir, name)), sid)) return false;
	for (const ev of events) {
		if (ev.type === 'planWritten') {
			st.plan = ev.file;
			continue;
		}
		if (ev.type === 'prompt') {
			if (!name) {
				name = ensureJournal(ctx, sid);
				created = true;
			}
			const content = read(path.join(ctx.dir, name));
			appendBlock(path.join(ctx.dir, name), lib.renderPrompt(lib.redactSecrets(ev.text, ctx.config.redact), lib.needsSeparator(content), agyUsageLine(ctx, input, 'start')));
			continue;
		}
		if (!name) continue;
		if (ev.type === 'reply') {
			const entries = agy.toEntries(ev.steps);
			const at = ev.steps.at(-1)?.created_at;
			const blocks = lib.extractAssistantBlocks(entries, ctx.verbosity);
			const files = lib.turnTouchedFiles(entries, ctx.root, ctx.excludeDirs);
			appendBlock(path.join(ctx.dir, name), lib.renderReply({ time: lib.localTime(at ? new Date(at) : new Date()), blocks: redactBlocks(ctx, blocks), files, interrupted: ev.interrupted && blocks.length > 0, labels: ctx.labels, speaker: agy.SPEAKER, usage: agyUsageLine(ctx, input, 'end') }));
		} else if (ev.type === 'planApproved' && st.plan) {
			const planText = read(st.plan);
			if (planText) name = recordPlan(ctx, name, planText) ?? name;
			else logError(ctx.root, `Antigravity plan artifact not readable: ${st.plan}`);
			delete st.plan;
		}
	}
	return created;
}

/**
 * @param {string} cmd @param {Ctx} ctx @param {any} input
 * @returns {Promise<Record<string, unknown>>} the JSON answer Antigravity expects on stdout
 */
async function hookAntigravity(cmd, ctx, input) {
	const sid = input?.conversationId;
	if (!sid) return {};
	if (cmd === 'prompt' || cmd === 'stop') {
		// No SessionStart in Antigravity: the git hook is (re)installed with each conversation's first journal.
		if (agySync(ctx, input, cmd)) {
			const { installGitHook } = await import('./install.mjs');
			installGitHook(ctx.root, { quiet: true, configDir: ctx.configDir });
		}
		const name = cmd === 'stop' && !isDiscarded(ctx, sid) ? findJournal(ctx, sid) : null;
		if (name && !lib.isPaused(read(path.join(ctx.dir, name)), sid)) startAutoTitle(ctx, sid, name);
	}
	else if (cmd === 'precommit') {
		const { command, cwd } = agy.commandOf(input);
		const reason = precommitReason(ctx, { command, cwd, sid });
		if (reason) return { decision: 'deny', reason };
	}
	return {};
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** @param {Ctx} ctx @param {string[]} args */
function cmdStatus(ctx, args) {
	const sid = sessionFrom(args);
	const name = findJournal(ctx, sid);
	const plan = name ? planOf(ctx, name) : null;
	const content = name ? read(path.join(ctx.dir, name)) : '';
	const out = { session: sid, dir: ctx.dir, journal: name ? rel(ctx, name) : null, plan: plan ? rel(ctx, plan) : null, draft: name ? Boolean(lib.parseJournalFileName(name)?.draft) : null, autoTitle: name ? lib.isAutoTitled(content) : null, paused: name ? lib.isPaused(content, sid) : false, discarded: isDiscarded(ctx, sid), verbosity: ctx.verbosity, machine: machine() };
	process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

/**
 * Repos whose journals a CLI sync may write: all those of the workspace, the turns being shared out
 * between them, or just this one.
 * @param {Ctx} ctx
 */
function syncContexts(ctx) {
	const repos = workspaceRepos();
	const others = repos.filter((r) => samePath(r) !== samePath(ctx.root));
	return { workspace: repos.length > 0, ctxs: [ctx, ...others.map((r) => context(undefined, ctx.agent, r))] };
}

/** Catches the journals up with the transcript (no hooks in this session). The turn in progress keeps its reply for the next sync. @param {Ctx} ctx @param {string[]} args */
function cmdSync(ctx, args) {
	const transcriptArg = takeFlag(args, '--transcript');
	const sid = sessionFrom(args);
	const transcript = transcriptArg ?? transcriptOf(sid);
	if (!transcript || !fs.existsSync(transcript)) throw new Error(`transcript not found for session ${sid}: pass --transcript <file.jsonl>`);
	const { ctxs } = syncContexts(ctx);
	syncSession(ctxs, sid, transcript, { current: [ctx.root] });
	const names = ctxs.flatMap((c) => findJournal(c, sid) ? [path.relative(process.cwd(), path.join(c.dir, /** @type {string} */ (findJournal(c, sid))))] : []);
	process.stdout.write(`${names.join('\n') || '(nothing to journal)'}\n`);
}

/**
 * Appends a dated synthesis (markdown on stdin) at the end of the session's journal. Without hooks
 * (session above several repos, or `--sync`), the exchanges are caught up first.
 * @param {Ctx} ctx @param {string[]} args
 */
function cmdNote(ctx, args) {
	const forced = args.includes('--sync');
	const transcriptArg = takeFlag(args, '--transcript');
	const sid = sessionFrom(args);
	const body = readStdin().trim();
	if (!body) throw new Error('usage: note [--repo <path>] [--sync] < synthesis.md');
	if (isDiscarded(ctx, sid)) throw new Error('this session is discarded: resume it first');
	const { ctxs, workspace } = syncContexts(ctx);
	if (workspace || forced) {
		const transcript = transcriptArg ?? transcriptOf(sid);
		if (!transcript || !fs.existsSync(transcript)) throw new Error(`transcript not found for session ${sid}: pass --transcript <file.jsonl>`);
		syncSession(ctxs, sid, transcript, { current: [ctx.root] });
	}
	const name = ensureJournal(ctx, sid);
	const block = lib.renderNote(lib.redactSecrets(body, ctx.config.redact), `${lib.localDate()} ${lib.localTime()}`);
	appendBlock(path.join(ctx.dir, name), block);
	const plan = planOf(ctx, name);
	process.stdout.write(`Journal: ${rel(ctx, name)}\n${plan ? `Plan: ${rel(ctx, plan)}\n` : ''}`);
}

/** @param {Ctx} ctx @param {string[]} args */
function cmdRename(ctx, args) {
	const sid = sessionFrom(args);
	const slug = takeFlag(args, '--slug');
	const title = args.join(' ').trim();
	if (!title) throw new Error('usage: rename <title> [--slug <slug>]');
	// Naming a journal is an explicit request to keep one: it lifts a previous discard.
	const lifted = markDiscarded(ctx, sid, false);
	const name = ensureJournal(ctx, sid);
	if (lifted) markResumed(ctx, name, sid);
	const next = renameJournal(ctx, name, title, slug ? lib.slugify(slug, 99) : undefined);
	process.stdout.write(`${rel(ctx, next)}\n`);
}

/** @param {Ctx} ctx @param {string[]} args */
function cmdUse(ctx, args) {
	const sid = sessionFrom(args);
	const query = args.join(' ').trim();
	if (!query) throw new Error('usage: use <slug | file name>');
	const names = listJournalNames(ctx);
	const matches = names.filter((n) => n === query || lib.parseJournalFileName(n)?.slug === query);
	const loose = matches.length ? matches : names.filter((n) => n.includes(query));
	if (loose.length !== 1) throw new Error(loose.length ? `ambiguous: ${loose.join(', ')}` : `no journal matches "${query}"`);
	const target = loose[0];
	const lifted = markDiscarded(ctx, sid, false);
	const current = findJournal(ctx, sid);
	if (current === target) return void process.stdout.write(`${rel(ctx, target)}\n`);
	const targetFile = path.join(ctx.dir, target);
	const date = lib.localDate();
	let draftBody = '';
	if (current) {
		const draftContent = read(path.join(ctx.dir, current));
		if (!lib.isProvisional(current, draftContent)) throw new Error(`session already attached to ${rel(ctx, current)}`);
		const at = draftContent.search(/^## /m);
		draftBody = at === -1 ? '' : draftContent.slice(at);
		fs.rmSync(path.join(ctx.dir, current));
	}
	// A second session joining makes it a feature journal: an auto title is now the agreed one.
	write(targetFile, lib.setAutoTitled(lib.attachSessionToHeader(read(targetFile), { sessionId: sid, date, machine: machine(), labels: ctx.labels }), false));
	appendBlock(targetFile, draftBody || lib.renderSessionHeading({ date, sessionId: sid, machine: machine(), labels: ctx.labels }));
	if (lifted) markResumed(ctx, target, sid);
	process.stdout.write(`${rel(ctx, target)}\n`);
}

/** @param {Ctx} ctx @param {string[]} args @param {boolean} pause */
function cmdPause(ctx, args, pause) {
	const sid = sessionFrom(args);
	// Pausing a discarded session would recreate a draft only to hold the pause marker.
	if (pause && isDiscarded(ctx, sid)) return void process.stdout.write('discarded: nothing is journaled for this session (resume to undo)\n');
	const lifted = !pause && markDiscarded(ctx, sid, false);
	const name = ensureJournal(ctx, sid);
	const file = path.join(ctx.dir, name);
	const content = read(file);
	const marker = lib.pausedMarker(sid);
	if (pause && !content.includes(marker)) appendBlock(file, marker);
	if (!pause) write(file, content.replace(new RegExp(`\\n*${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`, 'g'), '\n'));
	if (lifted || (!pause && content.includes(marker))) markResumed(ctx, name, sid);
	process.stdout.write(`${pause ? 'paused' : 'resumed'}: ${rel(ctx, name)}\n`);
}

/**
 * Drops the session from the journal: deletes its draft and records the session as discarded so
 * the hooks don't start a new draft at the next prompt. Named journals are refused — they may hold
 * other sessions (`use`) and carry a plan, so deleting one is a human decision, made by hand.
 * @param {Ctx} ctx @param {string[]} args
 */
function cmdDiscard(ctx, args) {
	const sid = sessionFrom(args);
	const name = findJournal(ctx, sid);
	if (name && !lib.isProvisional(name, read(path.join(ctx.dir, name)))) throw new Error(`${rel(ctx, name)} is a named journal (it may hold other sessions): discard only deletes drafts — use pause, or delete it by hand`);
	markDiscarded(ctx, sid, true);
	if (name) fs.rmSync(path.join(ctx.dir, name), { force: true });
	process.stdout.write(`discarded: ${name ? `${rel(ctx, name)} deleted` : 'no journal to delete'}; nothing will be journaled for this session (resume to undo)\n`);
}

/** @param {Ctx} ctx @param {string[]} args */
function cmdVerbosity(ctx, args) {
	const web = args.includes('--web');
	const level = args.find((a) => !a.startsWith('--'));
	if (!lib.isVerbosity(level)) throw new Error(`usage: verbosity <${lib.VERBOSITIES.join('|')}> [--web]`);
	const cfgPath = projectConfigPath(ctx.root, ctx.configDir);
	let raw = {};
	try {
		raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
	} catch {
		raw = {};
	}
	const current = typeof raw.verbosity === 'object' && raw.verbosity ? raw.verbosity : { default: raw.verbosity ?? 'final', web: 'text+tools' };
	raw.verbosity = { ...current, [web ? 'web' : 'default']: level };
	fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
	fs.writeFileSync(cfgPath, `${JSON.stringify(raw, null, '\t')}\n`, 'utf8');
	process.stdout.write(`${web ? 'web' : 'default'} verbosity = ${level} (${path.relative(ctx.root, cfgPath).split(path.sep).join('/')})\n`);
}

/** @param {Ctx} ctx */
function cmdTable(ctx) {
	let out = '';
	try {
		out = git(ctx.root, ['diff', '--staged', '--name-status', '-M']);
	} catch {
		// not a git repo or nothing staged
	}
	process.stdout.write(`${lib.renderChangeTable(out, ctx.labels) || '(no staged file)'}\n`);
}

/**
 * Names the session's draft from its exchanges so far (run detached by the Stop hooks, or by hand).
 * Leaves alone a journal that got a real name while the model was thinking.
 * @param {Ctx} ctx @param {string[]} args
 */
function cmdAutotitle(ctx, args) {
	const sid = sessionFrom(args);
	const name = findJournal(ctx, sid);
	if (!name || !lib.parseJournalFileName(name)?.draft) throw new Error(name ? `${rel(ctx, name)} is already named` : 'no journal for this session');
	const title = generateTitle(ctx.config.autoTitle, lib.titlePrompt(read(path.join(ctx.dir, name))));
	if (!title) throw new Error('the title command returned no usable title');
	const current = findJournal(ctx, sid);
	if (!current || !lib.parseJournalFileName(current)?.draft) return;
	const next = renameJournal(ctx, current, title);
	const file = path.join(ctx.dir, next);
	write(file, lib.setAutoTitled(read(file), true));
	process.stdout.write(`${rel(ctx, next)}\n`);
}

/** Reads the quotas with a minimal model call, saves them, then completes the usage line that asked for them. @param {Ctx} ctx @param {string[]} args */
function cmdUsageProbe(ctx, args) {
	const phase = takeFlag(args, '--phase') === 'start' ? 'start' : 'end';
	const nth = Number(takeFlag(args, '--nth'));
	const sid = sessionFrom(args);
	const setting = probeSetting(ctx);
	const command = typeof setting === 'string' && setting.trim() ? setting : PROBE_COMMAND;
	const out = execSync(command, { input: 'ok', encoding: 'utf8', cwd: os.tmpdir(), env: { ...process.env, CLAUDE_JOURNAL_DISABLED: '1' }, timeout: 60_000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const rateLimits = lib.parseProbeOutput(out);
	const usage = lib.usageFromRateLimits(rateLimits);
	if (!usage) throw new Error('the usage probe returned no quotas (API key instead of a subscription?)');
	fs.writeFileSync(snapshotPath(), `${JSON.stringify({ session_id: sid, probe: true, rate_limits: rateLimits, at: Date.now() })}\n`);
	// Looked up again: auto title may have renamed the journal meanwhile.
	const name = findJournal(ctx, sid);
	if (!name) return;
	const file = path.join(ctx.dir, name);
	write(file, lib.setUsageQuotas(read(file), { phase, nth, usage }, ctx.labels));
}

/**
 * Rebuilds a whole journal from a transcript with exactly the hooks' rendering. Needed for the
 * session that installs the plugin (hooks only load at the next session) and for older sessions.
 * @param {Ctx} ctx @param {string[]} args
 */
function cmdBackfill(ctx, args) {
	const title = takeFlag(args, '--title');
	const slugArg = takeFlag(args, '--slug');
	const level = takeFlag(args, '--verbosity');
	const force = args.includes('--force');
	const transcriptPath = args.find((a) => !a.startsWith('--'));
	if (!transcriptPath) throw new Error('usage: backfill <transcript.jsonl> [--title t] [--slug s] [--verbosity v] [--force]');
	const verbosity = lib.isVerbosity(level) ? level : ctx.verbosity;
	const entries = lib.parseTranscript(read(transcriptPath));
	const sid = entries.find((e) => e.sessionId)?.sessionId;
	if (!sid) throw new Error('transcript has no sessionId');
	const existing = findJournal(ctx, sid);
	if (existing && !force) throw new Error(`already journaled: ${rel(ctx, existing)} (use sync to append what is missing; --force rebuilds the whole file)`);
	// A synthesis written by /journal note (or any manual edit) after the last transcript reply is
	// not reconstructible from the transcript — regenerating must not silently drop it.
	const before = existing ? read(path.join(ctx.dir, existing)) : '';
	const extras = lib.trailingExtras(before);
	const lastReply = before.lastIndexOf(lib.REPLY_MARKER);
	const firstTs = entries.find((e) => e.timestamp)?.timestamp;
	const date = lib.localDate(firstTs ? new Date(firstTs) : new Date());
	const m = entries.find((e) => e.entrypoint)?.entrypoint?.includes('remote') ? 'web' : machine();

	/** @type {Map<string, any>} tool_use id → tool_result entry */
	const results = new Map();
	for (const e of entries) {
		if (e.type !== 'user' || !Array.isArray(e.message?.content)) continue;
		for (const b of e.message.content) if (b?.type === 'tool_result') results.set(b.tool_use_id, { block: b, entry: e });
	}

	const idx = [];
	for (let i = 0; i < entries.length; i++) if (lib.userPromptText(entries[i])) idx.push(i);
	// The other syntheses go back after the exchange they followed (one kept in the header sums up the latest).
	const places = lib.locatePrompts(before, idx.map((i) => lib.redactSecrets(lib.userPromptText(entries[i]), ctx.config.redact)), sid);
	const notes = lib.journalNotes(before)
		.filter((n) => n.header || lastReply === -1 || n.at < lastReply)
		.map((n) => ({ text: n.header ? n.text.replace(/^## Synthèse/, () => `### Synthèse · ${lib.localDate()}`) : n.text, turn: places.findLastIndex((at) => at !== -1 && (n.header || at < n.at)) }));
	const chunks = notes.filter((n) => n.turn === -1).map((n) => n.text);
	let approvedPlan = '';
	for (let k = 0; k < idx.length; k++) {
		const promptEntry = entries[idx[k]];
		const text = lib.userPromptText(promptEntry);
		const turn = entries.slice(idx[k] + 1, k + 1 < idx.length ? idx[k + 1] : entries.length);
		if (lib.isJournalCommand(text)) continue;
		const prompt = lib.userPromptHasImage(promptEntry) ? `${text}\n\n_[${ctx.labels.image}]_` : text;
		chunks.push(lib.renderPrompt(lib.redactSecrets(prompt, ctx.config.redact), chunks.length > 0));
		for (const e of turn) {
			if (e.type !== 'assistant') continue;
			for (const b of e.message?.content ?? []) {
				if (b?.type !== 'tool_use') continue;
				const r = results.get(b.id);
				if (!r || r.block.is_error) continue;
				if (b.name === 'AskUserQuestion') {
					const block = lib.renderQuestions(b.input, r.entry.toolUseResult ?? (typeof r.block.content === 'string' ? r.block.content : ''), ctx.labels);
					if (block) chunks.push(block);
				}
				if (b.name === 'ExitPlanMode') {
					approvedPlan = r.entry.toolUseResult?.plan ?? b.input?.plan ?? approvedPlan;
					chunks.push(`_${ctx.labels.planValidated} — [@@PLAN@@](@@PLAN@@)_`);
				}
			}
		}
		const interrupted = turn.some((e) => e.type === 'user' && /\[Request interrupted/.test(JSON.stringify(e.message?.content ?? '')));
		const blocks = redactBlocks(ctx, lib.extractAssistantBlocks(turn, verbosity));
		const lastTs = [...turn].reverse().find((e) => e.type === 'assistant' && e.timestamp)?.timestamp;
		// No quota history in a transcript: model and effort only.
		const used = lib.turnModels(turn);
		const usage = ctx.config.usage === false ? '' : lib.renderUsageLine({ phase: 'end', models: used.models, effort: used.effort }, ctx.labels);
		chunks.push(lib.renderReply({ time: lib.localTime(lastTs ? new Date(lastTs) : new Date()), blocks, files: lib.turnTouchedFiles(turn, ctx.root, ctx.excludeDirs), interrupted: interrupted && blocks.length > 0, labels: ctx.labels, usage }));
		chunks.push(...notes.filter((n) => n.turn === k).map((n) => n.text));
	}

	const featureTitle = title ?? (approvedPlan ? planTitle(approvedPlan) : `${ctx.labels.draft} ${sid.slice(0, 8)}`);
	const names = listJournalNames(ctx).filter((n) => n !== existing);
	const parsedExisting = existing ? lib.parseJournalFileName(existing) : null;
	const baseSlug = slugArg ? lib.slugify(slugArg, 99) : approvedPlan || title ? lib.slugify(featureTitle) : lib.draftSlug(sid);
	const slug = lib.uniqueSlug(baseSlug, names);
	const name = lib.journalFileName(parsedExisting?.date ?? date, parsedExisting?.seq ?? lib.nextSeq(names, date), slug);
	if (existing && existing !== name) fs.rmSync(path.join(ctx.dir, existing));
	const planName = lib.planFileName(slug);
	let header = lib.renderHeader({ title: lib.shortTitle(featureTitle), sessionId: sid, date, machine: m, labels: ctx.labels });
	if (approvedPlan) header = lib.setPlanLink(header, planName, ctx.labels);
	const body = chunks.join('\n\n').replaceAll('@@PLAN@@', planName);
	write(path.join(ctx.dir, name), `${header}\n${lib.renderSessionHeading({ date, sessionId: sid, machine: m, labels: ctx.labels })}\n\n${body}${extras ? `\n\n${extras}` : ''}\n`);
	if (approvedPlan) write(path.join(ctx.dir, planName), `> ${ctx.labels.journal} : [${name}](${name})\n\n${lib.normalizeText(approvedPlan)}\n`);
	process.stdout.write(`${rel(ctx, name)}${approvedPlan ? `\n${rel(ctx, planName)}` : ''}\n`);
	if (extras) process.stderr.write('backfill: content appended after the last exchange (synthesis…) preserved\n');
}

/**
 * Diagnostic hook: records what an agent hands its hooks (payload, cwd, relevant env, a copy of the
 * transcript and the artifacts listing) into `.agents/journal-dump/`, to calibrate an agent adapter on
 * real data. Never blocks: answers `allow` to a PreToolUse, `{}` otherwise.
 * @param {string[]} args
 */
function cmdDump(args) {
	const event = args.find((a) => !a.startsWith('--')) ?? 'unknown';
	const raw = readStdin();
	/** @type {any} */
	let input = {};
	try {
		input = raw.trim() ? JSON.parse(raw) : {};
	} catch {
		input = { unparsed: raw.slice(0, 20000) };
	}
	const root = (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || projectRoot(input);
	const out = path.join(root, '.agents', 'journal-dump');
	const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${event}`;
	try {
		const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /PLUGIN|ANTIGRAVITY|GEMINI|AGENT|CLAUDE|^PWD$|^HOME$|^USERPROFILE$/i.test(k)));
		const transcript = input.transcriptPath ?? input.transcript_path;
		let artifacts = null;
		if (input.artifactDirectoryPath) {
			try {
				artifacts = fs.readdirSync(input.artifactDirectoryPath, { recursive: true }).map(String);
			} catch (err) {
				artifacts = String(err);
			}
		}
		write(path.join(out, `${stamp}.json`), `${JSON.stringify({ event, argv: process.argv.slice(2), cwd: process.cwd(), scriptDir: import.meta.dirname, env, artifacts, input }, null, '\t')}\n`);
		if (transcript && fs.existsSync(transcript)) fs.copyFileSync(transcript, path.join(out, `${stamp}.transcript${path.extname(transcript) || '.txt'}`));
	} catch (err) {
		logError(root, err, { cmd: 'dump', event });
	}
	process.stdout.write(event === 'PreToolUse' ? '{"decision":"allow"}\n' : '{}\n');
}

const HELP = `journal.mjs — Claude Code conversation journal (github.com/appynamic/ai-dev-skills)

Hooks (JSON on stdin): session | prompt | stop | tool | precommit   [--agent claude|antigravity]
CLI:
  note [--sync]               appends a dated synthesis (markdown on stdin) to the session's journal
  sync                        appends the exchanges missing from the journal(s), read from the transcript
  status                      journal/plan/verbosity of the current session (JSON)
  rename <title> [--slug s]   renames the session's journal (date + NNN kept)
  use <slug>                  attaches the session to an existing journal
  pause | resume              suspends / resumes journaling for the session
  discard                     deletes the session's draft and stops journaling it (resume to undo)
  verbosity <level> [--web]   final | text | text+tools
  table                       markdown table of staged files
  backfill <transcript.jsonl> [--title t] [--slug s] [--verbosity v] [--force]
  autotitle                   names the session's draft with a model-suggested title (autoTitle in the config)
  dump <event>               diagnostic hook: saves payload/env/transcript to .agents/journal-dump/
Common options: --session <id> (default: $CLAUDE_CODE_SESSION_ID or $ANTIGRAVITY_CONVERSATION_ID), --agent claude|antigravity,
  --repo <path> (session opened above several repos; default: the current folder's), --transcript <file.jsonl> (note, sync)
`;

// ─── Main ─────────────────────────────────────────────────────────────────────

const HOOKS = new Set(['session', 'prompt', 'stop', 'tool', 'precommit']);

async function main() {
	const [cmd = 'help', ...args] = process.argv.slice(2);
	if (cmd === 'dump') return cmdDump(args);
	const agentFlag = takeFlag(args, '--agent');
	// Set for the auto-title model call: a `claude -p` loading this plugin must not journal itself.
	if (HOOKS.has(cmd) && process.env.CLAUDE_JOURNAL_DISABLED) {
		if (agentFlag === 'antigravity') process.stdout.write(cmd === 'precommit' ? '{"decision":"allow"}\n' : '{}\n');
		return;
	}
	if (HOOKS.has(cmd)) {
		/** @type {any} */
		let input = {};
		const raw = readStdin();
		try {
			input = raw.trim() ? JSON.parse(raw) : {};
		} catch (err) {
			logError(projectRoot(), err, raw.slice(0, 2000));
			if (detectAgent(agentFlag) === 'antigravity') process.stdout.write(cmd === 'precommit' ? '{"decision":"allow"}\n' : '{}\n');
			return;
		}
		const agent = detectAgent(agentFlag, input);
		if (agent === 'antigravity') {
			// PreInvocation fires before every model call: only the first one of a turn carries a new prompt.
			if (cmd === 'prompt' && input.invocationNum !== 0) return void process.stdout.write('{}\n');
			/** @type {Record<string, unknown>} */
			let out = {};
			try {
				out = await hookAntigravity(cmd, context(input, agent), input);
			} catch (err) {
				logError(projectRoot(input), err, { cmd, conversation: input.conversationId });
			}
			// Antigravity reads a JSON answer; for a PreToolUse anything but `deny` lets the tool run.
			process.stdout.write(`${JSON.stringify(cmd === 'precommit' && out.decision !== 'deny' ? { decision: 'allow' } : out)}\n`);
			return;
		}
		const repos = workspaceRepos(input);
		if (repos.length) {
			try {
				hookWorkspace(cmd, repos, input);
			} catch (err) {
				logError(repos[0], err, { cmd, session: input.session_id });
			}
			return;
		}
		const ctx = context(input, agent);
		try {
			const sid = /** @type {any} */ (input).session_id;
			if (cmd !== 'session' && sid && isDiscarded(ctx, sid)) return;
			if (cmd === 'session') await hookSession(ctx, input);
			else if (cmd === 'prompt') hookPrompt(ctx, input);
			else if (cmd === 'stop') hookStop(ctx, input);
			else if (cmd === 'tool') hookTool(ctx, input);
			else if (cmd === 'precommit') hookPrecommit(ctx, input);
		} catch (err) {
			logError(ctx.root, err, { cmd, session: /** @type {any} */ (input).session_id });
		}
		return;
	}
	if (cmd === 'help' || cmd === '--help') return void process.stdout.write(HELP);
	/** @type {Ctx} */
	let ctx;
	try {
		ctx = context(undefined, detectAgent(agentFlag), cliRoot(takeFlag(args, '--repo')));
	} catch (err) {
		process.stderr.write(`journal: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 1;
		return;
	}
	try {
		// Pausing, resuming or discarding is about the conversation, whichever repos it reaches.
		if (['pause', 'resume', 'discard'].includes(cmd)) {
			const sid = sessionFrom([...args]);
			for (const other of syncContexts(ctx).ctxs.slice(1)) {
				if (cmd === 'discard' ? !findJournal(other, sid) : cmd === 'resume' ? !isDiscarded(other, sid) && !lib.isPaused(read(path.join(other.dir, findJournal(other, sid) ?? '')), sid) : !findJournal(other, sid)) continue;
				if (cmd === 'discard') cmdDiscard(other, [...args]);
				else cmdPause(other, [...args], cmd === 'pause');
			}
		}
		if (cmd === 'note') cmdNote(ctx, args);
		else if (cmd === 'sync') cmdSync(ctx, args);
		else if (cmd === 'status') cmdStatus(ctx, args);
		else if (cmd === 'rename') cmdRename(ctx, args);
		else if (cmd === 'use') cmdUse(ctx, args);
		else if (cmd === 'pause') cmdPause(ctx, args, true);
		else if (cmd === 'resume') cmdPause(ctx, args, false);
		else if (cmd === 'discard') cmdDiscard(ctx, args);
		else if (cmd === 'verbosity') cmdVerbosity(ctx, args);
		else if (cmd === 'table') cmdTable(ctx);
		else if (cmd === 'backfill') cmdBackfill(ctx, args);
		else if (cmd === 'autotitle') cmdAutotitle(ctx, args);
		else if (cmd === 'usageprobe') cmdUsageProbe(ctx, args);
		else process.stdout.write(HELP);
	} catch (err) {
		// Detached from any terminal when a hook started it: the error log is the only witness.
		if (cmd === 'autotitle' || cmd === 'usageprobe') logError(ctx.root, err, { cmd });
		process.stderr.write(`journal: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 1;
	}
}

await main();
