#!/usr/bin/env node
// @ts-check
// Sets up the journal plugin (https://github.com/appynamic/ai-dev-skills) in the current git
// project. Hooks themselves need NO setup — they load automatically once the plugin is enabled
// (hooks/hooks.json, via ${CLAUDE_PLUGIN_ROOT}). This script only touches what a plugin cannot
// wire up by itself:
//   node install.mjs [--target claude|antigravity|both] [--dry-run] [--check] [--uninstall] [--hooks-only]
//          [--dir <path>] [--project <name>] [--verbosity <final|text|text+tools>] [--verbosity-web <…>]
//   node install.mjs --cloud-snippet   (prints the setup script for cloud environments with several repos)
//   node install.mjs --statusline [--uninstall]   (user level, Claude Code: quotas for the usage lines)
// --target antigravity keeps the config in .agents/ and the agent instructions in AGENTS.md (the
// Antigravity plugin loads its hooks from plugins/journal/hooks.json, as Claude Code does from hooks/).
// A `--dir` outside the repo (network share, Google Drive…) goes to the git-ignored
// .claude/journal.config.local.json — its absolute path is per machine; `--project` is shared.
// Idempotent and reversible: every file written is delimited by markers, or is a config file
// merged non-destructively, so --uninstall removes exactly what install added — and never
// touches the journals themselves.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOUD_RUNTIME_DIR, CLOUD_RUNTIME_FILES, cloudHookProblems, cloudSetupSnippet, cloudPluginProblems, defenderExclusionCommand, pluginInstallProblems, resolveJournalDir, withCloudHooks, withCloudPlugin } from './journal-lib.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(SCRIPT_DIR, '..');
const TEMPLATES = path.join(SKILL_DIR, 'templates');
/**
 * What differs between agents: where the project config lives and which instructions file the agent reads.
 * @typedef {{ name: string, configDir: string, memoryFile: string, section: string, ignore: string[] }} Target
 */
/** @type {Record<string, Target>} */
export const TARGETS = {
	claude: { name: 'claude', configDir: '.claude', memoryFile: 'CLAUDE.md', section: 'claude-md-section.md', ignore: ['.claude/settings.local.json'] },
	antigravity: { name: 'antigravity', configDir: '.agents', memoryFile: 'AGENTS.md', section: 'agents-md-section.md', ignore: ['.agents/journal-state.json', '.agents/journal-dump/'] },
};

/** @param {string} [configDir] */
function hookScriptRel(configDir = '.claude') {
	return `${configDir}/journal-git-hook.mjs`;
}

/**
 * Config dirs of the OTHER agents' installs still present in the project (their hook script or
 * config): shared pieces — the prepare-commit-msg block, core.hooksPath, package.json prepare —
 * must survive uninstalling one agent while another still journals.
 * @param {string} root @param {string} [configDir]
 */
function otherInstalls(root, configDir = '.claude') {
	return Object.values(TARGETS)
		.map((t) => t.configDir)
		.filter((d) => d !== configDir && ['journal-git-hook.mjs', 'journal.config.json'].some((f) => fs.existsSync(path.join(root, d, f))));
}

/**
 * Per-agent markers for .gitattributes/.gitignore, so Claude Code and Antigravity installs coexist.
 * @param {Target} t
 */
function targetMarkers(t) {
	return { start: `# journal-skill:${t.name}:start`, end: `# journal-skill:${t.name}:end` };
}

/**
 * Pre-coexistence installs wrote ONE shared `# journal-skill:start/end` block: rename it to the
 * markers of the agent whose paths it holds, so a later install of the other agent leaves it alone.
 * @param {string} text
 */
function migrateLegacyBlock(text) {
	const re = new RegExp(`(^|\\n)${escapeRe(BLOCK_START)}\\n([\\s\\S]*?)${escapeRe(BLOCK_END)}(?=\\n|$)`);
	const m = re.exec(text);
	if (!m) return text;
	const owner = Object.values(TARGETS).find((t) => m[2].includes(`${t.configDir}/`)) ?? TARGETS.claude;
	const { start, end } = targetMarkers(owner);
	return `${text.slice(0, m.index)}${m[1]}${start}\n${m[2]}${end}${text.slice(m.index + m[0].length)}`;
}
const PREPARE_CMD = 'git config core.hooksPath .githooks';
const BLOCK_START = '# journal-skill:start';
const BLOCK_END = '# journal-skill:end';
const MD_START = '<!-- journal:start -->';
const MD_END = '<!-- journal:end -->';

/** @typedef {{ dryRun?: boolean, quiet?: boolean }} Opts */

/** @param {string} root @param {string[]} args */
function git(root, args) {
	return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** @param {string} root @param {string[]} args */
function tryGit(root, args) {
	try {
		return git(root, args);
	} catch {
		return null;
	}
}

/** @param {string} file */
function read(file) {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

/** Keeps the file's existing line endings (e.g. a CRLF package.json on Windows). @param {string} file @param {string} content @param {string | null} previous */
function writeKeepingEol(file, content, previous) {
	const lf = content.replace(/\r\n/g, '\n');
	const out = previous?.includes('\r\n') ? lf.replace(/\n/g, '\r\n') : lf;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, out, 'utf8');
}

/** @param {string} root @param {Target} t */
function projectConfigPath(root, t) {
	return path.join(root, t.configDir, 'journal.config.json');
}

/** Per-machine overrides (git-ignored): where a `dir` outside the repo — whose absolute path differs per OS — goes. @param {string} root @param {Target} t */
function localConfigPath(root, t) {
	return path.join(root, t.configDir, 'journal.config.local.json');
}

/** @param {string} file */
function readJson(file) {
	try {
		return JSON.parse(read(file) ?? '{}');
	} catch {
		return {};
	}
}

/** @param {string} root @param {Target} t */
function loadConfig(root, t) {
	return readJson(projectConfigPath(root, t));
}

/** Shared config with this machine's overrides on top, as journal.mjs sees it. @param {string} root @param {Target} t */
function effectiveConfig(root, t) {
	return { ...loadConfig(root, t), ...readJson(localConfigPath(root, t)) };
}

/**
 * @param {string} text @param {string} start @param {string} end @param {string | null} block null removes it
 */
function upsertBlock(text, start, end, block) {
	const re = new RegExp(`\\n*${escapeRe(start)}[\\s\\S]*?${escapeRe(end)}\\n?`);
	const m = re.exec(text);
	// A block at the very top leaves nothing behind (no leading blank line, which would grow each run).
	const removed = !m ? text : m.index === 0 ? text.slice(m[0].length).replace(/^\n+/, '') : `${text.slice(0, m.index)}\n${text.slice(m.index + m[0].length)}`;
	const stripped = removed.replace(/\n{3,}$/, '\n\n');
	if (block === null) return stripped.replace(/\n+$/, '\n');
	const base = stripped.replace(/\n+$/, '');
	return `${base}${base ? '\n\n' : ''}${start}\n${block.replace(/\n+$/, '')}\n${end}\n`;
}

/** @param {string} s */
function escapeRe(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {Opts} opts @param {string} msg */
function log(opts, msg) {
	if (!opts.quiet) process.stdout.write(`${msg}\n`);
}

/**
 * @param {string} file @param {string} next @param {Opts} opts @param {string} label
 * @returns {boolean} changed
 */
function apply(file, next, opts, label) {
	const prev = read(file);
	// On uninstall, a file left empty was created by install: remove it rather than leave a blank file.
	if (/** @type {any} */ (opts).uninstall && prev !== null && !next.trim()) {
		log(opts, `  - ${label}${opts.dryRun ? ' (dry-run)' : ''}`);
		if (!opts.dryRun) fs.rmSync(file);
		return true;
	}
	if ((prev ?? '').replace(/\r\n/g, '\n') === next.replace(/\r\n/g, '\n')) {
		log(opts, `  = ${label}`);
		return false;
	}
	log(opts, `  ${prev === null ? '+' : '~'} ${label}${opts.dryRun ? ' (dry-run)' : ''}`);
	if (!opts.dryRun) writeKeepingEol(file, next, prev);
	return true;
}

// ─── git hook ─────────────────────────────────────────────────────────────────

/**
 * Where the one-line hook invocation must live without disabling hooks the repo already has:
 * an existing core.hooksPath (husky…) wins; active hooks in .git/hooks keep .git/hooks;
 * otherwise a versioned .githooks/ is created and wired with core.hooksPath.
 * @param {string} root
 */
function resolveHookDir(root) {
	const hooksPath = tryGit(root, ['config', '--get', 'core.hooksPath']);
	if (hooksPath) {
		const abs = path.resolve(root, hooksPath);
		// husky v9 points core.hooksPath at .husky/_ (generated); user hooks live one level up.
		const dir = path.basename(abs) === '_' && fs.existsSync(path.join(path.dirname(abs), '_')) ? path.dirname(abs) : abs;
		return { dir, setHooksPath: false };
	}
	const gitDir = tryGit(root, ['rev-parse', '--git-dir']);
	const legacy = gitDir ? path.resolve(root, gitDir, 'hooks') : null;
	const active = legacy && fs.existsSync(legacy) ? fs.readdirSync(legacy).filter((f) => !f.endsWith('.sample')) : [];
	if (legacy && active.length) return { dir: legacy, setHooksPath: false };
	return { dir: path.join(root, '.githooks'), setHooksPath: true };
}

/**
 * Writes the self-contained trailer logic at `<configDir>/journal-git-hook.mjs` (committed with the
 * project — a git hook must work on any machine, whether or not the plugin is installed there),
 * then wires a one-line invocation into whatever hook location `resolveHookDir` picked. Also
 * called by the SessionStart hook (`{ quiet: true }`): on Claude Code web the clone never ran
 * a package manager's install step.
 * @param {string} root @param {Opts & { uninstall?: boolean, configDir?: string }} [opts]
 */
export function installGitHook(root, opts = {}) {
	if (!tryGit(root, ['rev-parse', '--git-dir'])) return;
	const scriptRel = hookScriptRel(opts.configDir);
	const scriptFile = path.join(root, scriptRel);
	if (opts.uninstall) {
		if (read(scriptFile) !== null) {
			log(opts, `  - ${scriptRel}${opts.dryRun ? ' (dry-run)' : ''}`);
			if (!opts.dryRun) fs.rmSync(scriptFile);
		}
	} else {
		apply(scriptFile, read(path.join(TEMPLATES, 'journal-git-hook.mjs')) ?? '', opts, scriptRel);
	}

	const { dir, setHooksPath } = resolveHookDir(root);
	const file = path.join(dir, 'prepare-commit-msg');
	const label = path.relative(root, file).split(path.sep).join('/') || file;
	const prev = read(file);
	// A marked block (like .gitattributes/.gitignore/CLAUDE.md below), not a single suffixed line:
	// our comment lines need removing on uninstall too, and an existing hook (husky…) may have its
	// own unrelated comments that must NOT be mistaken for ours.
	// Agent-agnostic (runs whichever of .claude/ and .agents/ scripts exist): a Claude Code session and
	// an Antigravity conversation both re-install it, and must write the very same bytes.
	const block = read(path.join(TEMPLATES, 'prepare-commit-msg')) ?? 'node "$(git rev-parse --show-toplevel)/.claude/journal-git-hook.mjs" "$@"';
	// Another agent still journals here: its scripts need the shared block (and core.hooksPath).
	if (opts.uninstall && otherInstalls(root, opts.configDir).length) return;
	const base = prev !== null ? prev.replace(/\r\n/g, '\n') : '';
	const shebangMatch = base.match(/^#!.*\n?/);
	const shebang = shebangMatch ? shebangMatch[0] : '#!/bin/sh\n';
	const rest = shebangMatch ? base.slice(shebangMatch[0].length) : base;
	const nextRest = upsertBlock(rest, BLOCK_START, BLOCK_END, opts.uninstall ? null : block);
	if (opts.uninstall && !nextRest.trim()) {
		if (prev === null) return;
		log(opts, `  - ${label}${opts.dryRun ? ' (dry-run)' : ''}`);
		if (!opts.dryRun) {
			fs.rmSync(file);
			// .githooks is the dir install creates; any other hooksPath (husky…) belongs to the repo.
			const ours = path.resolve(root, '.githooks');
			if (path.resolve(dir) === ours && fs.existsSync(ours) && !fs.readdirSync(ours).length) fs.rmdirSync(ours);
			if (tryGit(root, ['config', '--get', 'core.hooksPath']) === '.githooks' && !fs.existsSync(ours)) {
				tryGit(root, ['config', '--unset', 'core.hooksPath']);
				log(opts, '  - git config core.hooksPath');
			}
		}
		void setHooksPath;
		return;
	}
	const next = shebang + nextRest;
	const changed = apply(file, next, { ...opts, quiet: opts.quiet }, label);
	if (opts.dryRun || opts.uninstall) return;
	// Force LF: a CRLF shebang (`/bin/sh^M`) breaks the hook on macOS/Linux.
	if (changed) fs.writeFileSync(file, next.replace(/\r\n/g, '\n'), 'utf8');
	try {
		fs.chmodSync(file, 0o755);
	} catch {
		// chmod is a no-op on Windows filesystems
	}
	if (setHooksPath && tryGit(root, ['config', '--get', 'core.hooksPath']) !== '.githooks') {
		tryGit(root, ['config', 'core.hooksPath', '.githooks']);
		log(opts, '  ~ git config core.hooksPath .githooks');
	}
	// Windows has core.filemode=false: the executable bit only reaches the Mac through the index,
	// so the hook is staged with +x — otherwise git on macOS silently ignores it (mode 100644).
	if (!label.startsWith('.git/') && !path.isAbsolute(label)) {
		const tracked = tryGit(root, ['ls-files', '--error-unmatch', label]) !== null;
		if (tracked) tryGit(root, ['update-index', '--chmod=+x', label]);
		else if (!opts.quiet) {
			tryGit(root, ['add', '--chmod=+x', '--', label]);
			log(opts, `  ~ git add --chmod=+x ${label}`);
		}
	}
}

// ─── text files ───────────────────────────────────────────────────────────────

/** @typedef {ReturnType<typeof resolveJournalDir>} JournalDir */

/** @param {string} root @param {JournalDir} jd @param {Target} t @param {Opts & { uninstall?: boolean }} opts */
function installGitattributes(root, jd, t, opts) {
	const file = path.join(root, '.gitattributes');
	const prev = migrateLegacyBlock((read(file) ?? '').replace(/\r\n/g, '\n'));
	const { start, end } = targetMarkers(t);
	const block = ['.githooks/* text eol=lf', `${hookScriptRel(t.configDir)} text eol=lf`, `${t.configDir}/journal.config.json text eol=lf`, ...(jd.dirRel ? [`${jd.dirRel}/*.md text eol=lf`] : [])].join('\n');
	const next = upsertBlock(prev, start, end, opts.uninstall ? null : block);
	if (opts.uninstall && !next.trim() && read(file) !== null) {
		log(opts, `  - .gitattributes${opts.dryRun ? ' (dry-run)' : ''}`);
		if (!opts.dryRun) fs.rmSync(file);
		return;
	}
	apply(file, next, opts, '.gitattributes');
}

/** @param {string} root @param {Target} t @param {Opts & { uninstall?: boolean }} opts */
function installGitignore(root, t, opts) {
	const file = path.join(root, '.gitignore');
	const prev = migrateLegacyBlock((read(file) ?? '').replace(/\r\n/g, '\n'));
	const { start, end } = targetMarkers(t);
	// settings.local.json holds machine-specific permissions and absolute paths: a `git add .claude`
	// must not sweep it in next to journal.config.json (which IS meant to be shared/committed).
	// journal-discarded is per-machine session state (ids of sessions dropped with `discard`), like
	// journal-state.json (Antigravity: last journaled step per conversation) and journal-autotitled
	// (sessions whose draft already got its auto-title attempt).
	// journal-state.json is listed for every agent: Antigravity falls back to .claude/ when only
	// Claude Code was set up (journal.mjs configDirFor).
	const outside = upsertBlock(prev, start, end, null);
	const cd = t.configDir;
	const wanted = [...new Set([...t.ignore, `${cd}/journal.config.local.json`, `${cd}/journal-errors.log`, `${cd}/journal-discarded`, `${cd}/journal-autotitled`, `${cd}/journal-state.json`])].filter((l) => !outside.split('\n').some((x) => x.trim() === l));
	const next = upsertBlock(prev, start, end, opts.uninstall || !wanted.length ? null : wanted.join('\n'));
	if (!opts.uninstall && !wanted.length && !prev.includes(start)) return log(opts, '  = .gitignore');
	apply(file, next, opts, '.gitignore');
}

/** @param {string} root @param {boolean} usesGithooksDir @param {Opts & { uninstall?: boolean, configDir?: string }} opts */
function installPackageJson(root, usesGithooksDir, opts) {
	// The other agent's install still relies on core.hooksPath being re-set on each fresh clone.
	if (opts.uninstall && otherInstalls(root, opts.configDir).length) return log(opts, '  = package.json (prepare, still used by another agent)');
	const file = path.join(root, 'package.json');
	const prev = read(file);
	if (prev === null) return;
	const pkg = JSON.parse(prev);
	const indent = prev.match(/^\{\r?\n([ \t]+)/)?.[1] ?? '\t';
	const current = pkg.scripts?.prepare ?? '';
	let prepare = current
		.split(/\s*&&\s*/)
		.filter((/** @type {string} */ s) => s && s !== PREPARE_CMD)
		.join(' && ');
	// Only needed when we own .githooks/: core.hooksPath is local git config, lost on every fresh
	// clone. When an existing hooksPath (husky…) is reused instead, that tool already re-sets it.
	if (!opts.uninstall && usesGithooksDir) prepare = prepare ? `${prepare} && ${PREPARE_CMD}` : PREPARE_CMD;
	if (prepare === current) return log(opts, '  = package.json (prepare)');
	pkg.scripts ??= {};
	if (prepare) pkg.scripts.prepare = prepare;
	else delete pkg.scripts.prepare;
	apply(file, `${JSON.stringify(pkg, null, indent)}\n`, opts, 'package.json (prepare)');
}

/** CLAUDE.md for Claude Code, AGENTS.md for Antigravity. @param {string} root @param {JournalDir} jd @param {Target} t @param {Opts & { uninstall?: boolean }} opts */
function installMemoryFile(root, jd, t, opts) {
	const file = path.join(root, t.memoryFile);
	const prev = read(file);
	if (prev === null && opts.uninstall) return;
	const section = (read(path.join(TEMPLATES, t.section)) ?? '').replaceAll('{{dir}}', jd.label).replace(/\r\n/g, '\n');
	const next = upsertBlock((prev ?? '').replace(/\r\n/g, '\n'), MD_START, MD_END, opts.uninstall ? null : section);
	apply(file, next, opts, `${t.memoryFile} (section Journal)`);
}

/** @param {JournalDir} jd @param {Opts & { uninstall?: boolean }} opts */
function installJournalsReadme(jd, opts) {
	if (opts.uninstall) return;
	const file = path.join(jd.dir, 'README.md');
	const label = jd.external ? file : `${jd.dirRel}/README.md`;
	if (read(file) !== null) return log(opts, `  = ${label}`);
	apply(file, (read(path.join(TEMPLATES, 'journals-README.md')) ?? '').replaceAll('{{dir}}', jd.label), opts, label);
}

/**
 * Project-level overrides — shared/committed, unlike settings.local.json. A `dir` outside the repo
 * is machine-specific (`G:\…` on Windows, `~/Library/CloudStorage/…` on Mac): it goes to the
 * git-ignored local config instead, and is dropped from the shared one.
 * @param {string} root @param {Target} t @param {Opts & { uninstall?: boolean, dir?: string, project?: string, verbosity?: string, verbosityWeb?: string }} opts
 */
function installConfig(root, t, opts) {
	const file = projectConfigPath(root, t);
	const localFile = localConfigPath(root, t);
	const sharedLabel = `${t.configDir}/journal.config.json`;
	const localLabel = `${t.configDir}/journal.config.local.json`;
	if (opts.uninstall) {
		for (const [f, label] of [[file, sharedLabel], [localFile, localLabel]]) {
			if (read(f) === null) continue;
			log(opts, `  - ${label}${opts.dryRun ? ' (dry-run)' : ''}`);
			if (!opts.dryRun) fs.rmSync(f);
		}
		return;
	}
	if (!opts.dir && opts.project === undefined && !opts.verbosity && !opts.verbosityWeb) return;
	const cfg = loadConfig(root, t);
	const external = opts.dir ? resolveJournalDir(root, { dir: opts.dir }, os.homedir()).external : false;
	if (opts.dir && !external) cfg.dir = opts.dir;
	if (external) delete cfg.dir;
	if (opts.project !== undefined) cfg.project = opts.project;
	if (opts.verbosity || opts.verbosityWeb) cfg.verbosity = { ...(typeof cfg.verbosity === 'object' ? cfg.verbosity : {}), ...(opts.verbosity ? { default: opts.verbosity } : {}), ...(opts.verbosityWeb ? { web: opts.verbosityWeb } : {}) };
	if (Object.keys(cfg).length || read(file) !== null) apply(file, `${JSON.stringify(cfg, null, '\t')}\n`, opts, sharedLabel);
	if (!opts.dir) return;
	const local = readJson(localFile);
	if (external) local.dir = opts.dir;
	else delete local.dir;
	if (Object.keys(local).length || read(localFile) !== null) apply(localFile, Object.keys(local).length ? `${JSON.stringify(local, null, '\t')}\n` : '', { ...opts, uninstall: !Object.keys(local).length }, localLabel);
}

/**
 * Committed .claude/settings.json: declares the marketplace and enables the plugin, so a Claude Code
 * web session (fresh clone, no user-scope install) loads the hooks too. Other keys are kept.
 * @param {string} root @param {Opts & { uninstall?: boolean }} opts
 */
function installSettings(root, opts) {
	const file = path.join(root, '.claude', 'settings.json');
	const prev = read(file);
	if (prev === null && opts.uninstall) return;
	let settings;
	try {
		settings = JSON.parse(prev ?? '{}');
	} catch {
		return log(opts, '  ⚠ .claude/settings.json is not valid JSON: left as is (plugin not enabled for Claude Code web)');
	}
	const next = withCloudHooks(withCloudPlugin(settings, opts.uninstall), opts.uninstall);
	const indent = prev?.match(/^\{\r?\n([ \t]+)/)?.[1] ?? '\t';
	const text = Object.keys(next).length ? `${JSON.stringify(next, null, indent)}\n` : '';
	if (prev !== null && JSON.stringify(next) === JSON.stringify(settings)) return log(opts, '  = .claude/settings.json (plugin enabled)');
	apply(file, text, opts, '.claude/settings.json (plugin enabled + cloud hooks)');
}

/**
 * Cloud sessions don't install plugins: the hooks in settings.json run this committed copy of the
 * runtime instead. Re-running install refreshes it after a plugin update (--check flags drift).
 * @param {string} root @param {Opts & { uninstall?: boolean }} opts
 */
function installCloudRuntime(root, opts) {
	for (const rel of CLOUD_RUNTIME_FILES) {
		const dest = path.join(root, CLOUD_RUNTIME_DIR, rel);
		if (path.resolve(dest) === path.resolve(SCRIPT_DIR, rel)) continue;
		const src = opts.uninstall ? '' : (read(path.join(SCRIPT_DIR, rel)) ?? '');
		if (opts.uninstall && read(dest) === null) continue;
		if (!opts.uninstall && !opts.dryRun) fs.mkdirSync(path.dirname(dest), { recursive: true });
		apply(dest, src, opts, `${CLOUD_RUNTIME_DIR}/${rel} (cloud runtime)`);
	}
	if (opts.uninstall && !opts.dryRun) {
		for (const d of [path.join(root, CLOUD_RUNTIME_DIR, 'agents'), path.join(root, CLOUD_RUNTIME_DIR)]) {
			try {
				fs.rmdirSync(d);
			} catch {}
		}
	}
}

/** @param {string} root */
function cloudRuntimeProblems(root) {
	const problems = [];
	for (const rel of CLOUD_RUNTIME_FILES) {
		const cur = read(path.join(root, CLOUD_RUNTIME_DIR, rel));
		const ref = read(path.join(SCRIPT_DIR, rel));
		if (cur === null) problems.push(`${CLOUD_RUNTIME_DIR}/${rel} missing: cloud sessions won't journal → run install.mjs`);
		else if (ref !== null && cur.replace(/\r\n/g, '\n') !== ref.replace(/\r\n/g, '\n')) problems.push(`${CLOUD_RUNTIME_DIR}/${rel} differs from the installed plugin (outdated?) → run install.mjs`);
	}
	return problems;
}

// ─── status line (user level) ─────────────────────────────────────────────────

function claudeUserDir() {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * Claude Code hooks never receive the subscription quotas; the status line input does
 * (`rate_limits`). Installs templates/journal-statusline.mjs in the user's Claude config dir and
 * points `statusLine` at it — user level, since quotas are per account, not per project. A status
 * line already configured is kept: its command goes to journal-statusline.json and still renders.
 * @param {Opts & { uninstall?: boolean }} opts
 */
function installStatusline(opts) {
	const dir = claudeUserDir();
	const script = path.join(dir, 'journal-statusline.mjs');
	const chainFile = path.join(dir, 'journal-statusline.json');
	const settingsFile = path.join(dir, 'settings.json');
	const prev = read(settingsFile);
	let settings;
	try {
		settings = JSON.parse(prev ?? '{}');
	} catch {
		return log(opts, `  ⚠ ${settingsFile} is not valid JSON: status line left as is`);
	}
	const indent = prev?.match(/^\{\r?\n([ \t]+)/)?.[1] ?? '  ';
	const current = settings.statusLine;
	const ours = typeof current?.command === 'string' && current.command.includes('journal-statusline.mjs');
	if (opts.uninstall) {
		if (ours) {
			const chain = readJson(chainFile).chain;
			if (typeof chain === 'string' && chain) settings.statusLine = { ...current, command: chain };
			else delete settings.statusLine;
			apply(settingsFile, `${JSON.stringify(settings, null, indent)}\n`, opts, `${settingsFile} (statusLine)`);
		}
		for (const f of [script, chainFile, path.join(dir, 'journal-usage.json')]) {
			if (read(f) === null) continue;
			log(opts, `  - ${f}${opts.dryRun ? ' (dry-run)' : ''}`);
			if (!opts.dryRun) fs.rmSync(f);
		}
		return;
	}
	apply(script, read(path.join(TEMPLATES, 'journal-statusline.mjs')) ?? '', opts, script);
	if (ours) return log(opts, `  = ${settingsFile} (statusLine)`);
	if (typeof current?.command === 'string' && current.command.trim()) apply(chainFile, `${JSON.stringify({ chain: current.command }, null, '\t')}\n`, opts, `${chainFile} (previous status line, still rendered)`);
	settings.statusLine = { ...(current ?? {}), type: 'command', command: `node "${script.split(path.sep).join('/')}"` };
	apply(settingsFile, `${JSON.stringify(settings, null, indent)}\n`, opts, `${settingsFile} (statusLine)`);
}

// ─── check ────────────────────────────────────────────────────────────────────

/** @param {string} root @param {JournalDir} jd @param {Target} t */
function check(root, jd, t) {
	const problems = [];
	const scriptRel = hookScriptRel(t.configDir);
	const dirPaths = jd.dirRel ? [`${jd.dirRel}/README.md`, `${jd.dirRel}/2000-01-01--001-probe.md`, `${jd.dirRel}/plan-probe.md`] : [];
	const paths = [scriptRel, `${t.configDir}/journal.config.json`, '.githooks/prepare-commit-msg', ...dirPaths];
	for (const p of paths) {
		const hit = tryGit(root, ['check-ignore', '--no-index', '-v', p]);
		if (hit) problems.push(`git-ignored: ${p}  ←  ${hit}`);
	}
	if (jd.external) problems.push(...externalDirProblems(jd));
	if (jd.external && !readJson(localConfigPath(root, t)).dir) problems.push(`\`dir\` outside the repo is in the shared journal.config.json: move it to ${t.configDir}/journal.config.local.json (its path differs per machine)`);
	if (!read(path.join(root, scriptRel))) problems.push(`${scriptRel} missing`);
	for (const other of Object.values(TARGETS)) {
		if (other.name === t.name || read(projectConfigPath(root, other)) === null || read(projectConfigPath(root, t)) === null) continue;
		const key = (/** @type {any} */ c) => JSON.stringify([c.dir ?? 'docs/journals', c.project ?? '']);
		if (key(effectiveConfig(root, t)) !== key(effectiveConfig(root, other))) problems.push(`${t.configDir}/journal.config.json and ${other.configDir}/journal.config.json point to different journals (dir/project): align them so both agents journal in one place`);
	}
	const { dir } = resolveHookDir(root);
	const hook = read(path.join(dir, 'prepare-commit-msg'));
	if (!hook?.includes('# journal-skill')) problems.push(`git hook prepare-commit-msg missing (${path.relative(root, dir) || dir})`);
	else if (hook.includes('\r\n')) problems.push('git hook has CRLF line endings (breaks on Mac/Linux)');
	if (t.name === 'claude') {
		const local = tryGit(root, ['check-ignore', '-q', '--no-index', '.claude/settings.local.json']);
		if (local === null && fs.existsSync(path.join(root, '.claude', 'settings.local.json'))) problems.push('.claude/settings.local.json is not git-ignored (risk of committing it)');
		problems.push(...installScopeProblems(root));
		const settingsFile = path.join(root, '.claude', 'settings.json');
		const ignored = tryGit(root, ['check-ignore', '--no-index', '-v', '.claude/settings.json']);
		if (ignored) problems.push(`git-ignored: .claude/settings.json  ←  ${ignored}`);
		const settings = read(settingsFile) === null ? null : readJson(settingsFile);
		problems.push(...cloudPluginProblems(settings), ...cloudHookProblems(settings), ...cloudRuntimeProblems(root));
		const rtIgnored = tryGit(root, ['check-ignore', '--no-index', '-v', `${CLOUD_RUNTIME_DIR}/journal.mjs`]);
		if (rtIgnored) problems.push(`git-ignored: ${CLOUD_RUNTIME_DIR}/  ←  ${rtIgnored}`);
	}
	return problems;
}

/**
 * A share that is offline, or a Drive not yet synced/mounted, fails silently in the hooks (errors
 * only reach journal-errors.log): probe it for real. The base `dir` must already exist — creating
 * it would hide a typo or an unmounted volume (`/Volumes/…` would be created on the local disk).
 * @param {JournalDir} jd
 */
function externalDirProblems(jd) {
	if (!fs.existsSync(jd.base)) return [`journals dir not found: ${jd.base} (share offline, drive not mounted, or typo?)`];
	const probe = path.join(jd.base, `.journal-probe-${process.pid}`);
	try {
		fs.writeFileSync(probe, '');
		fs.rmSync(probe);
	} catch (err) {
		return [`journals dir not writable: ${jd.base} (${err instanceof Error ? err.message : String(err)})`];
	}
	return [];
}

/** @param {string} root */
function installScopeProblems(root) {
	const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const raw = read(path.join(configDir, 'plugins', 'installed_plugins.json'));
	let installed = null;
	try {
		installed = raw ? JSON.parse(raw) : null;
	} catch {}
	return pluginInstallProblems(installed, root, process.platform);
}

// ─── main ─────────────────────────────────────────────────────────────────────

/** @param {string[]} argv */
function parseArgs(argv) {
	/** @param {string} f */
	const val = (f) => {
		const i = argv.indexOf(f);
		return i === -1 ? undefined : argv[i + 1];
	};
	const levels = ['final', 'text', 'text+tools'];
	const verbosity = val('--verbosity');
	const verbosityWeb = val('--verbosity-web');
	for (const v of [verbosity, verbosityWeb]) if (v && !levels.includes(v)) throw new Error(`invalid verbosity: ${v} (${levels.join(' | ')})`);
	// `both`: switching between Claude Code and Antigravity on the same project.
	const name = val('--target') ?? 'claude';
	const targets = name === 'both' ? [TARGETS.claude, TARGETS.antigravity] : TARGETS[name] ? [TARGETS[name]] : null;
	if (!targets) throw new Error(`invalid target: ${name} (${[...Object.keys(TARGETS), 'both'].join(' | ')})`);
	return { targets, target: targets[0], dryRun: argv.includes('--dry-run'), check: argv.includes('--check'), uninstall: argv.includes('--uninstall'), hooksOnly: argv.includes('--hooks-only'), statusline: argv.includes('--statusline'), quiet: argv.includes('--quiet'), dir: val('--dir'), project: val('--project'), verbosity, verbosityWeb };
}

function main() {
	if (process.argv.includes('--cloud-snippet')) return void process.stdout.write(`${cloudSetupSnippet()}\n`);
	const opts = parseArgs(process.argv.slice(2));
	const root = tryGit(process.cwd(), ['rev-parse', '--show-toplevel']) ?? process.cwd();
	const t = opts.target;
	if (opts.hooksOnly) return installGitHook(root, { quiet: true, configDir: t.configDir });
	if (opts.statusline) {
		log(opts, `${opts.uninstall ? 'Removing' : 'Setting up'} the journal status line (Claude Code quotas)${opts.dryRun ? ' (dry-run)' : ''}`);
		return installStatusline(opts);
	}
	/** @param {Target} target */
	const journalDir = (target) => {
		const cfg = effectiveConfig(root, target);
		return resolveJournalDir(root, { dir: opts.dir ?? cfg.dir, project: opts.project ?? cfg.project }, os.homedir());
	};
	if (opts.check) {
		const problems = [...new Set(opts.targets.flatMap((target) => check(root, journalDir(target), target)))];
		if (problems.length) {
			process.stdout.write(`✗ ${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
			process.exitCode = 1;
		} else process.stdout.write('✓ journal set up, nothing git-ignored\n');
		return;
	}
	// Uninstalling one agent keeps what the other still uses; with both, the last one removes it.
	const usesGithooksDir = path.resolve(resolveHookDir(root).dir) === path.resolve(root, '.githooks');
	for (const target of opts.targets) installTarget(root, journalDir(target), target, opts, usesGithooksDir);
	// Suggested only, never run: needs an elevated PowerShell and lowers protection (user's call).
	const defender = opts.uninstall ? null : defenderExclusionCommand(root, process.platform);
	if (defender) log(opts, `\nTip (Windows) — faster installs/builds/tests: exclude the project (node_modules included) from Microsoft Defender, in PowerShell as admin:\n  ${defender}`);
	if (opts.uninstall || opts.dryRun) return;
	const names = opts.targets.map((x) => x.name);
	if (names.includes('claude')) log(opts, '\nClaude Code: verify the plugin is enabled with `/plugin`.');
	if (names.includes('antigravity')) log(opts, 'Antigravity: verify the plugin is enabled (Settings › Plugins).');
	log(opts, `Then \`install.mjs${names.length > 1 ? ' --target both' : names[0] === 'antigravity' ? ' --target antigravity' : ''} --check\`.`);
}

/**
 * Sets up (or removes) one agent's side. Shared pieces (git hook block, package.json prepare) are
 * agent-agnostic and idempotent, so running it for both agents in a row is safe.
 * @param {string} root @param {JournalDir} jd @param {Target} t @param {ReturnType<typeof parseArgs>} opts @param {boolean} usesGithooksDir
 */
function installTarget(root, jd, t, opts, usesGithooksDir) {
	log(opts, `${opts.uninstall ? 'Removing' : 'Setting up'} the journal plugin (${t.name}) in ${root}${opts.dryRun ? ' (dry-run)' : ''}`);
	// Resolved BEFORE installGitHook, which — if it creates .githooks — sets core.hooksPath as a
	// side effect; resolving again afterwards would then always see an existing hooksPath.
	// `usesGithooksDir` (not resolveHookDir's own `setHooksPath`, which only means "wasn't set
	// yet this run") is what installPackageJson needs: is OUR .githooks what governs this repo,
	// whether just created now or already set by a previous run.
	installConfig(root, t, opts);
	installGitHook(root, { ...opts, configDir: t.configDir });
	installGitattributes(root, jd, t, opts);
	installGitignore(root, t, opts);
	installPackageJson(root, usesGithooksDir, { ...opts, configDir: t.configDir });
	installMemoryFile(root, jd, t, opts);
	if (t.name === 'claude') {
		installSettings(root, opts);
		installCloudRuntime(root, opts);
	}
	const dirProblems = jd.external && !opts.uninstall ? externalDirProblems(jd) : [];
	for (const p of dirProblems) log(opts, `⚠ ${p}`);
	if (!dirProblems.length) installJournalsReadme(jd, opts);
	// Surfaced right away rather than only on --check: a wrong install scope is the one setup
	// failure that leaves no trace at all (no hook runs, so nothing reaches journal-errors.log).
	if (!opts.uninstall && t.name === 'claude') for (const p of installScopeProblems(root)) log(opts, `⚠ ${p}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main();
	} catch (err) {
		process.stderr.write(`install: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 1;
	}
}
