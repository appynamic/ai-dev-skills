// @ts-check
// Pure logic of the journal skill (github.com/appynamic/ai-dev-skills): no filesystem, no
// process, no git. Everything here is covered by journal-lib.test.mjs (node:test).
import path from 'node:path';

export const SEPARATOR = '--------------------------------------------';

/** @typedef {'final' | 'text' | 'text+tools'} Verbosity */
/** @type {Verbosity[]} */
export const VERBOSITIES = ['final', 'text', 'text+tools'];

/**
 * @typedef {object} JournalConfig
 * @property {string} dir
 * @property {string} [project] subfolder of `dir`; defaults to the repo name when `dir` is outside the repo
 * @property {'fr' | 'en'} locale
 * @property {boolean} enforceCommit
 * @property {{ default?: Verbosity, web?: Verbosity } | Verbosity} [verbosity]
 * @property {string[]} [redact]
 * @property {boolean} [usage] model · effort · quotas line at each prompt and reply (default true; quotas need `install.mjs --statusline`)
 * @property {boolean | string} [usageProbe] where no status line runs (VS Code), reads the quotas with a background `claude -p` (Haiku, low) after a prompt / reply: true, or a string = a custom command printing its stream-json (default false; env CLAUDE_JOURNAL_USAGE_PROBE=1)
 * @property {boolean | string} [autoTitle] names a draft after its first reply: true = `claude -p` (Haiku), a string = a custom command (prompt on stdin, title on stdout), false = off
 */

/** @type {JournalConfig} */
export const DEFAULT_CONFIG = { dir: 'docs/journals', locale: 'fr', enforceCommit: true, verbosity: { default: 'final', web: 'text+tools' }, redact: [], autoTitle: true };

/**
 * Spawn options for the background `autotitle` process, which must outlive the hook that starts it.
 * `detached` is required on every platform, win32 included: libuv puts each non-detached child in a
 * KILL_ON_JOB_CLOSE job object, so it dies the moment the hook's node exits (1.3.2 regression: drafts
 * were never renamed). A detached win32 child has no console, so EVERY console program it starts
 * (the title command, but also each `git` call) needs windowsHide: without it Windows allocates a
 * fresh console, shown as a Windows Terminal flash (1.3.3: two flashes, from the two git calls).
 */
export function autoTitleSpawnOptions() {
	return /** @type {const} */ ({ detached: true, stdio: 'ignore', windowsHide: true });
}

export const LABELS = {
	fr: { claude: 'Claude', asks: 'Claude demande', options: 'Options', choice: 'choix', note: 'note', free: 'libre', noAnswer: 'sans réponse', files: 'fichiers', interrupted: 'tour interrompu', plan: 'Plan', sessions: 'Sessions', session: 'Session', none: '—', planValidated: 'Plan validé', draft: 'Brouillon', journal: 'Journal', file: 'Fichier', change: 'Changement', image: 'image jointe', usageStart: 'début', usageEnd: 'fin', fiveHour: '5h', weekly: 'hebdo', used: 'utilisé', remaining: 'restant', status: { A: 'nouveau', M: 'modifié', D: 'supprimé', R: 'renommé', C: 'copié', T: 'type modifié', U: 'en conflit' } },
	en: { claude: 'Claude', asks: 'Claude asks', options: 'Options', choice: 'choice', note: 'note', free: 'free text', noAnswer: 'no answer', files: 'files', interrupted: 'interrupted turn', plan: 'Plan', sessions: 'Sessions', session: 'Session', none: '—', planValidated: 'Plan approved', draft: 'Draft', journal: 'Journal', file: 'File', change: 'Change', image: 'attached image', usageStart: 'start', usageEnd: 'end', fiveHour: '5h', weekly: 'weekly', used: 'used', remaining: 'remaining', status: { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', U: 'conflicted' } },
};

/** @param {string | undefined} locale */
export function labelsFor(locale) {
	return locale === 'en' ? LABELS.en : LABELS.fr;
}

// ─── Markers ──────────────────────────────────────────────────────────────────
// All machine markers share the `journal:` prefix so user/assistant text quoting them can be
// neutralised by escapeMarkers() without touching any other HTML comment.

/** @param {string} sessionId */
export function sessionMarker(sessionId) {
	return `<!-- journal:session ${sessionId} -->`;
}
/** @param {string} sessionId */
export function pausedMarker(sessionId) {
	return `<!-- journal:paused ${sessionId} -->`;
}
/** End of a pause or discard: the prompts typed before it that aren't in the journal must stay out of it. @param {string} sessionId @param {string} iso */
export function resumedMarker(sessionId, iso) {
	return `<!-- journal:resumed ${sessionId} ${iso} -->`;
}
/** Latest resume of the session, epoch ms (0 = never paused). @param {string} content @param {string} sessionId */
export function resumedAt(content, sessionId) {
	const all = [...content.matchAll(/<!-- journal:resumed (\S+) (\S+) -->/g)].filter((m) => m[1] === sessionId).map((m) => Date.parse(m[2]) || 0);
	return Math.max(0, ...all);
}
export const TURN_MARKER = '<!-- journal:turn -->';
export const REPLY_MARKER = '<!-- journal:reply -->';
/** A title suggested by a model, not chosen: the journal stays provisional (a plan or `/journal <title>` replaces it, discard deletes it). */
export const AUTO_TITLE_MARKER = '<!-- journal:auto-title -->';

/** @param {string} text */
export function escapeMarkers(text) {
	return text.replace(/<!--(\s*)journal:/g, '&lt;!--$1journal:');
}

/**
 * Anything appended after the last known reply (typically a `### Synthèse` block from `/journal
 * note`) is not reconstructible from a transcript: backfill must not silently drop it.
 * @param {string} content
 */
export function trailingExtras(content) {
	const at = content.lastIndexOf(REPLY_MARKER);
	if (at === -1) return '';
	let tail = content.slice(at + REPLY_MARKER.length);
	// A prompt a hook already wrote before breaking, with no reply after it, is mechanical
	// residue that backfill's own transcript walk will reconstruct correctly on its own — strip
	// just that broken trailing exchange, but keep whatever legitimate content (e.g. a manually
	// written synthesis) precedes it in the same tail.
	const lastTurn = tail.lastIndexOf(TURN_MARKER);
	if (lastTurn !== -1 && tail.indexOf(REPLY_MARKER, lastTurn) === -1) {
		const cut = tail.lastIndexOf(SEPARATOR, lastTurn);
		tail = cut === -1 ? '' : tail.slice(0, cut);
	}
	return tail.replace(/^\s+/, '').replace(/\s+$/, '');
}

/** @param {string} content */
export function hasPendingReply(content) {
	return content.lastIndexOf(TURN_MARKER) > content.lastIndexOf(REPLY_MARKER);
}

/** @param {string} content @param {string} sessionId */
export function isPaused(content, sessionId) {
	return content.includes(pausedMarker(sessionId));
}

/** @param {string} content */
export function isAutoTitled(content) {
	return content.includes(AUTO_TITLE_MARKER);
}

/** Marker right after the last session marker (header), at most once; `false` removes it. @param {string} content @param {boolean} on */
export function setAutoTitled(content, on) {
	const without = content.replace(new RegExp(`${AUTO_TITLE_MARKER}\\n?`, 'g'), '');
	if (!on) return without;
	const last = [...without.matchAll(/<!-- journal:session [^>]+ -->\n/g)].at(-1);
	if (!last || last.index === undefined) return without.replace(/^(# .*\n)/, `$1\n${AUTO_TITLE_MARKER}\n`);
	const at = last.index + last[0].length;
	return `${without.slice(0, at)}${AUTO_TITLE_MARKER}\n${without.slice(at)}`;
}

/** Not named by anyone yet: a `brouillon-…` draft or a model-suggested title. @param {string} name @param {string} content */
export function isProvisional(name, content) {
	return Boolean(parseJournalFileName(name)?.draft) || isAutoTitled(content);
}

// ─── Discarded sessions ───────────────────────────────────────────────────────
// A discard deletes the journal, so it cannot be recorded IN the journal the way a pause is:
// the next prompt would find no journal and start a fresh draft. The list lives beside it.

/** Enough for months of discards; older ids belong to sessions that will never prompt again. */
export const DISCARDED_KEEP = 200;

/** @param {string} content one session id per line */
export function parseDiscarded(content) {
	return content
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith('#'));
}

/** @param {string} content @param {string} sessionId @param {boolean} discarded @returns {string} */
export function setDiscarded(content, sessionId, discarded) {
	const ids = parseDiscarded(content).filter((id) => id !== sessionId);
	if (discarded) ids.push(sessionId);
	const kept = ids.slice(-DISCARDED_KEEP);
	return kept.length ? `${kept.join('\n')}\n` : '';
}

/**
 * @param {{ name: string, content: string }[]} files
 * @param {string} sessionId
 * @returns {string | null}
 */
export function findSessionJournal(files, sessionId) {
	const marker = sessionMarker(sessionId);
	const hit = files.find((f) => f.content.includes(marker));
	return hit ? hit.name : null;
}

// ─── Text normalisation ───────────────────────────────────────────────────────

/** NFC because macOS may hand us NFD text, which would produce phantom diffs between machines. @param {string} text */
export function normalizeText(text) {
	return String(text ?? '')
		.replace(/\r\n?/g, '\n')
		.normalize('NFC')
		.replace(/^\s*\n/, '')
		.replace(/\s+$/, '');
}

/** Every line gets its own `>` — a lone `>` on blank lines keeps multi-paragraph prompts inside one quote. @param {string} text */
export function quotePrompt(text) {
	return normalizeText(text)
		.split('\n')
		.map((l) => l.replace(/\s+$/, ''))
		.map((l) => (l ? `> ${l}` : '>'))
		.join('\n');
}

const IDE_TAGS = ['ide_opened_file', 'ide_selection', 'system-reminder', 'ide_diagnostics'];

/** Strips editor/harness wrappers that are not part of what the user typed. @param {string} raw */
export function cleanPrompt(raw) {
	let text = String(raw ?? '');
	for (const tag of IDE_TAGS) text = text.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'g'), '');
	text = normalizeText(text);
	if (!text) return '';
	if (/^\[Request interrupted/.test(text)) return '';
	// Context compaction: a summary written by the harness, in the middle of a turn.
	if (/^This session is being continued from a previous conversation that ran out of context/.test(text)) return '';
	if (/^<(local-command-|task-notification|command-message)/.test(text)) return '';
	const cmd = text.match(/^<command-name>([^<]*)<\/command-name>/);
	if (cmd) {
		const name = cmd[1].trim();
		// Built-in harness commands (/model, /clear…) are noise; skills stay visible.
		if (/^\/(model|clear|compact|config|cost|help|hooks|login|logout|memory|permissions|status|resume|exit|fast|effort|context)$/.test(name)) return '';
		const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1].trim();
		return args ? `${name} ${args}` : name;
	}
	return text;
}

/** @param {string} text */
export function isJournalCommand(text) {
	// Plugin skills are namespaced: `/journal:journal <title>` is the same command as `/journal <title>`.
	return /^\/journal(:journal)?(\s|$)/.test(text.trim());
}

/** Journal headings stay the outline; assistant headings are pushed below them. @param {string} text */
export function demoteHeadings(text, by = 3) {
	let fence = false;
	return text
		.split('\n')
		.map((line) => {
			if (/^\s*(```|~~~)/.test(line)) fence = !fence;
			if (fence) return line;
			const m = line.match(/^(#{1,6})(\s.*)$/);
			if (!m) return line;
			return `${'#'.repeat(Math.min(6, m[1].length + by))}${m[2]}`;
		})
		.join('\n');
}

// ─── Secrets ──────────────────────────────────────────────────────────────────
// Journals are committed: a secret pasted in a prompt would otherwise live forever in git history.

const SECRET_PATTERNS = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:private-key]'],
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[REDACTED:jwt]'],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, '$1 [REDACTED]'],
	[/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, '[REDACTED]'],
	[/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
	[/\bre_[A-Za-z0-9_]{16,}/g, '[REDACTED]'],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
	[/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
	[/\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret))(\s*[:=]\s*)(["']?)([^\s"'`,;]{4,})\3/gi, '$1$2$3[REDACTED]$3'],
];

/** @param {string} text @param {string[]} [extra] extra regex sources from journal.config.json */
export function redactSecrets(text, extra = []) {
	let out = String(text ?? '');
	for (const [re, rep] of SECRET_PATTERNS) out = out.replace(/** @type {RegExp} */ (re), /** @type {string} */ (rep));
	for (const src of extra) {
		try {
			out = out.replace(new RegExp(src, 'g'), '[REDACTED]');
		} catch {
			// an invalid user pattern must never break journaling
		}
	}
	return out;
}

// ─── Names ────────────────────────────────────────────────────────────────────

const STOPWORDS = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'l', 'd', 'et', 'ou', 'pour', 'un', 'une', 'a', 'au', 'aux', 'en', 'sur', 'avec', 'dans', 'par', 'the', 'of', 'and', 'for', 'to', 'an', 'in', 'on', 'with', 'plan']);

/** @param {string} title */
export function slugify(title, maxWords = 5) {
	// Only the part before an em dash / colon names the feature; the rest is a subtitle.
	const head = String(title ?? '').split(/\s[—–-]\s|:\s/)[0];
	const words = head
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim()
		.split(/\s+/)
		.filter((w) => w && !STOPWORDS.has(w));
	return words.slice(0, maxWords).join('-').slice(0, 60).replace(/-+$/, '') || 'journal';
}

/**
 * The feature name in a plan / journal title: no `Plan —` prefix, no subtitle after a dash.
 * The prefix goes first: `Plan — X — details` names X, not "Plan".
 * @param {string} title
 */
export function shortTitle(title) {
	const head = String(title ?? '').trim().replace(/^plan\s*[:—–-]\s*/i, '');
	return head.split(/\s[—–-]\s/)[0].replace(/`/g, '').trim();
}

/** Does the title hold a word worth a slug (slugify would not fall back to `journal`)? @param {string} title */
export function hasSlugWords(title) {
	return slugify(title) !== 'journal' || /\bjournal\b/i.test(String(title ?? ''));
}

export const JOURNAL_RE = /^(\d{4}-\d{2}-\d{2})--(\d{3})-(.+)\.md$/;

/** @param {string} date @param {number} seq @param {string} slug */
export function journalFileName(date, seq, slug) {
	return `${date}--${String(seq).padStart(3, '0')}-${slug}.md`;
}

/** @param {string} slug */
export function planFileName(slug) {
	return `plan-${slug}.md`;
}

/** @param {string} sessionId */
export function draftSlug(sessionId) {
	return `brouillon-${sessionId.slice(0, 8)}`;
}

/**
 * @param {string} name
 * @returns {{ date: string, seq: number, slug: string, draft: boolean } | null}
 */
export function parseJournalFileName(name) {
	const m = path.posix.basename(name).match(JOURNAL_RE);
	if (!m) return null;
	return { date: m[1], seq: Number(m[2]), slug: m[3], draft: m[3].startsWith('brouillon-') };
}

/** @param {string[]} names @param {string} date */
export function nextSeq(names, date) {
	let max = 0;
	for (const n of names) {
		const p = parseJournalFileName(n);
		if (p && p.date === date && p.seq > max) max = p.seq;
	}
	return max + 1;
}

/**
 * A slug names one feature: journal `…--NNN-<slug>.md` and `plan-<slug>.md` must stay a pair.
 * @param {string} slug @param {string[]} names existing file names in the journals dir @param {string} [ownName] the journal being renamed
 */
export function uniqueSlug(slug, names, ownName) {
	const taken = new Set();
	for (const n of names) {
		if (n === ownName) continue;
		const p = parseJournalFileName(n);
		if (p) taken.add(p.slug);
	}
	if (!taken.has(slug)) return slug;
	for (let i = 2; ; i++) if (!taken.has(`${slug}-${i}`)) return `${slug}-${i}`;
}

/** Journal text kept for the title prompt: the exchanges are enough to name a feature. */
export const TITLE_PROMPT_MAX = 8000;

/**
 * The prompt that asks a model to name a draft journal from its exchanges so far (markers,
 * separators and header stripped, long journals cut — the first exchange names the feature).
 * @param {string} content journal content
 */
export function titlePrompt(content) {
	const at = content.search(/^## /m);
	const body = (at === -1 ? content : content.slice(at))
		.replace(/<!-- journal:[^>]*-->/g, '')
		.replaceAll(SEPARATOR, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim()
		.slice(0, TITLE_PROMPT_MAX);
	// The ask comes last too: placed only before a French conversation, the title came back in French.
	return [
		'Below is the start of a developer conversation with an AI coding agent (prompts quoted with ">", agent replies after them).',
		'',
		'<conversation>',
		body,
		'</conversation>',
		'',
		'Give this conversation a short title IN ENGLISH (3 to 6 words), whatever language it is written in, naming the feature, fix or topic being worked on, e.g. "Journal auto title from summary".',
		'Reply with the English title only: no quotes, no markdown, no final period.',
	].join('\n');
}

/**
 * What a model answered, reduced to a title: last meaningful line, without a "Title:" prefix,
 * quotes, markdown or final period. '' when nothing usable came back.
 * @param {string} output
 */
export function parseTitleOutput(output) {
	const line = String(output ?? '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l && !/^```/.test(l))
		.at(-1);
	if (!line) return '';
	const title = line
		.replace(/^#+\s*/, '')
		.replace(/^\**\s*title\s*\**\s*:\s*/i, '')
		.replace(/^[*_`"'“«\s]+|[*_`"'”»\s.]+$/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	if (!title || title.length > 80 || title.split(' ').length > 10) return '';
	return title;
}

/** @param {string} md @param {string} [fallback] */
export function planTitle(md, fallback = 'Plan') {
	const line = String(md ?? '')
		.split(/\r?\n/)
		.find((l) => /^#\s+\S/.test(l));
	return line ? line.replace(/^#\s+/, '').trim() : fallback;
}

// ─── Dates ────────────────────────────────────────────────────────────────────

/** @param {number} n */
function pad(n) {
	return String(n).padStart(2, '0');
}
/** @param {Date} d */
export function localDate(d = new Date()) {
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** @param {Date} d */
export function localTime(d = new Date()) {
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ─── Rendering ────────────────────────────────────────────────────────────────

/**
 * @param {{ title: string, sessionId: string, date: string, machine: string, labels: typeof LABELS.fr }} o
 */
export function renderHeader(o) {
	return [`# ${o.title}`, '', sessionMarker(o.sessionId), '', `- ${o.labels.plan} : ${o.labels.none}`, `- ${o.labels.sessions} : \`${o.sessionId.slice(0, 8)}\` ${o.date} (${o.machine})`, ''].join('\n');
}

/** @param {{ date: string, sessionId: string, machine: string, labels: typeof LABELS.fr }} o */
export function renderSessionHeading(o) {
	return `## ${o.labels.session} ${o.date} · ${o.sessionId.slice(0, 8)} (${o.machine})`;
}

/**
 * Adds a second (third…) session to an existing journal header.
 * @param {string} content @param {{ sessionId: string, date: string, machine: string, labels: typeof LABELS.fr }} o
 */
export function attachSessionToHeader(content, o) {
	let out = content;
	if (!out.includes(sessionMarker(o.sessionId))) {
		const markers = [...out.matchAll(/<!-- journal:session [^>]+ -->\n/g)];
		const last = markers.at(-1);
		if (last && last.index !== undefined) out = out.slice(0, last.index + last[0].length) + `${sessionMarker(o.sessionId)}\n` + out.slice(last.index + last[0].length);
		else out = out.replace(/^(# .*\n)/, `$1\n${sessionMarker(o.sessionId)}\n`);
	}
	const entry = `\`${o.sessionId.slice(0, 8)}\` ${o.date} (${o.machine})`;
	const re = new RegExp(`^(- ${o.labels.sessions} : .*)$`, 'm');
	if (re.test(out) && !out.match(re)?.[1].includes(entry)) out = out.replace(re, `$1, ${entry}`);
	return out;
}

/** @param {string} content @param {string} planName @param {typeof LABELS.fr} labels */
export function setPlanLink(content, planName, labels) {
	const re = new RegExp(`^- ${labels.plan} : .*$`, 'm');
	const line = `- ${labels.plan} : [${planName}](${planName})`;
	return re.test(content) ? content.replace(re, line) : content.replace(/^(# .*\n)/, `$1\n${line}\n`);
}

/** @param {string} content @param {string} title */
export function setTitle(content, title) {
	return content.replace(/^# .*$/m, `# ${title}`);
}

/** Journal ends with a session heading → the next prompt opens the session, no separator. @param {string} content */
export function needsSeparator(content) {
	const lines = content.replace(/\s+$/, '').split('\n');
	const last = lines.at(-1) ?? '';
	return !/^## /.test(last) && !/^- .* : /.test(last) && !/^<!-- journal:session/.test(last);
}

/** @param {string} prompt @param {boolean} separator */
export function renderPrompt(prompt, separator, usage = '') {
	return `${separator ? `${SEPARATOR}\n\n` : ''}${quotePrompt(escapeMarkers(prompt))}\n\n${usage ? `${usage}\n\n` : ''}${TURN_MARKER}`;
}

// ─── Model / effort / quota usage ─────────────────────────────────────────────

/**
 * Quota windows as each agent reports them: Claude Code counts what is USED (0 % → 100 %),
 * Antigravity what REMAINS (100 % → 0 %). Kept as is, the line says which.
 * @typedef {{ fiveHour?: number, weekly?: number, kind: 'used' | 'remaining' }} Usage
 */

const EFFORT_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/;

/**
 * Antigravity's `modelName` carries the effort as a suffix: `gemini-3.8-flash-low`.
 * @param {string | undefined} name @returns {{ model?: string, effort?: string }}
 */
export function parseAgyModel(name) {
	const n = String(name ?? '').trim();
	if (!n) return {};
	const m = n.match(EFFORT_RE);
	return m ? { model: m[1], effort: m[2] } : { model: n };
}

/**
 * Models (main thread, in order of first use) and the last effort of a Claude Code turn.
 * @param {any[]} turn @returns {{ models: string[], effort?: string }}
 */
export function turnModels(turn) {
	/** @type {string[]} */
	const models = [];
	/** @type {string | undefined} */
	let effort;
	for (const e of turn) {
		if (e?.type !== 'assistant' || e.isSidechain) continue;
		const m = e.message?.model;
		if (m && m !== '<synthetic>' && !models.includes(m)) models.push(m);
		if (e.effort) effort = e.effort;
	}
	return { models, effort };
}

/**
 * Claude Code status line `rate_limits` (as saved by journal-statusline.mjs) → used %. A window
 * whose `resets_at` is past has restarted at 0 %.
 * @param {any} rateLimits @param {number} [now] epoch ms @returns {Usage | undefined}
 */
export function usageFromRateLimits(rateLimits, now = Date.now()) {
	if (!rateLimits || typeof rateLimits !== 'object') return undefined;
	/** @param {any} w */
	const pct = (w) => {
		if (!w || typeof w.used_percentage !== 'number') return undefined;
		return typeof w.resets_at === 'number' && w.resets_at * 1000 <= now ? 0 : w.used_percentage;
	};
	const fiveHour = pct(rateLimits.five_hour);
	const weekly = pct(rateLimits.seven_day);
	return fiveHour === undefined && weekly === undefined ? undefined : { fiveHour, weekly, kind: 'used' };
}

/**
 * `_⚙ claude-opus-5-5 · high · début : 2 % 5h / 1 % hebdo (utilisé)_` — '' when nothing is known.
 * @param {{ phase: 'start' | 'end', models?: string[], effort?: string, usage?: Usage }} o @param {typeof LABELS.fr} labels
 */
export function renderUsageLine(o, labels) {
	const parts = [];
	const models = (o.models ?? []).filter(Boolean);
	if (models.length) parts.push(models.join(' + '));
	if (o.effort) parts.push(o.effort);
	const u = o.usage;
	if (u && (u.fiveHour !== undefined || u.weekly !== undefined)) {
		const fmt = (/** @type {number | undefined} */ v) => (v === undefined ? '—' : `${Math.round(v)} %`);
		parts.push(`${o.phase === 'start' ? labels.usageStart : labels.usageEnd} : ${fmt(u.fiveHour)} ${labels.fiveHour} / ${fmt(u.weekly)} ${labels.weekly} (${u.kind === 'used' ? labels.used : labels.remaining})`);
	}
	return parts.length ? `_⚙ ${escapeMarkers(parts.join(' · '))}_` : '';
}

/**
 * `claude -p --output-format stream-json` output → status line shaped `rate_limits`.
 * @param {string} out
 */
export function parseProbeOutput(out) {
	/** @type {any} */
	let windows;
	for (const line of out.split('\n')) {
		if (!line.includes('"rate_limit_event"')) continue;
		try {
			const e = JSON.parse(line);
			if (e.type === 'rate_limit_event') windows = e.rate_limit_info?.unifiedWindows ?? windows;
		} catch {
			// not a JSON line
		}
	}
	/** @param {any} w */
	const window = (w) => (typeof w?.utilization === 'number' ? { used_percentage: Math.round(w.utilization * 1000) / 10, resets_at: w.resetsAt } : undefined);
	const five_hour = window(windows?.five_hour);
	const seven_day = window(windows?.seven_day);
	return five_hour || seven_day ? { five_hour, seven_day } : undefined;
}

/** @param {string} content @param {string} marker */
export function countMarker(content, marker) {
	return content.split(marker).length - 1;
}

/**
 * Sets the quotas on the usage line above the nth turn / reply marker (added if there is none).
 * @param {string} content @param {{ phase: 'start' | 'end', nth: number, usage: Usage }} o @param {typeof LABELS.fr} labels
 */
export function setUsageQuotas(content, o, labels) {
	const marker = o.phase === 'start' ? TURN_MARKER : REPLY_MARKER;
	let at = -1;
	for (let i = 0; i < o.nth; i++) {
		at = content.indexOf(marker, at + 1);
		if (at < 0) return content;
	}
	if (at < 0) return content;
	const before = content.slice(0, at).trimEnd();
	const lineStart = before.lastIndexOf('\n') + 1;
	const line = before.slice(lineStart).match(/^_⚙ (.*)_$/);
	const known = (line?.[1] ?? '').split(' · ').filter((p) => p && !p.startsWith(`${labels.usageStart} : `) && !p.startsWith(`${labels.usageEnd} : `));
	const next = renderUsageLine({ phase: o.phase, models: known, usage: o.usage }, labels).replace(/^_⚙ .*_$/, (l) => (known.length > 1 ? l.replace(known.join(' + '), () => known.join(' · ')) : l));
	return `${line ? before.slice(0, lineStart) : `${before}\n\n`}${next}\n\n${content.slice(at)}`;
}

/**
 * Adds the model (and effort) to the last turn's start line when it wasn't known at the prompt:
 * only a status line tells it that early, the transcript does once the turn is over.
 * @param {string} content @param {{ models: string[], effort?: string }} used first model = the one that started the turn
 */
export function setStartModel(content, used) {
	const at = content.lastIndexOf(TURN_MARKER);
	if (at < 0 || !used.models.length) return content;
	const before = content.slice(0, at).trimEnd();
	const lineStart = before.lastIndexOf('\n') + 1;
	const line = before.slice(lineStart).match(/^_⚙ (.*)_$/);
	const parts = line ? line[1].split(' · ') : [];
	const effort = /^(minimal|low|medium|high|xhigh|max)$/.test(parts[0] ?? '') ? parts.shift() : used.effort;
	// What is left is the quotas, or a model already known at the prompt.
	if (parts.length && !parts[0].includes(' : ')) return content;
	const next = `_⚙ ${[escapeMarkers(used.models[0]), effort, ...parts].filter(Boolean).join(' · ')}_`;
	return `${line ? before.slice(0, lineStart) : `${before}\n\n`}${next}\n\n${content.slice(at)}`;
}

/** @typedef {{ type: 'text', text: string } | { type: 'tools', tools: { name: string, count: number }[] }} AssistantBlock */

/** @param {{ name: string, count: number }[]} tools */
export function renderToolGroup(tools) {
	return `_⚙ ${tools.map((t) => (t.count > 1 ? `${t.name} ×${t.count}` : t.name)).join(', ')}_`;
}

/**
 * @param {{ time: string, blocks: AssistantBlock[], files: string[], interrupted?: boolean, labels: typeof LABELS.fr, speaker?: string, usage?: string }} o
 */
export function renderReply(o) {
	const body = o.blocks.map((b) => (b.type === 'text' ? demoteHeadings(escapeMarkers(normalizeText(b.text))) : renderToolGroup(b.tools))).filter(Boolean);
	if (!body.length && !o.files.length) return REPLY_MARKER;
	const meta = [`**${o.speaker ?? o.labels.claude}** · ${o.time}`];
	if (o.interrupted) meta.push(`_(${o.labels.interrupted})_`);
	if (o.files.length) meta.push(`_${o.labels.files} : ${o.files.join(', ')}_`);
	return [meta.join(' · '), '', ...body.flatMap((b) => [b, '']), ...(o.usage ? [o.usage, ''] : []), REPLY_MARKER].join('\n');
}

// ─── AskUserQuestion ──────────────────────────────────────────────────────────

/** Fallback when only the tool_result text is available: `"question"="answer", …`. @param {string} text */
export function parseAnswersText(text) {
	/** @type {Record<string, string>} */
	const out = {};
	for (const m of String(text ?? '').matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)) out[m[1]] = m[2];
	return out;
}

/**
 * @param {any} toolInput
 * @param {any} toolResponse
 * @param {typeof LABELS.fr} labels
 * @returns {string} empty when nothing could be understood
 */
export function renderQuestions(toolInput, toolResponse, labels) {
	const resp = typeof toolResponse === 'string' ? { answers: parseAnswersText(toolResponse) } : (toolResponse ?? {});
	/** @type {any[]} */
	const questions = toolInput?.questions ?? resp.questions ?? [];
	/** @type {Record<string, string>} */
	const answers = resp.answers ?? toolInput?.answers ?? {};
	/** @type {Record<string, { notes?: string }>} */
	const annotations = resp.annotations ?? toolInput?.annotations ?? {};
	const parts = [];
	for (const q of questions) {
		if (!q?.question) continue;
		/** @type {string[]} */
		const optionLabels = (q.options ?? []).map((/** @type {any} */ o) => String(o.label));
		const lines = [`**${labels.asks}** — ${escapeMarkers(normalizeText(q.question))}`];
		if (optionLabels.length) lines.push(`_${labels.options} : ${optionLabels.join(' · ')}_`);
		const answer = answers[q.question];
		if (answer === undefined || answer === '') lines.push(`> _(${labels.noAnswer})_`);
		else {
			const raw = String(answer);
			const pieces = q.multiSelect ? raw.split(/\s*,\s*/) : [raw];
			const allKnown = pieces.every((p) => optionLabels.includes(p));
			const kind = allKnown ? labels.choice : labels.free;
			const shown = allKnown ? pieces.join(' · ') : raw;
			lines.push(quotePrompt(`[${kind}] ${redactSecrets(shown)}`));
		}
		const note = annotations[q.question]?.notes;
		if (note) lines.push(quotePrompt(`[${labels.note}] ${redactSecrets(note)}`));
		parts.push(lines.join('\n'));
	}
	return parts.join('\n\n');
}

// ─── Transcript ───────────────────────────────────────────────────────────────

/** @param {string} jsonl @returns {any[]} */
export function parseTranscript(jsonl) {
	const out = [];
	for (const line of String(jsonl ?? '').split('\n')) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			// a partially flushed last line is expected while the session is live
		}
	}
	return out;
}

/** @param {any} entry @returns {string} cleaned prompt, '' when the entry is not something the user typed */
export function userPromptText(entry) {
	if (!entry || entry.type !== 'user' || entry.isMeta || entry.isSidechain || entry.isCompactSummary) return '';
	// origin.kind is 'human' for a real prompt; absent for most tool-result entries (already
	// filtered below by the tool_result check); anything else (e.g. 'task-notification') is not typed input.
	if (entry.origin?.kind && entry.origin.kind !== 'human') return '';
	const c = entry.message?.content;
	if (typeof c === 'string') return cleanPrompt(c);
	if (!Array.isArray(c) || c.some((b) => b?.type === 'tool_result')) return '';
	const text = c
		.filter((b) => b?.type === 'text')
		.map((b) => b.text)
		.join('\n');
	return cleanPrompt(text);
}

/** @param {any} entry */
export function userPromptHasImage(entry) {
	const c = entry?.message?.content;
	return Array.isArray(c) && c.some((b) => b?.type === 'image');
}

/** @param {any[]} entries @returns {number[]} */
function promptIndexes(entries) {
	const idx = [];
	for (let i = 0; i < entries.length; i++) if (userPromptText(entries[i])) idx.push(i);
	return idx;
}

/** Entries of the turn opened by the last real prompt. @param {any[]} entries */
export function currentTurn(entries) {
	const idx = promptIndexes(entries);
	return idx.length ? entries.slice(idx.at(-1) + 1) : entries;
}

/**
 * A turn the harness started on its own after the last real prompt (a background agent's
 * `task-notification`…): no UserPromptSubmit fires for it, so no turn is open in the journal and
 * its reply would be lost. Returns the entries after the last such trigger, or null when the
 * latest activity belongs to a typed prompt.
 * @param {any[]} entries
 */
export function continuationTurn(entries) {
	const lastPrompt = promptIndexes(entries).at(-1) ?? -1;
	for (let i = entries.length - 1; i > lastPrompt; i--) {
		const e = entries[i];
		if (e?.type !== 'user' || e.isSidechain || e.isMeta) continue;
		const c = e.message?.content;
		if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) continue;
		const kind = e.origin?.kind;
		const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b?.text ?? '').join('') : '';
		if ((kind && kind !== 'human') || /^\s*<task-notification>/.test(text)) return entries.slice(i + 1);
	}
	return null;
}

/**
 * Called from UserPromptSubmit: the new prompt may or may not already be in the transcript.
 * @param {any[]} entries @param {string} newPrompt
 */
export function previousTurn(entries, newPrompt) {
	const idx = promptIndexes(entries);
	if (!idx.length) return [];
	const lastIsNew = normalizeText(userPromptText(entries[idx.at(-1)])) === normalizeText(cleanPrompt(newPrompt));
	if (lastIsNew) return idx.length > 1 ? entries.slice(idx.at(-2) + 1, idx.at(-1)) : [];
	return entries.slice(idx.at(-1) + 1);
}

/**
 * @param {any[]} turn
 * @param {Verbosity} verbosity
 * @returns {AssistantBlock[]}
 */
export function extractAssistantBlocks(turn, verbosity) {
	/** @type {AssistantBlock[]} */
	const seq = [];
	for (const e of turn) {
		if (e?.type !== 'assistant' || e.isSidechain) continue;
		for (const b of e.message?.content ?? []) {
			if (b?.type === 'text' && b.text?.trim()) seq.push({ type: 'text', text: b.text });
			else if (b?.type === 'tool_use') {
				const last = seq.at(-1);
				if (last?.type === 'tools') {
					const t = last.tools.find((x) => x.name === b.name);
					if (t) t.count++;
					else last.tools.push({ name: b.name, count: 1 });
				} else seq.push({ type: 'tools', tools: [{ name: b.name, count: 1 }] });
			}
		}
	}
	const texts = seq.filter((b) => b.type === 'text');
	if (verbosity === 'final') return texts.length ? [/** @type {AssistantBlock} */ (texts.at(-1))] : [];
	if (verbosity === 'text') return texts;
	return seq;
}

/**
 * Stop's `last_assistant_message` is authoritative for the final message; the transcript may lag behind it.
 * @param {AssistantBlock[]} blocks @param {string | undefined} lastMessage @param {Verbosity} verbosity
 */
export function reconcileLastMessage(blocks, lastMessage, verbosity) {
	const last = normalizeText(lastMessage ?? '');
	if (!last) return blocks;
	if (verbosity === 'final') return [{ type: 'text', text: last }];
	const lastText = [...blocks].reverse().find((b) => b.type === 'text');
	if (lastText && lastText.type === 'text' && normalizeText(lastText.text) === last) return blocks;
	return [...blocks, { type: 'text', text: last }];
}

/** @param {string} p */
function looksWindows(p) {
	return /^[A-Za-z]:[\\/]/.test(p) || p.includes('\\');
}

/**
 * Where journals live. A relative `dir` is inside the repo (committed with it); an absolute one,
 * `~/…`, a UNC share or `../…` is outside — a network share or a synced drive (Google Drive…)
 * that several repos can share, hence `project`: a per-repo subfolder, defaulting to the repo
 * name outside the repo (`""` opts out). `label` is the portable path shown in trailers and
 * messages: repo-relative inside, `<project>/` outside (the absolute path differs per machine).
 * @param {string} root @param {{ dir?: string, project?: string }} config @param {string} home
 * @returns {{ base: string, dir: string, dirRel: string | null, label: string, external: boolean, project: string }}
 */
export function resolveJournalDir(root, config, home) {
	const p = looksWindows(root) ? path.win32 : path.posix;
	let raw = String(config.dir || DEFAULT_CONFIG.dir).trim();
	if (/^~(?=$|[\\/])/.test(raw)) raw = home + raw.slice(1);
	const base = p.resolve(root, raw);
	const baseRel = p.relative(root, base);
	const external = baseRel === '..' || baseRel.startsWith(`..${p.sep}`) || p.isAbsolute(baseRel);
	const project = String(config.project ?? (external ? p.basename(root) : ''))
		.split(/[\\/]+/)
		.filter((s) => s && s !== '.' && s !== '..')
		.join('/');
	const dir = project ? p.join(base, ...project.split('/')) : base;
	const dirRel = external ? null : p.relative(root, dir).split(p.sep).join('/');
	return { base, dir, dirRel, label: dirRel ?? project, external, project };
}

/**
 * Repo-relative, posix paths of files the turn edited. Files outside the repo (plan files live in
 * ~/.claude/plans) and excluded dirs (the journals themselves) do not count as "code changed".
 * @param {any[]} turn @param {string} projectDir @param {string[]} [excludeDirs] posix, repo-relative
 */
export function turnTouchedFiles(turn, projectDir, excludeDirs = []) {
	const p = looksWindows(projectDir) ? path.win32 : path.posix;
	const out = new Set();
	for (const e of turn) {
		if (e?.type !== 'assistant' || e.isSidechain) continue;
		for (const b of e.message?.content ?? []) {
			if (b?.type !== 'tool_use' || !/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) continue;
			const file = b.input?.file_path ?? b.input?.notebook_path;
			if (!file) continue;
			const rel = p.relative(projectDir, p.resolve(projectDir, file)).split(p.sep).join('/');
			if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) continue;
			if (excludeDirs.some((d) => rel === d || rel.startsWith(`${d.replace(/\/$/, '')}/`))) continue;
			out.add(rel);
		}
	}
	return [...out];
}

// ─── Sync from the transcript ─────────────────────────────────────────────────
// A session opened above several repos (Claude Code cloud with several repositories) has no per-repo
// hooks, and one conversation may concern several journals. The journal is then brought up to date
// from the transcript, by appending only: what is already in the file is recognised, never rewritten.

/** @typedef {{ text: string, image: boolean, at: number, entries: any[] }} Turn */

/** The typed prompts of a transcript, each with the entries up to the next one. @param {any[]} entries @returns {Turn[]} */
export function splitTurns(entries) {
	const idx = promptIndexes(entries);
	return idx.map((i, k) => ({ text: userPromptText(entries[i]), image: userPromptHasImage(entries[i]), at: Date.parse(entries[i].timestamp ?? '') || 0, entries: entries.slice(i + 1, idx[k + 1] ?? entries.length) }));
}

/**
 * Where each prompt stands in the journal (-1 = not there), in order: a repeated prompt
 * ("continue") only matches after the previous one.
 * @param {string} content @param {string[]} prompts redacted prompts @param {string} sessionId
 */
export function locatePrompts(content, prompts, sessionId) {
	const heading = content.search(new RegExp(`^## .* · ${sessionId.slice(0, 8)} \\(`, 'm'));
	let from = Math.max(0, heading);
	return prompts.map((p) => {
		const quote = `\n\n${quotePrompt(escapeMarkers(p))}\n`;
		for (let at = content.indexOf(quote, from); at !== -1; at = content.indexOf(quote, at + 1)) {
			const end = at + quote.length;
			// Followed by another `>` line, it is only the start of a longer prompt.
			if (content[end] === '>') continue;
			from = end - 1;
			return at + 2;
		}
		return -1;
	});
}

/** @param {string} text @param {string} name */
function mentions(text, name) {
	return text.match(new RegExp(`(?<![\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'))?.length ?? 0;
}

/**
 * Which of the workspace's repos a turn is about: those it edited or committed in; else the one its
 * tools worked in most; else the ones the prompt names. Empty = the turn doesn't say.
 * @param {Turn} turn @param {string[]} repos absolute paths @returns {string[]}
 */
export function turnRepos(turn, repos) {
	if (repos.length < 2) return repos;
	const p = looksWindows(repos[0]) ? path.win32 : path.posix;
	const repoOf = (/** @type {string} */ file) =>
		repos.find((r) => {
			const rel = p.relative(r, file);
			return !rel || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
		});
	/** @type {Set<string>} */
	const written = new Set();
	/** @type {Map<string, number>} */
	const seen = new Map();
	const count = (/** @type {string | undefined} */ r, n = 1) => r && n && seen.set(r, (seen.get(r) ?? 0) + n);
	for (const e of turn.entries) {
		if (e?.type !== 'assistant') continue;
		for (const b of e.message?.content ?? []) {
			if (b?.type !== 'tool_use') continue;
			const cwd = e.cwd ?? p.dirname(repos[0]);
			const file = b.input?.file_path ?? b.input?.notebook_path;
			if (file && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) {
				const r = repoOf(p.resolve(cwd, file));
				if (r) written.add(r);
			}
			if (typeof b.input?.command === 'string') {
				for (const parts of commitDirs(b.input.command)) {
					const r = parts && repoOf(p.resolve(cwd, ...parts));
					if (r) written.add(r);
				}
			}
			count(repoOf(cwd));
			const input = JSON.stringify(b.input ?? {});
			for (const r of repos) count(r, mentions(input, p.basename(r)));
		}
	}
	if (written.size) return repos.filter((r) => written.has(r));
	if (seen.size) return [/** @type {[string, number]} */ ([...seen].sort((a, b) => b[1] - a[1])[0])[0]];
	return repos.filter((r) => mentions(turn.text, p.basename(r)));
}

/**
 * Repos of each turn: a turn that doesn't say follows the previous one, the first ones follow the
 * first that does.
 * @param {Turn[]} turns @param {string[]} repos @param {string[]} [current] known repos of the last turn (it is committing there)
 * @returns {string[][]}
 */
export function assignTurns(turns, repos, current = []) {
	const own = turns.map((t, i) => (i === turns.length - 1 ? [...new Set([...current, ...turnRepos(t, repos)])] : turnRepos(t, repos)));
	let last = own.find((r) => r.length) ?? [];
	return own.map((r) => (last = r.length ? r : last));
}

/** @param {string} body @param {string} stamp `YYYY-MM-DD HH:mm` */
export function renderNote(body, stamp) {
	const text = escapeMarkers(normalizeText(body)).replace(/^#{1,6}\s+Synth[^\n]*\n+/i, '');
	return `### Synthèse · ${stamp}\n\n${text}`;
}

/**
 * Syntheses of a journal with their position, whatever wrote them: the `### Synthèse · …` blocks
 * after an exchange, or a `## Synthèse` section kept above the first session.
 * @param {string} content @returns {{ at: number, text: string, header: boolean }[]}
 */
export function journalNotes(content) {
	const out = [];
	const re = new RegExp(`^(#{2,3}) Synthèse\\b[\\s\\S]*?(?=\\n+(?:${SEPARATOR}$|<!-- journal:|\\*\\*[^*\\n]+\\*\\* · \\d{2}:\\d{2}|#{2,3} (?:Synthèse|Session)\\b)|(?![\\s\\S]))`, 'gm');
	for (const m of content.matchAll(re)) out.push({ at: m.index ?? 0, text: m[0].trim(), header: m[1] === '##' });
	return out;
}

// ─── Verbosity ────────────────────────────────────────────────────────────────

/** @param {Record<string, string | undefined>} env */
export function isWebEnv(env) {
	return env.CLAUDE_CODE_REMOTE === 'true' || /remote|web/i.test(env.CLAUDE_CODE_ENTRYPOINT ?? '');
}

/** @param {unknown} v @returns {v is Verbosity} */
export function isVerbosity(v) {
	return typeof v === 'string' && /** @type {string[]} */ (VERBOSITIES).includes(v);
}

/** @param {Partial<JournalConfig>} config @param {Record<string, string | undefined>} env @returns {Verbosity} */
export function resolveVerbosity(config, env) {
	if (isVerbosity(env.CLAUDE_JOURNAL_VERBOSITY)) return env.CLAUDE_JOURNAL_VERBOSITY;
	const v = config.verbosity;
	if (isVerbosity(v)) return v;
	if (v && typeof v === 'object') {
		if (isWebEnv(env) && isVerbosity(v.web)) return v.web;
		if (isVerbosity(v.default)) return v.default;
	}
	return 'final';
}

// ─── Git commit guard ─────────────────────────────────────────────────────────

/** @param {string} command */
export function isGitCommit(command) {
	return stripHeredocs(command)
		.split(/&&|\|\||;|\n|\|/)
		.some((seg) => GIT_COMMIT_RE.test(seg));
}

/**
 * A heredoc body is data (a script, a file, a commit message), not commands: a line in it that
 * reads like `git commit` must not count. Keeps the rest of the opening line (`| git commit -F -`).
 * @param {string} command
 */
export function stripHeredocs(command) {
	return String(command ?? '').replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2\b/g, '<<$2$3');
}

const GIT_COMMIT_RE = /^\s*\(*\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:rtk\s+)?git(?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|\S+))*\s+commit\b/;

const SHELL_ARG = String.raw`(?:"([^"]*)"|'([^']*)'|([^\s"';|&]+))`;

/**
 * Where each `git commit` of a shell command runs, as path segments to resolve from the command's
 * cwd — following `cd`/`pushd`/`Set-Location` and `git -C`, with `$VAR`/`${VAR}`/`$env:VAR`/`%VAR%`/`~`
 * expanded from `env` and from `VAR=value` assignments earlier in the command. `null` = not
 * resolvable statically (unknown variable, `cd -`…). A heuristic, not a shell: good enough to tell
 * "commit in this project" from "commit in another repo".
 * @param {string} command @param {Record<string, string | undefined>} [env] @returns {(string[] | null)[]}
 */
export function commitDirs(command, env = {}) {
	/** @type {Record<string, string | undefined>} */
	const vars = { ...env };
	const home = env.HOME ?? env.USERPROFILE;
	/** @param {RegExpMatchArray} m @param {number} i */
	const argOf = (m, i) => m[i] ?? m[i + 1] ?? m[i + 2] ?? '';
	/** @param {string} s @returns {string | null} */
	const expand = (s) => {
		const out = s
			.replace(/\$env:([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g, (all, a, b, c, d) => vars[a ?? b ?? c ?? d] ?? all)
			.replace(/^~(?=$|[\\/])/, home ?? '~');
		return /\$|%\w+%|^~|^-$/.test(out) ? null : out;
	};
	/** @type {(string | null)[]} */
	let cwd = [];
	/** @type {(string[] | null)[]} */
	const out = [];
	for (const raw of stripHeredocs(command).split(/&&|\|\||;|\n|\|/)) {
		const seg = raw.trim().replace(/^\(+\s*/, '').replace(/\s*\)+$/, '');
		const assign = seg.match(new RegExp(`^(?:export\\s+|\\$)?([A-Za-z_]\\w*)\\s*=\\s*${SHELL_ARG}$`));
		if (assign) {
			vars[assign[1]] = expand(argOf(assign, 2)) ?? undefined;
			continue;
		}
		const cd = seg.match(new RegExp(`^(?:cd|pushd|chdir|sl|Set-Location|Push-Location)(?:\\s+-(?:Path|LiteralPath))?\\s+${SHELL_ARG}$`, 'i'));
		if (cd) {
			cwd = [...cwd, expand(argOf(cd, 1))];
			continue;
		}
		if (!isGitCommit(seg)) continue;
		const flags = seg.match(new RegExp(`git((?:\\s+-[cC]\\s+${SHELL_ARG})*)\\s+commit\\b`))?.[1] ?? '';
		const dashC = [...flags.matchAll(new RegExp(`-C\\s+${SHELL_ARG}`, 'g'))].map((m) => expand(argOf(m, 1)));
		const parts = [...cwd, ...dashC];
		out.push(parts.every((p) => p !== null) ? /** @type {string[]} */ (parts) : null);
	}
	return out;
}

/** @param {string} command */
export function isAmendNoEdit(command) {
	return /--amend\b/.test(command) && /--no-edit\b/.test(command);
}

/**
 * @param {string} command
 * @param {(file: string) => string | null} [readFile]
 * @returns {string | null} null when the message comes from an editor or cannot be read
 */
const HEREDOC_RE = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n\s*\2\b/;

export function extractCommitMessage(command, readFile = () => null) {
	const full = String(command ?? '');
	// Only what follows `git commit` is its message: an earlier heredoc or -m (`cat >> file <<EOF`,
	// `echo -m`…) belongs to another command of the same line. `cat <<EOF | git commit -F -` is the
	// one case where the message comes before: fall back to the start of the command for it then.
	const at = full.search(/\bgit(?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|\S+))*\s+commit\b/);
	const cmd = at >= 0 ? full.slice(at) : full;
	const heredoc = cmd.match(HEREDOC_RE) ?? (at >= 0 && /(?:-F|--file)(?:\s+|=)-(?:\s|$)/.test(cmd) ? [...full.matchAll(new RegExp(HEREDOC_RE, "g"))].filter((m) => (m.index ?? 0) < at).at(-1) ?? null : null);
	if (heredoc) return heredoc[3];
	const psHere = cmd.match(/@(['"])\r?\n([\s\S]*?)\r?\n\1@/);
	if (psHere) return psHere[2];
	const msgs = [];
	for (const m of cmd.matchAll(/(?:^|\s)(?:-m|--message)(?:\s+|=)(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/g)) msgs.push((m[1] !== undefined ? m[1].replace(/\\(["\\$`])/g, '$1') : (m[2] ?? m[3])) ?? '');
	if (msgs.length) return msgs.join('\n\n');
	const file = cmd.match(/(?:^|\s)(?:-F|--file)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/);
	if (file) return readFile(file[1] ?? file[2] ?? file[3]);
	return null;
}

const TRAILER_RE = /^[A-Za-z][\w-]*: \S/;

/**
 * @param {string} msg
 * @param {{ journalRel: string, planRel?: string | null }} o
 * @returns {string[]} what is missing; empty = ok
 */
export function checkCommitMessage(msg, o) {
	const missing = [];
	const lines = String(msg ?? '').replace(/\r\n?/g, '\n').split('\n');
	if (!lines.some((l) => /^Journal:\s*\S/.test(l))) missing.push(`Journal: ${o.journalRel}`);
	if (o.planRel && !lines.some((l) => /^Plan:\s*\S/.test(l))) missing.push(`Plan: ${o.planRel}`);
	const body = lines.slice(1).filter((l) => l.trim() && !TRAILER_RE.test(l) && !l.startsWith('#'));
	if (!body.length) missing.push('synthèse');
	return missing;
}

/**
 * Idempotent: a trailer already present (same key and value) is not added twice. New trailers go
 * at the top of the existing trailer block so `Co-Authored-By` stays last; git comment lines stay at the end.
 * @param {string} msg @param {{ key: string, value: string }[]} trailers
 */
export function addTrailers(msg, trailers) {
	const eol = msg.includes('\r\n') ? '\r\n' : '\n';
	const lines = msg.replace(/\r\n/g, '\n').split('\n');
	let end = lines.length;
	while (end > 0 && (lines[end - 1].startsWith('#') || !lines[end - 1].trim())) end--;
	const body = lines.slice(0, end);
	const tail = lines.slice(end);
	const todo = trailers.filter((t) => !body.some((l) => l.trim().toLowerCase() === `${t.key}: ${t.value}`.toLowerCase()));
	if (!todo.length) return msg;
	let start = body.length;
	while (start > 0 && TRAILER_RE.test(body[start - 1])) start--;
	const hasBlock = start < body.length && start > 0 && !body[start - 1].trim();
	const add = todo.map((t) => `${t.key}: ${t.value}`);
	const next = hasBlock ? [...body.slice(0, start), ...add, ...body.slice(start)] : [...body, ...(body.length && body.at(-1)?.trim() ? [''] : []), ...add];
	return [...next, ...tail].join(eol);
}

/** @param {string} nameStatus output of `git diff --staged --name-status` @param {typeof LABELS.fr} labels */
export function renderChangeTable(nameStatus, labels) {
	const rows = [];
	for (const line of String(nameStatus ?? '').split(/\r?\n/)) {
		if (!line.trim()) continue;
		const [status, a, b] = line.split('\t');
		const code = /** @type {keyof typeof labels.status} */ (status[0]);
		const word = labels.status[code] ?? status;
		if ((code === 'R' || code === 'C') && b) rows.push(`| \`${b}\` | ${word} (← \`${a}\`) |`);
		else rows.push(`| \`${a}\` | ${word} |`);
	}
	if (!rows.length) return '';
	return [`| ${labels.file} | ${labels.change} |`, '| --- | --- |', ...rows].join('\n');
}

// ─── Plugin install scope ─────────────────────────────────────────────────────
// Claude Code keys a project-scope install on the exact `projectPath` string, and on Windows the
// drive letter's case depends on the launcher: the terminal CLI records `C:\…`, the VS Code
// extension `c:\…`. A project install made from one is invisible to the other — hooks silently
// never fire and `/journal` is "no matching command". A user-scope install has no path to match.

/** @param {string} p @param {string} platform */
function samePath(p, platform) {
	const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
	return platform === 'win32' ? s.toLowerCase() : s;
}

/**
 * @typedef {object} PluginInstall
 * @property {string} scope
 * @property {string} [projectPath]
 */

/**
 * Problems with how the journal plugin is installed for `root`, from the parsed
 * `~/.claude/plugins/installed_plugins.json` (null when unreadable → nothing to judge).
 * @param {{ plugins?: Record<string, PluginInstall[]> } | null} installed
 * @param {string} root @param {string} platform
 */
export function pluginInstallProblems(installed, root, platform) {
	if (!installed?.plugins) return [];
	const entries = Object.entries(installed.plugins)
		.filter(([id]) => id.startsWith('journal@'))
		.flatMap(([, list]) => (Array.isArray(list) ? list : []));
	const fix = 'claude plugin install journal@ai-dev-skills --scope user';
	if (!entries.length) return [`journal plugin not installed → ${fix}`];
	const here = samePath(root, platform);
	const mine = entries.filter((e) => e.scope !== 'user' && samePath(e.projectPath ?? '', platform) === here);
	const user = entries.find((e) => e.scope === 'user');
	if (user) {
		// A leftover project-scope install wins in its project and stays pinned to its version:
		// updating the user-scope plugin no longer reaches this project.
		if (!mine.length) return [];
		const list = mine.map((e) => `${e.projectPath} (${e.version ?? '?'})`).join(', ');
		return [`journal plugin also installed at project scope here: ${list}, pinned while the user-scope one is ${user.version ?? '?'} → in this project, once per path casing: claude plugin uninstall journal@ai-dev-skills --scope project (then check that .claude/settings.json still enables it)`];
	}
	if (!mine.length) return [`journal plugin installed for other projects only (${entries.map((e) => e.projectPath ?? e.scope).join(', ')}) → ${fix}`];
	if (platform === 'win32') return [`journal plugin installed at project scope only (${mine.map((e) => e.projectPath).join(', ')}): Claude Code matches the path case-sensitively, so a session opened with the other drive-letter case (terminal "C:" vs VS Code "c:") won't load it → ${fix}`];
	return [];
}

/**
 * Windows only: PowerShell command (run as admin) that adds the project to the Microsoft Defender
 * exclusions. Real-time scanning of node_modules (thousands of small files) is the main slowdown of
 * installs, builds and tests on Windows; excluding the project root covers node_modules too.
 * Only suggested, never run: it needs elevation and lowers protection — the user's call.
 * @param {string} root @param {string} platform
 * @returns {string | null}
 */
export function defenderExclusionCommand(root, platform) {
	if (platform !== 'win32') return null;
	const win = root.replace(/\//g, '\\').replace(/\\+$/, '');
	return `Add-MpPreference -ExclusionPath '${win.replace(/'/g, "''")}'`;
}

// ─── Cloud enablement ─────────────────────────────────────────────────────────

export const MARKETPLACE = 'ai-dev-skills';
export const PLUGIN_ID = `journal@${MARKETPLACE}`;
const MARKETPLACE_SOURCE = { source: 'github', repo: 'appynamic/ai-dev-skills' };

/**
 * A user-scope install never reaches a Claude Code web VM (fresh clone, empty ~/.claude): only the
 * project's committed .claude/settings.json does. Declares the marketplace and enables the plugin
 * there, keeping every other key. `remove` undoes exactly that (the marketplace stays while another
 * of its plugins is still enabled). Returns a new object.
 * @param {Record<string, any>} settings @param {boolean} [remove]
 */
export function withCloudPlugin(settings, remove = false) {
	const out = { ...settings };
	const enabled = { ...(out.enabledPlugins ?? {}) };
	const markets = { ...(out.extraKnownMarketplaces ?? {}) };
	if (remove) {
		delete enabled[PLUGIN_ID];
		if (!Object.keys(enabled).some((id) => id.endsWith(`@${MARKETPLACE}`))) delete markets[MARKETPLACE];
	} else {
		enabled[PLUGIN_ID] = true;
		markets[MARKETPLACE] ??= { source: MARKETPLACE_SOURCE };
	}
	for (const [key, val] of /** @type {const} */ ([['enabledPlugins', enabled], ['extraKnownMarketplaces', markets]])) {
		if (Object.keys(val).length) out[key] = val;
		else delete out[key];
	}
	return out;
}

/** @param {Record<string, any> | null} settings */
export function cloudPluginProblems(settings) {
	const fix = 'run install.mjs, then commit .claude/settings.json';
	if (settings?.enabledPlugins?.[PLUGIN_ID] !== true) return [`journal plugin not enabled in .claude/settings.json: Claude Code web won't load it → ${fix}`];
	if (!settings?.extraKnownMarketplaces?.[MARKETPLACE]) return [`marketplace ${MARKETPLACE} not declared in .claude/settings.json: Claude Code web can't install the plugin → ${fix}`];
	return [];
}

// ─── Cloud fallback hooks ─────────────────────────────────────────────────────

/**
 * Claude Code cloud sessions don't install the plugins a repo's settings.json enables, so the
 * hooks/hooks.json hooks never fire there. Fallback: a copy of the runtime committed in the repo
 * and project hooks that run it, gated on CLAUDE_CODE_REMOTE so a local session (where the plugin
 * is installed) doesn't journal twice.
 */
export const CLOUD_RUNTIME_DIR = '.claude/journal-runtime';
export const CLOUD_RUNTIME_FILES = ['journal.mjs', 'journal-lib.mjs', 'agents/antigravity.mjs'];
const CLOUD_HOOKS = /** @type {const} */ ([
	['SessionStart', undefined, 'session'],
	['UserPromptSubmit', undefined, 'prompt'],
	['Stop', undefined, 'stop'],
	['PostToolUse', 'AskUserQuestion|ExitPlanMode', 'tool'],
	['PreToolUse', 'Bash|PowerShell', 'precommit'],
]);

/** @param {string} sub */
export function cloudHookCommand(sub) {
	return `if [ "$CLAUDE_CODE_REMOTE" = "true" ]; then node "$CLAUDE_PROJECT_DIR/${CLOUD_RUNTIME_DIR}/journal.mjs" ${sub}; fi`;
}

/**
 * A cloud session with several repos starts above the clones and reads none of their hooks. This
 * setup script declares them in the VM's user settings instead. The runtime is looked up when a hook
 * fires (setup may run before the clones, and its result is cached), and only one level below the
 * launch folder: in a single-repo session it finds nothing, so nothing is journaled twice.
 * `hookWorkspace` in the file = a runtime recent enough (1.5.6).
 */
export function cloudSetupSnippet() {
	/** @type {Record<string, any[]>} */
	const hooks = {};
	for (const [event, matcher, sub] of CLOUD_HOOKS) {
		const command = `f=$(grep -ls hookWorkspace "$CLAUDE_PROJECT_DIR"/*/${CLOUD_RUNTIME_DIR}/journal.mjs | head -n 1); if [ "$CLAUDE_CODE_REMOTE" = "true" ] && [ -n "$f" ]; then node "$f" ${sub}; fi`;
		hooks[event] = [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: 30 }] }];
	}
	return [
		"cat > /tmp/journal-hooks.json <<'EOF'",
		JSON.stringify(hooks, null, 2),
		'EOF',
		"node - <<'EOF'",
		"const fs = require('fs'), dir = require('os').homedir() + '/.claude', file = dir + '/settings.json';",
		"const hooks = JSON.parse(fs.readFileSync('/tmp/journal-hooks.json', 'utf8'));",
		"const s = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};",
		's.hooks ??= {};',
		"for (const [e, g] of Object.entries(hooks)) s.hooks[e] = [...(s.hooks[e] ?? []).filter((x) => !JSON.stringify(x).includes('hookWorkspace')), ...g];",
		'fs.mkdirSync(dir, { recursive: true });',
		"fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\\n');",
		'EOF',
	].join('\n');
}

/** @param {any} h */
const isCloudHook = (h) => typeof h?.command === 'string' && h.command.includes('CLAUDE_CODE_REMOTE') && /journal(-runtime\/|\/scripts\/)journal\.mjs/.test(h.command);

/**
 * Adds (or with `remove`, strips) the cloud fallback hooks in a settings object, keeping every
 * other hook. Idempotent: our previous entries are dropped before the current ones are added.
 * @param {Record<string, any>} settings @param {boolean} [remove]
 */
export function withCloudHooks(settings, remove = false) {
	const out = { ...settings };
	/** @type {Record<string, any[]>} */
	const hooks = {};
	for (const [event, groups] of Object.entries(out.hooks ?? {})) {
		const kept = (Array.isArray(groups) ? groups : [])
			.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isCloudHook(h)) }))
			.filter((g) => g.hooks.length);
		if (kept.length) hooks[event] = kept;
	}
	if (!remove) {
		for (const [event, matcher, sub] of CLOUD_HOOKS) {
			const group = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cloudHookCommand(sub), timeout: 30 }] };
			(hooks[event] ??= []).push(group);
		}
	}
	if (Object.keys(hooks).length) out.hooks = hooks;
	else delete out.hooks;
	return out;
}

/** @param {Record<string, any> | null} settings */
export function cloudHookProblems(settings) {
	const fix = 'run install.mjs, then commit .claude/settings.json and .claude/journal-runtime/';
	const missing = CLOUD_HOOKS.filter(([event, , sub]) => !(settings?.hooks?.[event] ?? []).some((g) => (g.hooks ?? []).some((h) => h.command === cloudHookCommand(sub))));
	return missing.length ? [`cloud fallback hooks missing in .claude/settings.json (${missing.map(([e]) => e).join(', ')}): cloud sessions won't journal → ${fix}`] : [];
}
