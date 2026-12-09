/**
 * CAD Submittal Tracker view (user 2026-12-07) — the "CAD Submittal Tracker" folder tab beside "Project Portal".
 *
 * One line per submittal. PM, job number, job name, need-by date and kick-off date are read from the job's Project
 * Info (never typed here); the drafter (who draws it - the sheet's "Person"), start / completion / revision dates and notes are typed here; the day counts and the
 * status are worked out exactly like the Google Sheet did:
 *   days to start CAD   = start − kick off
 *   days to complete    = completion − start
 *   status              = Revised – Resubmitted (revised submittal date) > Revision Requested (revision request date)
 *                         > Complete (completion date) > In Progress (start date) > Not Started
 *   days until need by  = need by − today (only when the need-by text is a real date)
 *
 * A line ticked REMAKE (a remake on a job already drawn or shipped) carries its own kick-off and need-by dates, typed on
 * the line, so its day counts are about the remake and not about the job's first kick-off.
 *
 * On top of the list sits the WEEK BOARD (user 2026-12-09): one row per drafter, Monday to Friday across, and in each day
 * the submittals that person draws that day (picked from a dropdown; stored per person and week, see the service).
 *
 * Which jobs show: the ones brought over from the sheet (or added by hand) and every job created in the portal after
 * the tracker's start moment (see services/submittal-tracker-service.js).
 *
 * @module pages/project-portal/submittal-tracker-view
 */

import { loadAllProjects } from '../../services/projects-service.js';
import {
    loadSubmittals, saveSubmittal, deleteSubmittal, setSubmittalSince, submittalKey, nextExtraKey,
    loadCadWeeks, saveCadWeek, cadWeekKey, CAD_WEEK_DAYS
} from '../../services/submittal-tracker-service.js?v=20261209-1';
import { logger } from '../../utils/logger.js';

let deps = { openProject: () => {}, showToast: () => {} };
let projects = [];
let entries = [];
let since = null;
let loaded = false;
let search = '';
let pmFilter = '';
let drafterFilter = '';
let statusFilter = '';
let sort = { col: 'pm', dir: 'asc' };
let reloadWaiting = false;
const saveTimers = new Map();     // entry key -> timer
const savesInFlight = new Set();

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');

// ---- dates ------------------------------------------------------------------------------------------------------
function dateOfIso(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
/** The Project Info need-by box is free text ("03/01/2027", "2/9/27", "02-09-2027", "ASAP", "May 2027"): a date only when it is one. */
function dateOfNeedBy(s) {
    const t = String(s || '').trim();
    const iso = dateOfIso(t);
    if (iso) return iso;
    const m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2}|\d{4})$/.exec(t);
    if (!m) return null;
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = new Date(y, Number(m[1]) - 1, Number(m[2]));
    return (d.getMonth() === Number(m[1]) - 1 && d.getDate() === Number(m[2])) ? d : null;
}
const mdy = (d) => d ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}` : '';
const daysBetween = (a, b) => (a && b) ? Math.round((b.getTime() - a.getTime()) / 86400000) : null;
function today() { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }

// ---- rows -------------------------------------------------------------------------------------------------------
const STATUSES = ['Not Started', 'In Progress', 'Complete', 'Revision Requested', 'Revised – Resubmitted'];
const STATUS_CLASS = { 'Not Started': 'notstarted', 'In Progress': 'inprogress', 'Complete': 'complete', 'Revision Requested': 'revreq', 'Revised – Resubmitted': 'revsub' };
function statusOf(e) { return (e.rev_sub && !e.no_revision) ? 'Revised – Resubmitted' : (e.rev_req && !e.no_revision) ? 'Revision Requested' : e.complete ? 'Complete' : e.start ? 'In Progress' : 'Not Started'; }
function blankEntry(num) { return { key: submittalKey(num), project_number: num, extra: false, label: '', drafter: '', start: '', complete: '', rev_req: '', rev_sub: '', notes: '', no_revision: false, remake: false, kick_own: '', need_own: '', removed: false, added_at: null, virtual: true }; }

function calc(row) {
    const { e, p } = row;
    // a remake line counts from its own dates; every other line from the job's Project Info
    const kick = e.remake ? dateOfIso(e.kick_own) : (p ? dateOfIso(p.project_date) : null);
    const need = e.remake ? dateOfIso(e.need_own) : (p ? dateOfNeedBy(p.need_by_date) : null);
    const start = dateOfIso(e.start), done = dateOfIso(e.complete);
    return { kick, need, startDays: daysBetween(kick, start), doneDays: daysBetween(start, done), needDays: daysBetween(today(), need), status: statusOf(e) };
}

/** Every line of the tracker: the stored submittals, then the jobs created in the portal since the tracker started. */
function allRows() {
    const byNum = new Map(projects.map(p => [String(p.project_number || '').trim(), p]));
    const out = [], have = new Set();
    for (const e of entries) {
        if (!e.extra) have.add(e.project_number);
        if (e.removed) continue;
        out.push({ e, p: byNum.get(e.project_number) || null });
    }
    const start = since ? Date.parse(since) : NaN;
    if (!Number.isNaN(start)) {
        for (const p of projects) {
            const num = String(p.project_number || '').trim();
            if (!num || have.has(num)) continue;
            const made = Date.parse(p.created_at || '');
            if (!Number.isNaN(made) && made >= start) out.push({ e: blankEntry(num), p });
        }
    }
    return out;
}

function sortValue(row, col) {
    const c = calc(row), p = row.p || {};
    switch (col) {
        case 'pm': return String(p.pm || '').toLowerCase() || '￿';
        case 'drafter': return String(row.e.drafter || '').trim().toLowerCase() || '\uffff';
        case 'num': return String(row.e.project_number).toLowerCase();
        case 'name': return String(p.project_name || '').toLowerCase();
        case 'need': return c.need ? c.need.getTime() : null;
        case 'kick': return c.kick ? c.kick.getTime() : null;
        case 'start': return row.e.start || null;
        case 'startDays': return c.startDays;
        case 'complete': return row.e.complete || null;
        case 'doneDays': return c.doneDays;
        case 'rev': return row.e.no_revision ? 1 : 0;
        case 'rev_req': return row.e.no_revision ? null : (row.e.rev_req || null);
        case 'rev_sub': return row.e.no_revision ? null : (row.e.rev_sub || null);
        case 'status': return STATUSES.indexOf(c.status);
        case 'needDays': return c.needDays;
        default: return null;
    }
}
function compare(a, b, col, dir) {
    const x = sortValue(a, col), y = sortValue(b, col);
    if (x === null && y === null) return 0;
    if (x === null) return 1;            // blanks always last
    if (y === null) return -1;
    const r = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return dir === 'desc' ? -r : r;
}
function visibleRows() {
    const q = search.trim().toLowerCase();
    const list = allRows().filter(row => {
        const p = row.p || {};
        if (pmFilter && String(p.pm || '') !== pmFilter) return false;
        if (drafterFilter && (drafterFilter === NO_DRAFTER ? drafterOf(row.e) !== '' : drafterOf(row.e).toLowerCase() !== drafterFilter.toLowerCase())) return false;
        if (statusFilter && statusOf(row.e) !== statusFilter) return false;
        if (!q) return true;
        return [row.e.project_number, p.project_name, p.pm, row.e.drafter, row.e.label, row.e.notes, statusOf(row.e), row.e.remake ? 'remake' : ''].some(v => String(v || '').toLowerCase().includes(q));
    });
    list.sort((a, b) => compare(a, b, sort.col, sort.dir)
        || compare(a, b, 'need', 'asc')
        || String(a.e.project_number).localeCompare(String(b.e.project_number), undefined, { numeric: true })
        || String(a.e.key).localeCompare(String(b.e.key), undefined, { numeric: true }));
    return list;
}

// ---- drawing ----------------------------------------------------------------------------------------------------
const NO_DRAFTER = '(none)';
const drafterOf = (e) => String(e.drafter || '').trim();
const COLS = [
    ['pm', 'PM', 'From the job\'s Project Info'], ['drafter', 'Drafter', 'Who draws the submittal'], ['num', 'Job #'], ['name', 'Job Name'], ['need', 'Need By Date'], ['kick', 'Kick Off Date'], ['start', 'Start Date'],
    ['startDays', 'Days To Start CAD', 'Kick off to CAD start'], ['complete', 'Completion Date'], ['doneDays', 'Days To Complete', 'Start to completion'],
    ['rev', 'Revisions?', 'Does this submittal need a revision round? No hides the two revision dates'], ['rev_req', 'Revision Request Date'], ['rev_sub', 'Revised Submittal Date'], ['status', 'Status'], [null, 'Notes'], ['needDays', 'Days Until Need By']
];
const num = (n) => n === null ? '' : String(n);
function needDaysHtml(c) {
    if (c.needDays === null) return '';
    const late = c.needDays < 0 && c.status !== 'Complete';
    return `<span class="${late ? 'pp-sub-late' : ''}" title="${late ? 'Past the need-by date' : ''}">${c.needDays}</span>`;
}
function rowHtml(row) {
    const { e, p } = row, c = calc(row);
    const k = esc(e.key);
    const date = (field, label) => `<input type="date" class="pp-sub-date" data-sub-field="${field}" value="${esc(e[field])}" aria-label="${label}">`;
    const own = (field, label, jobs) => `<input type="date" class="pp-sub-date pp-sub-date-own" data-sub-field="${field}" value="${esc(e[field])}" aria-label="${label}" title="${label}${jobs ? ' (the job itself: ' + esc(jobs) + ')' : ''}">`;
    const name = p ? esc(p.project_name || '(no name)') : '<em>not in the portal any more</em>';
    const needText = p ? String(p.need_by_date || '').trim() : '';
    const needCell = c.need ? esc(mdy(c.need)) : needText ? `<span class="pp-sub-freetext" title="The need-by on Project Info is not a date, so no day count">${esc(needText)}</span>` : '<span class="pp-sub-blank" title="No need-by on the job\'s Project Info yet">&mdash;</span>';
    const label = (e.extra || e.label)
        ? `<input type="text" class="pp-sub-label" data-sub-field="label" value="${esc(e.label)}" placeholder="which submittal? (e.g. Stair A)" aria-label="Which submittal">` : '';
    return `<tr class="pp-sub-row pp-sub-st-${STATUS_CLASS[c.status]}" data-sub-key="${k}" data-sub-num="${esc(e.project_number)}">
        <td class="pp-sub-pm">${p && p.pm ? esc(p.pm) : '<span class="pp-sub-blank" title="No PM on the job\'s Project Info yet">&mdash;</span>'}</td>
        <td class="pp-sub-drafter-cell"><input type="text" class="pp-sub-drafter" data-sub-field="drafter" list="pp-sub-drafters" value="${esc(e.drafter)}" placeholder="who?" aria-label="Drafter" autocomplete="off"></td>
        <td class="pp-sub-num">${esc(e.project_number)}</td>
        <td class="pp-sub-name">${e.remake ? '<span class="pp-sub-tag-remake" title="Remake: this line has its own kick-off and need-by dates">REMAKE</span> ' : ''}${p ? `<a href="project-portal.html?project=${encodeURIComponent(e.project_number)}" data-sub-open="${esc(e.project_number)}" title="Open the job">${name}</a>` : name}${label}</td>
        <td class="pp-sub-ro">${e.remake ? own('need_own', 'Need-by date of the remake', needText) : needCell}</td>
        <td class="pp-sub-ro">${e.remake ? own('kick_own', 'Kick-off date of the remake', p && p.project_date ? mdy(dateOfIso(p.project_date)) : '') : (c.kick ? esc(mdy(c.kick)) : '<span class="pp-sub-blank" title="No kick-off date on the job\'s Project Info yet">&mdash;</span>')}</td>
        <td>${date('start', 'Start date')}</td>
        <td class="pp-sub-calc" data-sub-calc="startDays">${num(c.startDays)}</td>
        <td>${date('complete', 'Completion date')}</td>
        <td class="pp-sub-calc" data-sub-calc="doneDays">${num(c.doneDays)}</td>
        <td class="pp-sub-rev-cell"><select class="pp-sub-rev" data-sub-rev aria-label="Revisions needed?" title="Does this submittal need a revision round? No hides the two revision dates."><option value="yes"${e.no_revision ? '' : ' selected'}>Yes</option><option value="no"${e.no_revision ? ' selected' : ''}>No</option></select></td>
        ${e.no_revision
        ? '<td colspan="2" class="pp-sub-norev">no revisions needed</td>'
        : `<td>${date('rev_req', 'Revision request date')}</td>
        <td>${date('rev_sub', 'Revised submittal date')}</td>`}
        <td class="pp-sub-status" data-sub-calc="status">${esc(c.status)}</td>
        <td class="pp-sub-notes-cell"><textarea class="pp-sub-notes" data-sub-field="notes" rows="1" placeholder="notes" aria-label="Notes">${esc(e.notes)}</textarea></td>
        <td class="pp-sub-calc" data-sub-calc="needDays">${needDaysHtml(c)}</td>
        <td class="pp-sub-acts"><button type="button" class="pp-sub-act pp-sub-act-r${e.remake ? ' pp-sub-act-on' : ''}" data-sub-remake-tick aria-pressed="${e.remake ? 'true' : 'false'}" title="${e.remake ? 'This is a REMAKE line with its own kick-off and need-by dates. Click to go back to the dates of the job.' : 'Remake on a job already drawn or shipped? Click: this line gets its own kick-off and need-by dates, so the day counts are about the remake.'}">R</button><button type="button" class="pp-sub-act" data-sub-more title="Add another submittal line for this job (e.g. one per stair)"${p ? '' : ' disabled'}>+</button><button type="button" class="pp-sub-act pp-sub-act-x" data-sub-remove title="Take this line off the tracker">&times;</button></td>
    </tr>`;
}
function fitNotes(root) {
    for (const ta of (root || document).querySelectorAll('textarea.pp-sub-notes')) { ta.style.height = 'auto'; ta.style.height = Math.max(30, ta.scrollHeight + 2) + 'px'; }
}

export function renderSubmittals() {
    const body = $('pp-sub-body');
    if (!body) return;
    const all = allRows(), rows = visibleRows();
    // filters
    const pms = [...new Set(all.map(r => String((r.p || {}).pm || '')).filter(Boolean))].sort();
    const pmSel = $('pp-sub-pm');
    if (pmSel) pmSel.innerHTML = '<option value="">All PMs</option>' + pms.map(n => `<option${n === pmFilter ? ' selected' : ''}>${esc(n)}</option>`).join('');
    const drafters = [...new Map(all.map(r => drafterOf(r.e)).filter(Boolean).map(n => [n.toLowerCase(), n])).values()].sort((a, b) => a.localeCompare(b));
    const drSel = $('pp-sub-drafter');
    if (drSel) drSel.innerHTML = '<option value="">All drafters</option>' + drafters.map(n => `<option${n.toLowerCase() === drafterFilter.toLowerCase() ? ' selected' : ''}>${esc(n)}</option>`).join('')
        + (all.some(r => !drafterOf(r.e)) ? `<option value="${NO_DRAFTER}"${drafterFilter === NO_DRAFTER ? ' selected' : ''}>No drafter yet</option>` : '');
    const drList = $('pp-sub-drafters');     // names offered while typing a drafter: the ones in use, then the PMs
    if (drList) drList.innerHTML = [...new Map([...drafters, ...pms].map(n => [n.toLowerCase(), n])).values()].map(n => `<option value="${esc(n)}"></option>`).join('');
    const stSel = $('pp-sub-status');
    if (stSel) stSel.innerHTML = '<option value="">Every status</option>' + STATUSES.map(s => `<option${s === statusFilter ? ' selected' : ''}>${esc(s)}</option>`).join('');
    // jobs that can still be added: in the portal, not on the tracker (active jobs first)
    const on = new Set(all.filter(r => !r.e.extra).map(r => r.e.project_number));
    const done = (p) => /shipped|closed/i.test(String(p.status || ''));
    const free = projects.filter(p => !on.has(String(p.project_number || '').trim()))
        .sort((a, b) => (done(a) - done(b)) || String(a.project_number).localeCompare(String(b.project_number), undefined, { numeric: true }));
    const addSel = $('pp-sub-add');
    if (addSel) addSel.innerHTML = '<option value="">+ Add a job…</option>' + free.map(p => `<option value="${esc(p.project_number)}">${esc(p.project_number)} · ${esc(p.project_name || '')}${done(p) ? ' (' + esc(p.status) + ')' : ''}</option>`).join('');
    const cnt = $('pp-sub-count');
    if (cnt) cnt.textContent = rows.length === all.length ? `${all.length} submittal${all.length === 1 ? '' : 's'}` : `${rows.length} of ${all.length} submittals`;
    // head
    const head = $('pp-sub-head');
    if (head) head.innerHTML = '<tr>' + COLS.map(([col, label, tip]) => col
        ? `<th data-sub-sort="${col}" class="pp-sub-sortable${sort.col === col ? ' pp-sub-sorted' : ''}"${tip ? ` title="${esc(tip)}"` : ''}>${esc(label)}${sort.col === col ? (sort.dir === 'asc' ? ' &#9650;' : ' &#9660;') : ''}</th>`
        : `<th>${esc(label)}</th>`).join('') + '<th></th></tr>';
    // body — grouped under each PM (or each drafter) while the list is sorted by that column (like the sheet's blocks)
    const grouped = sort.col === 'pm' || sort.col === 'drafter';
    const groupOf = (r) => sort.col === 'drafter' ? drafterOf(r.e).toLowerCase() : String((r.p || {}).pm || '');
    let html = '', last = null;
    for (const row of rows) {
        const g = groupOf(row);
        if (grouped && g !== last) {
            const n = rows.filter(r => groupOf(r) === g).length;
            const title = sort.col === 'drafter' ? (g ? 'Drafter: ' + esc(drafterOf(row.e)) : 'No drafter yet') : (g ? 'PM: ' + esc(g) : 'No PM on the job yet');
            html += `<tr class="pp-sub-group"><td colspan="${COLS.length + 1}">${title} <span>${n} submittal${n === 1 ? '' : 's'}</span></td></tr>`;
            last = g;
        }
        html += rowHtml(row);
    }
    body.innerHTML = html;
    const empty = $('pp-sub-empty');
    if (empty) { empty.hidden = rows.length > 0; empty.textContent = all.length ? 'No submittal matches the search or the filters.' : 'No submittals yet. New jobs created in the portal show here by themselves; use "+ Add a job" for an existing one.'; }
    fitNotes(body);
    renderWeek();
}

// ---- the week board (user 2026-12-09): who draws which job on which day -----------------------------------------
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEK_HIDE_KEY = 'pp-sub-week-hidden';
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** The Monday of the working week a day belongs to; a Saturday or Sunday belongs to the week about to start. */
function mondayOf(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); const wd = x.getDay(); x.setDate(x.getDate() + (wd === 0 ? 1 : wd === 6 ? 2 : 1 - wd)); return x; }
let weeks = [];                                   // every stored person-week
let weekStart = isoOf(mondayOf(new Date()));      // the Monday on screen
let weekHidden = (() => { try { return localStorage.getItem(WEEK_HIDE_KEY) === '1'; } catch { return false; } })();
const weekSaveChain = new Map();                  // row key -> its last save, so two quick picks reach the database in order

function weekRowOf(person, create) {
    const key = cadWeekKey(weekStart, person);
    let w = weeks.find(x => x.key === key);
    if (!w && create) { w = { key, week: weekStart, person, days: Object.fromEntries(CAD_WEEK_DAYS.map(d => [d, []])) }; weeks.push(w); }
    return w || null;
}
/** What a picked key stands for: the tracker line when there is one, else the job itself. */
function pickInfo(key) {
    const e = entries.find(x => x.key === key && !x.removed) || null;
    const rest = String(key).slice('submittal:'.length), hash = rest.lastIndexOf('#');
    const number = e ? e.project_number : (hash > 0 ? rest.slice(0, hash) : rest);
    const p = projects.find(x => String(x.project_number || '').trim() === number) || null;
    return { number, name: p ? String(p.project_name || '') : '', label: e ? e.label : '', remake: !!(e && e.remake), status: e ? statusOf(e) : null };
}
/** The rows of the board: every drafter named on the tracker, and anyone who already has a job picked this week. */
function weekPeople(all) {
    const names = new Map();
    for (const r of all) { const n = drafterOf(r.e); if (n && !names.has(n.toLowerCase())) names.set(n.toLowerCase(), n); }
    for (const w of weeks) {
        if (w.week !== weekStart || !CAD_WEEK_DAYS.some(d => w.days[d].length)) continue;
        if (!names.has(w.person.toLowerCase())) names.set(w.person.toLowerCase(), w.person);
    }
    let list = [...names.values()].sort((a, b) => a.localeCompare(b));
    if (drafterFilter && drafterFilter !== NO_DRAFTER) list = list.filter(n => n.toLowerCase() === drafterFilter.toLowerCase());
    return list;
}
/** The dropdown of one person: their own submittals first, then the other lines, then active jobs not on the tracker. */
function weekOptionsHtml(person, all) {
    const mine = [], others = [];
    for (const r of all) {
        const text = `${r.e.project_number} · ${(r.p && r.p.project_name) || ''}${r.e.label ? ' — ' + r.e.label : ''}${r.e.remake ? ' (remake)' : ''}`;
        (drafterOf(r.e).toLowerCase() === person.toLowerCase() ? mine : others).push([r.e.key, text]);
    }
    const on = new Set(all.filter(r => !r.e.extra).map(r => r.e.project_number));
    const active = projects.filter(p => { const n = String(p.project_number || '').trim(); return n && !on.has(n) && !/shipped|closed/i.test(String(p.status || '')); })
        .map(p => [submittalKey(p.project_number), `${String(p.project_number).trim()} · ${p.project_name || ''}`]);
    const group = (label, list) => list.length
        ? `<optgroup label="${esc(label)}">${list.sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true })).map(([k, t]) => `<option value="${esc(k)}">${esc(t)}</option>`).join('')}</optgroup>` : '';
    return group(`${person}'s submittals`, mine) + group('Other submittals on the tracker', others) + group('Active jobs not on the tracker', active);
}

function renderWeek() {
    const box = $('pp-sub-week');
    if (!box) return;
    if (!loaded) { box.innerHTML = ''; return; }
    const all = allRows();
    const mon = dateOfIso(weekStart), fri = new Date(mon); fri.setDate(mon.getDate() + 4);
    const thisMon = isoOf(mondayOf(new Date()));
    const diff = Math.round((mon.getTime() - dateOfIso(thisMon).getTime()) / (7 * 86400000));
    const rel = diff === 0 ? 'this week' : diff === 1 ? 'next week' : diff === -1 ? 'last week' : diff > 0 ? `in ${diff} weeks` : `${-diff} weeks ago`;
    const range = `${MONTHS[mon.getMonth()]} ${mon.getDate()} – ${mon.getMonth() === fri.getMonth() ? '' : MONTHS[fri.getMonth()] + ' '}${fri.getDate()}, ${fri.getFullYear()}`;
    let html = `<div class="pp-sub-wk-head">
        <span class="pp-sub-wk-title">DRAFTING WEEK</span>
        <button type="button" class="pp-sub-wk-btn" data-wk-nav="-1" title="The week before" aria-label="The week before">&#9664;</button>
        <span class="pp-sub-wk-range">${esc(range)}</span>
        <button type="button" class="pp-sub-wk-btn" data-wk-nav="1" title="The week after" aria-label="The week after">&#9654;</button>
        <span class="pp-sub-wk-rel${diff === 0 ? ' pp-sub-wk-rel-now' : ''}">${esc(rel)}</span>
        ${diff === 0 ? '' : '<button type="button" class="pp-sub-wk-btn pp-sub-wk-btn-text" data-wk-nav="0">Back to this week</button>'}
        <span class="pp-sub-wk-tip">${weekHidden ? '' : 'Pick what each drafter draws each day. "+ all week" fills Monday to Friday in one go.'}</span>
        <button type="button" class="pp-sub-wk-btn pp-sub-wk-btn-text" data-wk-toggle aria-expanded="${weekHidden ? 'false' : 'true'}">${weekHidden ? 'Show the week' : 'Hide'}</button>
    </div>`;
    if (!weekHidden) {
        const people = weekPeople(all);
        const todayIso = isoOf(today());
        const dayIso = CAD_WEEK_DAYS.map((_, i) => { const d = new Date(mon); d.setDate(mon.getDate() + i); return d; });
        if (!people.length) {
            html += `<div class="pp-sub-wk-empty">${drafterFilter === NO_DRAFTER ? 'Pick a drafter (or All drafters) to see the week.' : 'Nobody to plan yet: type a drafter on a submittal line below and that person gets a row here.'}</div>`;
        } else {
            html += '<table class="pp-sub-wk-table"><thead><tr><th class="pp-sub-wk-who-h">Drafter</th>'
                + dayIso.map((d, i) => `<th class="${isoOf(d) === todayIso ? 'pp-sub-wk-today' : ''}">${DAY_NAMES[i]} <span>${d.getMonth() + 1}/${d.getDate()}</span>${isoOf(d) === todayIso ? ' <em>today</em>' : ''}</th>`).join('')
                + '</tr></thead><tbody>';
            for (const person of people) {
                const w = weekRowOf(person, false);
                const opts = weekOptionsHtml(person, all);
                const picker = (first) => `<select class="pp-sub-wk-add" data-wk-add aria-label="${esc(first)}"><option value="">${esc(first)}</option>${opts}</select>`;
                html += `<tr><td class="pp-sub-wk-who" data-wk-person="${esc(person)}" data-wk-day="all"><div>${esc(person)}</div>${picker('+ all week')}</td>`;
                CAD_WEEK_DAYS.forEach((day, i) => {
                    const picks = w ? w.days[day] : [];
                    html += `<td class="${isoOf(dayIso[i]) === todayIso ? 'pp-sub-wk-today' : ''}" data-wk-person="${esc(person)}" data-wk-day="${day}">`
                        + picks.map(key => {
                            const info = pickInfo(key);
                            const tip = `${info.number} · ${info.name || 'not in the portal any more'}${info.label ? ' — ' + info.label : ''}${info.remake ? ' (remake)' : ''}\n${info.status ? 'Status: ' + info.status : 'Not on the tracker'}`;
                            return `<span class="pp-sub-wk-chip pp-sub-wk-st-${info.status ? STATUS_CLASS[info.status] : 'none'}" title="${esc(tip)}"><span class="pp-sub-wk-chip-t"><b>${esc(info.number)}</b> ${esc(info.name)}${info.label ? ' <i>' + esc(info.label) + '</i>' : ''}</span><button type="button" class="pp-sub-wk-x" data-wk-del="${esc(key)}" title="Take it off ${DAY_NAMES[i]}" aria-label="Take ${esc(info.number)} off ${DAY_NAMES[i]}">&times;</button></span>`;
                        }).join('')
                        + picker('+ job') + '</td>';
                });
                html += '</tr>';
            }
            html += '</tbody></table>';
        }
    }
    box.innerHTML = html;
    fitWrap();
}
/** The list keeps its own scroller (its header row stays in view): give it whatever height is left under the week board. */
function fitWrap() {
    const view = $('pp-submittals-view');
    const wrap = view && !view.hidden ? view.querySelector('.pp-sub-wrap') : null;
    if (!wrap) return;
    const top = Math.round(wrap.getBoundingClientRect().top + window.scrollY);
    wrap.style.maxHeight = `max(340px, calc(100vh - ${top + 16}px))`;
}

function weekGo(step) {
    if (step === 0) weekStart = isoOf(mondayOf(new Date()));
    else { const d = dateOfIso(weekStart); d.setDate(d.getDate() + 7 * step); weekStart = isoOf(d); }
    renderWeek();
}
function saveWeek(w) {
    const snap = { key: w.key, week: w.week, person: w.person, days: Object.fromEntries(CAD_WEEK_DAYS.map(d => [d, [...w.days[d]]])) };
    const p = (weekSaveChain.get(w.key) || Promise.resolve()).then(() => saveCadWeek(snap))
        .catch(err => { logger.error('[submittals] week save failed', err); deps.showToast('Could not save the week: ' + (err.message || err), 'error', 6000); });
    weekSaveChain.set(w.key, p);
    savesInFlight.add(p);
    p.finally(() => { savesInFlight.delete(p); if (weekSaveChain.get(w.key) === p) weekSaveChain.delete(w.key); });
    return p;
}
function weekAdd(person, day, key) {
    const w = weekRowOf(person, true);
    let changed = false;
    for (const d of (day === 'all' ? CAD_WEEK_DAYS : [day])) { if (w.days[d] && !w.days[d].includes(key)) { w.days[d].push(key); changed = true; } }
    renderWeek();
    if (changed) saveWeek(w);
}
function weekRemove(person, day, key) {
    const w = weekRowOf(person, false);
    if (!w || !w.days[day] || !w.days[day].includes(key)) return;
    w.days[day] = w.days[day].filter(k => k !== key);
    renderWeek();
    saveWeek(w);
}

function refreshRowCalc(tr, row) {
    const c = calc(row);
    tr.className = `pp-sub-row pp-sub-st-${STATUS_CLASS[c.status]}`;
    const set = (name, html) => { const td = tr.querySelector(`[data-sub-calc="${name}"]`); if (td) td.innerHTML = html; };
    set('startDays', num(c.startDays)); set('doneDays', num(c.doneDays)); set('status', esc(c.status)); set('needDays', needDaysHtml(c));
}

// ---- loading / saving -------------------------------------------------------------------------------------------
export async function loadAndRenderSubmittals() {
    const body = $('pp-sub-body');
    if (body && !loaded) body.innerHTML = `<tr><td colspan="${COLS.length + 1}" class="pp-sub-loading">Loading the submittals…</td></tr>`;
    try {
        const [p, s, w] = await Promise.all([loadAllProjects(), loadSubmittals(), loadCadWeeks()]);
        projects = p; entries = s.entries; since = s.since; weeks = w;
        loaded = true;
        // first opening ever: from now on, every job created in the portal joins the tracker by itself
        if (!since) { since = new Date().toISOString(); setSubmittalSince(since).catch(err => logger.warn('[submittals] could not save the start moment', err)); }
    } catch (err) {
        logger.error('[submittals] load failed', err);
        deps.showToast('Could not load the CAD Submittal Tracker: ' + (err.message || err), 'error');
        if (body && !loaded) body.innerHTML = `<tr><td colspan="${COLS.length + 1}" class="pp-sub-loading">Could not load the submittals. Reload the page to try again.</td></tr>`;
        return;
    }
    renderSubmittals();
}

function entryOfKey(key, numIfNew) {
    let e = entries.find(x => x.key === key);
    if (!e && numIfNew) { e = blankEntry(numIfNew); delete e.virtual; e.added_at = new Date().toISOString(); entries.push(e); }   // a new job's first edit creates its line
    return e;
}
function queueSave(e, delay = 600) {
    const prev = saveTimers.get(e.key); if (prev) clearTimeout(prev);
    saveTimers.set(e.key, setTimeout(() => { saveTimers.delete(e.key); saveNow(e); }, delay));
}
function saveNow(e) {
    const p = saveSubmittal(e).catch(err => { logger.error('[submittals] save failed', err); deps.showToast('Could not save the submittal line: ' + (err.message || err), 'error', 6000); });
    savesInFlight.add(p);
    p.finally(() => savesInFlight.delete(p));
    return p;
}
/** Fire the saves that are still waiting and wait for all of them (before leaving the tab or redrawing from the database). */
export async function flushSubmittalSaves() {
    for (const [key, t] of [...saveTimers]) { clearTimeout(t); saveTimers.delete(key); const e = entries.find(x => x.key === key); if (e) saveNow(e); }
    if (savesInFlight.size) await Promise.allSettled([...savesInFlight]);
}

function typingHere() {
    const view = $('pp-submittals-view'), ae = document.activeElement;
    return !!(view && !view.hidden && ae && view.contains(ae) && ae.matches('input[type=date], input[type=text], textarea'));
}
/** Someone else changed the tracker or a job: redraw from the database, but never under someone's typing. */
export async function submittalsLiveReload() {
    const view = $('pp-submittals-view');
    if (!view || view.hidden) return;
    if (typingHere() || saveTimers.size) { reloadWaiting = true; return; }
    reloadWaiting = false;
    await flushSubmittalSaves();
    await loadAndRenderSubmittals();
}

// ---- events -----------------------------------------------------------------------------------------------------
export function initSubmittalTracker(d) {
    deps = { ...deps, ...d };
    const view = $('pp-submittals-view');
    if (!view || view.dataset.wired) return;
    view.dataset.wired = '1';
    window.addEventListener('pagehide', () => { flushSubmittalSaves(); });   // closing the page: the last typed note still saves
    window.addEventListener('resize', fitWrap);

    view.addEventListener('input', (ev) => {
        const t = ev.target;
        if (t.id === 'pp-sub-search') { search = t.value; renderSubmittalsKeepingSearch(); return; }
        const field = t.dataset && t.dataset.subField;
        if (!field || t.type === 'date') return;          // dates save on change (a half-typed date is not a date yet)
        const tr = t.closest('tr[data-sub-key]');
        const e = entryOfKey(tr.dataset.subKey, tr.dataset.subNum);
        if (!e) return;
        e[field] = t.value;
        if (field === 'notes') fitNotes(tr);
        queueSave(e);
    });
    view.addEventListener('change', (ev) => {
        const t = ev.target;
        if (t.id === 'pp-sub-pm') { pmFilter = t.value; renderSubmittals(); return; }
        if (t.id === 'pp-sub-drafter') { drafterFilter = t.value; renderSubmittals(); return; }
        if (t.id === 'pp-sub-status') { statusFilter = t.value; renderSubmittals(); return; }
        if (t.id === 'pp-sub-add') { if (t.value) addJob(t.value); return; }
        if (t.dataset && t.dataset.wkAdd !== undefined) {           // week board: a job picked for a day (or for the whole week)
            const cell = t.closest('[data-wk-person]');
            if (cell && t.value) weekAdd(cell.dataset.wkPerson, cell.dataset.wkDay, t.value);
            return;
        }
        if (t.dataset && t.dataset.subField === 'drafter') { renderWeek(); return; }   // a new drafter name gets its row on the week board
        if (t.dataset && t.dataset.subRev !== undefined) {          // Revisions? Yes / No
            const row = t.closest('tr[data-sub-key]');
            const en = entryOfKey(row.dataset.subKey, row.dataset.subNum);
            if (!en) return;
            en.no_revision = t.value === 'no';                    // the revision dates typed earlier are kept, only hidden
            renderSubmittals();
            saveNow(en);
            return;
        }
        if (!(t.dataset && t.dataset.subField) || t.type !== 'date') return;
        const tr = t.closest('tr[data-sub-key]');
        const e = entryOfKey(tr.dataset.subKey, tr.dataset.subNum);
        if (!e) return;
        e[t.dataset.subField] = t.value || '';
        refreshRowCalc(tr, { e, p: projects.find(p => String(p.project_number || '').trim() === e.project_number) || null });
        queueSave(e, 150);
    });
    view.addEventListener('focusout', () => { if (reloadWaiting) setTimeout(() => { if (reloadWaiting) submittalsLiveReload(); }, 1500); });
    view.addEventListener('click', async (ev) => {
        const open = ev.target.closest('[data-sub-open]');
        if (open) { if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return; ev.preventDefault(); await flushSubmittalSaves(); deps.openProject(open.dataset.subOpen); return; }
        const nav = ev.target.closest('[data-wk-nav]');
        if (nav) { weekGo(Number(nav.dataset.wkNav)); return; }
        if (ev.target.closest('[data-wk-toggle]')) { weekHidden = !weekHidden; try { localStorage.setItem(WEEK_HIDE_KEY, weekHidden ? '1' : '0'); } catch { /* private mode */ } renderWeek(); return; }
        const del = ev.target.closest('[data-wk-del]');
        if (del) { const cell = del.closest('[data-wk-person]'); if (cell) weekRemove(cell.dataset.wkPerson, cell.dataset.wkDay, del.dataset.wkDel); return; }
        const th = ev.target.closest('th[data-sub-sort]');
        if (th) { const col = th.dataset.subSort; sort = { col, dir: sort.col === col && sort.dir === 'asc' ? 'desc' : 'asc' }; renderSubmittals(); return; }
        const tr = ev.target.closest('tr[data-sub-key]');
        if (!tr) return;
        if (ev.target.closest('[data-sub-remake-tick]')) {
            const e = entryOfKey(tr.dataset.subKey, tr.dataset.subNum);
            if (!e) return;
            e.remake = !e.remake;                       // the typed remake dates are kept when it is switched off and on again
            renderSubmittals();
            await saveNow(e);
            return;
        }
        if (ev.target.closest('[data-sub-more]')) { await addExtra(tr.dataset.subNum); return; }
        if (ev.target.closest('[data-sub-remove]')) { await removeLine(tr.dataset.subKey, tr.dataset.subNum); }
    });
}
/** Redraw while the search box is being typed in, keeping the caret there. */
function renderSubmittalsKeepingSearch() {
    renderSubmittals();
    const box = $('pp-sub-search');
    if (box && document.activeElement !== box) box.focus();
}

async function addJob(projectNumber) {
    const num = String(projectNumber).trim();
    let e = entries.find(x => x.key === submittalKey(num));
    if (e) e.removed = false;                                   // taken off earlier: what was typed comes back with it
    else { e = blankEntry(num); delete e.virtual; e.added_at = new Date().toISOString(); entries.push(e); }
    renderSubmittals();
    await saveNow(e);
    deps.showToast(`${num} is on the CAD Submittal Tracker.`);
}
async function addExtra(projectNumber) {
    const num = String(projectNumber).trim();
    if (!entries.some(x => x.key === submittalKey(num))) { const first = blankEntry(num); delete first.virtual; first.added_at = new Date().toISOString(); entries.push(first); await saveNow(first); }
    const e = { ...blankEntry(num), key: nextExtraKey(num, entries), extra: true, added_at: new Date().toISOString() };
    delete e.virtual;
    entries.push(e);
    renderSubmittals();
    await saveNow(e);
    const box = document.querySelector(`tr[data-sub-key="${CSS.escape(e.key)}"] .pp-sub-label`);
    if (box) box.focus();
}
async function removeLine(key, projectNumber) {
    const num = String(projectNumber).trim();
    const e = entries.find(x => x.key === key);
    const p = projects.find(x => String(x.project_number || '').trim() === num);
    const what = `${num}${p ? ' · ' + (p.project_name || '') : ''}${e && e.label ? ' — ' + e.label : ''}`;
    if (e && e.extra) {
        if (!window.confirm(`Delete this submittal line?\n\n${what}\n\nIts dates and notes are deleted for good.`)) return;
        const t = saveTimers.get(key); if (t) { clearTimeout(t); saveTimers.delete(key); }
        entries = entries.filter(x => x.key !== key);
        renderSubmittals();
        try { await deleteSubmittal(key); } catch (err) { deps.showToast('Could not delete the line: ' + (err.message || err), 'error', 6000); }
        return;
    }
    if (!window.confirm(`Take this job off the CAD Submittal Tracker?\n\n${what}\n\nIts dates and notes are kept: "+ Add a job" brings it back as it was.`)) return;
    const mine = e || (() => { const n = blankEntry(num); delete n.virtual; n.added_at = new Date().toISOString(); entries.push(n); return n; })();
    mine.removed = true;
    renderSubmittals();
    await saveNow(mine);
}
