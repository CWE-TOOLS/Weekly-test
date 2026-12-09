/**
 * Submittal Tracker (user 2026-12-07) — the Google Sheet "Submittal-Tracker" inside the portal.
 *
 * The job's own facts (PM, name, number, need-by date, kick-off date) are READ from the projects table and never
 * stored here. What a PM types (start, completion, revision dates, notes) is kept as one row per submittal in the
 * shared settings table:
 *
 *   submittal:<project>            the job's submittal            { project_number, label, drafter, start, complete, rev_req, rev_sub, notes, removed }
 *   submittal:<project>#<n>        a further submittal of the job  (same shape; label tells them apart, e.g. "Stair Z Railing")
 *   submittal_tracker              { since }  — jobs created in the portal from that moment on join the tracker by themselves
 *   cad_week:<monday>:<person>     the week board: which submittals that person draws on which day (see further down)
 *
 * `remake: true` (user 2026-12-07) marks a submittal for a REMAKE on a job that was already drawn / shipped: the line then
 * carries its own kick-off and need-by dates (`kick_own`, `need_own`) instead of the job's, so the day counts are about the remake.
 *
 * `no_revision: true` (user 2026-12-07): this submittal needs no revision round - the two revision date boxes are not shown
 * and the status stops at Complete (dates typed earlier are kept, only ignored).
 *
 * `removed: true` keeps a job off the tracker (so a job taken off does not come back as "new").
 *
 * Saves go straight to the REST endpoint instead of through the shared client: that client announces every write
 * of the settings table, and each announcement makes every open portal reload its Optimizer Hours tab. The tracker
 * sends its own signal (table "submittal_tracker") that only an open tracker listens to.
 *
 * @module services/submittal-tracker-service
 */

import { SUPABASE } from '../config/api-config.js';
import { initializeSupabase, getSupabaseClient, sendRefreshSignal, PORTAL_CHANGED, CLIENT_ID } from './supabase-service.js';
import { logger } from '../utils/logger.js';

const TABLE = 'plant_schedule_settings';
export const SUBMITTAL_PREFIX = 'submittal:';
export const SUBMITTAL_CONFIG_KEY = 'submittal_tracker';
export const SUBMITTAL_SIGNAL = 'submittal_tracker';
/** The fields a PM types. Dates are ISO (yyyy-mm-dd) or ''. */
export const SUBMITTAL_FIELDS = ['drafter', 'start', 'complete', 'rev_req', 'rev_sub', 'notes'];

async function getClient() {
    if (!getSupabaseClient()) await initializeSupabase();
    return getSupabaseClient();
}

function entryFrom(key, value) {
    const v = value && typeof value === 'object' ? value : {};
    const rest = key.slice(SUBMITTAL_PREFIX.length);
    const hash = rest.lastIndexOf('#');
    return {
        key,
        project_number: String(v.project_number || (hash > 0 ? rest.slice(0, hash) : rest)),
        extra: hash > 0,                       // a further submittal of the job
        label: String(v.label || ''),
        drafter: String(v.drafter || ''),      // who draws the submittal (Tim is the drafter; a PM can draw one too)
        start: String(v.start || ''), complete: String(v.complete || ''), rev_req: String(v.rev_req || ''), rev_sub: String(v.rev_sub || ''),
        notes: String(v.notes || ''),
        no_revision: !!v.no_revision,
        remake: !!v.remake, kick_own: String(v.kick_own || ''), need_own: String(v.need_own || ''),
        removed: !!v.removed,
        added_at: v.added_at || null
    };
}

/** Everything the tracker stores: { entries: [...], since: ISO|null }. Throws when the table cannot be read. */
export async function loadSubmittals() {
    const client = await getClient();
    if (!client) throw new Error('no database connection');
    const { data, error } = await client.from(TABLE).select('key, value').like('key', 'submittal%');   // the rows and the tracker's own settings row
    if (error) { logger.error('[submittals] load', error); throw error; }
    const entries = [];
    let since = null;
    for (const r of data || []) {
        if (r.key === SUBMITTAL_CONFIG_KEY) { since = (r.value && r.value.since) || null; continue; }
        entries.push(entryFrom(r.key, r.value));
    }
    return { entries, since };
}

async function rest(method, query, body) {
    const res = await fetch(`${SUPABASE.URL}/rest/v1/${TABLE}${query}`, {
        method,
        keepalive: true,   // a save started while the page is closing still goes out
        headers: { apikey: SUPABASE.ANON_KEY, Authorization: 'Bearer ' + SUPABASE.ANON_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) throw new Error(`save refused (${res.status}) ${(await res.text()).slice(0, 160)}`);
}
function announce(projectNumber) {
    sendRefreshSignal({ action: PORTAL_CHANGED + SUBMITTAL_SIGNAL, table: SUBMITTAL_SIGNAL, project: null, submittalProject: projectNumber || null, clientId: CLIENT_ID })
        .catch(() => { /* best effort */ });
}

/** Save one submittal row (whole value). */
export async function saveSubmittal(entry) {
    const value = { project_number: entry.project_number, label: entry.label || '', drafter: (entry.drafter || '').trim(), start: entry.start || '', complete: entry.complete || '',
        rev_req: entry.rev_req || '', rev_sub: entry.rev_sub || '', notes: entry.notes || '', no_revision: !!entry.no_revision, remake: !!entry.remake, kick_own: entry.kick_own || '', need_own: entry.need_own || '', removed: !!entry.removed, added_at: entry.added_at || new Date().toISOString() };
    await rest('POST', '?on_conflict=key', [{ key: entry.key, value, updated_at: new Date().toISOString() }]);
    announce(entry.project_number);
}

/** Delete a further submittal row for good (the job's own row is only ever marked removed). */
export async function deleteSubmittal(key) {
    await rest('DELETE', `?key=eq.${encodeURIComponent(key)}`);
    announce(null);
}

/** Start the "new jobs join by themselves" rule: every job created in the portal from now on shows on the tracker. */
export async function setSubmittalSince(iso) {
    await rest('POST', '?on_conflict=key', [{ key: SUBMITTAL_CONFIG_KEY, value: { since: iso }, updated_at: new Date().toISOString() }]);
    announce(null);
}

// ---- the week board (user 2026-12-09): who draws which job on which day, Monday to Friday ------------------------------
//   cad_week:<monday yyyy-mm-dd>:<person, lower case>   { week, person, days: { mon: [submittal keys], tue: [...], wed, thu, fri } }
// One row per person and week, so two people filling in different drafters never overwrite each other. The key does NOT
// start with "submittal" on purpose: loadSubmittals() reads every "submittal%" row as a tracker line.
export const CAD_WEEK_PREFIX = 'cad_week:';
export const CAD_WEEK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];
export const cadWeekKey = (weekIso, person) => `${CAD_WEEK_PREFIX}${weekIso}:${String(person).trim().toLowerCase()}`;

/** Every stored week row: [{ key, week, person, days }]. Throws when the table cannot be read. */
export async function loadCadWeeks() {
    const client = await getClient();
    if (!client) throw new Error('no database connection');
    const { data, error } = await client.from(TABLE).select('key, value').like('key', CAD_WEEK_PREFIX + '%');
    if (error) { logger.error('[submittals] week load', error); throw error; }
    const out = [];
    for (const r of data || []) {
        const v = r.value && typeof r.value === 'object' ? r.value : {};
        const m = /^cad_week:(\d{4}-\d{2}-\d{2}):(.+)$/.exec(r.key);
        if (!m) continue;
        const days = {};
        for (const d of CAD_WEEK_DAYS) days[d] = Array.isArray(v.days && v.days[d]) ? v.days[d].map(String) : [];
        out.push({ key: r.key, week: m[1], person: String(v.person || m[2]), days });
    }
    return out;
}

/** Save one person's week (whole value); a week with nothing picked is deleted instead of kept empty. */
export async function saveCadWeek(row) {
    const days = {};
    for (const d of CAD_WEEK_DAYS) days[d] = [...new Set((row.days && row.days[d]) || [])];
    if (CAD_WEEK_DAYS.every(d => !days[d].length)) await rest('DELETE', `?key=eq.${encodeURIComponent(row.key)}`);
    else await rest('POST', '?on_conflict=key', [{ key: row.key, value: { week: row.week, person: row.person, days }, updated_at: new Date().toISOString() }]);
    announce(null);
}

/** The key of a job's own row, and a free key for a further submittal of it. */
export const submittalKey = (projectNumber) => SUBMITTAL_PREFIX + String(projectNumber).trim();
export function nextExtraKey(projectNumber, entries) {
    const base = submittalKey(projectNumber) + '#';
    let n = 2;
    while (entries.some(e => e.key === base + n)) n++;
    return base + n;
}
