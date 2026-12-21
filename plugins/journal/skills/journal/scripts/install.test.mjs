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
