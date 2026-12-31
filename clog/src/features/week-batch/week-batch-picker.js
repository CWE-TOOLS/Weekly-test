/**
 * Week batch tickets pop-up on the weekly (user 2026-12-10).
 *
 * "Batch tickets (week)" no longer prints the whole week blindly: it opens a list of the castings that cast in the
 * week on screen, with a tick box each. What is ticked when it opens:
 *   - castings that NEED NEW BATCH TICKETS: the batching changed after the weekly printed their tickets (red notice)
 *   - castings the weekly has not printed yet (a first print on Friday ticks everything)
 * Castings whose tickets are printed and still right are listed unticked.
 *
 * The same pop-up opens from the orange layer on a Cast card ("NEEDS NEW BATCH TICKETS") and from the red count
 * beside the button. Printing goes through week-batch-print.html as before; only a print made there takes the
 * warning off (utils/week-batch-track.js keeps the records).
 *
 * @module features/week-batch/week-batch-picker
 */
import * as state from '../../core/state.js';
import { on, EVENTS } from '../../core/event-bus.js';
import { castDayDates } from '../../utils/layout-days.js';
import { WB_PRINTED_PREFIX, WB_NEED_PREFIX, shortStamp } from '../../utils/week-batch-track.js?v=20261210-1';
import { setSettingRow } from '../../services/schedule-service.js';
import { logger } from '../../utils/logger.js';

const SIM = (typeof window !== 'undefined') && !!window.__WEEK_BATCH_SIM;      // test copies only: pretend buttons
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mdy = (t) => /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(t.date || '').trim());
const isoOfM = (m) => `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
const isoOfDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayLabel = (iso) => new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' });

let open = null;        // { el, manual: Map(line key -> ticked by hand), focus }

function weekRange() {
    const monday = state.getCurrentWeekDate();
    if (!monday) return null;
    const start = new Date(monday); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 6); end.setHours(23, 59, 59, 999);
    return { start, end, mondayIso: isoOfDate(start), startIso: isoOfDate(start), endIso: isoOfDate(end) };
}

/** The Cast cards of real castings (job + cast number, a date), any week. */
function castCards() {
    const out = [];
    for (const t of state.getAllTasks() || []) {
        if (t.isManual || t.isSynthetic || String(t.department || '') !== 'Cast') continue;
        const m = mdy(t);
        const pn = String(t.projectNumber || '').trim(), cn = String(t.castingNumber || '').trim();
        if (!m || !pn || !cn) continue;
        out.push({ t, pn, cn, iso: isoOfM(m) });
    }
    return out;
}

/**
 * One line per casting that casts in the week on screen; a casting split over its cast days gets one line per day.
 * @returns {Array<{key, pn, cn, name, date, iso, split, day, of, printedAt, need, needAt, past}>}
 */
export function weekLines() {
    const range = weekRange();
    if (!range) return [];
    const today = isoOfDate(new Date());
    const cards = castCards();
    const inWeek = cards.filter(c => c.iso >= range.startIso && c.iso <= range.endIso);
    const byCasting = new Map();
    for (const c of inWeek) { const k = c.pn + '|' + c.cn; if (!byCasting.has(k)) byCasting.set(k, []); byCasting.get(k).push(c); }
    const lines = [];
    for (const [k, list] of byCasting) {
        list.sort((a, b) => a.iso.localeCompare(b.iso));
        const name = list[0].t.labelName || list[0].t.resolvedProjectName || list[0].t.project || '';   // 2026-12-23: like the card
        const split = list.some(c => c.t.castSplitDay > 0);
        if (split) {
            for (const c of list) {
                lines.push({ key: `${k}|${c.t.castSplitDay}`, pn: c.pn, cn: c.cn, name, date: c.t.date, iso: c.iso, split: true, day: c.t.castSplitDay, of: c.t.castSplitOf || 0,
                    printedAt: c.t.weekBatchPrintedAt || '', need: !!c.t.batchShopNeed, needAt: c.t.batchShopNeedAt || '', past: c.iso < today, unprinted: !!c.t.batchShopUnprinted });
            }
        } else {
            const needCard = list.find(c => c.t.batchShopNeed);
            lines.push({ key: `${k}|0`, pn: list[0].pn, cn: list[0].cn, name, date: list[0].t.date, iso: list[0].iso, split: false, day: 0, of: 0,
                printedAt: (list.find(c => c.t.weekBatchPrintedAt) || list[0]).t.weekBatchPrintedAt || '', need: !!needCard, needAt: needCard ? (needCard.t.batchShopNeedAt || '') : '',
                past: list[list.length - 1].iso < today, unprinted: list.some(c => c.t.batchShopUnprinted) });
        }
    }
    lines.sort((a, b) => a.iso.localeCompare(b.iso) || a.pn.localeCompare(b.pn) || String(a.cn).localeCompare(String(b.cn), undefined, { numeric: true }) || a.day - b.day);
    return lines;
}

/** What opens ticked: what needs new tickets, and what the weekly has not printed yet (never a day already cast). */
const tickedByDefault = (l) => l.need || (!l.printedAt && !l.past);
/** A line is ticked as the rule says until somebody ticks or unticks it by hand: fresh data (a change that arrives
 *  while the pop-up is open) re-ticks what now needs printing. */
const isTicked = (l) => (open && open.manual.has(l.key)) ? open.manual.get(l.key) : tickedByDefault(l);

/** The red count beside the button: castings (cards) of the week on screen that need new tickets. */
export function updateNeedBadge() {
    const badge = document.getElementById('week-batch-need');
    if (!badge) return;
    const n = weekLines().filter(l => l.need).length;
    badge.hidden = !n;
    badge.textContent = n ? `${n} ${n === 1 ? 'JOB NEEDS' : 'JOBS NEED'} NEW BATCH TICKETS` : '';
    const btn = document.getElementById('week-batch-btn');
    if (btn) btn.classList.toggle('week-batch-btn-need', !!n);
    // the second count: castings of this week / next week that are not printed for the shop yet (made here, so a
    // page that still holds an older index.html shows it too)
    let un = document.getElementById('week-batch-unprinted');
    if (!un) {
        un = document.createElement('button');
        un.type = 'button'; un.id = 'week-batch-unprinted'; un.hidden = true;
        un.title = 'Castings of this week whose batch tickets have not been printed for the shop yet. Click to print.';
        un.addEventListener('click', () => openWeekBatchPicker());
        badge.insertAdjacentElement('afterend', un);
    }
    const u = weekLines().filter(l => l.unprinted && !l.need).length;
    un.hidden = !u;
    un.textContent = u ? `${u} NOT PRINTED FOR THE SHOP YET` : '';
}

/** Hand the ticked lines to week-batch-print.html (same hand-off as before: one item per casting, split castings carry their days). */
function printLines(lines) {
    const range = weekRange();
    if (!range || !lines.length) return;
    const allCards = castCards();
    const items = [];
    const seen = new Set();
    for (const l of lines) {
        const k = l.pn + '|' + l.cn;
        if (seen.has(k)) continue;
        seen.add(k);
        const mine = lines.filter(x => x.pn === l.pn && x.cn === l.cn);
        const item = { projectNumber: l.pn, castingNumber: l.cn, date: mine[0].date, projectName: l.name };
        const all = castDayDates(allCards.filter(c => c.pn === l.pn && c.cn === l.cn).map(c => ({ iso: c.iso, day: c.t.castingDayNumber })));
        if (all.length > 1) {
            let days = all.map((isoDay, i) => ({ n: i + 1, of: all.length, isoDay })).filter(x => x.isoDay >= range.startIso && x.isoDay <= range.endIso);
            if (l.split) days = days.filter(x => mine.some(m => m.day === x.n));       // only the ticked cast days
            days = days.map(x => { const [y, mo, da] = x.isoDay.split('-').map(Number); return { n: x.n, of: x.of, date: `${mo}/${da}/${y}` }; });
            if (days.length) item.days = days;
        }
        items.push(item);
    }
    try { sessionStorage.setItem('weekBatchPrint:' + range.mondayIso, JSON.stringify(items)); } catch (_) { /* the page falls back to the scheduler's rows */ }
    window.open('week-batch-print.html?week=' + range.mondayIso, '_blank');
}

function statusHtml(l) {
    const dayOf = l.split ? ` <span class="wbp-day">Day ${l.day} of ${l.of}</span>` : '';
    if (l.need) return `<span class="wbp-need">NEEDS NEW BATCH TICKETS</span>${dayOf}<span class="wbp-why">The batching changed${l.needAt ? ' ' + esc(shortStamp(l.needAt)) : ''}. The shop still has the tickets printed ${esc(shortStamp(l.printedAt))}: print these again and replace them.</span>`;
    if (l.printedAt) return `<span class="wbp-ok">printed ${esc(shortStamp(l.printedAt))} · still right</span>${dayOf}`;
    return `<span class="wbp-new">not printed from the weekly yet${l.past ? ' · already cast' : ''}</span>${dayOf}`;
}

function render() {
    if (!open) return;
    const lines = weekLines();
    const range = weekRange();
    const needs = lines.filter(l => l.need);
    const fresh = lines.filter(l => !l.need && !l.printedAt && !l.past);
    let notice;
    if (needs.length) {
        notice = `<div class="wbp-notice wbp-notice-need"><div class="wbp-notice-big">${needs.length} ${needs.length === 1 ? 'JOB NEEDS' : 'JOBS NEED'} NEW BATCH TICKETS</div>
            The batching changed after these tickets were printed for the shop. They are ticked below. Print them again and replace the old tickets on the floor.</div>`;
    } else if (fresh.length) {
        notice = `<div class="wbp-notice wbp-notice-new">${fresh.length === lines.length ? 'Nothing is printed for this week yet: every casting is ticked.' : `${fresh.length} casting${fresh.length === 1 ? ' is' : 's are'} not printed from the weekly yet and ${fresh.length === 1 ? 'is' : 'are'} ticked below.`}</div>`;
    } else {
        notice = `<div class="wbp-notice wbp-notice-ok">Every casting of this week has its tickets, and nothing changed since they were printed. Tick a casting to print it again.</div>`;
    }
    const rows = lines.map(l => `<label class="wbp-row${l.need ? ' wbp-row-need' : ''}${open.focus && (l.pn + '|' + l.cn) === open.focus ? ' wbp-row-focus' : ''}" data-line="${esc(l.key)}">
            <input type="checkbox" data-tick="${esc(l.key)}"${isTicked(l) ? ' checked' : ''}>
            <span class="wbp-date">${esc(dayLabel(l.iso))}</span>
            <span class="wbp-job"><b>${esc(l.pn)}</b> ${esc(l.name)}<span class="wbp-cast">Cast ${esc(l.cn)}</span></span>
            <span class="wbp-status">${statusHtml(l)}</span>
            ${SIM ? `<span class="wbp-sim-row"><button type="button" data-sim="printed" data-key="${esc(l.key)}">pretend printed</button><button type="button" data-sim="changed" data-key="${esc(l.key)}">pretend batching changed</button></span>` : ''}
        </label>`).join('');
    const n = lines.filter(isTicked).length;
    const weekText = range ? `${dayLabel(range.startIso)} – ${dayLabel(isoOfDate(new Date(range.start.getFullYear(), range.start.getMonth(), range.start.getDate() + 5)))}` : '';
    open.el.querySelector('.wbp-body').innerHTML = `
        <div class="wbp-head"><h2>Batch tickets — week of ${esc(weekText)}</h2><button type="button" class="wbp-x" data-act="close" aria-label="Close">×</button></div>
        ${notice}
        <div class="wbp-tools"><button type="button" data-act="needed">Only what needs printing</button><button type="button" data-act="all">Tick all</button><button type="button" data-act="none">Untick all</button></div>
        <div class="wbp-list">${rows || '<div class="wbp-empty">No castings with a job and cast number are scheduled to cast in this week.</div>'}</div>
        ${SIM ? `<div class="wbp-sim"><b>TEST PAGE ONLY</b> — pretend buttons, nothing here touches a real casting.
            <button type="button" data-sim="printed-all">Pretend the whole week was printed last Friday</button>
            <button type="button" data-sim="clear">Clear every pretend record of this week</button></div>` : ''}
        <div class="wbp-foot"><span class="wbp-count">${n} of ${lines.length} ticked</span>
            <button type="button" class="wbp-cancel" data-act="close">Close</button>
            <button type="button" class="wbp-print" data-act="print"${n ? '' : ' disabled'}>Print the ticked tickets (${n})</button></div>`;
    const focusRow = open.focus ? open.el.querySelector('.wbp-row-focus') : null;
    if (focusRow && !open.scrolled) { open.scrolled = true; try { focusRow.scrollIntoView({ block: 'center' }); } catch (_) { /* older browsers */ } }
}

/** Open the pop-up; focus = "job|cast" of the card that was clicked (highlighted, scrolled to). */
export function openWeekBatchPicker(focus = null) {
    const lines = weekLines();
    if (!lines.length) { alert('No castings with a job and cast number are scheduled to cast in this week.'); return; }
    closePicker();
    const el = document.createElement('div');
    el.className = 'wbp-overlay';
    el.innerHTML = '<div class="wbp-modal" role="dialog" aria-modal="true" aria-label="Batch tickets for the week"><div class="wbp-body"></div></div>';
    document.body.appendChild(el);
    open = { el, manual: new Map(), focus, scrolled: false };
    el.addEventListener('click', onPickerClick);
    el.addEventListener('change', (e) => {
        const k = e.target && e.target.dataset ? e.target.dataset.tick : null;
        if (!k) return;
        open.manual.set(k, !!e.target.checked);
        render();
    });
    document.addEventListener('keydown', onKey);
    render();
}

function closePicker() {
    if (!open) return;
    document.removeEventListener('keydown', onKey);
    open.el.remove();
    open = null;
}
function onKey(e) { if (e.key === 'Escape') closePicker(); }

async function onPickerClick(e) {
    if (e.target === open.el) { closePicker(); return; }
    const sim = e.target.closest('[data-sim]');
    if (sim) { e.preventDefault(); await simulate(sim.dataset.sim, sim.dataset.key || ''); return; }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const lines = weekLines();
    if (act.dataset.act === 'close') closePicker();
    else if (act.dataset.act === 'all') { open.manual = new Map(lines.map(l => [l.key, true])); render(); }
    else if (act.dataset.act === 'none') { open.manual = new Map(lines.map(l => [l.key, false])); render(); }
    else if (act.dataset.act === 'needed') { open.manual = new Map(); render(); }
    else if (act.dataset.act === 'print') {
        const picked = lines.filter(isTicked);
        if (!picked.length) return;
        printLines(picked);
        closePicker();
    }
}

// ---- test copies only: pretend a Friday print / a change, on test-only records -----------------------------------
function castingIdOf(pn, cn) {
    const t = (state.getAllTasks() || []).find(x => String(x.projectNumber || '').trim() === pn && String(x.castingNumber || '').trim() === cn && x.castingId);
    return t ? t.castingId : null;
}
async function simulate(kind, key) {
    if (!SIM) return;
    const lines = weekLines();
    const lastFriday = (() => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 2) % 7 || 7)); d.setHours(15, 30, 0, 0); return d.toISOString(); })();
    const targets = key ? lines.filter(l => l.key === key) : lines;
    try {
        const ids = new Map();
        for (const l of targets) { const id = castingIdOf(l.pn, l.cn); if (id) { if (!ids.has(id)) ids.set(id, []); ids.get(id).push(l); } }
        if (!ids.size) { alert('These castings are not linked to the portal, so there is nothing to pretend on.'); return; }
        for (const [id, list] of ids) {
            if (kind === 'clear') { await setSettingRow(WB_PRINTED_PREFIX + id, null); await setSettingRow(WB_NEED_PREFIX + id, null); continue; }
            if (kind === 'printed' || kind === 'printed-all') {
                const days = {};
                for (const l of lines.filter(x => x.pn === list[0].pn && x.cn === list[0].cn)) days[String(l.split ? l.day : 1)] = lastFriday;
                await setSettingRow(WB_PRINTED_PREFIX + id, { days });
            } else if (kind === 'changed') {
                const l = list[0];
                if (!l.printedAt) { const days = {}; days[String(l.split ? l.day : 1)] = lastFriday; await setSettingRow(WB_PRINTED_PREFIX + id, { days }); }
                await setSettingRow(WB_NEED_PREFIX + id, { at: new Date().toISOString(), days: l.split ? list.map(x => x.day) : null, note: 'Casting Inventory changed after this was printed — print it again (pretend, test page)' });
            }
        }
        if (window.dataService && window.dataService.fetchAllTasks) await window.dataService.fetchAllTasks(false);
        if (open) { open.manual = new Map(); render(); }
        updateNeedBadge();
    } catch (err) {
        logger.error('[week-batch-picker] pretend step failed', err);
        alert('The pretend step could not be saved: ' + (err && err.message ? err.message : err));
    }
}

/** Wire the button, the red count and the orange card layers. Called once from button-handlers. */
export function initWeekBatchPicker() {
    const btn = document.getElementById('week-batch-btn');
    if (btn) btn.addEventListener('click', () => openWeekBatchPicker());
    const badge = document.getElementById('week-batch-need');
    if (badge) badge.addEventListener('click', () => openWeekBatchPicker());
    // the orange layer covers the whole card: its click never reaches the card underneath
    document.addEventListener('click', (e) => {
        const layer = e.target && e.target.closest ? e.target.closest('.task-shop-need-layer, .task-shop-unprinted') : null;
        if (!layer) return;
        e.preventDefault();
        e.stopPropagation();
        openWeekBatchPicker(layer.dataset.shopNeed || null);
    }, true);
    const refresh = () => setTimeout(() => { updateNeedBadge(); if (open) render(); }, 0);
    // the print page (another tab) recorded a print: read the records again, so the layer and the count go away here
    window.addEventListener('storage', (e) => {
        if (e.key !== 'weekBatchPrinted' || !e.newValue) return;
        if (window.dataService && window.dataService.fetchAllTasks) window.dataService.fetchAllTasks(false).catch(() => { /* the next refresh picks it up */ });
    });
    on(EVENTS.TASKS_LOADED, refresh);
    on(EVENTS.WEEK_CHANGED, refresh);
    refresh();
}
