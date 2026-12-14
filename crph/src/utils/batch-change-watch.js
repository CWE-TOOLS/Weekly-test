/**
 * Batch tickets that change AFTER they were printed (user 2026-12-10): "any change that changes the batch turns the
 * Releasability Board orange, and the weekly warns".
 *
 * Until now only a Casting Inventory change did that (the verdict at "Casting Inventory ready"). This module covers
 * the other ways a printed ticket can change:
 *   - the ticket itself is edited by hand (cu ft, face sq ft, pigment reduction, the tick boxes, the colour, a batch
 *     type picked by hand, a ticket added or removed) or imported again with a different result
 *   - the colour log's RECIPE is edited (cement, cast method, base ingredients, additives, aggregates, pigments)
 *   - the job's batching rules are edited (batch sizes, face thickness, back-up layers ...)
 *
 * It is called from the three save functions (batch-ticket-service, color-log-service, batch-rules), so the portal's
 * Batch Tickets tab, the Jane Street page and anything else that saves through them is covered. It never throws:
 * a save must not fail because of this.
 *
 * What it writes: the casting's "Batching Sheets" cell goes ORANGE with BATCH_CHANGED_NOTE (or, on a casting printed
 * day by day, the day goes from "printed" to "CHANGED, print again"). Only a print in the portal turns it green
 * again. milestones-service.saveMilestone passes every such save on to the weekly (utils/week-batch-track.js).
 *
 * What it never touches on the BOARD: a casting that was never printed, and a cell that already says "print it again".
 * A recipe / rules change leaves castings that were already cast alone (their tickets are history).
 *
 * The WEEKLY is told in every one of those cases (2026-12-14, user: "the weekly should get the warning too"): the
 * shop's tickets are printed from the weekly and never touch the board, so the board cell can be orange already (or
 * never printed) while the shop holds tickets that just went out of date. Big Pond MU2: the cell was orange since
 * Friday, the weekly printed on Saturday, the recipe changed on Monday and nothing reached the weekly. The weekly
 * shows the warning only where it printed that day before (utils/week-batch-track.js).
 *
 * @module utils/batch-change-watch
 */
import { initializeSupabase, getSupabaseClient } from '../services/supabase-service.js';
import { saveMilestone } from '../services/milestones-service.js';
import { planSignatureFor } from '../services/batch-ticket-render.js?v=20261125-1';
import { rowToForm as ticketForm } from '../services/batch-ticket-service.js';
import { rowToForm as logForm } from '../services/color-log-service.js';
import { loadBatchRules, rulesSizing } from '../services/batch-rules.js?v=20261125-1';
import { getSpecialBatching } from '../config/special-batching.js';
import { isBatchDaysNote, batchDaysPrinted, batchDaysChanged, batchDaysNote } from './layout-days.js?v=20261203-1';
import { recordShopNeed } from './week-batch-track.js?v=20261210-1';
import { logger } from './logger.js';

export const BATCH_CHANGED_NOTE = 'Batch tickets changed after this was printed — print it again';
const INV_CHANGED_NOTE = 'Casting Inventory changed after this was printed — print it again';
const EARLY_PRINT_NOTE = 'Printed before Casting Inventory was final';
const CELL = 'Batching Sheets';

/** Test copies never flag a real casting (their edits are not real), unless the copy says its guard makes it safe. */
function off() {
    if (typeof window === 'undefined') return true;
    try {
        if (window.__BATCH_WATCH_ON_TEST) return false;
        if (window.__BATCH_RULES_TEST || window.__TYPE_MASTER_PREFIX) return true;
        return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname) || /\/Weekly-test\//i.test(location.pathname);
    } catch { return true; }
}
async function db() { return getSupabaseClient() || await initializeSupabase(); }
const dayOf = (row) => (parseInt(row && row.cast_day, 10) > 1 ? parseInt(row.cast_day, 10) : 1);
const batched = (row) => !!row && row.cu_ft !== null && row.cu_ft !== undefined && String(row.cu_ft).trim() !== '' && Number(row.cu_ft) > 0;
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

// ---- what of a ticket decides its batches --------------------------------------------------------------------------
/** Everything but the two volumes: a difference here always changes the printed ticket. Read through the form
 *  shape, so a blank that means the default (4.28 cu ft per 250, 50 % pigment) equals the default typed out. */
function settingsSig(row) {
    const f = ticketForm(row);
    const list = Array.isArray(row.batch_assignments) ? row.batch_assignments : [];
    const types = list.filter(a => a && a.type).map(a => [a.batchLbs ?? null, a.type]);        // batch types picked by hand
    const extraFace = list.some(a => a && a.meta && a.extraFace);                             // Jane page: extra Face Mix batch
    return JSON.stringify([f.castDay, parseFloat(f.cuFtPer250) || 0, parseFloat(f.pigReduction) || 0, f.pigReduceFirstBackup, f.omitAggFinalBackup,
        f.omitFibersFace, f.cowbayFinalBackup, f.colorLogId || null, types, extraFace]);
}
const importStamp = (row) => ((Array.isArray(row && row.batch_assignments) ? row.batch_assignments : []).find(a => a && a.meta) || {}).importedAt || null;

/** 'none' | 'volume' (only Total Cu Ft / Face Sq Ft moved) | 'other' */
function ticketDelta(before, after) {
    const b = batched(before), a = batched(after);
    if (!b && !a) return 'none';
    if (b !== a) return 'other';
    if (settingsSig(before) !== settingsSig(after)) return 'other';
    return (num(before.cu_ft) !== num(after.cu_ft) || num(before.face_sq_ft) !== num(after.face_sq_ft)) ? 'volume' : 'none';
}

/** Only the volumes moved: do the batches come out the same? (the same test the inventory verdict uses) */
async function sameBatches(before, after, projectNumber) {
    try {
        const client = await db();
        let log = null;
        if (after.color_log_id) log = (await client.from('color_logs').select('*').eq('id', after.color_log_id).maybeSingle()).data;
        else log = ((await client.from('color_logs').select('*').eq('project_number', String(projectNumber)).eq('is_preset', false).order('sort_order').limit(1)).data || [])[0];
        if (!log) return false;
        const pn = String(projectNumber || '').trim();
        const sizing = getSpecialBatching(pn)?.sizing || rulesSizing(await loadBatchRules(pn, { strict: true }));
        const sig = (row) => planSignatureFor({ ticket: ticketForm(row), log: logForm(log), cuFt: row.cu_ft, faceSqFt: row.face_sq_ft, sizing });
        const was = sig(before);
        return was !== 'none' && was === sig(after);
    } catch (err) {
        logger.warn('[batch-change-watch] batches could not be compared, treated as changed', err);
        return false;
    }
}

// ---- the shop's side ---------------------------------------------------------------------------------------------------
/** Remember for the weekly that this casting's (or this cast day's) tickets changed. A record that already covers it
 *  is left alone; never throws. */
async function tellShop(castingId, day) {
    try { return await recordShopNeed(castingId, 'orange', day ? `Day ${day} CHANGED, print again` : BATCH_CHANGED_NOTE); }
    catch (err) { logger.warn('[batch-change-watch] the weekly could not be told about', castingId, err); return false; }
}
async function projectOf(castingId) {
    try { return ((await (await db()).from('project_castings').select('project_number').eq('id', castingId).maybeSingle()).data || {}).project_number || ''; }
    catch { return ''; }
}

// ---- the board cell --------------------------------------------------------------------------------------------------
/**
 * Turn one casting's Batching Sheets cell to "changed, print again" when it stands as printed.
 * @param {Object} row     the casting_milestones row (null = never printed: nothing to do)
 * @param {number|null} day  the cast day that changed (null = every day)
 * @param {boolean} isImport the change is an import from the Casting Inventory: an inventory verdict that is already
 *                           waiting keeps its own note (and its day-by-day answer)
 */
async function flagRow(row, day, isImport) {
    if (!row || (row.status !== 'green' && row.status !== 'orange')) return false;
    const note = String(row.note || '').replace(/\s*\[inv:[^\]]*\]\s*$/, '');
    let next = null;
    if (row.status === 'green') next = BATCH_CHANGED_NOTE;
    else if (note === BATCH_CHANGED_NOTE) return false;
    else if (note === EARLY_PRINT_NOTE) next = BATCH_CHANGED_NOTE;
    else if (note === INV_CHANGED_NOTE) { if (isImport) return false; next = BATCH_CHANGED_NOTE; }
    else if (isBatchDaysNote(note)) {
        const printed = batchDaysPrinted(note);
        const hit = day ? printed.filter(n => n === day) : printed;
        if (!hit.length) return false;                                   // that day is waiting for its print already
        const needed = [...note.matchAll(/Day (\d+) /g)].map(m => parseInt(m[1], 10));
        next = batchDaysNote(printed.filter(n => !hit.includes(n)), needed, [...batchDaysChanged(note), ...hit]);
    } else return false;                                                  // any other orange already asks for a print
    await saveMilestone({ projectNumber: row.project_number, castingId: row.casting_id, milestone: CELL, status: 'orange', locked: !!row.locked, note: next, stampedAt: row.stamped_at ?? null });
    logger.info('[batch-change-watch] Batching Sheets -> print again', row.project_number, row.casting_id, next);
    return true;
}
async function cellOf(castingId) {
    const client = await db();
    const { data, error } = await client.from('casting_milestones').select('*').eq('casting_id', castingId).eq('milestone', CELL).maybeSingle();
    if (error) throw error;
    return data || null;
}

// ---- 1. a ticket was saved or deleted --------------------------------------------------------------------------------
/** before / after: the batch_tickets rows (null = did not exist / was deleted). */
export async function ticketChanged(before, after) {
    try {
        if (off()) return false;
        const delta = ticketDelta(before, after);
        if (delta === 'none') return false;
        const castingId = (after || before).casting_id;
        const row = await cellOf(castingId);
        if (delta === 'volume' && await sameBatches(before, after, (row && row.project_number) || await projectOf(castingId))) return false;
        const isImport = !!after && importStamp(after) !== importStamp(before);
        const days = [...new Set([before, after].filter(batched).map(dayOf))];
        // the weekly first, whatever the board cell says (2026-12-14): the cast day of the ticket that changed
        // (a casting that is not split is day 1), so the other days of a split casting are not warned about
        for (const d of days) await tellShop(castingId, d);
        if (!row || (row.status !== 'green' && row.status !== 'orange')) return false;        // never printed in the portal
        // printed day by day: only the ticket's own day goes to "CHANGED"; otherwise the whole casting
        if (!isBatchDaysNote(String(row.note || ''))) return await flagRow(row, null, isImport);
        let done = false, cur = row;
        for (const d of days) { if (await flagRow(cur, d, isImport)) { done = true; cur = await cellOf(castingId); } }
        return done;
    } catch (err) {
        logger.warn('[batch-change-watch] ticket check failed (the save itself went through)', err);
        return false;
    }
}

// ---- 2. / 3. a recipe or the job's rules changed: every printed casting that is still to be cast ------------------
async function flagProject(projectNumber, usesTicket) {
    const pn = String(projectNumber || '').trim();
    if (!pn) return 0;
    const client = await db();
    const { data: castings, error } = await client.from('project_castings').select('id, casting_date').eq('project_number', pn);
    if (error) throw error;
    const ids = (castings || []).map(c => c.id);
    if (!ids.length) return 0;
    const [{ data: tickets, error: e1 }, { data: cells, error: e2 }] = await Promise.all([
        client.from('batch_tickets').select('casting_id, color_log_id, cu_ft, cast_day').in('casting_id', ids),
        client.from('casting_milestones').select('*').in('casting_id', ids).eq('milestone', CELL)
    ]);
    if (e1) throw e1;
    if (e2) throw e2;
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const today = new Date(), weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
    let n = 0;
    for (const c of castings || []) {
        const mine = (tickets || []).filter(t => t.casting_id === c.id && batched(t));
        if (!mine.some(usesTicket)) continue;
        // already cast: the tickets were used as printed. A casting poured over several days counts as cast a week on.
        const date = String(c.casting_date || '').slice(0, 10);
        if (date && date < iso(mine.some(t => dayOf(t) > 1) ? weekAgo : today)) continue;
        const cell = (cells || []).find(r => r.casting_id === c.id);
        await tellShop(c.id, null);                                       // the weekly, whatever the board cell says (2026-12-14)
        try { if (await flagRow(cell, null, false)) n++; } catch (err) { logger.warn('[batch-change-watch] could not flag', c.id, err); }
    }
    return n;
}

/** What of a colour log is the recipe the tickets batch from (names, dates, notes, grout and fill coat are not). */
function recipeSig(row) {
    if (!row) return '';
    const list = (v) => JSON.stringify(Array.isArray(v) ? v : []);
    return [row.cement_type || 'white', row.cast_method || 'sprayUp', row.is_standard !== false, list(row.base_ingredients), list(row.additives), list(row.aggregates), list(row.pigments)].join('|');
}
/** before / after: the project_color_logs rows of one saved colour log. @returns {Promise<number>} castings flagged */
export async function colorLogChanged(before, after) {
    try {
        if (off() || !before || !after || after.is_preset || !after.project_number) return 0;
        if (recipeSig(before) === recipeSig(after)) return 0;
        const id = after.id;
        return await flagProject(after.project_number, (t) => t.color_log_id === id || !t.color_log_id);
    } catch (err) {
        logger.warn('[batch-change-watch] colour log check failed (the save itself went through)', err);
        return 0;
    }
}
/** The job's batching rules were saved with a different content. @returns {Promise<number>} castings flagged */
export async function batchRulesChanged(projectNumber) {
    try {
        if (off()) return 0;
        return await flagProject(projectNumber, () => true);
    } catch (err) {
        logger.warn('[batch-change-watch] job rules check failed (the save itself went through)', err);
        return 0;
    }
}
