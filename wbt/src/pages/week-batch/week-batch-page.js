/**
 * Week batch print (user 2026-10-30): every batch ticket of the castings that cast in one week, in one document,
 * followed by the materials rolled up per cast day and for the whole week.
 *
 * Opened from the weekly ("Batch tickets (week)" button) as week-batch-print.html?week=<Monday ISO>. The weekly leaves
 * the week's Cast cards in sessionStorage (weekBatchPrint:<Monday>); without that the page reads the Plant Scheduler's
 * Cast rows for the week itself, so the link can be shared.
 *
 * Standard jobs render through services/batch-ticket-render.js — the very code the Project Portal prints with.
 * Special jobs (special-batching.js: Jane Street) render through their own page, loaded hidden, which exposes
 * window.jsbWeekTickets(). Printing stamps "Batching Sheets" on the Releasability Board exactly as the portal does:
 * green, or orange with the inventory marker when the Casting Inventory was not final.
 *
 * @module pages/week-batch/week-batch-page
 */
import { initializeSupabase, getSupabaseClient } from '../../services/supabase-service.js';
import { loadProject } from '../../services/projects-service.js';
import { loadCastings } from '../../services/castings-service.js';
import { loadColorLogsForProject } from '../../services/color-log-service.js';
import { loadBatchTicketsForCastings, saveBatchTicketForCasting } from '../../services/batch-ticket-service.js';
import { loadAllComponentsForProject } from '../../services/tracking-service.js';
import { loadAllInventoryForProject } from '../../services/inventory-service.js';
import { loadMilestonesForProjects, saveMilestone } from '../../services/milestones-service.js';
import { MS, milestonesApply } from '../../config/milestones-config.js';
import { getSpecialBatching } from '../../config/special-batching.js';
import { buildTicketPages, batchTotalsRows, sumTotalsRows, renderTotalsTable, BATCH_PRINT_CSS, SLUMP_TARGET_DEFAULTS, clampSlumpTarget, staleVerdict, activeColorLogFor, leftOverTicket, inventoryTotalsFor, BT_IMPORT_META } from '../../services/batch-ticket-render.js?v=20261125-1';
import { EARLY_PRINT_NOTE, invEarlyMarksRows, withInvMark, printRebase } from '../../services/inventory-marks.js?v=20261124-4';
import { escapeHtml } from '../../utils/security-utils.js';
import { loadSettingRows } from '../../services/schedule-service.js';
import { loadBatchRules, rulesSizing } from '../../services/batch-rules.js?v=20261125-1';
import { LAYOUT_DAYS_PREFIX, resolveLayoutDays, layoutDaysSplit, castDayDates, inventoryRowsOfDay, batchDaysStamp, isBatchDaysNote, batchDaysPrinted, batchDaysChanged } from '../../utils/layout-days.js?v=20261203-1';
import { loadWeekBatch, weekPrintedAt, shopNeeds, recordWeekPrints, shortStamp } from '../../utils/week-batch-track.js?v=20261210-1';
import { logger } from '../../utils/logger.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const WEEK = (params.get('week') || '').slice(0, 10);          // Monday, YYYY-MM-DD

const S = { items: [], projects: new Map(), frames: new Map(), printedOn: null, stamped: false };

// ---- dates ------------------------------------------------------------------------------------------------------
function isoToMdy(iso) { const [y, m, d] = iso.split('-').map(Number); return `${m}/${d}/${y}`; }
function mdyToIso(mdy) { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(mdy || '').trim()); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : ''; }
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); }
function longDay(iso) { return new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' }); }
function shortDay(iso) { return new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' }); }
function weekLabel() { return `${longDay(WEEK)} – ${longDay(addDays(WEEK, 5))}, ${WEEK.slice(0, 4)}`; }

// ---- which castings cast this week ------------------------------------------------------------------------------
function readHandoff() {
    try { const raw = sessionStorage.getItem('weekBatchPrint:' + WEEK); return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
}
/** Fallback: the Plant Scheduler's Cast rows for the week (project + casting number + first cast day). */
async function fromScheduler() {
    if (!getSupabaseClient()) await initializeSupabase();
    const client = getSupabaseClient();
    const { data, error } = await client.from('plant_schedule').select('project_number, casting_id, date, task')
        .eq('department', 'Cast').gte('date', WEEK).lte('date', addDays(WEEK, 6)).order('date');
    if (error) throw error;
    const ids = [...new Set((data || []).map(r => r.casting_id))];
    const casts = ids.length ? (await client.from('project_castings').select('id, project_number, casting_number').in('id', ids)).data || [] : [];
    const byId = new Map(casts.map(c => [c.id, c]));
    // Cast days (2026-11-20): all Cast rows of those castings, in any week, number their cast days (by date here:
    // the scheduler row does not carry the staging day; the weekly's own hand-off does).
    const daysOf = await schedulerCastDays(ids);
    const out = [];
    for (const r of data || []) {
        const c = byId.get(r.casting_id);
        if (!c) continue;
        if (out.some(o => o.projectNumber === String(c.project_number) && o.castingNumber === String(c.casting_number))) continue;
        const item = { projectNumber: String(c.project_number).trim(), castingNumber: String(c.casting_number).trim(), date: isoToMdy(String(r.date).slice(0, 10)) };
        const days = daysInWeek(daysOf.get(r.casting_id));
        if (days) item.days = days;
        out.push(item);
    }
    return out;
}
/** Every Cast day of the given castings on the Plant Scheduler: Map casting id -> dates, Day 1 first. */
async function schedulerCastDays(castingIds) {
    const out = new Map();
    if (!castingIds.length) return out;
    if (!getSupabaseClient()) await initializeSupabase();
    const all = (await getSupabaseClient().from('plant_schedule').select('casting_id, date').eq('department', 'Cast').in('casting_id', castingIds)).data || [];
    const cards = new Map();
    for (const r of all) { if (!cards.has(r.casting_id)) cards.set(r.casting_id, []); cards.get(r.casting_id).push({ iso: String(r.date).slice(0, 10) }); }
    for (const [id, list] of cards) out.set(id, castDayDates(list));
    return out;
}
/** The cast days of a casting that fall in this week: [{ n, of, date }] (null = it casts on one day only). */
function daysInWeek(all) {
    if (!all || all.length < 2) return null;
    const days = all.map((iso, i) => ({ n: i + 1, of: all.length, iso })).filter(x => x.iso >= WEEK && x.iso <= addDays(WEEK, 6)).map(x => ({ n: x.n, of: x.of, date: isoToMdy(x.iso) }));
    return days.length ? days : null;
}

// ---- one project's data -------------------------------------------------------------------------------------------
async function loadProjectData(pn) {
    const [project, castings, logs] = await Promise.all([loadProject(pn), loadCastings(pn), loadColorLogsForProject(pn)]);
    const ids = (castings || []).map(c => c.id);
    // rules (2026-11-25): the job's own batching rules (portal: Batch Tickets, Job Batching). They MUST be read: a job
    // with special batching printed the typical way would be wrong tickets, so a failed read fails the whole job.
    const [tickets, comps, inv, dayRows, rules] = await Promise.all([
        loadBatchTicketsForCastings(ids),
        loadAllComponentsForProject(ids).catch(() => new Map()),
        loadAllInventoryForProject(ids).catch(() => new Map()),
        loadSettingRows(ids.map(id => LAYOUT_DAYS_PREFIX + id)).catch(() => new Map()),
        getSpecialBatching(pn) ? null : loadBatchRules(pn, { strict: true })
    ]);
    // castings split over their cast days (portal: Casting Inventory, Day columns), read against the inventory as it is now
    const days = new Map();
    for (const [k, v] of dayRows || []) { const id = k.slice(LAYOUT_DAYS_PREFIX.length); days.set(id, resolveLayoutDays(v, (inv && inv.get(id)) || [])); }
    const slump = {
        face: clampSlumpTarget(project?.target_slump_face, SLUMP_TARGET_DEFAULTS.face),
        firstBackUp: clampSlumpTarget(project?.target_slump_first_backup, SLUMP_TARGET_DEFAULTS.firstBackUp),
        finalBackUp: clampSlumpTarget(project?.target_slump_final_backup, SLUMP_TARGET_DEFAULTS.finalBackUp)
    };
    return { pn, project, castings: castings || [], logs: logs || [], tickets: tickets || new Map(), comps: comps || new Map(), inv: inv || new Map(), days, slump, special: getSpecialBatching(pn), rules: rules || null };
}

/** The special job's own batching page, loaded hidden; resolves with its window once jsbWeekTickets exists. */
function specialFrame(pn, href) {
    if (S.frames.has(pn)) return S.frames.get(pn);
    const p = new Promise((resolve, reject) => {
        const f = document.createElement('iframe');
        f.className = 'wb-hidden-frame';
        f.src = `${href}?project=${encodeURIComponent(pn)}` + (getSpecialBatching(pn)?.version ? '&v=' + getSpecialBatching(pn).version : '');
        document.body.appendChild(f);
        const t0 = Date.now();
        const poll = () => {
            try { if (f.contentWindow && typeof f.contentWindow.jsbWeekTickets === 'function') return resolve(f.contentWindow); } catch (_) { /* not ready */ }
            if (Date.now() - t0 > 90000) return reject(new Error(`${href} did not load for ${pn}`));
            setTimeout(poll, 250);
        };
        poll();
    });
    S.frames.set(pn, p);
    return p;
}

// ---- build ----------------------------------------------------------------------------------------------------------
async function build() {
    const status = $('wb-status');
    status.textContent = 'Reading the week…';
    let items = readHandoff();
    if (!items) items = await fromScheduler();
    items = (items || []).filter(i => i.projectNumber && i.castingNumber);
    items.sort((a, b) => (mdyToIso(a.date) || '').localeCompare(mdyToIso(b.date) || '') || a.projectNumber.localeCompare(b.projectNumber) || String(a.castingNumber).localeCompare(String(b.castingNumber), undefined, { numeric: true }));
    S.items = items;
    $('wb-title').textContent = `Batch tickets — week of ${weekLabel()}`;
    if (!items.length) { status.textContent = 'No castings are scheduled to cast this week.'; return; }

    const pns = [...new Set(items.map(i => i.projectNumber))];
    status.textContent = `Loading ${pns.length} job${pns.length === 1 ? '' : 's'}…`;
    const datas = await Promise.all(pns.map(pn => loadProjectData(pn).catch(err => { logger.error('[week-batch] load failed', pn, err); return { pn, error: err }; })));
    for (const d of datas) S.projects.set(d.pn, d);
    {
        const lines = [];
        for (const it of items) {
            const d = S.projects.get(it.projectNumber);
            const casting = d && !d.error ? d.castings.find(c => String(c.casting_number).trim() === String(it.castingNumber).trim()) : null;
            const cfg = casting && !d.special ? d.days.get(casting.id) : null;     // (a special job's own page batches the whole casting: one line)
            let days = Array.isArray(it.days) && it.days.length ? it.days : null;
            // a list made by a weekly tab that was open before this version carries no days: ask the scheduler
            if (!days && cfg && Object.keys(cfg.assign || {}).length) {
                try { days = daysInWeek((await schedulerCastDays([casting.id])).get(casting.id)); } catch (e) { logger.warn('[week-batch] cast days of', it.projectNumber, it.castingNumber, 'not read', e); }
            }
            const split = !!(cfg && days && layoutDaysSplit(cfg, days[0].of));
            if (split) for (const day of days) lines.push({ ...it, date: day.date, split: true, dayN: day.n, dayOf: day.of, cfg });
            else lines.push({ ...it, split: false });
        }
        const order = (a, b) => (mdyToIso(a.date) || '').localeCompare(mdyToIso(b.date) || '') || a.projectNumber.localeCompare(b.projectNumber) || String(a.castingNumber).localeCompare(String(b.castingNumber), undefined, { numeric: true });
        if (lines.some(l => l.split)) lines.sort(order);
        items = lines;
        S.items = items;
    }
    const ms = await loadMilestonesForProjects(pns).catch(() => ({ byCasting: new Map(), touched: new Set() }));
    S.ms = ms;
    // What the shop holds (2026-12-10): what the weekly printed before, and which castings' batching changed since.
    const wbIds = [];
    for (const it of items) { const d = S.projects.get(it.projectNumber); const c = d && !d.error ? d.castings.find(x => String(x.casting_number).trim() === String(it.castingNumber).trim()) : null; if (c) wbIds.push(c.id); }
    const wb = await loadWeekBatch(wbIds).catch(err => { logger.warn('[week-batch] print records not read', err); return { printed: new Map(), need: new Map() }; });

    S.printedOn = new Date();
    const results = [];
    for (const it of items) {
        const d = S.projects.get(it.projectNumber);
        const r = { ...it, pages: '', rows: [], batches: 0, reason: null, casting: null, projectName: d?.project?.project_name || it.projectName || '' };
        results.push(r);
        if (!d || d.error) { r.reason = 'job could not be loaded'; continue; }
        const casting = d.castings.find(c => String(c.casting_number).trim() === String(it.castingNumber).trim());
        if (!casting) { r.reason = 'casting not in the portal'; continue; }
        r.casting = casting;
        r.onBoard = milestonesApply(it.projectNumber);
        r.ciFinal = (ms.byCasting.get(casting.id)?.get('Casting Inventory')?.status || MS.RED) === MS.GREEN;
        r.invRows = d.inv.get(casting.id) || [];
        {   // a reprint for the shop: these tickets REPLACE the ones the weekly printed before
            const wbDay = it.split ? it.dayN : 1;
            r.wbPrintedAt = weekPrintedAt(wb.printed.get(casting.id), wbDay);
            r.wbNeed = shopNeeds(wb.need.get(casting.id), wb.printed.get(casting.id), wbDay, !!it.split);
        }
        if (d.special) {
            try {
                const w = await specialFrame(it.projectNumber, d.special.href);
                const [res] = await w.jsbWeekTickets([casting.id], S.printedOn, { [casting.id]: it.date });
                r.pages = res?.pages || ''; r.rows = res?.rows || []; r.batches = res?.batches || 0; r.reason = res?.reason || (r.pages ? null : 'no batch ticket');
                r.stale = res?.stale || { verdict: 'none', diffs: [] };
            } catch (err) { logger.error('[week-batch] special page failed', err); r.reason = 'the ' + d.special.label + ' page could not build the tickets'; }
        } else {
            // A casting split over its cast days: this line is ONE day, with that day's tickets and that day's pieces.
            // Not split: the Day 1 tickets, as always.
            const dayOfTicket = (tk) => (parseInt(tk && tk.castDay, 10) > 1 ? parseInt(tk.castDay, 10) : 1);
            const dayTickets = (d.tickets.get(casting.id) || []).filter(tk => dayOfTicket(tk) === (it.split ? it.dayN : 1));
            const dayInvRows = it.split ? inventoryRowsOfDay(r.invRows, it.cfg, it.dayOf, it.dayN) : r.invRows;
            if (it.split) { r.dayLabel = `Day ${it.dayN} of ${it.dayOf}`; r.split = { n: it.dayN, of: it.dayOf, cfg: it.cfg }; }
            // A ticket in a colour no piece has any more is left over: not printed, so it cannot stamp the board (2026-11-24).
            const colourName = (tk) => d.logs.find(l => l && l.id === tk.colorLogId)?.name || 'another color';
            const leftOver = dayTickets.filter(tk => leftOverTicket(tk, dayInvRows));
            const liveTickets = leftOver.length ? dayTickets.filter(tk => !leftOver.includes(tk)) : dayTickets;
            if (leftOver.length) r.leftOver = leftOver.map(colourName).join(', ');
            const out = buildTicketPages({
                casting, projectName: r.projectName, tickets: liveTickets, logs: d.logs, components: d.comps.get(casting.id) || [],
                slumpTargets: d.slump, printedOn: S.printedOn, castDate: it.date, rules: d.rules, sizing: rulesSizing(d.rules),
                castLabel: it.split ? `${casting.casting_number || ''} \u2014 DAY ${it.dayN} OF ${it.dayOf}` : null
            });
            r.pages = out.pages; r.rows = batchTotalsRows(out.entries); r.batches = out.batches; r.reason = out.reason;
            r.liveTickets = liveTickets; r.dayInvRows = dayInvRows;
            if (!out.pages && r.leftOver) r.reason = `the only batched ticket (${r.leftOver}) is in a color no piece of this casting has any more`;
            const comps = d.comps.get(casting.id) || [];
            r.stale = staleVerdict({ tickets: liveTickets, rows: dayInvRows, sizing: rulesSizing(d.rules), logFor: (tk) => activeColorLogFor({ ticket: tk, components: comps, logs: d.logs }) });
        }
    }
    S.results = results;
    render(results);
    status.textContent = '';
}

function coverHtml(results) {
    const printable = results.filter(r => r.pages);
    const statusOf = (r) => {
        if (!r.pages) return '<span class="wb-warn">no tickets — ' + escapeHtml(r.reason || '') + '</span>';
        const flags = [];
        if (r.stale?.verdict === 'changed') flags.push(S.importTried
            ? '<span class="wb-bad">BATCHING OUT OF DATE — could not be brought up to date' + (r.stale.diffs.length ? ' (' + escapeHtml(r.stale.diffs.join(' · ')) + ')' : '') + '</span>'
            : '<span class="wb-warn wb-noprint">brought up to date with the Casting Inventory when you press Print' + (r.stale.diffs.length ? ' (' + escapeHtml(r.stale.diffs.join(' · ')) + ')' : '') + '</span>');
        if (r.onBoard && !r.ciFinal) flags.push('<span class="wb-warn">inventory not final</span>');
        if (r.leftOver) flags.push('<span class="wb-warn">not printed: left-over ticket in ' + escapeHtml(r.leftOver) + ' (no piece is that color any more)</span>');
        if (r.wbNeed) flags.unshift('<span class="wb-replace">NEW TICKETS — REPLACE the ones printed ' + escapeHtml(shortStamp(r.wbPrintedAt)) + '</span>');
        return flags.length ? flags.join('<br>') : 'tickets';
    };
    const rows = results.map(r => `<tr class="${r.pages ? '' : 'wb-miss'}"><td>${escapeHtml(r.date || '')}</td><td>${escapeHtml(r.projectNumber)} · ${escapeHtml(r.projectName)}</td><td>Cast ${escapeHtml(r.castingNumber)}${r.dayLabel ? ' \u00b7 ' + escapeHtml(r.dayLabel) : ''}</td><td class="wb-num">${r.batches || ''}</td><td>${statusOf(r)}</td></tr>`).join('');
    const totalBatches = printable.reduce((n, r) => n + r.batches, 0);
    const replaces = printable.filter(r => r.wbNeed);
    const replaceBox = replaces.length ? `<div class="wb-replace-box"><b>${replaces.length} CASTING${replaces.length === 1 ? '' : 'S'} WITH NEW BATCH TICKETS.</b> The batching changed after the tickets were printed. Throw away the old tickets of: ${escapeHtml(replaces.map(r => r.projectNumber + ' cast ' + r.castingNumber + (r.dayLabel ? ' (' + r.dayLabel.toLowerCase() + ')' : '')).join(', '))}.</div>` : '';
    return `<div class="bt-page wb-cover">
        <h1>Batch tickets — week of ${escapeHtml(weekLabel())}</h1>
        ${replaceBox}
        <div class="wb-sub">Printed ${escapeHtml(S.printedOn.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }))} · ${printable.length} casting${printable.length === 1 ? '' : 's'} · ${totalBatches} batch${totalBatches === 1 ? '' : 'es'}</div>
        <table class="wb-list"><thead><tr><th>Cast day</th><th>Job</th><th>Casting</th><th class="wb-num">Batches</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
        <div class="wb-hint">Each casting's tickets follow in cast-day order. The materials for each cast day and for the whole week are on the last pages.</div>
    </div>`;
}

function totalsHtml(results) {
    const printable = results.filter(r => r.pages && r.rows.length);
    if (!printable.length) return '';
    const days = [...new Set(printable.map(r => mdyToIso(r.date)).filter(Boolean))].sort();
    let html = '';
    for (const day of days) {
        const list = printable.filter(r => mdyToIso(r.date) === day);
        const dayRows = sumTotalsRows(list.map(r => r.rows));
        const who = list.map(r => r.projectNumber + ' cast ' + r.castingNumber + (r.dayLabel ? ' (' + r.dayLabel.toLowerCase() + ')' : '')).join(', ');
        const table = renderTotalsTable(dayRows, `Mix Day Totals — ${longDay(day)} · ${who} — all materials`);
        if (table) html += `<div class="bt-page wb-totals">${keyMaterialsHtml(dayRows, `Key materials — ${longDay(day)} · ${who}`)}${table}</div>`;
    }
    const weekRows = sumTotalsRows(printable.map(r => r.rows));
    const week = renderTotalsTable(weekRows, `All materials for the week — ${printable.length} casting${printable.length === 1 ? '' : 's'}`);
    if (week) html += `<div class="bt-page wb-totals wb-week">${keyMaterialsHtml(weekRows, `Key materials for the week — ${weekLabel()}`)}${week}</div>`;
    return html;
}

/** The five materials the plant orders by (user 2026-10-30): Q-Rok sand, Cowbay (bulk sand), Pozzotive, Portland and
 *  Cemfil fibers — each summed across every spelling the colour logs use. Plain "Sand" is NOT Q-Rok: it is listed
 *  on its own line underneath so nothing is hidden. */
// bucket = the weight of one bucket of that material (user 2026-10-30): the plant stages whole buckets before the week
const KEY_MATERIALS = [
    { key: 'qrok',      label: 'Q-Rok sand',     bucket: 50, test: (n) => /q[\s\-_]*roc?k/i.test(n) },
    { key: 'cowbay',    label: 'Cowbay (bulk sand)', bucket: 50, test: (n) => /cowbay/i.test(n) },
    { key: 'pozzotive', label: 'Pozzotive',      bucket: 25, test: (n) => /pozz/i.test(n) },
    { key: 'portland',  label: 'Portland',       bucket: 45, test: (n) => /portland/i.test(n) && !/reducer/i.test(n) },
    { key: 'cemfil',    label: 'Cemfil fibers',  bucket: 18, test: (n) => /cemfil/i.test(n) }
];
function keyMaterialsHtml(rows, title) {
    const sums = KEY_MATERIALS.map(m => ({ ...m, total: 0, unit: '', parts: [] }));
    const otherSand = { total: 0, unit: '', parts: [] };
    for (const r of rows || []) {
        if (!r || !(r.total > 0)) continue;
        const name = String(r.name || '');
        const hit = sums.find(m => m.test(name));
        if (hit) { hit.total += Number(r.total) || 0; hit.unit = hit.unit || r.unit; if (!hit.parts.includes(name)) hit.parts.push(name); continue; }
        if (/^sand\b/i.test(name)) { otherSand.total += Number(r.total) || 0; otherSand.unit = otherSand.unit || r.unit; if (!otherSand.parts.includes(name)) otherSand.parts.push(name); }
    }
    const fmt = (n) => (Math.round(n * 100) / 100).toLocaleString('en-US');
    // buckets: whole buckets, always rounded up — a part bucket is still a bucket to stage
    const buckets = (m) => (m.bucket && m.total > 0) ? Math.ceil(m.total / m.bucket - 1e-9) : null;
    const line = (label, m, cls = '') => `<tr class="${cls}"><td>${escapeHtml(label)}${m.parts.length ? ` <span class="wb-parts">(${escapeHtml(m.parts.join(' + '))})</span>` : ''}</td><td class="pp-bt-totals-num wb-buckets">${buckets(m) != null ? buckets(m).toLocaleString('en-US') : '—'}</td><td class="wb-bucket-size">${m.bucket ? m.bucket + ' lb each' : ''}</td><td class="pp-bt-totals-num">${m.total > 0 ? fmt(m.total) : '—'}</td><td>${escapeHtml(m.unit || 'lbs')}</td></tr>`;
    let body = sums.map(m => line(m.label, m)).join('');
    if (otherSand.total > 0) body += line('Other sand (not Q-Rok)', otherSand, 'wb-key-other');
    return `<div class="pp-bt-totals-panel wb-key"><div class="pp-bt-totals-title">${escapeHtml(title)}</div>
        <table class="pp-bt-totals-table wb-key-table"><thead><tr><th>Material</th><th class="pp-bt-totals-num">Buckets</th><th>Bucket</th><th class="pp-bt-totals-num">Total Qty</th><th>Unit</th></tr></thead><tbody>${body}</tbody></table>
        <div class="wb-hint">Buckets are rounded up to whole buckets. Bucket weights: Q-Rok 50 lb, Cowbay 50 lb, Pozzotive 25 lb, Portland 45 lb, Cemfil 18 lb.</div></div>`;
}

function render(results) {
    const printable = results.filter(r => r.pages);
    $('wb-doc').innerHTML = coverHtml(results) + printable.map(r => r.pages).join('') + totalsHtml(results);
    const notFinal = printable.filter(r => r.onBoard && !r.ciFinal);
    const stale = printable.filter(r => r.stale?.verdict === 'changed');
    const missing = results.filter(r => !r.pages);
    $('wb-summary').innerHTML = `${printable.length} casting${printable.length === 1 ? '' : 's'} with tickets`
        + (printable.some(r => r.wbNeed) ? ` · <span class="wb-bad">${printable.filter(r => r.wbNeed).length} REPLACE the shop's tickets</span>` : '')
        + (stale.length ? (S.importTried ? ` · <span class="wb-bad">${stale.length} BATCHING OUT OF DATE</span>` : ` · <span class="wb-warn">${stale.length} brought up to date when you press Print</span>`) : '')
        + (missing.length ? ` · <span class="wb-warn">${missing.length} without tickets</span>` : '')
        + (notFinal.length ? ` · <span class="wb-warn">${notFinal.length} printed before the Casting Inventory is final (orange on the board)</span>` : '');
    $('wb-print').disabled = !printable.length;
}

// ---- print + stamps ----------------------------------------------------------------------------------------------
async function stampPrinted() {
    if (S.stamped) return;
    S.stamped = true;
    const now = new Date().toISOString();
    let n = 0;
    const stamped = new Set();
    // The board as it is NOW (an import a moment ago may have moved it).
    try { S.ms = await loadMilestonesForProjects([...new Set((S.results || []).map(r => r.projectNumber))]); } catch (_) { /* the rows read when the page was built */ }
    for (const r of (S.results || []).filter(r => r.pages && r.casting && r.onBoard)) {
        if (stamped.has(r.casting.id)) continue;      // a casting split over its cast days is on the list once per day
        stamped.add(r.casting.id);
        // A REPRINT from the weekly never touches the board (user 2026-12-10): Batching Sheets turns green only when
        // the portal prints the job folder's copy. The weekly stamps a FIRST print only: a cell with nothing on it
        // yet, or (casting printed day by day) the days the board says are not printed yet.
        const prevRow = S.ms?.byCasting.get(r.casting.id)?.get('Batching Sheets') || null;
        const prevNote = String(prevRow?.note || '').replace(/\s*\[inv:[^\]]+\]$/, '');
        const neverPrinted = !prevRow || prevRow.status === MS.RED;
        const dayByDay = !!(r.split && prevRow && prevRow.status === MS.ORANGE && isBatchDaysNote(prevNote));
        if (!neverPrinted && !dayByDay) continue;
        // Split over its cast days: green only when every day that casts pieces has been printed (here or before);
        // until then orange, and the note on the board says which day is printed and which is not.
        if (r.split) {
            let printed = (S.results || []).filter(x => x.pages && x.casting && x.casting.id === r.casting.id && x.split).map(x => x.split.n);
            if (dayByDay) {
                // only days the board has as NOT printed yet: a printed or a CHANGED day is a reprint, left to the portal
                printed = printed.filter(n => !batchDaysPrinted(prevNote).includes(n) && !batchDaysChanged(prevNote).includes(n));
                if (!printed.length) continue;
            }
            const needed = Array.from({ length: r.split.of }, (_, i) => i + 1).filter(n => inventoryRowsOfDay(r.invRows, r.split.cfg, r.split.of, n).length > 0);
            const tks = S.projects.get(r.projectNumber)?.tickets?.get(r.casting.id) || [];
            const unbatched = needed.filter(n => !tks.some(tk => (parseInt(tk.castDay, 10) > 1 ? parseInt(tk.castDay, 10) : 1) === n && parseFloat(tk.cuFt) > 0 && !leftOverTicket(tk, inventoryRowsOfDay(r.invRows, r.split.cfg, r.split.of, n))));
            const partial = batchDaysStamp(needed, printed, S.ms?.byCasting.get(r.casting.id)?.get('Batching Sheets') || null, unbatched);
            if (partial) {
                try { await saveMilestone({ projectNumber: r.projectNumber, castingId: r.casting.id, milestone: 'Batching Sheets', status: MS.ORANGE, locked: false, note: partial, stampedAt: now }); n++; }
                catch (err) { logger.error('[week-batch] stamp failed', r.projectNumber, r.castingNumber, err); }
                continue;
            }
        }
        try {
            await saveMilestone({
                projectNumber: r.projectNumber, castingId: r.casting.id, milestone: 'Batching Sheets',
                status: r.ciFinal ? MS.GREEN : MS.ORANGE, locked: false,
                note: r.ciFinal ? null : withInvMark(EARLY_PRINT_NOTE, invEarlyMarksRows(r.invRows, 'Batching Sheets')),
                stampedAt: now
            });
            n++;
            // Printed from a final inventory: these tickets are what the lock compares with from here on (2026-11-24;
            // the same as the portal's own print). Only written when the tickets were out of date before this print.
            const ci = r.ciFinal ? S.ms?.byCasting.get(r.casting.id)?.get('Casting Inventory') : null;
            const ciNote = ci ? printRebase(ci.note, r.invRows, 'Batching Sheets') : null;
            if (ciNote) await saveMilestone({ projectNumber: r.projectNumber, castingId: r.casting.id, milestone: 'Casting Inventory', status: ci.status, locked: !!ci.locked, note: ciNote, stampedAt: ci.stamped_at ?? null });
        } catch (err) { logger.error('[week-batch] stamp failed', r.projectNumber, r.castingNumber, err); }
    }
    S.boardStatus = n ? `Printed — "Batching Sheets" stamped on the board for ${n} casting${n === 1 ? '' : 's'}.` : 'Printed.';
    $('wb-status').textContent = S.boardStatus;
}

/**
 * The shop's side (2026-12-10): the print is taken as done (the browser cannot tell a print from a cancel; a print
 * that failed is printed again by whoever printed). Remember that the weekly printed these lines and take "NEEDS NEW
 * BATCH TICKETS" off them. Tickets that still printed OUT OF DATE keep the warning.
 */
async function recordForShop() {
    const lines = (S.results || []).filter(r => r.pages && r.casting);
    if (!lines.length) return;
    const keep = lines.filter(r => r.wbNeed && r.stale?.verdict === 'changed');
    const board = S.boardStatus || 'Printed.';
    try {
        const res = await recordWeekPrints(lines.map(r => ({ castingId: r.casting.id, day: r.split ? r.split.n : 1, of: r.split ? r.split.of : 1, split: !!r.split, clear: r.stale?.verdict !== 'changed' })));
        S.shopRecorded = true;
        try { localStorage.setItem('weekBatchPrinted', String(Date.now())); } catch (_) { /* the weekly picks it up on its next refresh */ }
        $('wb-status').textContent = board + ` Recorded for the shop: ${res.printed} casting${res.printed === 1 ? '' : 's'} printed from the weekly` + (res.cleared ? `, ${res.cleared} warning${res.cleared === 1 ? '' : 's'} taken off` : '') + (keep.length ? `, ${keep.length} still out of date` : '') + '.';
    } catch (err) {
        logger.error('[week-batch] shop record failed', err);
        $('wb-status').innerHTML = escapeHtml(board) + ' <span class="wb-bad">The print could NOT be recorded for the shop: the weekly still shows the warning. Refresh this page and print again.</span>';
    }
}

/**
 * Before printing: tickets that are OUT OF DATE against the Casting Inventory are brought up to date by themselves
 * (user 2026-12-10: the casting senior does not know what "Import" is). The same import as the portal's "Import from
 * Tracking" / the Jane page's "Import from Casting Inventory": Total Cu Ft and Face Sq Ft from the inventory rows of
 * that ticket (its cast day, its colour), saved to the ticket, so the portal and the shop have the same tickets.
 * The page is then built again from what was saved.
 */
async function bringUpToDate() {
    const stale = (S.results || []).filter(r => r.pages && r.casting && r.stale?.verdict === 'changed');
    S.importTried = true;
    if (!stale.length) return 0;
    $('wb-status').textContent = `Bringing ${stale.length} casting${stale.length === 1 ? '' : 's'} up to date with the Casting Inventory…`;
    let n = 0;
    const special = new Map();
    for (const r of stale) {
        const d = S.projects.get(r.projectNumber);
        if (d && d.special) { if (!special.has(r.projectNumber)) special.set(r.projectNumber, new Set()); special.get(r.projectNumber).add(r.casting.id); continue; }
        const tickets = r.liveTickets || [];
        for (const tk of tickets) {
            if (String(tk.cuFt ?? '').trim() === '') continue;
            const t = inventoryTotalsFor(r.dayInvRows || [], tk, tickets.length > 1);
            if (!t || (!t.cuFtComplete && !t.ffComplete)) continue;
            if (t.cuFtComplete) tk.cuFt = String(t.cuFt);
            if (t.ffComplete) tk.faceSqFt = String(t.ff);
            tk.batchAssignments = [{ meta: BT_IMPORT_META, importedAt: new Date().toISOString() }];      // as the portal's import: hand-picked batch types go back to automatic
            try { await saveBatchTicketForCasting(r.casting.id, tk); n++; }
            catch (err) { logger.error('[week-batch] import failed', r.projectNumber, r.castingNumber, err); }
        }
    }
    for (const [pn, ids] of special) {
        try {
            const w = await specialFrame(pn, S.projects.get(pn).special.href);
            if (typeof w.jsbWeekImport === 'function') n += (await w.jsbWeekImport([...ids])).length;
        } catch (err) { logger.error('[week-batch] special import failed', pn, err); }
    }
    S.projects = new Map();
    await build();
    return n;
}

function wire() {
    $('wb-print').addEventListener('click', async () => {
        $('wb-print').disabled = true;
        try { await bringUpToDate(); }
        catch (err) { logger.error('[week-batch] bring up to date failed', err); $('wb-status').textContent = 'Could not bring the tickets up to date: ' + (err?.message || err); }
        $('wb-print').disabled = !(S.results || []).some(r => r.pages);
        const stale = (S.results || []).filter(r => r.pages && r.stale?.verdict === 'changed');
        if (stale.length && !window.confirm(`BATCHING OUT OF DATE for: ${stale.map(r => r.projectNumber + ' cast ' + r.castingNumber).join(', ')}.\n\nThese tickets could not be brought up to date by themselves (usually a piece in the Casting Inventory has no Cu Ft or no FF Sq Ft yet). Tell the project manager.\n\nOK = print the OLD tickets anyway (the warning stays on the weekly).   Cancel = go back.`)) return;
        const notFinal = (S.results || []).filter(r => r.pages && r.onBoard && !r.ciFinal);
        if (notFinal.length && !window.confirm(`Casting Inventory is not final for: ${notFinal.map(r => r.projectNumber + ' cast ' + r.castingNumber).join(', ')}.\n\nThese tickets would be printed from an inventory engineering has not marked ready. They go ORANGE on the Releasability Board until it is.\n\nOK = print anyway.   Cancel = go back.`)) return;
        S.stamped = false;
        window.print();
    });
    window.addEventListener('afterprint', async () => {
        await stampPrinted();
        await recordForShop();
    });
}

(async function init() {
    document.title = `Batch tickets — week of ${WEEK || '?'}`;
    const style = document.createElement('style');
    style.textContent = BATCH_PRINT_CSS;
    document.head.appendChild(style);
    wire();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(WEEK)) { $('wb-status').textContent = 'No week given. Open this page from the weekly.'; return; }
    try { await build(); }
    catch (err) { logger.error('[week-batch] build failed', err); $('wb-status').textContent = 'Could not build the tickets: ' + (err?.message || err); }
})();
