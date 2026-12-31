/**
 * Week batch tickets: what the SHOP holds (user 2026-12-10).
 *
 * The casting department prints every batch ticket of the coming week from the weekly ("Batch tickets (week)"),
 * usually on the Friday before. When the batching changes after that, the Releasability Board's Batching Sheets cell
 * goes from green to orange, the PM prints the new tickets in the portal for the job folder and the board is green
 * again, but the shop still casts from Friday's paper. Two small records keep the shop's side:
 *
 *   week_batch_printed:<castingId> = { days: { "1": "<ISO time>", "2": ... } }
 *       when each cast day's tickets were last printed FROM THE WEEKLY (a casting that is not split is day 1).
 *   week_batch_need:<castingId>    = { at: "<ISO time>", days: null | [1, 2], note: "<the board's note>" }
 *       written the moment the board marks the tickets "printed, then changed" (milestones-service.saveMilestone),
 *       days = the cast days that changed, null = the whole casting. Only a print from the weekly removes it:
 *       a reprint in the portal changes the board, never this.
 *
 * A casting NEEDS NEW BATCH TICKETS on the weekly when it has a need record for that day AND the weekly printed that
 * day before (a casting the weekly never printed is simply "not printed yet").
 *
 * Rows live in plant_schedule_settings (no new table). Test copies set their own prefixes so nothing tried there
 * reaches a real casting.
 *
 * @module utils/week-batch-track
 */
import { loadSettingRows, setSettingRow } from '../services/schedule-service.js';
import { logger } from './logger.js';

const W = (typeof window !== 'undefined') ? window : {};
export const WB_PRINTED_PREFIX = W.__WEEK_BATCH_PRINTED_PREFIX || 'week_batch_printed:';
export const WB_NEED_PREFIX = W.__WEEK_BATCH_NEED_PREFIX || 'week_batch_need:';

/** The cast days a Batching Sheets cell says changed after printing: [] = none, null = the whole casting, [n, ...] = those days. */
export function changedDaysOfNote(status, note) {
    if (String(status || '') !== 'orange') return [];
    const text = String(note || '');
    // Only the NAME on the ticket changed (2026-12-23): the mix is the same, the shop needs no new tickets.
    if (/^(folder tab label text|phase name|project name) changed after this was printed/i.test(text)) return [];
    const days = [...text.matchAll(/Day (\d+) CHANGED/g)].map(m => parseInt(m[1], 10)).filter(n => n > 0);
    if (days.length) return [...new Set(days)].sort((a, b) => a - b);
    return /print it again/i.test(text) ? null : [];
}

const normPrinted = (v) => ({ days: (v && typeof v === 'object' && v.days && typeof v.days === 'object') ? { ...v.days } : {} });
const normNeed = (v) => (v && typeof v === 'object' && v.at) ? { at: String(v.at), days: Array.isArray(v.days) ? v.days.map(Number).filter(n => n > 0) : null, note: String(v.note || '') } : null;

/** Both records of the given castings: { printed: Map(id -> { days }), need: Map(id -> { at, days, note }) }. */
export async function loadWeekBatch(castingIds, opts = {}) {
    const ids = [...new Set((castingIds || []).filter(Boolean))];
    const out = { printed: new Map(), need: new Map() };
    if (!ids.length) return out;
    const rows = await loadSettingRows(ids.flatMap(id => [WB_PRINTED_PREFIX + id, WB_NEED_PREFIX + id]), opts);
    for (const [k, v] of rows) {
        if (k.startsWith(WB_PRINTED_PREFIX)) out.printed.set(k.slice(WB_PRINTED_PREFIX.length), normPrinted(v));
        else if (k.startsWith(WB_NEED_PREFIX)) { const n = normNeed(v); if (n) out.need.set(k.slice(WB_NEED_PREFIX.length), n); }
    }
    return out;
}

/** When the weekly last printed that cast day ('' = never). A casting that is not split is day 1. */
export function weekPrintedAt(printed, day = 1) { return (printed && printed.days && printed.days[String(day)]) || ''; }

/** True when that cast day needs new tickets in the shop: the batching changed after the weekly printed it. */
export function shopNeeds(need, printed, day = 1, split = false) {
    if (!need) return false;
    if (!weekPrintedAt(printed, split ? day : 1)) return false;
    return split ? (need.days === null || need.days.includes(day)) : true;
}

/**
 * Called for every Batching Sheets save on the board: when the cell says "printed, then changed", remember it for the
 * shop. Never throws (the board must not fail because of this); a record that already covers the change is left alone.
 */
export async function recordShopNeed(castingId, status, note) {
    const days = changedDaysOfNote(status, note);
    if (!castingId || (Array.isArray(days) && !days.length)) return false;
    try {
        const have = normNeed((await loadSettingRows([WB_NEED_PREFIX + castingId], { strict: true })).get(WB_NEED_PREFIX + castingId));
        if (have && have.days === null) return false;                                        // the whole casting is waiting already
        if (have && days && days.every(n => have.days.includes(n))) return false;            // nothing new
        const merged = (days === null) ? null : [...new Set([...(have ? have.days : []), ...days])].sort((a, b) => a - b);
        await setSettingRow(WB_NEED_PREFIX + castingId, { at: new Date().toISOString(), days: merged, note: String(note || '').replace(/\s*\[inv:[^\]]*\]\s*/g, ' ').trim().slice(0, 300) });
        return true;
    } catch (err) {
        logger.warn('[week-batch-track] could not record the shop need for', castingId, err);
        return false;
    }
}

/**
 * The weekly printed these lines: [{ castingId, day, of, split, clear }].
 *   day / of / split: the cast day of a casting split over its cast days (not split: day 1 of 1)
 *   clear: false keeps the "needs new tickets" record (the tickets printed were still out of date)
 * Every line updates "printed"; a line with clear !== false also takes its day off the need record.
 * @returns {Promise<{printed: number, cleared: number, kept: number}>}
 */
export async function recordWeekPrints(lines) {
    const by = new Map();
    for (const l of lines || []) { if (!l || !l.castingId) continue; if (!by.has(l.castingId)) by.set(l.castingId, []); by.get(l.castingId).push(l); }
    const res = { printed: 0, cleared: 0, kept: 0 };
    if (!by.size) return res;
    const cur = await loadWeekBatch([...by.keys()], { strict: true });
    const now = new Date().toISOString();
    for (const [id, list] of by) {
        const printed = cur.printed.get(id) || { days: {} };
        for (const l of list) printed.days[String(l.split ? l.day : 1)] = now;
        await setSettingRow(WB_PRINTED_PREFIX + id, printed);
        res.printed++;
        const need = cur.need.get(id);
        if (!need) continue;
        const clearing = list.filter(l => l.clear !== false);
        if (!clearing.length) { res.kept++; continue; }
        const split = list.some(l => l.split);
        let left = [];
        if (split) {
            const of = Math.max(...list.map(l => Number(l.of) || 1));
            const waiting = need.days === null ? Array.from({ length: of }, (_, i) => i + 1) : need.days;
            left = waiting.filter(n => !clearing.some(l => l.day === n));
        }
        if (left.length) { await setSettingRow(WB_NEED_PREFIX + id, { ...need, days: left }); res.kept++; }
        else { await setSettingRow(WB_NEED_PREFIX + id, null); res.cleared++; }
    }
    return res;
}

/** "Fri 12/4" from an ISO time ('' when there is none). */
export function shortStamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' });
}
