// @ts-check
// node --test plugins/journal/skills/journal/scripts/journal-lib.test.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as lib from './journal-lib.mjs';

const L = lib.LABELS.fr;

describe('auto title', () => {
	const header = lib.renderHeader({ title: 'Brouillon abcd1234', sessionId: 'abcd1234-x', date: '2026-10-21', machine: 'windows', labels: L });
	const journal = `${header}\n## Session 2026-10-21 · abcd1234 (windows)\n\n> fix the login bug\n\n${lib.TURN_MARKER}\n\n**Claude** · 10:00\n\nFixed.\n\n${lib.REPLY_MARKER}\n`;

	it('adds the marker once after the session marker, and removes it', () => {
		const on = lib.setAutoTitled(lib.setAutoTitled(journal, true), true);
		assert.equal(on.split(lib.AUTO_TITLE_MARKER).length, 2);
		assert.ok(on.includes(`${lib.sessionMarker('abcd1234-x')}\n${lib.AUTO_TITLE_MARKER}\n`));
		assert.ok(lib.isAutoTitled(on));
		assert.equal(lib.setAutoTitled(on, false), journal);
	});

	it('provisional = draft file name or auto title', () => {
		assert.ok(lib.isProvisional('2026-10-21--001-brouillon-abcd1234.md', journal));
		assert.ok(!lib.isProvisional('2026-10-21--001-login-fix.md', journal));
		assert.ok(lib.isProvisional('2026-10-21--001-login-fix.md', lib.setAutoTitled(journal, true)));
	});

	it('builds the prompt from the exchanges, without markers or header', () => {
		const p = lib.titlePrompt(journal);
		assert.ok(p.includes('> fix the login bug'));
		assert.ok(p.includes('Fixed.'));
		assert.ok(!p.includes('<!-- journal:'));
		assert.ok(!p.includes('# Brouillon'));
		assert.ok(lib.titlePrompt(journal + 'x'.repeat(20000)).length < lib.TITLE_PROMPT_MAX + 1000);
	});

	it('reduces model output to a title', () => {
		assert.equal(lib.parseTitleOutput('Fixing Mobile Login Bug\n'), 'Fixing Mobile Login Bug');
		assert.equal(lib.parseTitleOutput('**Title:** "Journal auto title."'), 'Journal auto title');
		assert.equal(lib.parseTitleOutput('Sure!\n\n# Login bug fix'), 'Login bug fix');
		assert.equal(lib.parseTitleOutput(''), '');
		assert.equal(lib.parseTitleOutput('This is a whole sentence that goes on far too long to ever be a journal title'), '');
	});
});

describe('discarded sessions', () => {
	it('adds, dedupes and removes session ids', () => {
		let c = lib.setDiscarded('', 'a', true);
		c = lib.setDiscarded(c, 'b', true);
		c = lib.setDiscarded(c, 'a', true);
		assert.deepEqual(lib.parseDiscarded(c), ['b', 'a']);
		assert.equal(lib.setDiscarded(lib.setDiscarded(c, 'a', false), 'b', false), '');
	});

	it('ignores blank lines, comments and CRLF', () => {
		assert.deepEqual(lib.parseDiscarded('# comment\r\na\r\n\r\n  b  \n'), ['a', 'b']);
	});

	it('keeps only the most recent ids', () => {
		let c = '';
		for (let i = 0; i < lib.DISCARDED_KEEP + 5; i++) c = lib.setDiscarded(c, `s${i}`, true);
		const ids = lib.parseDiscarded(c);
		assert.equal(ids.length, lib.DISCARDED_KEEP);
		assert.equal(ids[0], 's5');
		assert.equal(ids.at(-1), `s${lib.DISCARDED_KEEP + 4}`);
	});
});

describe('slugify / names', () => {
	it('drops accents, stopwords and the subtitle after an em dash', () => {
		assert.equal(lib.slugify('Journal de conversations auto — hooks + skill'), 'journal-conversations-auto');
		assert.equal(lib.slugify('Écran Élève : détails'), 'ecran-eleve');
		assert.equal(lib.slugify('Plan de refonte des webhooks facturation'), 'refonte-webhooks-facturation');
		assert.equal(lib.slugify('!!!'), 'journal');
	});

	it('builds and parses YYYY-MM-DD--NNN-slug names', () => {
		assert.equal(lib.journalFileName('2026-09-24', 1, 'x'), '2026-09-24--001-x.md');
		assert.deepEqual(lib.parseJournalFileName('docs/journals/2026-09-24--012-brouillon-1dc5da85.md'), { date: '2026-09-24', seq: 12, slug: 'brouillon-1dc5da85', draft: true });
		assert.equal(lib.parseJournalFileName('plan-x.md'), null);
		assert.equal(lib.planFileName('x'), 'plan-x.md');
	});

	it('numbers per day and restarts each day', () => {
		const names = ['2026-09-24--001-a.md', '2026-09-24--002-b.md', '2026-09-23--007-c.md', 'plan-a.md', 'README.md'];
		assert.equal(lib.nextSeq(names, '2026-09-24'), 3);
		assert.equal(lib.nextSeq(names, '2026-09-25'), 1);
	});

	it('keeps a slug unique across features but lets a journal keep its own slug', () => {
		const names = ['2026-09-24--001-a.md', '2026-09-24--002-a-2.md'];
		assert.equal(lib.uniqueSlug('a', names), 'a-3');
		assert.equal(lib.uniqueSlug('a', names, '2026-09-24--001-a.md'), 'a');
		assert.equal(lib.uniqueSlug('b', names), 'b');
	});

	it('reads the plan title', () => {
		assert.equal(lib.planTitle('intro\n# Mon plan — détails\n## x'), 'Mon plan — détails');
		assert.equal(lib.shortTitle('Mon plan — détails'), 'Mon plan');
	});

	it('names the feature, not "Plan", in a `Plan — X` title', () => {
		const t = lib.shortTitle('Plan — `submitted` relayé sur `support.dossier_complet` — détails');
		assert.equal(t, 'submitted relayé sur support.dossier_complet');
		assert.equal(lib.slugify(t), 'submitted-relaye-support-dossier-complet');
		assert.equal(lib.shortTitle('Plan: refonte webhooks'), 'refonte webhooks');
		assert.ok(!lib.hasSlugWords('Plan'));
		assert.ok(!lib.hasSlugWords('!!!'));
		assert.ok(lib.hasSlugWords('Journal plugin'));
		assert.ok(lib.hasSlugWords(t));
	});
});

describe('quotePrompt / cleanPrompt', () => {
	it('prefixes every line, blank lines included, and keeps code fences inside the quote', () => {
		assert.equal(lib.quotePrompt('ligne 1\r\nligne 2\n\n```ts\nconst x = 1   \n```'), '> ligne 1\n> ligne 2\n>\n> ```ts\n> const x = 1\n> ```');
	});

	it('normalises NFD (macOS) to NFC', () => {
		assert.equal(lib.quotePrompt('e\u0301te\u0301'), '> été');
	});

	it('strips IDE wrappers and harness noise', () => {
		assert.equal(lib.cleanPrompt('<ide_opened_file>The user opened x</ide_opened_file>le plan ne doit pas'), 'le plan ne doit pas');
		assert.equal(lib.cleanPrompt('[Request interrupted by user for tool use]'), '');
		assert.equal(lib.cleanPrompt('<local-command-stdout>Set model</local-command-stdout>'), '');
		assert.equal(lib.cleanPrompt('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'), '');
		assert.equal(lib.cleanPrompt('<command-name>/code-review</command-name>\n<command-args>high</command-args>'), '/code-review high');
		assert.ok(lib.isJournalCommand('/journal note'));
		assert.ok(lib.isJournalCommand('/journal:journal Mon titre'));
		assert.ok(lib.isJournalCommand(lib.cleanPrompt('<command-name>/journal:journal</command-name>\n<command-args>Mon titre</command-args>')));
		assert.ok(!lib.isJournalCommand('/journaling'));
		assert.ok(!lib.isJournalCommand('/journal:other'));
	});

	it('neutralises journal markers quoted in text', () => {
		assert.equal(lib.escapeMarkers('voir <!-- journal:turn -->'), 'voir &lt;!-- journal:turn -->');
	});

	it('demotes assistant headings outside code fences', () => {
		assert.equal(lib.demoteHeadings('## Titre\n```\n# code\n```'), '##### Titre\n```\n# code\n```');
	});
});

describe('redactSecrets', () => {
	it('masks common secrets and key=value pairs', () => {
		const out = lib.redactSecrets('Bearer abcdefghijklmnopqrstuv sk-ant-api03-abcdefghijklmnop password=hunter22 token: "abcd1234" re_1234567890abcdefgh eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJ');
		assert.doesNotMatch(out, /hunter22|abcd1234|abcdefghijklmnopqrstuv|sk-ant|re_1234|eyJhbG/);
		assert.match(out, /password=\[REDACTED\]/);
	});

	it('leaves ordinary text alone and applies extra patterns', () => {
		assert.equal(lib.redactSecrets('le token expire vite'), 'le token expire vite');
		assert.equal(lib.redactSecrets('client 58144883', ['\\b\\d{8}\\b']), 'client [REDACTED]');
		assert.equal(lib.redactSecrets('ok', ['(']), 'ok');
	});
});

describe('markers', () => {
	it('detects a pending reply and paused sessions', () => {
		assert.ok(lib.hasPendingReply(`> a\n\n${lib.TURN_MARKER}`));
		assert.ok(!lib.hasPendingReply(`> a\n\n${lib.TURN_MARKER}\n\n${lib.REPLY_MARKER}`));
		assert.ok(lib.isPaused(`x ${lib.pausedMarker('s1')}`, 's1'));
		assert.equal(lib.findSessionJournal([{ name: 'a.md', content: 'x' }, { name: 'b.md', content: lib.sessionMarker('s1') }], 's1'), 'b.md');
	});

	it('extracts what was appended after the last reply, for backfill to preserve it', () => {
		const content = `> a\n\n${lib.REPLY_MARKER}\n\n### Synthèse · x\nRésumé : fait.\n`;
		assert.equal(lib.trailingExtras(content), '### Synthèse · x\nRésumé : fait.');
		assert.equal(lib.trailingExtras(`> a\n\n${lib.REPLY_MARKER}`), '');
		assert.equal(lib.trailingExtras('no marker here'), '');
	});

	it('drops a trailing open, unanswered turn instead of preserving it as extras (backfill will reconstruct it from the transcript)', () => {
		const broken = `> a\n\n${lib.REPLY_MARKER}\n\n--------------------------------------------\n\n> b\n\n${lib.TURN_MARKER}`;
		assert.equal(lib.trailingExtras(broken), '');
	});

	it('keeps a manual synthesis even when a broken open turn was appended after it', () => {
		const content = `> a\n\n${lib.REPLY_MARKER}\n\n### Synthèse · x\nRésumé : fait.\n\n--------------------------------------------\n\n> broken prompt\n\n${lib.TURN_MARKER}`;
		assert.equal(lib.trailingExtras(content), '### Synthèse · x\nRésumé : fait.');
	});

	it('only separates exchanges, never the first one of a session', () => {
		assert.ok(!lib.needsSeparator('# T\n\n## Session 2026-09-24 · abc (windows)\n'));
		assert.ok(lib.needsSeparator(`> a\n\n${lib.REPLY_MARKER}\n`));
	});

	it('attaches a new session to the header once', () => {
		const h = lib.renderHeader({ title: 'T', sessionId: 'aaaaaaaa-1', date: '2026-09-24', machine: 'windows', labels: L });
		const o = { sessionId: 'bbbbbbbb-2', date: '2026-09-25', machine: 'mac', labels: L };
		const once = lib.attachSessionToHeader(h, o);
		assert.equal(lib.attachSessionToHeader(once, o), once);
		assert.match(once, /<!-- journal:session aaaaaaaa-1 -->\n<!-- journal:session bbbbbbbb-2 -->/);
		assert.match(once, /- Sessions : `aaaaaaaa` 2026-09-24 \(windows\), `bbbbbbbb` 2026-09-25 \(mac\)/);
		assert.match(lib.setPlanLink(once, 'plan-t.md', L), /- Plan : \[plan-t\.md\]\(plan-t\.md\)/);
	});
});

describe('renderQuestions', () => {
	const input = {
		questions: [
			{ question: 'Layout ?', multiSelect: false, options: [{ label: 'Plat' }, { label: 'Dossier' }] },
			{ question: 'Canaux ?', multiSelect: true, options: [{ label: 'Mail' }, { label: 'SMS' }] },
			{ question: 'Nom ?', multiSelect: false, options: [{ label: 'A' }] },
			{ question: 'Oublié ?', options: [{ label: 'X' }] },
		],
	};

	it('renders choices, multi-select, free text, notes and missing answers', () => {
		const out = lib.renderQuestions(input, { answers: { 'Layout ?': 'Plat', 'Canaux ?': 'Mail, SMS', 'Nom ?': 'autre chose\nsur 2 lignes' }, annotations: { 'Layout ?': { notes: 'plus simple' } } }, L);
		assert.match(out, /\*\*Claude demande\*\* — Layout \?\n_Options : Plat · Dossier_\n> \[choix\] Plat\n> \[note\] plus simple/);
		assert.match(out, /> \[choix\] Mail · SMS/);
		assert.match(out, /> \[libre\] autre chose\n> sur 2 lignes/);
		assert.match(out, /Oublié \?\n_Options : X_\n> _\(sans réponse\)_/);
	});

	it('falls back to the tool_result text', () => {
		const out = lib.renderQuestions({ questions: [input.questions[0]] }, 'User has answered your questions: "Layout ?"="Dossier". You can now continue.', L);
		assert.match(out, /> \[choix\] Dossier/);
	});

	it('returns an empty string when nothing is understood', () => {
		assert.equal(lib.renderQuestions({}, {}, L), '');
	});
});

// Minimal transcript builders mirroring the real JSONL shape (one content block per assistant entry).
// Real prompts carry origin.kind === 'human' — tool-result entries never do.
/** @param {string} text */
const user = (text) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text }] } });
/** @param {string} text */
const say = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
/** @param {string} name @param {object} [input] */
const tool = (name, input = {}) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t-${name}-${Math.random()}`, name, input }] } });
const result = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } };

describe('transcript', () => {
	const entries = [user('premier'), say('ancien'), user('deuxième'), say('Je lis.'), tool('Read'), result, tool('Read'), tool('Bash'), say('Je modifie.'), tool('Edit', { file_path: 'C:\\repo\\app\\a.ts' }), tool('Write', { file_path: 'C:\\Users\\me\\.claude\\plans\\p.md' }), tool('Edit', { file_path: 'C:\\repo\\docs\\journals\\j.md' }), say('Fini.')];

	it('parses JSONL and ignores a half-written last line', () => {
		assert.equal(lib.parseTranscript('{"a":1}\n{"b":\n').length, 1);
	});

	it('isolates the current turn and ignores tool results / interruptions as prompts', () => {
		const turn = lib.currentTurn([...entries, user('[Request interrupted by user for tool use]')]);
		assert.equal(lib.userPromptText(entries[2]), 'deuxième');
		assert.equal(turn[0], entries[3]);
	});

	it('extracts blocks for the three verbosity levels', () => {
		const turn = lib.currentTurn(entries);
		assert.deepEqual(lib.extractAssistantBlocks(turn, 'final'), [{ type: 'text', text: 'Fini.' }]);
		assert.deepEqual(
			lib.extractAssistantBlocks(turn, 'text').map((b) => b.type === 'text' && b.text),
			['Je lis.', 'Je modifie.', 'Fini.'],
		);
		const full = lib.extractAssistantBlocks(turn, 'text+tools');
		assert.deepEqual(full[1], {
			type: 'tools',
			tools: [
				{ name: 'Read', count: 2 },
				{ name: 'Bash', count: 1 },
			],
		});
		assert.equal(lib.renderToolGroup(/** @type {any} */ (full[1]).tools), '_⚙ Read ×2, Bash_');
	});

	it('lists repo files touched by the turn, excluding plans outside the repo and the journals', () => {
		assert.deepEqual(lib.turnTouchedFiles(lib.currentTurn(entries), 'C:\\repo', ['docs/journals']), ['app/a.ts']);
		assert.deepEqual(lib.turnTouchedFiles([tool('Edit', { file_path: '/home/u/repo/src/x.ts' })], '/home/u/repo'), ['src/x.ts']);
	});

	it('only counts entries with origin.kind human as prompts (tool results and notifications are not)', () => {
		const notif = { type: 'user', origin: { kind: 'task-notification' }, message: { content: [{ type: 'text', text: 'ceci ressemble à du texte' }] } };
		const bare = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } };
		assert.equal(lib.userPromptText(notif), '');
		assert.equal(lib.userPromptText(bare), '');
		assert.equal(lib.currentTurn([user('a'), notif, say('x')]).length, 2);
	});

	it('finds the previous turn whether or not the new prompt is already in the transcript', () => {
		assert.equal(lib.previousTurn(entries, 'troisième')[0], entries[3]);
		assert.deepEqual(lib.previousTurn([...entries, user('troisième')], 'troisième')[0], entries[3]);
	});

	it('prefers Stop last_assistant_message when the transcript lags', () => {
		/** @type {lib.AssistantBlock[]} */
		const blocks = [{ type: 'text', text: 'Je lis.' }];
		assert.deepEqual(lib.reconcileLastMessage(blocks, 'Fini.', 'final'), [{ type: 'text', text: 'Fini.' }]);
		assert.equal(lib.reconcileLastMessage(blocks, 'Fini.', 'text').length, 2);
		assert.equal(lib.reconcileLastMessage([{ type: 'text', text: 'Fini.' }], 'Fini.', 'text').length, 1);
	});

	it('renders a reply with files, interruption flag and closing marker', () => {
		const out = lib.renderReply({ time: '14:32', blocks: [{ type: 'text', text: '# Titre\ncorps' }], files: ['app/a.ts'], interrupted: true, labels: L });
		assert.match(out, /^\*\*Claude\*\* · 14:32 · _\(tour interrompu\)_ · _fichiers : app\/a\.ts_\n\n#### Titre\ncorps\n\n<!-- journal:reply -->$/);
		assert.equal(lib.renderReply({ time: '1', blocks: [], files: [], labels: L }), lib.REPLY_MARKER);
	});
});

describe('resolveVerbosity', () => {
	const config = { verbosity: /** @type {const} */ ({ default: 'final', web: 'text+tools' }) };
	it('env override > web default > local default', () => {
		assert.equal(lib.resolveVerbosity(config, { CLAUDE_JOURNAL_VERBOSITY: 'text', CLAUDE_CODE_REMOTE: 'true' }), 'text');
		assert.equal(lib.resolveVerbosity(config, { CLAUDE_CODE_REMOTE: 'true' }), 'text+tools');
		assert.equal(lib.resolveVerbosity(config, { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), 'final');
		assert.equal(lib.resolveVerbosity({ verbosity: 'text' }, {}), 'text');
		assert.equal(lib.resolveVerbosity({}, { CLAUDE_JOURNAL_VERBOSITY: 'nope' }), 'final');
	});
});

describe('commit guard', () => {
	it('detects git commit behind rtk, env vars, -c flags and chains', () => {
		assert.ok(lib.isGitCommit('git add -A && git commit -m "x"'));
		assert.ok(lib.isGitCommit('rtk git commit -m x'));
		assert.ok(lib.isGitCommit('GIT_AUTHOR_NAME=a git -c user.name=b commit -F msg.txt'));
		assert.ok(!lib.isGitCommit('git log --grep commit'));
		assert.ok(!lib.isGitCommit('echo "git commit"x'));
	});

	it('finds where each commit runs (cd, pushd, Set-Location, git -C, variables)', () => {
		assert.deepEqual(lib.commitDirs('git add -A && git commit -m x'), [[]]);
		assert.deepEqual(lib.commitDirs('cd ../other && git commit -m x'), [['../other']]);
		assert.deepEqual(lib.commitDirs('git -C "C:/www/other app" commit -m x'), [['C:/www/other app']]);
		assert.deepEqual(lib.commitDirs('S="/tmp/scratch"; cd "$S/e2e/app" && git init -q . && git commit -m init'), [['/tmp/scratch/e2e/app']]);
		assert.deepEqual(lib.commitDirs('$d = "C:\\tmp"; Set-Location -Path $d; git commit -m x'), [['C:\\tmp']]);
		assert.deepEqual(lib.commitDirs('cd ~/code/app && git commit -m x', { HOME: '/Users/n' }), [['/Users/n/code/app']]);
		assert.deepEqual(lib.commitDirs('cd $UNKNOWN && git commit -m x'), [null]);
		assert.deepEqual(lib.commitDirs('(cd sub && git -C inner commit -m x)'), [['sub', 'inner']]);
		assert.ok(lib.isAmendNoEdit('git commit --amend --no-edit'));
	});

	it('extracts messages from heredoc, PowerShell here-string, -m and -F', () => {
		assert.equal(lib.extractCommitMessage(`git commit -m "$(cat <<'EOF'\nfeat: x\n\nbody\nEOF\n)"`), 'feat: x\n\nbody');
		assert.equal(lib.extractCommitMessage("git commit -m @'\nfeat: y\n\nbody\n'@"), 'feat: y\n\nbody');
		assert.equal(lib.extractCommitMessage('git commit -m "feat: z" -m "corps \\"quoté\\""'), 'feat: z\n\ncorps "quoté"');
		assert.equal(
			lib.extractCommitMessage('git commit -F .git/MSG', (f) => (f === '.git/MSG' ? 'from file' : null)),
			'from file',
		);
		assert.equal(lib.extractCommitMessage('git commit'), null);
	});

	it('lists what a commit message lacks', () => {
		const o = { journalRel: 'docs/journals/j.md', planRel: 'docs/journals/plan-j.md' };
		assert.deepEqual(lib.checkCommitMessage('feat: x', o), ['Journal: docs/journals/j.md', 'Plan: docs/journals/plan-j.md', 'synthèse']);
		assert.deepEqual(lib.checkCommitMessage('feat: x\n\nRésumé : fait.\n\nJournal: docs/journals/j.md\nPlan: docs/journals/plan-j.md\nCo-Authored-By: C <c@x>', o), []);
		assert.deepEqual(lib.checkCommitMessage('feat: x\n\nJournal: a\nCo-Authored-By: C <c@x>', { journalRel: 'a' }), ['synthèse']);
	});

	it('adds trailers once, before Co-Authored-By, keeping git comments last', () => {
		const t = [
			{ key: 'Journal', value: 'docs/journals/j.md' },
			{ key: 'Plan', value: 'docs/journals/plan-j.md' },
		];
		const msg = 'feat: x\n\nbody\n\nCo-Authored-By: C <c@x>\n';
		const once = lib.addTrailers(msg, t);
		assert.equal(once, 'feat: x\n\nbody\n\nJournal: docs/journals/j.md\nPlan: docs/journals/plan-j.md\nCo-Authored-By: C <c@x>\n');
		assert.equal(lib.addTrailers(once, t), once);
		assert.equal(lib.addTrailers('fix: y\n# Please enter the commit message\n', t.slice(0, 1)), 'fix: y\n\nJournal: docs/journals/j.md\n# Please enter the commit message\n');
		assert.equal(lib.addTrailers('fix: y\r\n', t.slice(0, 1)), 'fix: y\r\n\r\nJournal: docs/journals/j.md\r\n');
	});

	it('renders the change table from git name-status', () => {
		const out = lib.renderChangeTable('A\tnew.ts\nM\tapp.ts\nD\told.ts\nR100\ta.ts\tb.ts\n', L);
		assert.equal(out, '| Fichier | Changement |\n| --- | --- |\n| `new.ts` | nouveau |\n| `app.ts` | modifié |\n| `old.ts` | supprimé |\n| `b.ts` | renommé (← `a.ts`) |');
		assert.equal(lib.renderChangeTable('', L), '');
	});
});

describe('cloud enablement (.claude/settings.json)', () => {
	const source = { source: { source: 'github', repo: 'appynamic/ai-dev-skills' } };

	it('declares the marketplace and enables the plugin, keeping other keys', () => {
		const out = lib.withCloudPlugin({ permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'x@y': true } });
		assert.deepEqual(out, { permissions: { allow: ['Bash(ls)'] }, enabledPlugins: { 'x@y': true, 'journal@ai-dev-skills': true }, extraKnownMarketplaces: { 'ai-dev-skills': source } });
		assert.deepEqual(lib.withCloudPlugin(out), out, 'idempotent');
	});

	it('keeps a marketplace source already declared (fork, local dir)', () => {
		const custom = { source: { source: 'directory', path: '.' } };
		assert.deepEqual(lib.withCloudPlugin({ extraKnownMarketplaces: { 'ai-dev-skills': custom } }).extraKnownMarketplaces['ai-dev-skills'], custom);
	});

	it('removes exactly what it added, emptying the object when nothing else is left', () => {
		assert.deepEqual(lib.withCloudPlugin(lib.withCloudPlugin({}), true), {});
		const other = lib.withCloudPlugin({ enabledPlugins: { 'other@ai-dev-skills': true } });
		assert.deepEqual(lib.withCloudPlugin(other, true), { enabledPlugins: { 'other@ai-dev-skills': true }, extraKnownMarketplaces: { 'ai-dev-skills': source } }, 'marketplace kept while another of its plugins is on');
	});

	it('flags a missing or disabled plugin and a missing marketplace', () => {
		assert.match(lib.cloudPluginProblems(null)[0], /not enabled/);
		assert.match(lib.cloudPluginProblems({ enabledPlugins: { 'journal@ai-dev-skills': false } })[0], /not enabled/);
		assert.match(lib.cloudPluginProblems({ enabledPlugins: { 'journal@ai-dev-skills': true } })[0], /marketplace/);
		assert.deepEqual(lib.cloudPluginProblems(lib.withCloudPlugin({})), []);
	});
});

describe('plugin install scope', () => {
	const at = (projectPath) => ({ scope: 'project', projectPath });
	const inst = (...list) => ({ plugins: { 'journal@ai-dev-skills': list } });

	it('says nothing when the install file is unreadable, or the plugin is user-scoped', () => {
		assert.deepEqual(lib.pluginInstallProblems(null, 'C:/www/app', 'win32'), []);
		assert.deepEqual(lib.pluginInstallProblems(inst({ scope: 'user' }, at('C:\\www\\other')), 'C:/www/app', 'win32'), []);
	});

	it('flags a leftover project-scope install that pins an old version next to the user-scope one', () => {
		const user = { scope: 'user', version: '1.5.0' };
		const [p] = lib.pluginInstallProblems(inst(user, { ...at('c:\\www\\app'), version: '1.3.9' }), 'C:/www/app', 'win32');
		assert.match(p, /project scope here: c:\\www\\app \(1\.3\.9\), pinned while the user-scope one is 1\.5\.0.*uninstall journal@ai-dev-skills --scope project/);
	});

	it('flags a missing install, or one made for another project', () => {
		assert.match(lib.pluginInstallProblems({ plugins: {} }, '/repo', 'linux')[0], /not installed.*--scope user/);
		assert.match(lib.pluginInstallProblems(inst(at('/other')), '/repo', 'linux')[0], /other projects only \(\/other\)/);
	});

	it('flags a project-only install on Windows, whatever the drive-letter case', () => {
		for (const p of ['C:\\www\\app', 'c:\\www\\app', 'c:/www/app/']) assert.match(lib.pluginInstallProblems(inst(at(p)), 'C:/www/app', 'win32')[0], /case-sensitively.*--scope user/);
	});

	it('accepts a project-only install elsewhere, where paths are case-exact', () => {
		assert.deepEqual(lib.pluginInstallProblems(inst(at('/repo/')), '/repo', 'linux'), []);
		assert.equal(lib.pluginInstallProblems(inst(at('/Repo')), '/repo', 'darwin').length, 1);
	});
});

describe('defender exclusion', () => {
	it('suggests excluding the project root on Windows only', () => {
		const W = String.raw;
		assert.equal(lib.defenderExclusionCommand('C:/www/app', 'win32'), W`Add-MpPreference -ExclusionPath 'C:\www\app'`);
		assert.equal(lib.defenderExclusionCommand('C:\\www\\app\\', 'win32'), W`Add-MpPreference -ExclusionPath 'C:\www\app'`);
		assert.equal(lib.defenderExclusionCommand("C:/Users/O'Neil/app", 'win32'), W`Add-MpPreference -ExclusionPath 'C:\Users\O''Neil\app'`);
		assert.equal(lib.defenderExclusionCommand('/repo', 'linux'), null);
		assert.equal(lib.defenderExclusionCommand('/repo', 'darwin'), null);
	});
});

describe('journal dir', () => {
	const W = String.raw;
	const pick = (/** @type {ReturnType<typeof lib.resolveJournalDir>} */ r) => ({ dir: r.dir, dirRel: r.dirRel, label: r.label, external: r.external });

	it('keeps a relative dir inside the repo, with an optional project subfolder', () => {
		assert.deepEqual(pick(lib.resolveJournalDir(W`C:\www\app`, {}, W`C:\Users\n`)), { dir: W`C:\www\app\docs\journals`, dirRel: 'docs/journals', label: 'docs/journals', external: false });
		assert.deepEqual(pick(lib.resolveJournalDir('/Users/n/app', { dir: 'docs/journals/', project: 'api' }, '/Users/n')), { dir: '/Users/n/app/docs/journals/api', dirRel: 'docs/journals/api', label: 'docs/journals/api', external: false });
	});

	it('puts journals of a shared dir in a per-repo subfolder (Windows drive, UNC, ../)', () => {
		assert.deepEqual(pick(lib.resolveJournalDir(W`C:\www\app`, { dir: W`G:\Mon Drive\journals` }, W`C:\Users\n`)), { dir: W`G:\Mon Drive\journals\app`, dirRel: null, label: 'app', external: true });
		assert.equal(lib.resolveJournalDir(W`C:\www\app`, { dir: W`\\nas\equipe\journals`, project: 'client/app' }, W`C:\Users\n`).dir, W`\\nas\equipe\journals\client\app`);
		assert.equal(lib.resolveJournalDir(W`C:\www\app`, { dir: '../journals' }, W`C:\Users\n`).dir, W`C:\www\journals\app`);
		assert.equal(lib.resolveJournalDir(W`C:\www\app`, { dir: '~/Google Drive/journals' }, W`C:\Users\n`).dir, W`C:\Users\n\Google Drive\journals\app`);
	});

	it('expands ~ and handles Mac volumes; "" opts out of the subfolder, .. is ignored', () => {
		assert.equal(lib.resolveJournalDir('/Users/n/app', { dir: '~/Library/CloudStorage/GoogleDrive-n/Mon Drive/journals' }, '/Users/n').dir, '/Users/n/Library/CloudStorage/GoogleDrive-n/Mon Drive/journals/app');
		assert.deepEqual(pick(lib.resolveJournalDir('/Users/n/app', { dir: '/Volumes/equipe/journals', project: '' }, '/Users/n')), { dir: '/Volumes/equipe/journals', dirRel: null, label: '', external: true });
		assert.equal(lib.resolveJournalDir('/Users/n/app', { dir: '/Volumes/j', project: '../../etc' }, '/Users/n').dir, '/Volumes/j/etc');
	});
});

describe('autoTitleSpawnOptions', () => {
	it('keeps the autotitle child alive after the hook process exits', async () => {
		const { spawnSync } = await import('node:child_process');
		const fs = await import('node:fs');
		const os = await import('node:os');
		const path = await import('node:path');
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-spawn-'));
		const marker = path.join(dir, 'alive');
		const child = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok'), 1000)`;
		const hook = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], ${JSON.stringify(lib.autoTitleSpawnOptions())}).unref()`;
		spawnSync(process.execPath, ['-e', hook], { windowsHide: true });
		await new Promise((resolve) => setTimeout(resolve, 2500));
		const alive = fs.existsSync(marker);
		fs.rmSync(dir, { recursive: true, force: true });
		assert.ok(alive, 'the detached child was killed with its parent');
	});
});

describe('withCloudHooks', () => {
	it('adds the five gated hooks, keeps other hooks, idempotent', () => {
		const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] };
		const out = lib.withCloudHooks({ hooks: { PreToolUse: [other] }, model: 'x' });
		assert.equal(out.model, 'x');
		assert.deepEqual(out.hooks.PreToolUse[0], other);
		assert.equal(out.hooks.PreToolUse.length, 2);
		assert.equal(out.hooks.PreToolUse[1].matcher, 'Bash|PowerShell');
		assert.match(out.hooks.SessionStart[0].hooks[0].command, /CLAUDE_CODE_REMOTE.*journal-runtime\/journal\.mjs" session/);
		assert.deepEqual(lib.withCloudHooks(out), out);
		assert.deepEqual(lib.cloudHookProblems(out), []);
	});
	it('replaces legacy plugins/ path hooks and removes cleanly', () => {
		const legacy = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'if [ "$CLAUDE_CODE_REMOTE" = "true" ]; then node "$CLAUDE_PROJECT_DIR/plugins/journal/skills/journal/scripts/journal.mjs" stop; fi' }] }] } };
		assert.equal(lib.withCloudHooks(legacy).hooks.Stop.length, 1);
		assert.deepEqual(lib.withCloudHooks(lib.withCloudHooks({}), true), {});
		assert.equal(lib.cloudHookProblems(null).length, 1);
	});
});

describe('commit guard: heredocs', () => {
	const journal = 'Journal: docs/journals/x.md';
	it('reads the heredoc of git commit, not an earlier one', () => {
		const cmd = `cat >> notes.md <<'EOF'\nsynthesis\nEOF\ngit add -A && git commit -F - <<'EOF'\nsubject\n\nbody\n\n${journal}\nEOF`;
		assert.equal(lib.extractCommitMessage(cmd), `subject\n\nbody\n\n${journal}`);
	});
	it('reads -m after git commit only', () => {
		assert.equal(lib.extractCommitMessage('grep -m 1 x f && git commit -m "s" -m "b"'), 's\n\nb');
	});
	it('falls back to a heredoc piped into git commit -F -', () => {
		assert.equal(lib.extractCommitMessage("cat <<'EOF' | git commit -F -\nsubject\nEOF"), 'subject');
	});
	it('ignores git commit inside a heredoc body', () => {
		assert.equal(lib.isGitCommit("python3 - <<'PY'\nx = '''\ngit commit -m x\n'''\nPY"), false);
		assert.equal(lib.isGitCommit("cat <<'EOF' | git commit -F -\nsubject\nEOF"), true);
		assert.deepEqual(lib.commitDirs("cat > f <<'EOF'\ncd /elsewhere\ngit commit\nEOF"), []);
	});
});

describe('continuationTurn (turn started by a background task notification)', () => {
	const prompt = { type: 'user', origin: { kind: 'human' }, message: { content: 'analyse ça' } };
	const waiting = { type: 'assistant', message: { content: [{ type: 'text', text: "J'attends l'agent." }] } };
	const notif = { type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<status>completed</status>' } };
	const tool = { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } };
	const conclusion = { type: 'assistant', message: { content: [{ type: 'text', text: 'Conclusion.' }] } };

	it('returns the entries after the notification, so its reply is not lost', () => {
		const turn = lib.continuationTurn([prompt, waiting, notif, tool, conclusion]);
		assert.deepEqual(turn, [tool, conclusion]);
		assert.deepEqual(lib.extractAssistantBlocks(turn ?? [], 'final'), [{ type: 'text', text: 'Conclusion.' }]);
	});

	it('also recognises a notification without origin metadata', () => {
		const bare = { type: 'user', message: { content: '<task-notification>\n</task-notification>' } };
		assert.deepEqual(lib.continuationTurn([prompt, waiting, bare, conclusion]), [conclusion]);
	});

	it('is null when the latest activity follows a typed prompt (e.g. a /journal command)', () => {
		assert.equal(lib.continuationTurn([prompt, waiting]), null);
		assert.equal(lib.continuationTurn([notif, conclusion, prompt, waiting]), null);
	});
});

describe('model / effort / quota usage line', () => {
	const L = lib.LABELS.fr;
	it('parses the effort suffix of an Antigravity modelName', () => {
		assert.deepEqual(lib.parseAgyModel('gemini-3.8-flash-low'), { model: 'gemini-3.8-flash', effort: 'low' });
		assert.deepEqual(lib.parseAgyModel('auto'), { model: 'auto' });
		assert.deepEqual(lib.parseAgyModel(undefined), {});
	});
	it('lists the main-thread models of a turn (Fable included) and its last effort', () => {
		const turn = [
			{ type: 'assistant', effort: 'high', message: { model: 'claude-opus-5-5' } },
			{ type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5' } },
			{ type: 'assistant', effort: 'high', message: { model: 'claude-fable-5-2' } },
			{ type: 'assistant', message: { model: '<synthetic>' } },
		];
		assert.deepEqual(lib.turnModels(turn), { models: ['claude-opus-5-5', 'claude-fable-5-2'], effort: 'high' });
	});
	it('reads status line rate limits as used %, a past reset counting as 0 %', () => {
		const now = 1_000_000_000_000;
		const rl = { five_hour: { used_percentage: 9.4, resets_at: now / 1000 - 1 }, seven_day: { used_percentage: 2, resets_at: now / 1000 + 3600 } };
		assert.deepEqual(lib.usageFromRateLimits(rl, now), { fiveHour: 0, weekly: 2, kind: 'used' });
		assert.equal(lib.usageFromRateLimits(undefined), undefined);
	});
	it('renders start / end lines in each agent convention', () => {
		assert.equal(lib.renderUsageLine({ phase: 'start', models: ['claude-opus-5-5'], effort: 'high', usage: { fiveHour: 2, weekly: 1, kind: 'used' } }, L), '_⚙ claude-opus-5-5 · high · début : 2 % 5h / 1 % hebdo (utilisé)_');
		assert.equal(lib.renderUsageLine({ phase: 'end', usage: { fiveHour: 96, kind: 'remaining' } }, L), '_⚙ fin : 96 % 5h / — hebdo (restant)_');
		assert.equal(lib.renderUsageLine({ phase: 'end' }, L), '');
	});
	it('completes the last start line with the first model of the turn, unless one is known', () => {
		const used = { models: ['claude-opus-5-6', 'claude-fable-5-2'], effort: 'high' };
		const doc = (/** @type {string} */ line) => `> old\n\n${lib.TURN_MARKER}\n\n> go\n\n${line ? `${line}\n\n` : ''}${lib.TURN_MARKER}\n`;
		assert.equal(lib.setStartModel(doc('_⚙ début : 2 % 5h / 1 % hebdo (utilisé)_'), used), doc('_⚙ claude-opus-5-6 · high · début : 2 % 5h / 1 % hebdo (utilisé)_'));
		assert.equal(lib.setStartModel(doc('_⚙ low · début : 2 % 5h / 1 % hebdo (utilisé)_'), used), doc('_⚙ claude-opus-5-6 · low · début : 2 % 5h / 1 % hebdo (utilisé)_'));
		assert.equal(lib.setStartModel(doc(''), used), doc('_⚙ claude-opus-5-6 · high_'));
		const known = doc('_⚙ claude-haiku-5-5 · low · début : 2 % 5h / 1 % hebdo (utilisé)_');
		assert.equal(lib.setStartModel(known, used), known);
		assert.equal(lib.setStartModel(doc(''), { models: [] }), doc(''));
	});
	it('keeps the turn / reply markers last', () => {
		const p = lib.renderPrompt('hello', false, '_⚙ x_');
		assert.ok(p.endsWith(`_⚙ x_\n\n${lib.TURN_MARKER}`));
		const r = lib.renderReply({ time: '10:00', blocks: [{ type: 'text', text: 'ok' }], files: [], labels: L, usage: '_⚙ y_' });
		assert.ok(r.endsWith(`ok\n\n_⚙ y_\n\n${lib.REPLY_MARKER}`));
	});
});
