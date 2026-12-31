/**
 * When settings rows were last saved (2026-12-23).
 * A file of its own on purpose: the portal page imports its services without a version token, so a new export on an
 * existing service could be missing from a copy the browser still holds.
 * @module services/setting-times
 */
import { initializeSupabase, getSupabaseClient } from './supabase-service.js';

/** key -> time of the last save in ms. Throws when the rows could not be read ("no row" is not "could not read"). */
export async function loadSettingTimes(keys) {
    const out = new Map();
    if (!keys || !keys.length) return out;
    if (!getSupabaseClient()) await initializeSupabase();
    const client = getSupabaseClient();
    if (!client) throw new Error('no database connection');
    for (let i = 0; i < keys.length; i += 80) {
        const { data, error } = await client.from('plant_schedule_settings').select('key, updated_at').in('key', keys.slice(i, i + 80));
        if (error) throw error;
        for (const r of data || []) { const t = Date.parse(r.updated_at || ''); if (!isNaN(t)) out.set(r.key, t); }
    }
    return out;
}
