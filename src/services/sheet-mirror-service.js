/**
 * Sheet mirror (user 2026-12-03): while the plant still plans on the Google Sheet Optimizers, the Plant Scheduler
 * follows them by itself — every couple of minutes the scheduler rows inside a date window are made identical to the
 * sheets' Task Lists (the sheet is the master, one way only).
 *
 * What it reads (Google Sheets API, read only):
 *   WEEKLY PRODUCTION  'Primary Live List 2'!E1:E4  -> the linked monthly tabs
 *                      '<monthly tab>'!F1           -> that month's Optimizer workbook
 *                      'Primary Live List 2'!B7:I   -> the merged list (day numbers, counted like the weekly does)
 *   each Optimizer     'Task List'!A1:I             -> the tasks (same rows the weekly reads)
 *                      '<grid tab>'!A1:C260         -> the row order of the month
 * What it writes: plant_schedule rows dated inside the window, and sheet_order:<YYYY-MM> (the grid's row order).
 * It never touches the sheets, the Staging tab, the Optimizer Hours tab or anything outside the window.
 *
 * Same matching rules as the one-off import of October 2026 (scratchpad import_optimizer.py): the sheet's department
 * decides the team, the task word is normalised to the scheduler's code, the note carries the staging day
 * (unit:<cast>|<department>|<day>) so the weekly's notes and day numbers stay right.
 *
 * @module services/sheet-mirror-service
 */

import { GOOGLE_SHEETS } from '../config/api-config.js';
import { initializeSupabase, getSupabaseClient } from './supabase-service.js';
import { logger } from '../utils/logger.js';

export const MIRROR_KEY = 'sheet_mirror';
/** on = follow the sheets; from/to = the days that follow them (ISO, inclusive); every = seconds between checks. */
export const MIRROR_DEFAULTS = { on: false, from: '', to: '', every: 120 };
export function mirrorFromSettings(saved) {
    const m = saved && saved[MIRROR_KEY];
    const out = { ...MIRROR_DEFAULTS, ...(m && typeof m === 'object' ? m : {}) };
    out.on = !!out.on && /^\d{4}-\d{2}-\d{2}$/.test(out.from || '') && /^\d{4}-\d{2}-\d{2}$/.test(out.to || '');
    out.every = Math.max(60, Number(out.every) || 120);
    return out;
}

/** An automatic check never removes more than this share of the window's rows — a bigger change waits for "Match now". */
const BIG_DELETE_SHARE = 0.5;
const BIG_DELETE_MIN = 40;

// ---- the Optimizer's words -> the scheduler's task codes / teams -------------------------------------------------
const DEPT_NAME = {
    'formout': 'Form Out', 'form out': 'Form Out', 'cnc': 'CNC', 'parts': 'Parts', 'mill': 'Mill', 'cast': 'Cast', 'demold': 'Demold',
    'finish': 'Finish', 'seal': 'Seal', 'crating': 'Crating', 'special': 'Special', 'load': 'Load', 'ship': 'Ship'
};
const TEAM_OF_DEPT = {
    'CNC': 'CNC', 'Parts': 'Parts', 'Mill': 'Parts', 'Form Out': 'FO', 'Cast': 'Cast', 'Demold': 'DM', 'Finish': 'F', 'Seal': 'Seal',
    'Crating': 'Crate', 'Special': 'Spec', 'Load': 'Crate', 'Ship': 'Ship'
};
const WORD = {
    'g&f': 'G/F', 'g/f': 'G/F', 'gof': 'GOF', 'strips': 'STRIP', 'strip': 'STRIP', 'clean': 'CLEAN RUBBER', 'r/d': 'DRY/RACK', 'd/r': 'DRY/RACK',
    'dry': 'DRY/RACK', 'mill': 'PARTS', 'm/f': 'PARTS/FO', 'part': 'PARTS', 'parts': 'PARTS', 'cnc': 'CNC', 'fo': 'FO', 'cast': 'CAST', 'dm': 'DM',
    'tu': 'TU', 'seal': 'SEAL', 'paint': 'PAINT', 'wash': 'WASH', 'acid': 'ACID', 'build': 'BUILD', 'load': 'LOAD', 'rack': 'RACK', 'ship': 'SHIP',
    'azek': 'AZEK', 'pan': 'PAN', 'drill': 'DRILL'
};
const PARTS_WORDS = new Set(['PARTS', 'PARTS/FO']);
/** A sheet row whose cast number is not the portal's casting number. */
const CAST_ALIAS = { '0482|1': 'CO3' };
const MONTHS3 = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const normDept = (d) => { const s = String(d ?? '').trim(); return DEPT_NAME[s.toLowerCase()] || s; };
const taskOf = (word) => { const w = String(word ?? '').trim().toLowerCase().replace(/\s+/g, ' '); return WORD[w] || w.toUpperCase(); };
const pad = (n) => String(n).padStart(2, '0');
function isoOfMdy(s) {
    const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(String(s ?? ''));
    if (!m) return null;
    const d = new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
    if (d.getMonth() !== Number(m[1]) - 1) return null;
    return `${m[3]}-${pad(m[1])}-${pad(m[2])}`;
}
function isWeekendIso(iso) { const [y, m, d] = iso.split('-').map(Number); const w = new Date(y, m - 1, d).getDay(); return w === 0 || w === 6; }
function hoursOf(v) { const s = String(v ?? '').trim(); if (!s || s === '-') return 0; const n = Number(s.replace(/,/g, '')); return Number.isFinite(n) ? n : 0; }
/** "27' Jan Dunhams" -> "2027-01" */
function monthKeyOfGridTab(name) {
    const m = /^\s*(\d{2})\s*'?\s*([A-Za-z]{3})/.exec(String(name ?? ''));
    const i = m ? MONTHS3.indexOf(m[2].toLowerCase()) : -1;
    return i < 0 ? null : `20${m[1]}-${pad(i + 1)}`;
}
/** A tab name inside an A1 range: quoted, its own apostrophes doubled. */
const tabRef = (name) => `'${String(name).replace(/'/g, "''")}'`;

// ---- reading the sheets ------------------------------------------------------------------------------------------
async function sheetsGet(url) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Google Sheets answered ${res.status}`);
    return res.json();
}
async function batchValues(spreadsheetId, ranges) {
    const q = ranges.map(r => 'ranges=' + encodeURIComponent(r)).join('&');
    const data = await sheetsGet(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${q}&key=${GOOGLE_SHEETS.API_KEY}`);
    return (data.valueRanges || []).map(v => v.values || []);
}

const gridTabOfSheet = new Map();   // Optimizer workbook id -> its grid tab name (learned from the Task List, saves a call per check)

/** Everything the mirror needs from Google, in a handful of calls. Throws when a linked month cannot be read. */
export async function readOptimizerSheets() {
    const WP = GOOGLE_SHEETS.SPREADSHEET_ID, LIVE = tabRef(GOOGLE_SHEETS.SHEET_NAME);
    const [links, merged] = await batchValues(WP, [`${LIVE}!E1:E4`, `${LIVE}!B7:I`]);
    const tabs = links.map(r => String((r && r[0]) || '').trim()).filter(Boolean);
    if (!tabs.length) throw new Error('the weekly sheet links no monthly tabs (Primary Live List 2, E1:E4)');
    const urls = await batchValues(WP, tabs.map(t => `${tabRef(t)}!F1`));
    const months = [];
    for (let i = 0; i < tabs.length; i++) {
        const url = String(((urls[i] || [])[0] || [])[0] || '');
        const id = (/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(url) || [])[1];
        if (!id) throw new Error(`the tab "${tabs[i]}" has no Optimizer link in F1`);
        const known = gridTabOfSheet.get(id);
        const got = await batchValues(id, known ? [`'Task List'!A1:I`, `${tabRef(known)}!A1:C260`] : [`'Task List'!A1:I`]);
        const list = got[0] || [];
        const hdr = list.findIndex(r => r && r.length > 8 && String(r[1]).trim() === 'Main Project' && String(r[8]).trim() === 'Cast Number');
        if (hdr < 0) throw new Error(`the Task List of "${tabs[i]}" has no header row`);
        const nameRow = list.slice(0, hdr).find(r => r && /^sheet name/i.test(String(r[4] || '').trim()));
        const gridTab = String((nameRow && nameRow[5]) || '').trim();
        const body = list.slice(hdr + 1);
        // a Task List that shows an error or nothing at all (wrong tab name in F2, "#N/A") is a failed read, never "the month is empty"
        const dated = body.filter(r => r && isoOfMdy(r[3])).length;
        if (!dated) throw new Error(`the Task List of "${tabs[i]}" is empty or shows an error — check its "Sheet Name" cell (F2)`);
        let grid = known === gridTab ? (got[1] || []) : null;
        if (gridTab && grid === null) { try { [grid] = await batchValues(id, [`${tabRef(gridTab)}!A1:C260`]); gridTabOfSheet.set(id, gridTab); } catch (err) { logger.warn('[mirror] grid tab not readable', gridTab, err); grid = null; } }
        months.push({ tab: tabs[i], sheetId: id, gridTab, monthKey: monthKeyOfGridTab(gridTab), body, grid });
    }
    return { months, merged };
}

// ---- the scheduler rows the sheets ask for -----------------------------------------------------------------------
/**
 * @param {{months:Array, merged:Array}} sheets  from readOptimizerSheets()
 * @param {Map<string,{id:string,number:string}>} castingIdOf  "<job>|<cast>" (and "<job>|~<CAST IN CAPITALS>") -> the portal casting
 * @param {{from:string,to:string}} win          the mirrored days (ISO, inclusive)
 */
export function buildDesiredRows(sheets, castingIdOf, win) {
    const rows = [];
    for (const m of sheets.months) {
        m.body.forEach((raw, idx) => {
            const r = (raw || []).concat(Array(9).fill('')).slice(0, 9).map(v => String(v ?? ''));
            const job = r[7].trim(), date = isoOfMdy(r[3]);
            let cast = r[8].trim();
            if (!job || !cast || !date) return;
            const word = r[5].trim(), hours = hoursOf(r[6]);
            if (!word && hours <= 0) return;
            cast = CAST_ALIAS[`${job}|${cast}`] || cast;
            rows.push({ idx, job, cast, date, sdept: normDept(r[4]), word, hours });
            if (date >= win.from && date <= win.to) m.inWindow = true;
        });
    }
    // staging day numbers: per casting + department over the merged live list (what the weekly counts), then the
    // Optimizer rows the merged list does not carry yet
    const universe = [], seen = new Set();
    (sheets.merged || []).forEach((raw, i) => {
        const r = (raw || []).concat(Array(8).fill('')).slice(0, 8).map(v => String(v ?? ''));
        const job = r[6].trim(), cast = r[7].trim(), date = isoOfMdy(r[2]), dept = normDept(r[3]);
        if (!job || !cast || !date) return;
        universe.push({ job, cast, dept, date, order: i });
        seen.add(`${job}|${cast}|${dept}|${date}`);
    });
    for (const r of rows) {
        const k = `${r.job}|${r.cast}|${r.sdept}|${r.date}`;
        if (seen.has(k)) continue;
        universe.push({ job: r.job, cast: r.cast, dept: r.sdept, date: r.date, order: 100000 + r.idx });
        seen.add(k);
    }
    const groups = new Map();
    for (const u of universe) { const k = `${u.job}|${u.cast}|${u.dept}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(u); }
    const dayOf = new Map();
    for (const [k, list] of groups) {
        list.sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);
        list.forEach((u, n) => { const dk = `${k}|${u.date}`; if (!dayOf.has(dk)) dayOf.set(dk, n + 1); });   // two rows on one date share the first number
    }
    const skipped = new Map();
    const skip = (label) => skipped.set(label, (skipped.get(label) || 0) + 1);
    const byKey = new Map();
    let hours = 0;
    for (const r of rows) {
        if (r.date < win.from || r.date > win.to) continue;
        // the portal's casting, by its exact number or the same number in other capitals (sheet "1b" = portal "1B")
        const pc = castingIdOf.get(`${r.job}|${r.cast}`) || castingIdOf.get(`${r.job}|~${r.cast.toUpperCase()}`);
        if (!pc) { skip(`${r.job} cast ${r.cast} is not in the portal`); continue; }
        const cid = pc.id;
        const code = taskOf(r.word);
        const team = TEAM_OF_DEPT[r.sdept] || (PARTS_WORDS.has(code) ? 'Parts' : null);
        if (!team) { skip(`department "${r.sdept}" is not a scheduler team`); continue; }
        const day = dayOf.get(`${r.job}|${r.cast}|${r.sdept}|${r.date}`) || 1;
        const key = `${cid}|${team}|${r.date}|${code}`;
        const have = byKey.get(key);
        hours += r.hours;
        if (have) { have.hours = Math.round((have.hours + r.hours) * 100) / 100; continue; }   // the same cell twice on the sheet: one row, hours added
        byKey.set(key, { project_number: r.job, casting_id: cid, phase_id: null, date: r.date, department: team, task: code, hours: r.hours,
            weekend_ok: isWeekendIso(r.date), note: `unit:${pc.number}|${r.sdept}|${day}` });
    }
    // the row order of each month's grid (castings with no tasks yet keep their place on the scheduler)
    const orders = {};
    for (const m of sheets.months) {
        if (!m.monthKey || !m.inWindow || !Array.isArray(m.grid)) continue;   // only the months that have days inside the window
        const order = [];
        for (const r of m.grid.slice(3)) {
            const job = String((r && r[0]) || '').trim();
            if (!job || job.toLowerCase().startsWith('project')) continue;
            const cast = String((r && r[1]) || '').trim();
            order.push(`${job}|${CAST_ALIAS[`${job}|${cast}`] || cast}`);
        }
        orders[m.monthKey] = order;
    }
    return { rows: [...byKey.values()], byKey, skipped, orders, hours: Math.round(hours * 100) / 100 };
}

const keyOfRow = (r) => `${r.casting_id}|${r.department === 'Mill' ? (r.task === 'CNC' ? 'CNC' : 'Parts') : r.department}|${String(r.date).slice(0, 10)}|${r.task}`;

/** What has to change so that the scheduler rows of the window equal the sheet rows. */
export function diffRows(existing, desired) {
    const have = new Map();
    for (const r of existing) { const k = keyOfRow(r); if (!have.has(k)) have.set(k, []); have.get(k).push(r); }
    const insert = [], update = [], remove = [];
    for (const [k, want] of desired.byKey) {
        const list = have.get(k);
        if (!list) { insert.push(want); continue; }
        const keep = list[0];
        if (Math.abs((Number(keep.hours) || 0) - want.hours) > 0.001 || String(keep.note || '') !== want.note || !!keep.weekend_ok !== want.weekend_ok || keep.phase_id)
            update.push({ id: keep.id, fields: { hours: want.hours, note: want.note, weekend_ok: want.weekend_ok, phase_id: null } });
        for (const extra of list.slice(1)) remove.push(extra);
        have.delete(k);
    }
    for (const list of have.values()) for (const r of list) remove.push(r);
    return { insert, update, remove };
}

/** A stable id per sheet cell, so two screens matching at the same moment write the same row instead of two. */
async function stableId(key) {
    const buf = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode('sheet-mirror|' + key)));
    buf[6] = (buf[6] & 0x0f) | 0x50; buf[8] = (buf[8] & 0x3f) | 0x80;
    const h = [...buf.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

async function allInWindow(client, win) {
    const out = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from('plant_schedule').select('*').gte('date', win.from).lte('date', win.to).order('id').range(from, from + 999);
        if (error) throw error;
        out.push(...(data || []));
        if (!data || data.length < 1000) return out;
    }
}

let running = false;
/**
 * One check: read the sheets, compare, write the difference.
 * @param {{from:string,to:string}} win
 * @param {{dryRun?:boolean, force?:boolean, savedOrders?:Object}} [opts]  force = also apply a big removal (the "Match now" button)
 * @returns {Promise<Object>} report { ok, at, sheetRows, hours, inserted, updated, removed, skipped[], orders{}, ordersChanged[], held, error }
 */
export async function runSheetMirror(win, opts = {}) {
    if (running) return { ok: false, busy: true };
    running = true;
    const report = { ok: false, at: new Date(), win, sheetRows: 0, hours: 0, inserted: 0, updated: 0, removed: 0, skipped: [], orders: {}, ordersChanged: [], held: false, months: [] };
    try {
        if (!getSupabaseClient()) await initializeSupabase();
        const client = getSupabaseClient();
        if (!client) throw new Error('no database connection');
        const sheets = await readOptimizerSheets();
        report.months = sheets.months.map(m => ({ tab: m.tab, gridTab: m.gridTab, monthKey: m.monthKey, rows: m.body.length }));
        const jobs = [...new Set(sheets.months.flatMap(m => m.body.map(r => String((r && r[7]) || '').trim()).filter(Boolean)))];
        const castingIdOf = new Map();
        for (let i = 0; i < jobs.length; i += 40) {
            const { data, error } = await client.from('project_castings').select('id, project_number, casting_number').in('project_number', jobs.slice(i, i + 40));
            if (error) throw error;
            for (const c of data || []) {
                const number = String(c.casting_number).trim(), v = { id: c.id, number };
                castingIdOf.set(`${c.project_number}|${number}`, v);
                const loose = `${c.project_number}|~${number.toUpperCase()}`;
                if (!castingIdOf.has(loose)) castingIdOf.set(loose, v);
            }
        }
        const desired = buildDesiredRows(sheets, castingIdOf, win);
        const existing = await allInWindow(client, win);
        const diff = diffRows(existing, desired);
        report.sheetRows = desired.rows.length; report.hours = desired.hours;
        report.skipped = [...desired.skipped].map(([label, n]) => ({ label, n }));
        report.orders = desired.orders;
        report.diff = { insert: diff.insert.length, update: diff.update.length, remove: diff.remove.length, existing: existing.length };
        for (const [k, order] of Object.entries(desired.orders)) if (JSON.stringify((opts.savedOrders || {})[k] || null) !== JSON.stringify(order)) report.ordersChanged.push(k);
        if (opts.dryRun) { report.ok = true; report.dry = true; report.detail = diff; return report; }
        // a sheet that suddenly asks for most of the window to go is far more likely a broken read than a real plan
        if (!opts.force && diff.remove.length >= BIG_DELETE_MIN && diff.remove.length > existing.length * BIG_DELETE_SHARE) {
            report.held = true; report.ok = true;
            return report;
        }
        for (let i = 0; i < diff.remove.length; i += 100) {
            const { error } = await client.from('plant_schedule').delete().in('id', diff.remove.slice(i, i + 100).map(r => r.id));
            if (error) throw error;
        }
        for (const u of diff.update) {
            const { error } = await client.from('plant_schedule').update({ ...u.fields, updated_at: new Date().toISOString() }).eq('id', u.id);
            if (error) throw error;
        }
        const fresh = [];
        for (const r of diff.insert) fresh.push({ id: await stableId(`${r.casting_id}|${r.department}|${r.date}|${r.task}`), ...r });
        for (let i = 0; i < fresh.length; i += 200) {
            const { error } = await client.from('plant_schedule').upsert(fresh.slice(i, i + 200), { onConflict: 'id' });
            if (error) throw error;
        }
        for (const k of report.ordersChanged) {
            const { error } = await client.from('plant_schedule_settings').upsert({ key: `sheet_order:${k}`, value: desired.orders[k], updated_at: new Date().toISOString() }, { onConflict: 'key' });
            if (error) throw error;
        }
        report.inserted = fresh.length; report.updated = diff.update.length; report.removed = diff.remove.length;
        report.ok = true;
        return report;
    } catch (err) {
        logger.warn('[mirror] check failed', err);
        report.error = String((err && err.message) || err);
        return report;
    } finally { running = false; }
}
