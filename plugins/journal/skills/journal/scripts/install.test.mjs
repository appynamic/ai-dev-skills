// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const INSTALL = fileURLToPath(new URL('./install.mjs', import.meta.url));

describe('install.mjs CLAUDE.md section', () => {
	it('a journal block at the top of CLAUDE.md moves to the end without leaving a leading blank line', () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-install-'));
		try {
			execFileSync('git', ['init', '-q'], { cwd: tmp });
			fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '<!-- journal:start -->\nold\n<!-- journal:end -->\n\n# Project\n');
			const run = () => execFileSync(process.execPath, [INSTALL, '--quiet'], { cwd: tmp, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp } });
			run();
			const first = fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf8');
			assert.match(first, /^# Project\n\n<!-- journal:start -->\n## Journal/);
			run();
			assert.equal(fs.readFileSync(path.join(tmp, 'CLAUDE.md'), 'utf8'), first, 'idempotent');
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe('install.mjs Claude Code + Antigravity coexistence', () => {
	/** @param {(tmp: string, run: (...a: string[]) => void, readF: (p: string) => string | null) => void} body */
	const withRepo = (body) => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-both-'));
		try {
			execFileSync('git', ['init', '-q'], { cwd: tmp });
			const run = (/** @type {string[]} */ ...a) => {
				execFileSync(process.execPath, [INSTALL, '--quiet', ...a], { cwd: tmp, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp } });
			};
			const readF = (/** @type {string} */ p) => (fs.existsSync(path.join(tmp, p)) ? fs.readFileSync(path.join(tmp, p), 'utf8') : null);
			body(tmp, run, readF);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	};
	const HOOK = '.githooks/prepare-commit-msg';

	it('installing both agents writes one agent-agnostic hook block, stable whichever installs last', () => {
		withRepo((_tmp, run, readF) => {
			run();
			const afterClaude = readF(HOOK);
			run('--target', 'antigravity');
			assert.equal(readF(HOOK), afterClaude, 'antigravity install must not rewrite the hook');
			run();
			assert.equal(readF(HOOK), afterClaude, 'no flip-flop');
			assert.match(afterClaude ?? '', /\.claude\/journal-git-hook\.mjs/);
			assert.match(afterClaude ?? '', /\.agents\/journal-git-hook\.mjs/);
			assert.equal((afterClaude ?? '').match(/# journal-skill:start/g)?.length, 1);
			assert.ok(readF('.claude/journal-git-hook.mjs'));
			assert.ok(readF('.agents/journal-git-hook.mjs'));
		});
	});

	it('.gitignore / .gitattributes keep one block per agent', () => {
		withRepo((_tmp, run, readF) => {
			run();
			run('--target', 'antigravity');
			const ignore = readF('.gitignore') ?? '';
			assert.match(ignore, /\.claude\/settings\.local\.json/, 'claude ignores survive the antigravity install');
			assert.match(ignore, /\.claude\/journal-state\.json/);
			assert.match(ignore, /\.agents\/journal-state\.json/);
			const attrs = readF('.gitattributes') ?? '';
			assert.match(attrs, /\.claude\/journal-git-hook\.mjs text eol=lf/);
			assert.match(attrs, /\.agents\/journal-git-hook\.mjs text eol=lf/);
		});
	});

	it('uninstalling one agent keeps the shared hook for the other', () => {
		withRepo((tmp, run, readF) => {
			run();
			run('--target', 'antigravity');
			run('--target', 'antigravity', '--uninstall');
			assert.match(readF(HOOK) ?? '', /# journal-skill:start/);
			assert.equal(readF('.agents/journal-git-hook.mjs'), null);
			assert.match(readF('.gitignore') ?? '', /\.claude\/settings\.local\.json/);
			assert.doesNotMatch(readF('.gitignore') ?? '', /\.agents\//);
			assert.equal(execFileSync('git', ['config', '--get', 'core.hooksPath'], { cwd: tmp, encoding: 'utf8' }).trim(), '.githooks');
			run('--uninstall');
			assert.equal(readF(HOOK), null);
		});
	});

	it('a legacy shared block is migrated to its owner instead of being overwritten', () => {
		withRepo((_tmp, run, readF) => {
			fs.writeFileSync(path.join(_tmp, '.gitignore'), 'node_modules/\n\n# journal-skill:start\n.claude/settings.local.json\n# journal-skill:end\n');
			run('--target', 'antigravity');
			const ignore = readF('.gitignore') ?? '';
			assert.match(ignore, /# journal-skill:claude:start\n\.claude\/settings\.local\.json\n# journal-skill:claude:end/);
			assert.match(ignore, /# journal-skill:antigravity:start/);
			assert.doesNotMatch(ignore, /# journal-skill:start/);
		});
	});
});

describe('install.mjs --statusline', () => {
	it('taps an existing status line, then restores it on uninstall', () => {
		const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-sl-'));
		try {
			const settings = path.join(cfg, 'settings.json');
			fs.writeFileSync(settings, JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: 'echo mine', padding: 1 } }, null, 2));
			const run = (/** @type {string[]} */ ...a) => execFileSync(process.execPath, [INSTALL, '--quiet', '--statusline', ...a], { cwd: cfg, env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
			run();
			run();
			const s = JSON.parse(fs.readFileSync(settings, 'utf8'));
			assert.match(s.statusLine.command, /journal-statusline\.mjs/);
			assert.equal(s.statusLine.padding, 1);
			assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'journal-statusline.json'), 'utf8')).chain, 'echo mine', 'second run must not chain itself');
			const input = JSON.stringify({ session_id: 's1', model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' }, effort: { level: 'high' }, rate_limits: { five_hour: { used_percentage: 3 }, seven_day: { used_percentage: 1 } } });
			const out = execFileSync(process.execPath, [path.join(cfg, 'journal-statusline.mjs')], { input, encoding: 'utf8' });
			assert.equal(out.trim(), 'mine', 'previous status line still renders');
			const snap = JSON.parse(fs.readFileSync(path.join(cfg, 'journal-usage.json'), 'utf8'));
			assert.equal(snap.rate_limits.five_hour.used_percentage, 3);
			assert.equal(snap.effort, 'high');
			run('--uninstall');
			assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).statusLine, { type: 'command', command: 'echo mine', padding: 1 });
			assert.ok(!fs.existsSync(path.join(cfg, 'journal-statusline.mjs')));
		} finally {
			fs.rmSync(cfg, { recursive: true, force: true });
		}
	});
});

describe('install.mjs --target both', () => {
	it('sets up Claude Code and Antigravity in one run, and removes both', () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-both-target-'));
		try {
			execFileSync('git', ['init', '-q'], { cwd: tmp });
			const run = (/** @type {string[]} */ ...a) => execFileSync(process.execPath, [INSTALL, '--quiet', '--target', 'both', ...a], { cwd: tmp, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp } });
			run('--dir', 'notes/journal');
			const has = (/** @type {string} */ p) => fs.existsSync(path.join(tmp, p));
			for (const p of ['.claude/journal-git-hook.mjs', '.agents/journal-git-hook.mjs', 'CLAUDE.md', 'AGENTS.md', '.claude/settings.json', '.githooks/prepare-commit-msg']) assert.ok(has(p), p);
			for (const d of ['.claude', '.agents']) assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, d, 'journal.config.json'), 'utf8')).dir, 'notes/journal', `${d} config aligned`);
			const ignore = fs.readFileSync(path.join(tmp, '.gitignore'), 'utf8');
			assert.match(ignore, /# journal-skill:claude:start/);
			assert.match(ignore, /# journal-skill:antigravity:start/);
			run('--uninstall');
			for (const p of ['.claude/journal-git-hook.mjs', '.agents/journal-git-hook.mjs', '.githooks/prepare-commit-msg']) assert.ok(!has(p), p);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("the .agents git hook falls back to .claude's config, like the Antigravity hooks", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-hook-fallback-'));
		try {
			const git = (/** @type {string[]} */ ...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8' });
			git('init', '-q');
			git('config', 'user.email', 't@t');
			git('config', 'user.name', 't');
			execFileSync(process.execPath, [INSTALL, '--quiet', '--dir', 'notes/journal'], { cwd: tmp, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp } });
			execFileSync(process.execPath, [INSTALL, '--quiet', '--target', 'antigravity'], { cwd: tmp, env: { ...process.env, CLAUDE_CONFIG_DIR: tmp } });
			fs.rmSync(path.join(tmp, '.claude', 'journal-git-hook.mjs'));
			fs.mkdirSync(path.join(tmp, 'notes', 'journal'), { recursive: true });
			fs.writeFileSync(path.join(tmp, 'notes', 'journal', '2026-01-01--001-x.md'), 'x\n');
			git('add', '-A');
			git('commit', '-qm', 'feat: x');
			assert.match(git('log', '-1', '--format=%B'), /Journal: notes\/journal\/2026-01-01--001-x\.md/);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
