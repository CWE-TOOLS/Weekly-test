/**
 * Sync Optimizer Names (Project Info button).
 *
 * User 2026-12-22: the Optimizer sheet's job name is typed by hand and never matches the portal. A button on Project
 * Info opens a pop-up with the job's phases (or its castings on a job without phases), shows which are already synced,
 * lets the PM tick the ready phases / casts / the entire job, and puts the portal's name on those rows of the
 * Optimizer. A job can span several monthly Optimizers, so all of them are looked at.
 *
 *   - Rows are found by JOB NUMBER (column A) + CAST NUMBER (column B), typed exactly as in the portal.
 *   - ONLY the name line (column C of that row) changes. The line under it, hours, tasks, dates: never.
 *   - Names: job with phases  -> "<phase name> Cast #<cast>";  job without phases -> "<project name> Cast #<cast>".
 *   - After the sync a report lists what changed to what and what could not be synced, with the reason.
 *
 * The portal cannot write to a Google Sheet by itself, so the write goes through `send()`:
 *   - DEMO (window.__OPT_SYNC_DEMO, set only on the test-site demo copy): the "Optimizer" is a pretend copy kept in
 *     this browser (localStorage 'optSyncDemo'); the real sheet is only ever READ.
 *   - REAL: a Google web app at OPT_SYNC_URL (script: Portal change package / Optimizer name sync). The button sends
 *     only the job number and the cast numbers; the script looks the names up in the portal itself, writes the name
 *     cells and answers with what it changed. Not connected yet: with no address the button is not shown at all.
 */
import { GOOGLE_SHEETS } from '../../config/api-config.js';

const DEMO = typeof window !== 'undefined' && window.__OPT_SYNC_DEMO === true;
const DEMO_KEY = 'optSyncDemo';
// Connected 2026-12-23: web app "Optimizer name sync" (script version 3) on the account that owns the Optimizers.
const OPT_SYNC_URL = 'https://script.google.com/macros/s/AKfycbwJagtll1usdOhLFZOSgNfh3glXNum6ivEv5egXRtKZCi0711fAPKpY3WSVBBt678eyUQ/exec';   // '' = not connected (button hidden)
/* For a try-out before the address is published: localStorage 'optSyncUrl' in one browser. Only a Google web app
   address is accepted, and the demo copy never uses it. */
const WEB_APP_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
function syncUrl() {
    if (DEMO) return '';
    if (OPT_SYNC_URL) return OPT_SYNC_URL;
    try { const own = trim(localStorage.getItem('optSyncUrl')); return WEB_APP_RE.test(own) ? own : ''; } catch (e) { return ''; }
}
const FIRST_ROW = 6;                // first grid row that can hold a casting

export function optimizerSyncAvailable() { return DEMO || !!syncUrl(); }
export function optimizerSyncIsDemo() { return DEMO; }

/* ------------------------------------------------------------------ small helpers */

const trim = (v) => String(v == null ? '' : v).trim();
const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const loose = (v) => String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase();
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));

/* ------------------------------------------------------------------ the Optimizer sheets (read only) */

const quoteTab = (tab) => "'" + String(tab).replace(/'/g, "''") + "'";
const idOf = (url) => { const m = String(url || '').match(/\/d\/([A-Za-z0-9_-]+)/); return m ? m[1] : trim(url); };

async function sheetsGet(path, tries = 0) {
    const res = await fetch('https://sheets.googleapis.com/v4/spreadsheets/' + path + (path.includes('?') ? '&' : '?') + 'key=' + GOOGLE_SHEETS.API_KEY);
    // 429 = Google's per-minute allowance, shared with the weekly: wait and ask again, twice at most
    if (res.status === 429 && tries < 2) { await new Promise((ok) => setTimeout(ok, 3000 * (tries + 1))); return sheetsGet(path, tries + 1); }
    if (!res.ok) throw new Error('Google Sheets answered ' + res.status);
    return res.json();
}
const cellOf = (json) => trim((((json && json.values) || [[]])[0] || [])[0]);

/**
 * The monthly Optimizers the weekly reads (cells E1:E4 of "Primary Live List 2" name the monthly tabs, F1 of each is
 * the Optimizer's link, 'Task List'!F2 of the Optimizer is its grid tab) = the sheets CONNECTED to the Live List.
 * -> [{ id, tab, label, rows: [[A, B, C], ...] }], with `.notConnected` = [{ label, why }] for a monthly tab that is
 *    named on the Live List but has no Optimizer behind it (user 2026-12-22: "the report can say that a sheet is not
 *    connected yet").
 */
/* Google allows about 60 reads a minute from one place, and the weekly uses the same allowance. So: which Optimizer
   sits behind which month is asked every 10 minutes (kept in this browser), the name columns every 90 seconds, and
   the button check and the pop-up share one read. */
const CHAIN_KEY = 'optSyncChain';
const CHAIN_MS = 10 * 60 * 1000;
const GRID_MS = 90 * 1000;
const BUSY = 'the sheet could not be read just now, try again in a minute';
let gridRead = null;                // { at, promise }

async function readChain() {
    const weekly = GOOGLE_SHEETS.SPREADSHEET_ID;
    try {
        const kept = JSON.parse(localStorage.getItem(CHAIN_KEY) || 'null');
        if (kept && kept.weekly === weekly && Date.now() - kept.at < CHAIN_MS) return kept;
    } catch (e) { /* read it again */ }
    const e = await sheetsGet(weekly + '/values/' + encodeURIComponent(quoteTab(GOOGLE_SHEETS.SHEET_NAME) + '!E1:E4'));
    const tabs = ((e && e.values) || []).map((row) => trim(row[0])).filter(Boolean);
    const chain = { at: Date.now(), weekly, items: [], off: [] };
    if (!tabs.length) return chain;
    const links = await sheetsGet(weekly + '/values:batchGet?' + tabs.map((t) => 'ranges=' + encodeURIComponent(quoteTab(t) + '!F1')).join('&'));
    let failed = false;
    const items = await Promise.all(tabs.map(async (monthTab, n) => {
        const label = monthTab.replace(/\s*Live List$/i, '');
        const id = idOf(cellOf(((links && links.valueRanges) || [])[n]));
        if (!id) { chain.off.push({ label, why: 'no Optimizer link in cell F1 of "' + monthTab + '"' }); return null; }
        try {
            const grid = cellOf(await sheetsGet(id + '/values/' + encodeURIComponent("'Task List'!F2")));
            if (!grid) { chain.off.push({ label, why: 'its Task List does not name a grid tab (cell F2)' }); return null; }
            return { label, id, grid };
        } catch (err) { failed = true; chain.off.push({ label, why: BUSY }); return null; }
    }));
    chain.items = items.filter(Boolean);
    if (!failed) { try { localStorage.setItem(CHAIN_KEY, JSON.stringify(chain)); } catch (err) { /* asked again next time */ } }
    return chain;
}

async function readGrids() {
    const chain = await readChain();
    const off = chain.off.slice();
    let failed = false;
    const loaded = await Promise.all(chain.items.map(async (it) => {
        try {
            const g = await sheetsGet(it.id + '/values/' + encodeURIComponent(quoteTab(it.grid) + '!A1:C1300'));
            const rows = ((g && g.values) || []).map((row) => [String(row[0] == null ? '' : row[0]), String(row[1] == null ? '' : row[1]), String(row[2] == null ? '' : row[2])]);
            const start = Date.parse((rows[2] || [])[2] || '');          // C3 = the first day of the grid
            return { id: it.id, tab: it.grid, label: it.label, rows, start: Number.isNaN(start) ? null : start };
        } catch (err) { failed = true; off.push({ label: it.label, why: BUSY }); return null; }
    }));
    const seen = new Set();
    const files = loaded.filter((f) => f && !seen.has(f.id) && seen.add(f.id));
    if (files.every((f) => f.start != null)) files.sort((a, b) => a.start - b.start);
    return { files, off, failed };
}

export async function loadOptimizers(fresh) {
    if (fresh || !gridRead || Date.now() - gridRead.at > GRID_MS) {
        const mine = gridRead = { at: Date.now(), promise: readGrids() };
        const drop = () => { if (gridRead === mine) gridRead = null; };       // a failed read is not kept
        mine.promise.then((res) => { if (res.failed) drop(); }, drop);
    }
    const raw = await gridRead.promise;
    const files = raw.files.map((f) => ({ ...f, rows: f.rows.map((row) => row.slice()) }));
    if (DEMO) demoApply(files);
    files.notConnected = raw.off;
    return files;
}

/* ------------------------------------------------------------------ the demo's pretend Optimizer (this browser only) */

function demoState() { try { return JSON.parse(localStorage.getItem(DEMO_KEY) || '{}') || {}; } catch (e) { return {}; } }
/** { '<fileId>|<row>': { from, to, at } } - the names this browser has "written" to the pretend Optimizer. */
export function demoChanges() { return demoState().changes || {}; }
export function demoReset() { try { localStorage.removeItem(DEMO_KEY); } catch (e) { /* nothing to reset */ } }
export function demoApply(files) {
    const changes = demoChanges();
    for (const f of files) {
        for (const key of Object.keys(changes)) {
            const cut = key.lastIndexOf('|');
            const row = Number(key.slice(cut + 1));
            if (key.slice(0, cut) === f.id && f.rows[row - 1]) f.rows[row - 1][2] = changes[key].to;
        }
    }
}
function demoWrite(changes) {
    const state = demoState();
    state.changes = state.changes || {};
    for (const c of changes) {
        const key = c.fileId + '|' + c.row;
        const first = state.changes[key];
        state.changes[key] = { from: first ? first.from : c.from, to: c.to, at: Date.now() };
    }
    localStorage.setItem(DEMO_KEY, JSON.stringify(state));
}

/**
 * Writes the names. Demo: into the pretend copy. Real: through the Google web app.
 * -> { changed: [{ fileId, fileLabel, tab, row, cast, from, to }], skipped: [{ cast, why }], test }
 * The web app gets the job number and the cast numbers ONLY: it reads the names from the portal by itself.
 * (text/plain keeps the browser from asking the script for permission first, which a Google web app cannot answer.)
 */
async function send(changes, job) {
    if (!changes.length) return { changed: [], skipped: [], test: false };
    if (DEMO) { demoWrite(changes); return { changed: changes, skipped: [], test: false }; }
    const url = syncUrl();
    if (!url) throw new Error('The Optimizer is not connected yet.');
    let res;
    try {
        res = await fetch(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'sync', job, casts: [...new Set(changes.map((c) => c.cast))] }) });
    } catch (err) { throw new Error('The Optimizer script could not be reached. Nothing was changed.'); }
    if (!res.ok) throw new Error('The Optimizer script answered ' + res.status + '. Nothing was changed.');
    let out = null;
    try { out = await res.json(); } catch (err) { /* not the script's answer */ }
    if (!out || out.ok !== true) throw new Error(out && out.error ? out.error : 'The Optimizer script did not answer as expected.');
    return {
        changed: (out.changed || []).map((c) => ({ fileId: c.fileId, fileLabel: c.label, tab: c.tab, row: c.row, cast: c.cast, from: c.from, to: c.to })),
        skipped: (out.skipped || []).map((s) => ({ cast: trim(s.cast), why: clean(s.why) })),
        test: !!out.test
    };
}

/* ------------------------------------------------------------------ the rules */

/** The name the portal gives a casting: the text typed in the casting's "Folder tab label" box when there is one
 *  (user 2026-12-22: it comes before the phase and before the project name), else the phase on a job with phases,
 *  else the project name; then the cast. */
export function portalNameOf(job, cast) {
    const top = clean(cast.label) || ((job.phased && cast.phaseName) ? cast.phaseName : clean(job.name));
    return top ? top + ' Cast #' + trim(cast.number) : '';
}

/**
 * Where the job stands in the Optimizers.
 *   job   = { number, name, phased, phases: [{ id, name }], castings: [{ id, number, phaseId, label }] }
 *   files = loadOptimizers()
 * -> { job, casts: [{ id, number, phaseId, phaseName, want, rows, near, state }], orphans, nearJobRows, months, anyRow }
 *    state: 'synced' | 'different' | 'missing' | 'twice' | 'nonumber' | 'noname'
 */
export function optimizerStatus(job, files) {
    const jobNum = trim(job.number);
    const rows = [], nearJobRows = [];
    files.forEach((f) => f.rows.forEach((r, i) => {
        if (i < FIRST_ROW - 1) return;
        const a = trim(r[0]), b = trim(r[1]);
        if (!a || !b) return;
        if (a === jobNum) rows.push({ file: f, row: i + 1, cast: b, name: r[2] });
        else if (loose(a) === loose(jobNum)) nearJobRows.push({ file: f, row: i + 1, job: a, cast: b, name: r[2] });
    }));
    const phaseName = new Map((job.phases || []).map((p) => [p.id, clean(p.name)]));
    const times = new Map();
    (job.castings || []).forEach((c) => { const n = trim(c.number); times.set(n, (times.get(n) || 0) + 1); });
    const casts = (job.castings || []).map((c) => {
        const number = trim(c.number);
        const pn = job.phased ? (phaseName.get(c.phaseId) || '') : '';
        const label = clean(c.label);
        const want = portalNameOf(job, { number, phaseName: pn, label });
        const mine = number ? rows.filter((r) => r.cast === number) : [];
        const near = number ? rows.filter((r) => r.cast !== number && loose(r.cast) === loose(number)) : [];
        let state;
        if (!number) state = 'nonumber';
        else if (times.get(number) > 1) state = 'twice';
        else if (!mine.length) state = 'missing';
        else if (!want) state = 'noname';
        else state = mine.every((r) => r.name === want) ? 'synced' : 'different';
        return { id: c.id, number, phaseId: c.phaseId || null, phaseName: pn, label, want, rows: mine, near, state };
    });
    const known = new Set(casts.map((c) => c.number));
    const orphans = rows.filter((r) => !known.has(r.cast)).map((r) => ({ ...r, near: (casts.find((c) => loose(c.number) === loose(r.cast)) || {}).number || '' }));
    return { job: jobNum, casts, orphans, nearJobRows, months: [...new Set(rows.map((r) => r.file.label))], anyRow: rows.length > 0, files };
}

/** The name cells to rewrite for the ticked casts. */
function planChanges(status, ids) {
    const out = [];
    status.casts.filter((c) => ids.has(c.id) && c.state === 'different').forEach((c) => {
        c.rows.filter((r) => r.name !== c.want).forEach((r) => out.push({ fileId: r.file.id, fileLabel: r.file.label, tab: r.file.tab, row: r.row, cast: c.number, from: r.name, to: c.want }));
    });
    return out;
}

function whyNot(status, c) {
    if (c.state === 'twice') return 'Cast number "' + c.number + '" is used in more than one phase of this job in the portal. Cast numbers must be different in every phase.';
    if (c.state === 'nonumber') return 'This casting has no cast number in the portal.';
    if (c.state === 'noname') return 'The portal has no project name for this job.';
    if (c.near.length) return 'The Optimizer has cast "' + c.near[0].cast + '" for this job (' + c.near[0].file.label + ', row ' + c.near[0].row + '), the portal says "' + c.number + '". Capital letters and spaces count.';
    if (!status.anyRow) return 'No job ' + status.job + ' in the connected Optimizers.';
    return 'No cast number "' + c.number + '" for job ' + status.job + ' in the connected Optimizers.';
}

/* ------------------------------------------------------------------ the pop-up */

let hooks = { getJob: () => null, showToast: () => {} };
let view = null;        // { job, status, picked: Set<castingId>, open: Set<phaseKey> }

const PILL = { synced: ['Synced', 'ok'], different: ['Not synced', 'todo'], missing: ['Not in a connected Optimizer', 'none'], twice: ['Cast number used twice', 'bad'], nonumber: ['No cast number', 'bad'], noname: ['No project name', 'bad'] };

function modal() {
    let el = document.getElementById('pp-os-modal');
    if (el) return el;
    el = document.createElement('div');
    el.className = 'pp-modal-backdrop';
    el.id = 'pp-os-modal';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.innerHTML = '<div class="pp-modal pp-os-modal">' +
        '<div class="pp-modal-header"><h2>Sync Optimizer Names</h2><button type="button" class="pp-modal-close" data-os="close" aria-label="Close">&times;</button></div>' +
        '<div class="pp-modal-body pp-os-body" id="pp-os-body"></div>' +
        '<div class="pp-modal-actions" id="pp-os-actions"></div></div>';
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
        if (e.target === el) return close();
        const act = e.target.closest('[data-os]');
        if (!act) return;
        const what = act.dataset.os;
        if (what === 'close') close();
        else if (what === 'toggle') { const k = act.dataset.key; view.open.has(k) ? view.open.delete(k) : view.open.add(k); drawPick(); }
        else if (what === 'sync') runSync();
        else if (what === 'back') reload();
        else if (what === 'retry') reload();
    });
    el.addEventListener('change', (e) => {
        const box = e.target;
        if (!view || !box.matches('input[type=checkbox]')) return;
        const ids = box.dataset.cast ? [box.dataset.cast]
            : box.dataset.phase !== undefined ? view.status.casts.filter((c) => (c.phaseId || '') === box.dataset.phase).map((c) => c.id)
            : box.dataset.all !== undefined ? view.status.casts.map((c) => c.id) : [];
        ids.forEach((id) => (box.checked ? view.picked.add(id) : view.picked.delete(id)));
        drawPick();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) close(); });
    return el;
}
function close() { const el = document.getElementById('pp-os-modal'); if (el) el.hidden = true; view = null; refreshOptimizerSyncButton(true); }
const body = () => document.getElementById('pp-os-body');
const actions = () => document.getElementById('pp-os-actions');
const demoLink = (job) => DEMO ? '<a class="pp-os-demo-link" href="optimizer-demo.html?job=' + encodeURIComponent(job) + '" target="optimizer-demo">Open the pretend Optimizer</a>' : '';
const demoNote = (job) => DEMO ? '<div class="pp-os-demo">DEMO: the Optimizer here is a pretend copy in this browser. The real sheet is only read, never written. ' + demoLink(job) + '</div>' : '';

export function initOptimizerSync(opts) {
    hooks = { ...hooks, ...(opts || {}) };
    // demo: "Start over" in the pretend Optimizer tab changes what needs syncing here
    if (DEMO) window.addEventListener('storage', (e) => { if (!e.key || e.key === DEMO_KEY) refreshOptimizerSyncButton(true); });
}

/* The button "breathes" with a red border while any cast of the job on screen needs syncing (user 2026-12-22). */
let needTimer = null, needSeq = 0;
export function refreshOptimizerSyncButton(now) {
    const btn = document.getElementById('pp-opt-sync-btn');
    if (!btn || !optimizerSyncAvailable()) return;
    clearTimeout(needTimer);
    needTimer = setTimeout(() => checkNeed(btn, 0), now ? 0 : 1200);
}
function markNeed(btn, n) {
    if (!btn.dataset.osTitle) btn.dataset.osTitle = btn.title;
    btn.classList.toggle('pp-os-need', n > 0);
    btn.title = n > 0 ? plural(n, 'cast') + ' of this job ' + (n === 1 ? 'has' : 'have') + ' a different name in the Optimizer. Press to sync.' : btn.dataset.osTitle;
}
async function checkNeed(btn, tries) {
    const seq = ++needSeq;
    const job = hooks.getJob();
    // the job and its castings arrive a little after the tab is shown: look again for a while
    if ((!job || !trim(job.number) || !(job.castings || []).length) && tries < 10) { needTimer = setTimeout(() => checkNeed(btn, tries + 1), 2000); return; }
    if (!job || !trim(job.number)) { markNeed(btn, 0); return; }
    try {
        const files = await loadOptimizers();
        const cur = hooks.getJob();
        if (seq !== needSeq || !cur || trim(cur.number) !== trim(job.number)) return;
        markNeed(btn, optimizerStatus(cur, files).casts.filter((c) => c.state === 'different').length);
    } catch (e) { /* the sheet could not be read: leave the button as it is */ }
}

export async function openOptimizerSync() {
    const job = hooks.getJob();
    if (!job || !trim(job.number)) return;
    const el = modal();
    el.hidden = false;
    view = { job, status: null, picked: new Set(), open: null };
    await reload();
}

async function reload() {
    if (!view) return;
    const job = view.job = hooks.getJob() || view.job;
    body().innerHTML = '<p class="pp-modal-hint">Reading the Optimizer&hellip;</p>';
    actions().innerHTML = '<button type="button" class="pp-secondary-btn" data-os="close">Cancel</button>';
    try {
        const files = await loadOptimizers();
        if (!view) return;
        view.status = optimizerStatus(job, files);
        view.picked = new Set([...view.picked].filter((id) => view.status.casts.some((c) => c.id === id)));
        // a phase opens by itself when it has something in the Optimizer
        if (!view.open) view.open = new Set(view.status.casts.filter((c) => c.rows.length).map((c) => c.phaseId || ''));
        drawPick();
    } catch (err) {
        if (!view) return;
        body().innerHTML = '<p class="pp-os-error">The Optimizer could not be read: ' + esc(err && err.message ? err.message : err) + '</p>';
        actions().innerHTML = '<button type="button" class="pp-secondary-btn" data-os="close">Close</button><button type="button" class="pp-primary-btn" data-os="retry">Try again</button>';
    }
}

function castRow(c) {
    const pill = PILL[c.state] || PILL.missing;
    let detail = '';
    if (c.state === 'different') {
        const off = c.rows.filter((r) => r.name !== c.want);
        detail = 'Optimizer now: &ldquo;' + esc(clean(off[0].name) || '(empty)') + '&rdquo;' + (off.length > 1 ? ' (+' + (off.length - 1) + ' more)' : '') + ' &middot; ' + esc([...new Set(c.rows.map((r) => r.file.label))].join(', '));
    } else if (c.state === 'synced') {
        detail = esc([...new Set(c.rows.map((r) => r.file.label))].join(', '));
    } else if (c.state === 'missing' && c.near.length) {
        detail = 'Optimizer has cast &ldquo;' + esc(c.near[0].cast) + '&rdquo;: capital letters and spaces count';
    } else if (c.state === 'twice') {
        detail = 'the same cast number is in more than one phase';
    }
    return '<label class="pp-os-cast s-' + c.state + '"><input type="checkbox" data-cast="' + esc(c.id) + '"' + (view.picked.has(c.id) ? ' checked' : '') + '>' +
        '<span class="pp-os-num">' + esc(c.number || '?') + '</span>' +
        '<span class="pp-os-want"><b>' + esc(c.want || '(no name)') + (c.label ? '<i class="pp-os-own" title="This name comes from the Folder tab label box of the casting (Casting Inventory)">folder tab label</i>' : '') + '</b>' + (detail ? '<small>' + detail + '</small>' : '') + '</span>' +
        '<span class="pp-os-pill p-' + pill[1] + '">' + pill[0] + '</span></label>';
}
const tally = (casts) => {
    const n = (s) => casts.filter((c) => c.state === s).length;
    const bad = casts.length - n('synced') - n('different') - n('missing');
    return [n('synced') ? n('synced') + ' synced' : '', n('different') ? n('different') + ' not synced' : '', n('missing') ? n('missing') + ' not in a connected Optimizer' : '', bad ? bad + ' cannot sync' : ''].filter(Boolean).join(' &middot; ') || 'no castings';
};

function drawPick() {
    const { job, status, picked } = view;
    const casts = status.casts;
    const all = casts.length > 0 && casts.every((c) => picked.has(c.id));
    let list = '';
    if (job.phased) {
        const groups = (job.phases || []).map((p) => ({ key: p.id, name: clean(p.name) }));
        if (casts.some((c) => !c.phaseId || !groups.some((g) => g.key === c.phaseId))) groups.push({ key: '', name: 'No phase' });
        list = groups.map((g) => {
            const mine = casts.filter((c) => (g.key === '' ? (!c.phaseId || !groups.some((x) => x.key && x.key === c.phaseId)) : c.phaseId === g.key));
            const on = mine.length > 0 && mine.every((c) => picked.has(c.id));
            const some = !on && mine.some((c) => picked.has(c.id));
            const open = view.open.has(g.key);
            return '<div class="pp-os-group"><div class="pp-os-phase">' +
                '<button type="button" class="pp-os-caret" data-os="toggle" data-key="' + esc(g.key) + '" aria-label="Show or hide the castings">' + (open ? '&#9662;' : '&#9656;') + '</button>' +
                '<label><input type="checkbox" data-phase="' + esc(g.key) + '"' + (on ? ' checked' : '') + (some ? ' data-some="1"' : '') + (mine.length ? '' : ' disabled') + '> <b>' + esc(g.name) + '</b></label>' +
                '<span class="pp-os-phase-sum">' + plural(mine.length, 'cast') + ': ' + tally(mine) + '</span></div>' +
                (open ? '<div class="pp-os-casts">' + (mine.map(castRow).join('') || '<div class="pp-os-empty">No castings in this phase.</div>') + '</div>' : '') + '</div>';
        }).join('');
    } else {
        list = '<div class="pp-os-casts flat">' + (casts.map(castRow).join('') || '<div class="pp-os-empty">This job has no castings in the portal yet.</div>') + '</div>';
    }
    const where = status.anyRow ? 'This job is in: ' + esc(status.months.join(', ')) : 'Job ' + esc(status.job) + ' is not in any connected Optimizer';
    const off = status.files.notConnected || [];
    const connected = '<div class="pp-os-sheets"><b>Optimizers connected to the Live List:</b> ' + (esc(status.files.map((f) => f.label).join(', ')) || 'none') +
        (off.length ? '<span class="off">Not connected: ' + off.map((o) => esc(o.label) + ' (' + esc(o.why) + ')').join('; ') + '</span>' : '') + '</div>';
    body().innerHTML =
        '<p class="pp-modal-hint">Puts the portal&rsquo;s names on this job&rsquo;s rows in the Optimizer. Rows are found by job number and cast number. Only the name line changes: the line under it, the hours and the tasks are not touched.</p>' +
        demoNote(status.job) + connected +
        '<div class="pp-os-sum"><b>' + esc(status.job) + '</b> ' + esc(clean(job.name)) + '<span>' + where + '</span><span>' + tally(casts) + '</span></div>' +
        (status.nearJobRows.length ? '<div class="pp-os-warn">The Optimizer has job number &ldquo;' + esc(status.nearJobRows[0].job) + '&rdquo; (' + esc(status.nearJobRows[0].file.label) + ', row ' + status.nearJobRows[0].row + '). The portal says &ldquo;' + esc(status.job) + '&rdquo;. Capital letters and spaces count, so those rows are not found.</div>' : '') +
        '<label class="pp-os-all"><input type="checkbox" data-all="1"' + (all ? ' checked' : '') + (casts.length ? '' : ' disabled') + '> Entire job</label>' +
        '<div class="pp-os-list">' + list + '</div>';
    body().querySelectorAll('input[data-some]').forEach((b) => { b.indeterminate = true; });
    const allBox = body().querySelector('input[data-all]');
    if (allBox && !all && picked.size) allBox.indeterminate = true;
    actions().innerHTML = '<button type="button" class="pp-secondary-btn" data-os="close">Cancel</button>' +
        '<button type="button" class="pp-primary-btn" data-os="sync"' + (picked.size ? '' : ' disabled') + '>Sync selected' + (picked.size ? ' (' + picked.size + ')' : '') + '</button>';
}

async function runSync() {
    if (!view || !view.picked.size) return;
    const { status, picked } = view;
    const chosen = status.casts.filter((c) => picked.has(c.id));
    const changes = planChanges(status, picked);
    actions().querySelectorAll('button').forEach((b) => { b.disabled = true; });
    let done;
    try {
        done = await send(changes, status.job);
        if (!DEMO) gridRead = null;         // the real sheet changed: read it again
    } catch (err) {
        hooks.showToast('Not synced: ' + (err && err.message ? err.message : err), 'error', 6000);
        drawPick();
        return;
    }
    drawReport(status, chosen, done.changed, done);
}

function drawReport(status, chosen, changes, done) {
    // what the script itself left alone (a formula in the name cell, a name that changed in the portal meanwhile)
    const left = (done && done.skipped) || [];
    const already = chosen.filter((c) => c.state === 'synced');
    const not = chosen.filter((c) => c.state !== 'synced' && c.state !== 'different');
    const head = changes.length
        ? '<div class="pp-os-done ok">' + plural(changes.length, 'name') + ' changed in the Optimizer.</div>'
        : '<div class="pp-os-done">' + ((not.length || left.length) && !already.length ? 'Nothing was synced.' : 'Nothing needed to change.') + '</div>';
    const section = (title, n, html, cls) => n ? '<h3 class="pp-os-h ' + (cls || '') + '">' + title + ' (' + n + ')</h3>' + html : '';
    const off = status.files.notConnected || [];
    const sheetsLine = '<div class="pp-os-sheets"><b>Optimizers looked at (connected to the Live List):</b> ' + (esc(status.files.map((f) => f.label).join(', ')) || 'none') +
        (off.length ? '<span class="off">Not connected: ' + off.map((o) => esc(o.label) + ' (' + esc(o.why) + ')').join('; ') + '</span>' : '') + '</div>';
    body().innerHTML = head + (done && done.test ? '<div class="pp-os-warn">TEST MODE: the script wrote to its test copies, not to the real Optimizers.</div>' : '') + sheetsLine +
        section('Changed', changes.length, '<table class="pp-os-table"><thead><tr><th>Optimizer</th><th>Row</th><th>Was</th><th>Now</th></tr></thead><tbody>' +
            changes.map((c) => '<tr><td>' + esc(c.fileLabel) + '</td><td>' + c.row + '</td><td class="was">' + esc(clean(c.from) || '(empty)') + '</td><td class="now">' + esc(c.to) + '</td></tr>').join('') + '</tbody></table>', 'ok') +
        section('Not synced', not.length, '<ul class="pp-os-ul">' + not.map((c) => '<li><b>' + esc((c.phaseName ? c.phaseName + ' : ' : '') + 'Cast ' + (c.number || '?')) + '</b> ' + esc(whyNot(status, c)) + '</li>').join('') + '</ul>' +
            (not.some((c) => c.state === 'missing') ? '<p class="pp-os-foot">A cast that is scheduled in another month is found once that month&rsquo;s Optimizer is connected to the Live List. Sync again then.</p>' : ''), 'bad') +
        section('Left alone by the script', left.length, '<ul class="pp-os-ul">' + left.map((s) => '<li><b>Cast ' + esc(s.cast || '?') + '</b> ' + esc(s.why) + '</li>').join('') + '</ul>', 'bad') +
        section('Already right', already.length, '<ul class="pp-os-ul">' + already.map((c) => '<li>' + esc(c.want) + '</li>').join('') + '</ul>') +
        section('In the Optimizer under this job, not in the portal', status.orphans.length, '<ul class="pp-os-ul">' + status.orphans.map((r) => '<li><b>Cast ' + esc(r.cast) + '</b> &ldquo;' + esc(clean(r.name)) + '&rdquo; (' + esc(r.file.label) + ', row ' + r.row + ')' +
            (r.near ? '. The portal has cast &ldquo;' + esc(r.near) + '&rdquo;: capital letters and spaces count.' : '. The portal has no casting with this number.') + '</li>').join('') + '</ul>', 'bad');
    actions().innerHTML = demoLink(status.job) + '<button type="button" class="pp-secondary-btn" data-os="back">Back to the list</button><button type="button" class="pp-primary-btn" data-os="close">Close</button>';
    if (changes.length) hooks.showToast(plural(changes.length, 'Optimizer name') + ' synced', 'success', 3000);
}
