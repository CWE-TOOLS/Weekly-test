/**
 * Read memo for the weekly (2026-12-21) — keeps the database quiet.
 *
 * WHY: every open weekly re-read nearly the whole portal database on each 5-minute tick (about 6 MB: all
 * staging notes, all Casting Inventory rows, all board lights, batch tickets, colour logs ...), changed or not,
 * around the clock. Supabase warned that the project was eating its Disk IO budget.
 *
 * WHAT: a page that switched the memo on keeps the answer of each big read and hands out a copy of it until
 *   - a save to one of that read's tables is announced (every save made through the shared client broadcasts
 *     portal_changed:<table>, see supabase-service.js; this page's own saves count too), or
 *   - the answer is 30 minutes old (safety net for a save nobody announced), or
 *   - the page could not hear announcements for a while (the refresh channel dropped, the computer slept,
 *     the network went away): everything is forgotten, or
 *   - somebody pressed Refresh Data (the caller forgets everything).
 * A page that never calls enableReadMemo() (the portal, the board, the print pages) reads exactly as before.
 *
 * SAFE BY SHAPE: callers get a structuredClone, never the kept object, so nothing a caller adds to a row leaks
 * into the next load. An empty answer is never kept (a read that failed quietly must be tried again on the
 * next tick). No structuredClone in the browser = the memo stays off.
 */

const MAX_AGE_MS = 30 * 60 * 1000;   // safety net: a kept answer is never older than this
const TICK_MS = 30 * 1000;           // heartbeat that notices a sleep / frozen tab
const GAP_MS = 150 * 1000;           // a heartbeat gap longer than this = the page was not listening

// A signal table that is not a real table, or that means more than itself.
// type_master: the Fusion Cubic Calculator writes the master list AND Casting Inventory rows, and announces only this.
const TABLE_ALIASES = { type_master: ['casting_inventory', 'plant_schedule_settings'] };
// Actions that only repeat a portal_changed:<table> signal the same save already sent.
const ECHO_ACTIONS = { releasability_status_updated: [], task_descriptions_updated: ['task_descriptions'] };

const canClone = typeof structuredClone === 'function';
let enabled = false;
let listening = false;               // the refresh channel is subscribed
let lastTick = Date.now();
let allVersion = 0;
const versions = new Map();          // table -> counter, bumped by every announced save
const entries = new Map();           // read name -> { sig, at, value, vers }
const stats = { hits: 0, reads: 0, dropped: 0 };

function versionOf(tables) {
    return allVersion + '|' + tables.map(t => versions.get(t) || 0).join(',');
}

function isEmpty(v) {
    if (v == null) return true;
    if (Array.isArray(v)) return v.length === 0;
    if (v instanceof Map || v instanceof Set) return v.size === 0;
    if (typeof v === 'object') { const vals = Object.values(v); return vals.length === 0 || vals.every(isEmpty); }
    return false;
}

function heartbeat() {
    const now = Date.now();
    if (now - lastTick > GAP_MS) forgetAllReads();
    lastTick = now;
}

/** Switch the memo on for this page (the weekly's main.js). */
export function enableReadMemo() {
    if (enabled || !canClone) return;
    enabled = true;
    lastTick = Date.now();
    setInterval(heartbeat, TICK_MS);
    try {
        window.addEventListener('online', forgetAllReads);
        window.addEventListener('offline', forgetAllReads);
        window.__dbReadMemo = { stats, entries, versions, state: () => ({ enabled, listening, allVersion }) };   // for checks
    } catch (_) { /* no window */ }
}

/** Forget everything (Refresh Data, a dropped channel, a sleep). */
export function forgetAllReads() {
    allVersion += 1;
    stats.dropped += entries.size;
    entries.clear();
}

/** A save to this table happened (this page's own, or announced by another screen). */
export function forgetTable(table) {
    if (!table) { forgetAllReads(); return; }
    const list = TABLE_ALIASES[table] || [table];
    for (const t of list) versions.set(t, (versions.get(t) || 0) + 1);
}

/** The refresh channel went up or down. Either way what was kept may have missed a signal. */
export function memoListening(on) {
    listening = !!on;
    forgetAllReads();
}

/** A refresh broadcast arrived: info = { action, table, ... } (supabase-service signalInfo). */
export function noteSignal(info) {
    const action = String((info && info.action) || '');
    if (action.startsWith('portal_changed:')) { forgetTable((info && info.table) || action.slice('portal_changed:'.length)); return; }
    if (Object.prototype.hasOwnProperty.call(ECHO_ACTIONS, action)) { ECHO_ACTIONS[action].forEach(forgetTable); return; }
    forgetAllReads();   // manual_refresh, a weekly task added / moved / deleted, anything unknown
}

/**
 * Run fn() — or hand out a copy of its last answer while nothing it reads has changed.
 * @param {string} name     one name per call site
 * @param {string[]} tables the tables fn reads
 * @param {*} args          what fn was called with (a different value = a fresh read)
 * @param {Function} fn     the read
 */
export async function memoRead(name, tables, args, fn) {
    if (!enabled) return fn();
    heartbeat();
    const sig = JSON.stringify(args === undefined ? null : args);
    const now = Date.now();
    const kept = entries.get(name);
    if (listening && kept && kept.sig === sig && kept.vers === versionOf(tables) && now - kept.at < MAX_AGE_MS) {
        try { const copy = structuredClone(kept.value); stats.hits += 1; return copy; } catch (_) { entries.delete(name); }
    }
    const vers = versionOf(tables);
    const value = await fn();
    stats.reads += 1;
    // keep it only if nothing was saved while the read was on its way, and only if there is something to keep
    if (listening && vers === versionOf(tables) && !isEmpty(value)) {
        try { entries.set(name, { sig, at: now, value: structuredClone(value), vers }); } catch (_) { entries.delete(name); }
    } else {
        entries.delete(name);
    }
    return value;
}
