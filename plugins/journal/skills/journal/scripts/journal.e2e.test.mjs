// @ts-check
// node --test plugins/journal/skills/journal/scripts/journal.e2e.test.mjs
// Auto title against journal.mjs in a throwaway git repo, with a fake title command in place of
// `claude -p` (no model call): the hooks write a draft, `autotitle` names it, the name stays
// provisional until `rename`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as lib from './journal-lib.mjs';

const JOURNAL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'journal.mjs');
const SID = 'abcd1234-0000-4000-8000-000000000000';

/** @type {string} */ let root;

/** @param {string[]} args @param {string} [input] @param {Record<string, string>} [extraEnv] */
function run(args, input = '', extraEnv = {}) {
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE|^ANTIGRAVITY/.test(k))), CLAUDE_PROJECT_DIR: root, ...extraEnv };
	const r = spawnSync(process.execPath, [JOURNAL, ...args], { input, cwd: root, env, encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

function journals() {
	return fs.readdirSync(path.join(root, 'docs', 'journals')).filter((n) => lib.JOURNAL_RE.test(n));
}

/** @param {string} name */
function readJournal(name) {
	return fs.readFileSync(path.join(root, 'docs', 'journals', name), 'utf8');
}

describe('auto title end to end', () => {
	before(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-title-')));
		execFileSync('git', ['init', '-q'], { cwd: root });
		const fake = `node -e "process.stdin.resume();process.stdin.on('end',()=>console.log('Sure!\\n\\nLogin Bug Fix'))"`;
		fs.mkdirSync(path.join(root, '.claude'));
		fs.writeFileSync(path.join(root, '.claude', 'journal.config.json'), `${JSON.stringify({ autoTitle: fake })}\n`);
	});
	after(() => fs.rmSync(root, { recursive: true, force: true }));

	it('names the draft after its first reply, provisionally', () => {
		run(['prompt'], JSON.stringify({ session_id: SID, prompt: 'corrige le bug de login' }));
		assert.match(journals()[0], /brouillon-abcd1234/);
		const name = journals()[0];
		fs.appendFileSync(path.join(root, 'docs', 'journals', name), `\n**Claude** · 10:00\n\nFixed.\n\n${lib.REPLY_MARKER}\n`);
		assert.equal(run(['autotitle', '--session', SID]).trim(), `docs/journals/${name.slice(0, 10)}--001-login-bug-fix.md`);
		const [titled] = journals();
		assert.match(readJournal(titled), /^# Login Bug Fix$/m);
		assert.ok(lib.isAutoTitled(readJournal(titled)));
		assert.equal(JSON.parse(run(['status', '--session', SID])).autoTitle, true);
	});

	it('leaves an already named journal alone', () => {
		const r = spawnSync(process.execPath, [JOURNAL, 'autotitle', '--session', SID], { cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8' });
		assert.equal(r.status, 1);
		assert.match(r.stderr, /already named/);
	});

	it('/journal <title> makes the name final', () => {
		run(['rename', '--session', SID, 'Login redirect fix']);
		const [named] = journals();
		assert.match(named, /--001-login-redirect-fix\.md$/);
		assert.ok(!lib.isAutoTitled(readJournal(named)));
	});

	it('hooks stay silent inside the title command', () => {
		run(['prompt'], JSON.stringify({ session_id: 'ffff0000-1', prompt: 'hello' }), { CLAUDE_JOURNAL_DISABLED: '1' });
		assert.equal(journals().length, 1);
	});
});

describe('approved plan on an auto-titled journal', () => {
	const sid = 'bbbb2222-0000-4000-8000-000000000000';
	before(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-plan-')));
		execFileSync('git', ['init', '-q'], { cwd: root });
		const fake = `node -e "process.stdin.resume();process.stdin.on('end',()=>console.log('Webhook Submitted Status'))"`;
		fs.mkdirSync(path.join(root, '.claude'));
		fs.writeFileSync(path.join(root, '.claude', 'journal.config.json'), `${JSON.stringify({ autoTitle: fake })}\n`);
		run(['prompt'], JSON.stringify({ session_id: sid, prompt: 'statut submitted du dossier' }));
		fs.appendFileSync(path.join(root, 'docs', 'journals', journals()[0]), `\n**Claude** · 10:00\n\nOk.\n\n${lib.REPLY_MARKER}\n`);
		run(['autotitle', '--session', sid]);
	});
	after(() => fs.rmSync(root, { recursive: true, force: true }));

	/** @param {string} plan */
	const approve = (plan) => run(['tool'], JSON.stringify({ session_id: sid, tool_name: 'ExitPlanMode', tool_input: { plan }, tool_response: { plan } }));
	const plans = () => fs.readdirSync(path.join(root, 'docs', 'journals')).filter((n) => n.startsWith('plan-'));

	it('keeps the auto title when the plan is titled only "Plan"', () => {
		approve('# Plan\n\n## Context\n\nx');
		assert.match(journals()[0], /--001-webhook-submitted-status\.md$/);
		assert.deepEqual(plans(), ['plan-webhook-submitted-status.md']);
	});

	it('names journal and plan after a `Plan — X — details` title, not `journal`', () => {
		approve('# Plan — `submitted` relayé sur `support.dossier_complet` — plafond 256 Ko\n\nx');
		assert.match(journals()[0], /--001-submitted-relaye-support-dossier-complet\.md$/);
		assert.deepEqual(plans(), ['plan-submitted-relaye-support-dossier-complet.md']);
		assert.match(readJournal(journals()[0]), /^# submitted relayé sur support\.dossier_complet$/m);
	});
});

describe('launched from a subfolder of the repo', () => {
	before(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-sub-')));
		execFileSync('git', ['init', '-q'], { cwd: root });
		fs.mkdirSync(path.join(root, '.claude'));
		fs.writeFileSync(path.join(root, '.claude', 'journal.config.json'), `${JSON.stringify({ autoTitle: false })}\n`);
		fs.mkdirSync(path.join(root, 'app'));
	});
	after(() => fs.rmSync(root, { recursive: true, force: true }));

	it('journals at the repo root, not in the launch folder', () => {
		const sub = path.join(root, 'app');
		const r = spawnSync(process.execPath, [JOURNAL, 'prompt'], {
			input: JSON.stringify({ session_id: 'eeee0000-2', prompt: 'hello', cwd: sub }),
			cwd: sub,
			env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE|^ANTIGRAVITY/.test(k))), CLAUDE_PROJECT_DIR: sub },
			encoding: 'utf8',
		});
		assert.equal(r.status, 0, r.stderr);
		assert.equal(journals().length, 1);
		assert.ok(!fs.existsSync(path.join(sub, 'docs')));
	});
});

describe('usage lines (Claude Code, status line snapshot)', () => {
	const sid = 'cccc3333-0000-4000-8000-000000000000';
	/** @type {string} */ let cfg;
	before(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-usage-')));
		cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-usage-cfg-'));
		execFileSync('git', ['init', '-q'], { cwd: root });
		fs.mkdirSync(path.join(root, '.claude'));
		fs.writeFileSync(path.join(root, '.claude', 'journal.config.json'), `${JSON.stringify({ autoTitle: false })}\n`);
	});
	after(() => {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(cfg, { recursive: true, force: true });
	});
	const far = Math.floor(Date.now() / 1000) + 3600;
	/** @param {number} five @param {number} week */
	const snapshot = (five, week) => fs.writeFileSync(path.join(cfg, 'journal-usage.json'), JSON.stringify({ session_id: sid, model: 'claude-opus-5-5', effort: 'high', rate_limits: { five_hour: { used_percentage: five, resets_at: far }, seven_day: { used_percentage: week, resets_at: far } } }));

	it('writes model · effort · start quotas on the prompt, and end quotas on the reply', () => {
		snapshot(2, 1);
		run(['prompt'], JSON.stringify({ session_id: sid, prompt: 'go' }), { CLAUDE_CONFIG_DIR: cfg });
		const transcript = path.join(cfg, 't.jsonl');
		fs.writeFileSync(transcript, [
			{ type: 'user', origin: { kind: 'human' }, message: { content: 'go' } },
			{ type: 'assistant', effort: 'high', message: { model: 'claude-fable-5-2', content: [{ type: 'text', text: 'Done.' }] } },
		].map((e) => JSON.stringify(e)).join('\n'));
		snapshot(9, 2);
		run(['stop'], JSON.stringify({ session_id: sid, transcript_path: transcript }), { CLAUDE_CONFIG_DIR: cfg });
		const text = readJournal(journals()[0]);
		assert.match(text, /> go\n\n_⚙ claude-opus-5-5 · high · début : 2 % 5h \/ 1 % hebdo \(utilisé\)_\n\n<!-- journal:turn -->/);
		assert.match(text, /Done\.\n\n_⚙ claude-fable-5-2 · high · fin : 9 % 5h \/ 2 % hebdo \(utilisé\)_\n\n<!-- journal:reply -->/);
	});

	it("drops another session's quotas once stale (VS Code never refreshes the snapshot)", () => {
		const other = 'dddd4444-0000-4000-8000-000000000000';
		const save = (/** @type {number} */ at) => fs.writeFileSync(path.join(cfg, 'journal-usage.json'), JSON.stringify({ session_id: sid, at, rate_limits: { five_hour: { used_percentage: 41, resets_at: far }, seven_day: { used_percentage: 50, resets_at: far } } }));
		const text = () => journals().map(readJournal).join('\n');
		save(Date.now() - 3600_000);
		run(['prompt'], JSON.stringify({ session_id: other, prompt: 'stale' }), { CLAUDE_CONFIG_DIR: cfg });
		assert.match(text(), /> stale\n/);
		assert.doesNotMatch(text(), /41 % 5h/);
		save(Date.now());
		run(['prompt'], JSON.stringify({ session_id: other, prompt: 'fresh' }), { CLAUDE_CONFIG_DIR: cfg });
		assert.match(text(), /> fresh\n\n_⚙ .*début : 41 % 5h/);
	});

	it('usageProbe: completes the start and end lines in the background, keeping model and effort', async () => {
		const probed = 'eeee5555-0000-4000-8000-000000000000';
		const event = path.join(cfg, 'event.jsonl');
		const quotas = (/** @type {number} */ five) => fs.writeFileSync(event, JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: five, resetsAt: far }, seven_day: { utilization: 0.72, resetsAt: far } } } }));
		const fake = path.join(cfg, 'fake.mjs');
		fs.writeFileSync(fake, `import fs from 'node:fs'; console.log(fs.readFileSync(${JSON.stringify(event)}, 'utf8'));`);
		fs.writeFileSync(path.join(root, '.claude', 'journal.config.json'), JSON.stringify({ autoTitle: false, usageProbe: `node "${fake}"` }));
		const env = { CLAUDE_CONFIG_DIR: cfg, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' };
		const text = () => readJournal(/** @type {string} */ (journals().find((n) => n.includes('eeee5555'))));
		const until = async (/** @type {RegExp} */ re) => {
			for (let i = 0; i < 100 && !re.test(text()); i++) await new Promise((r) => setTimeout(r, 100));
			assert.match(text(), re);
		};
		fs.rmSync(path.join(cfg, 'journal-usage.json'), { force: true });
		quotas(0.33);
		run(['prompt'], JSON.stringify({ session_id: probed, prompt: 'go' }), env);
		await until(/> go\n\n_⚙ début : 33 % 5h \/ 72 % hebdo \(utilisé\)_\n\n<!-- journal:turn -->/);
		const transcript = path.join(cfg, 'p.jsonl');
		fs.writeFileSync(transcript, [
			{ type: 'user', origin: { kind: 'human' }, message: { content: 'go' } },
			{ type: 'assistant', effort: 'medium', message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Done.' }] } },
		].map((e) => JSON.stringify(e)).join('\n'));
		quotas(0.35);
		run(['stop'], JSON.stringify({ session_id: probed, transcript_path: transcript }), env);
		await until(/Done\.\n\n_⚙ claude-opus-5-6 · medium · fin : 35 % 5h \/ 72 % hebdo \(utilisé\)_\n\n<!-- journal:reply -->/);
		// The start line gets the model once the transcript tells it.
		assert.match(text(), /> go\n\n_⚙ claude-opus-5-6 · medium · début : 33 % 5h \/ 72 % hebdo \(utilisé\)_\n\n<!-- journal:turn -->/);
	});
});

describe('session opened above several repos (cloud)', () => {
	const sid = 'f0f0aaaa-0000-4000-8000-000000000000';
	/** @type {string} */ let ws;
	/** @type {string} */ let transcript;
	/** @type {any[]} */ let log;
	const user = (/** @type {string} */ text, extra = {}) => log.push({ type: 'user', sessionId: sid, timestamp: new Date().toISOString(), cwd: ws, message: { content: text }, ...extra });
	const says = (/** @type {string} */ text) => log.push({ type: 'assistant', timestamp: new Date().toISOString(), cwd: ws, message: { model: 'claude-opus-5-6', content: [{ type: 'text', text }] } });
	const edits = (/** @type {string} */ file) => log.push({ type: 'assistant', cwd: ws, message: { content: [{ type: 'tool_use', id: 'x', name: 'Edit', input: { file_path: path.join(ws, file) } }] } });
	/** @param {string[]} args @param {string} [input] @param {string} [cwd] */
	const exec = (args, input = '', cwd = ws) => {
		fs.writeFileSync(transcript, log.map((e) => JSON.stringify(e)).join('\n'));
		const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE|^ANTIGRAVITY/.test(k))), CLAUDE_PROJECT_DIR: ws, CLAUDE_CONFIG_DIR: path.join(ws, 'cfg'), CLAUDE_CODE_SESSION_ID: sid, CLAUDE_CODE_REMOTE: 'true' };
		const r = spawnSync(process.execPath, [JOURNAL, ...args], { input, cwd, env, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout;
	};
	const hook = (/** @type {string} */ cmd, extra = {}) => exec([cmd], JSON.stringify({ session_id: sid, transcript_path: transcript, cwd: ws, ...extra }));
	const journal = (/** @type {string} */ repo) => {
		const dir = path.join(ws, repo, 'docs', 'journals');
		const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => lib.JOURNAL_RE.test(n)) : [];
		assert.ok(names.length < 2);
		return names.length ? fs.readFileSync(path.join(dir, names[0]), 'utf8') : '';
	};
	const count = (/** @type {string} */ text, /** @type {string} */ what) => text.split(what).length - 1;
	const setup = () => {
		ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'journal-ws-')));
		log = [];
		transcript = path.join(ws, 'cfg', 'projects', 'ws', `${sid}.jsonl`);
		fs.mkdirSync(path.dirname(transcript), { recursive: true });
		for (const repo of ['game', 'game_api', 'plain']) {
			fs.mkdirSync(path.join(ws, repo, '.claude'), { recursive: true });
			execFileSync('git', ['init', '-q'], { cwd: path.join(ws, repo) });
			if (repo !== 'plain') fs.writeFileSync(path.join(ws, repo, '.claude', 'journal.config.json'), JSON.stringify({ autoTitle: false, verbosity: 'final' }));
		}
	};
	const teardown = () => fs.rmSync(ws, { recursive: true, force: true });

	it('without hooks: note only appends, commit after commit', () => {
		setup();
		try {
			const game = path.join(ws, 'game');
			user('dans game, ajoute le son');
			edits('game/a.ts');
			says('Je commite.');
			assert.match(exec(['note'], '## Synthèse\n\nPremière étape.', game), /^Journal: docs\/journals\/.*\.md\n$/);
			const first = journal('game');
			assert.match(first, /> dans game, ajoute le son/);
			assert.match(first, /### Synthèse · \d{4}-\d\d-\d\d \d\d:\d\d\n\nPremière étape\./);
			assert.doesNotMatch(first, /Je commite/, 'the turn is not over yet');
			says('Son ajouté.');
			user('Continue');
			user('This session is being continued from a previous conversation that ran out of context. Summary: x', { isCompactSummary: true });
			edits('game/b.ts');
			exec(['note', '--repo', game], 'Deuxième étape.');
			const second = journal('game');
			assert.ok(second.startsWith(first.trimEnd()), 'append only');
			says('Fini.');
			user('Continue');
			exec(['sync'], '', game);
			const third = journal('game');
			assert.ok(third.startsWith(second.trimEnd()), 'append only');
			assert.equal(count(third, '> Continue\n'), 2);
			assert.equal(count(third, '### Synthèse'), 2);
			assert.equal(count(third, 'Son ajouté.'), 1);
			assert.doesNotMatch(third, /being continued/);
			exec(['sync'], '', game);
			assert.equal(journal('game'), third, 'idempotent');
			assert.equal(journal('game_api'), '');
		} finally {
			teardown();
		}
	});

	it('hooks: each turn goes to the repo it is about, and the commit guard follows the repo', () => {
		setup();
		try {
			user('le son du jeu');
			edits('game/a.ts');
			says('Son fait.');
			hook('stop', { last_assistant_message: 'Son fait.' });
			user('et la route côté serveur');
			edits('game_api/r.ts');
			says('Route faite.');
			hook('stop', { last_assistant_message: 'Route faite.' });
			hook('stop', { last_assistant_message: 'Route faite.' });
			assert.match(journal('game'), /Son fait/);
			assert.doesNotMatch(journal('game'), /Route faite/);
			assert.equal(count(journal('game_api'), 'Route faite.'), 1);
			assert.doesNotMatch(journal('game_api'), /Son fait/);
			assert.ok(!fs.existsSync(path.join(ws, 'docs')) && !fs.existsSync(path.join(ws, 'plain', 'docs')));
			user('commite');
			assert.match(hook('precommit', { tool_input: { command: 'cd game_api && git commit -m "x"' } }), /"deny".*missing Journal/);
			assert.match(journal('game_api'), /> commite/);
			assert.match(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: path.join(ws, 'game_api'), encoding: 'utf8' }), /docs\/journals\//);
			assert.equal(hook('precommit', { tool_input: { command: 'cd plain && git commit -m "x"' } }), '');
		} finally {
			teardown();
		}
	});

	it('what was typed while paused never comes back, in any repo', async () => {
		setup();
		try {
			const game = path.join(ws, 'game');
			user('dans game, un');
			edits('game/a.ts');
			says('Un.');
			hook('stop');
			exec(['pause'], '', game);
			user('voici le mot de passe hunter2 pour game_api');
			edits('game_api/r.ts');
			says('Noté hunter2.');
			hook('stop');
			exec(['resume'], '', game);
			await new Promise((r) => setTimeout(r, 10));
			user('dans game, deux');
			edits('game/a.ts');
			edits('game_api/a.ts');
			says('Deux.');
			hook('stop');
			assert.match(journal('game'), /> dans game, deux[\s\S]*Deux\./);
			assert.match(journal('game_api'), /> dans game, deux/);
			assert.doesNotMatch(journal('game') + journal('game_api'), /hunter2/);
		} finally {
			teardown();
		}
	});

	it('cloud setup script: merges the user hooks, which find the runtime and journal', { skip: process.platform === 'win32' && !fs.existsSync('C:/Program Files/Git/bin/bash.exe') }, () => {
		setup();
		try {
			const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
			const home = path.join(ws, 'home').split(path.sep).join('/');
			fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
			const file = path.join(home, '.claude', 'settings.json');
			fs.writeFileSync(file, JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] } }));
			// /tmp is not the same folder for Git Bash and for node on Windows.
			const script = lib.cloudSetupSnippet().replaceAll('/tmp/journal-hooks.json', `${home}/hooks.json`);
			for (let i = 0; i < 2; i++) execFileSync(bash, ['-c', script], { env: { ...process.env, HOME: home, USERPROFILE: home } });
			const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
			assert.equal(settings.model, 'x');
			assert.equal(settings.hooks.Stop.length, 2);
			assert.equal(settings.hooks.Stop[0].hooks[0].command, 'mine');
			const rt = path.join(ws, 'game', lib.CLOUD_RUNTIME_DIR);
			for (const f of lib.CLOUD_RUNTIME_FILES) {
				fs.mkdirSync(path.dirname(path.join(rt, f)), { recursive: true });
				fs.copyFileSync(path.join(path.dirname(JOURNAL), f), path.join(rt, f));
			}
			user('dans game, go');
			says('Fait.');
			fs.writeFileSync(transcript, log.map((e) => JSON.stringify(e)).join('\n'));
			const env = { ...process.env, CLAUDE_CODE_REMOTE: 'true', CLAUDE_CONFIG_DIR: path.join(ws, 'cfg') };
			const stop = (/** @type {string} */ dir) => execFileSync(bash, ['-c', settings.hooks.Stop[1].hooks[0].command], { cwd: ws, input: JSON.stringify({ session_id: sid, transcript_path: transcript, cwd: dir }), env: { ...env, CLAUDE_PROJECT_DIR: dir.split(path.sep).join('/') } });
			stop(path.join(ws, 'game'));
			assert.equal(journal('game'), '', 'single-repo session: left to the repo hooks');
			stop(ws);
			assert.match(journal('game'), /Fait\./);
		} finally {
			teardown();
		}
	});

	it('backfill --force keeps every synthesis, next to its exchange', () => {
		setup();
		try {
			const game = path.join(ws, 'game');
			user('un');
			says('Réponse un.');
			exec(['note'], 'Synthèse un.', game);
			user('deux');
			says('Réponse deux.');
			exec(['sync'], '', game);
			const dir = path.join(game, 'docs', 'journals');
			const file = path.join(dir, fs.readdirSync(dir)[0]);
			fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^## Session/m, '## Synthèse\n\nEn tête.\n\n## Session'));
			exec(['backfill', transcript, '--force'], '', game);
			const text = journal('game');
			assert.match(text, /Réponse un\.[\s\S]*Synthèse un\.[\s\S]*> deux[\s\S]*Réponse deux\.[\s\S]*### Synthèse · [\d-]+\n\nEn tête\./);
			assert.equal(count(text, 'Synthèse un.'), 1);
		} finally {
			teardown();
		}
	});
});
