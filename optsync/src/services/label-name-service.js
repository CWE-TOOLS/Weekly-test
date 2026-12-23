/**
 * The name a casting goes by on the weekly cards and the weekly prints (2026-12-23).
 *
 * Same order as the folder tab label and the panel labels in the portal (user: "tab label per cast always wins, then
 * the phase, then the project name ... the winner replaces project name. cast N stays"):
 *   1. the text typed in the casting's "Folder tab label" box (Casting Inventory card; settings row tab_label:<castingId>)
 *   2. the name of its phase, once the phase is named ("Phase 2" / "<project> Phase 2" counts as not named yet)
 *   3. the project name: this module answers '' and the caller keeps what it showed before
 *
 * A new file on purpose: the weekly's modules are fetched without a version token, so for some minutes after a
 * publish a browser can hold old and new files together. A new export on an existing module could then be missing.
 * @module services/label-name-service
 */

import { initializeSupabase, getSupabaseClient } from './supabase-service.js';
import { logger } from '../utils/logger.js';

const SETTINGS_TABLE = 'plant_schedule_settings';
const PHASES_TABLE = 'project_phases';
const PREFIX = 'tab_label:';
const DEMO_KEY = 'optSyncDemoLabels';                    // the demo copy keeps the typed texts in the browser
const PHASE_DEFAULT_RE = /(?:^|\s)Phase\s*#?(\d+)$/i;      // the portal's "not named yet" (PHASE_DEFAULT_RE there)
const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

async function getClient() {
    return getSupabaseClient() || await initializeSupabase();
}

/** True on the demo copy: the typed texts live in this browser, so they are read fresh every time. */
export function labelNamesAreLocal() {
    return typeof window !== 'undefined' && window.__OPT_SYNC_DEMO === true;
}

/**
 * Phase id -> phase name for these jobs.
 * @param {string[]} projectNumbers
 * @returns {Promise<Map<string, string>>}
 */
export async function loadPhaseNames(projectNumbers) {
    const out = new Map();
    const list = [...new Set((projectNumbers || []).map(n => String(n || '').trim()).filter(Boolean))];
    if (!list.length) return out;
    const client = await getClient();
    if (!client) return out;
    for (let i = 0; i < list.length; i += 150) {
        const { data, error } = await client.from(PHASES_TABLE).select('id, phase_name').in('project_number', list.slice(i, i + 150));
        if (error) { logger.error('[label-name] loadPhaseNames', error); throw error; }
        for (const r of data || []) if (r.id) out.set(r.id, clean(r.phase_name));
    }
    return out;
}

/**
 * Casting id -> the text typed in its "Folder tab label" box. Only castings with a text are in the answer.
 * The answer is wrapped ({ read: true, rows }) so that "nobody typed a text yet" is an answer worth keeping.
 * @returns {Promise<{read: boolean, rows: Map<string, string>}>}
 */
export async function loadTabLabels() {
    const rows = new Map();
    if (labelNamesAreLocal()) {
        try {
            const kept = JSON.parse(localStorage.getItem(DEMO_KEY) || '{}') || {};
            for (const [id, text] of Object.entries(kept)) if (clean(text)) rows.set(id, clean(text));
        } catch { /* nothing typed */ }
        return { read: true, rows };
    }
    const client = await getClient();
    if (!client) return { read: false, rows };
    for (let from = 0; from < 20000; from += 1000) {
        const { data, error } = await client.from(SETTINGS_TABLE).select('key, value').like('key', PREFIX + '%').order('key').range(from, from + 999);
        if (error) { logger.error('[label-name] loadTabLabels', error); throw error; }
        for (const r of data || []) {
            const key = String(r.key || '');
            const text = clean(r.value && r.value.text);
            if (key.startsWith(PREFIX) && text) rows.set(key.slice(PREFIX.length), text);
        }
        if (!data || data.length < 1000) break;
    }
    return { read: true, rows };
}

/** The winner above the project name: the typed text, else the phase name once it is named, else ''. */
export function pickLabelName(ownText, phaseName) {
    const own = clean(ownText);
    if (own) return own;
    const phase = clean(phaseName);
    return phase && !PHASE_DEFAULT_RE.test(phase) ? phase : '';
}
