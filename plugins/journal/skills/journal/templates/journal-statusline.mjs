#!/usr/bin/env node
// Claude Code status line installed by the journal plugin (https://github.com/appynamic/ai-dev-skills)
// with `install.mjs --statusline`, at <claude config dir>/journal-statusline.mjs.
//
// Claude Code hooks never see the subscription quotas: only the status line input carries
// `rate_limits` (5-hour / weekly used %). This script saves them — with the model and effort — to
// journal-usage.json next to it, where the journal hooks read them at each prompt and reply. No
// model call, no network: a few ms of local work per status line refresh.
//
// If a status line was already configured, its command is kept in journal-statusline.json
// (`{ "chain": "<command>" }`) and still renders the line: this script only taps its input.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = path.join(DIR, 'journal-usage.json');

/** @param {string} file */
function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return {};
	}
}

/** @param {any} input */
function save(input) {
	const prev = readJson(SNAPSHOT);
	const next = {
		session_id: input.session_id,
		model: input.model?.id,
		model_name: input.model?.display_name,
		effort: input.effort?.level,
		// Absent before the session's first API response: keep the last known values (account-wide),
		// unless they are over 10 minutes old.
		rate_limits: input.rate_limits ?? (prev.session_id === input.session_id || Date.now() - (prev.at ?? 0) < 600_000 ? prev.rate_limits : undefined),
	};
	if (JSON.stringify({ ...prev, at: undefined }) === JSON.stringify({ ...next, at: undefined })) return;
	fs.writeFileSync(SNAPSHOT, `${JSON.stringify({ ...next, at: Date.now() })}\n`);
}

/** @param {number | undefined} v */
function pct(v) {
	return typeof v === 'number' ? `${Math.round(v)}%` : '—';
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
	/** @type {any} */
	let input = {};
	try {
		input = JSON.parse(raw);
		save(input);
	} catch {
		// never break the status line
	}
	const chain = readJson(path.join(DIR, 'journal-statusline.json')).chain;
	if (typeof chain === 'string' && chain.trim()) {
		try {
			process.stdout.write(execSync(chain, { input: raw, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }));
		} catch {}
		return;
	}
	const rl = input.rate_limits;
	const parts = [input.model?.display_name, input.effort?.level, rl ? `5h ${pct(rl.five_hour?.used_percentage)} · 7d ${pct(rl.seven_day?.used_percentage)}` : ''].filter(Boolean);
	process.stdout.write(parts.join(' · '));
});
