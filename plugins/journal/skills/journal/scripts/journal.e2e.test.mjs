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
