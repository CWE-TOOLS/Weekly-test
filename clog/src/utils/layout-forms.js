/**
 * Casting Layout: what one casting does with its form BASES (2026-12-08).
 *
 * user: "i need a button that will ignore the base dims coming from fusion ... a job (fairfield) that has multiples
 * of one type on one base, i need to either be able put more than one type on one base (which is often) or ignore
 * base dims. or maybe both"; "think of penn med. full sheets of whatever fits. so option 3 should be the ability to
 * add a form base and all the types that fit on it. that should be done in casting layout since it's laying out
 * types on a board".
 *
 * One settings row per casting, plant_schedule_settings "layout_forms:<castingId>":
 *   { ignoreAll: true,                 every base size of the type master list is left out on this casting
 *     ignore: ["j.70", ...],           ... or only these types (lower case)
 *     pcs: { "m.70": 2, ... },         pieces of the type cast on ONE base (2 or more; set in the bar of the tab)
 *     bases: [{ id, name, w, l, members: [<casting_components id>, ...] }] }   boards added on the Casting Layout
 *                                      tab: one form at w x l inches holding these pieces. No members = a base made
 *                                      ahead (2026-12-17, "set qty to 15"): kept, not drawn until it has pieces
 * No row = nothing set: the layout is drawn exactly as before. Everything here belongs to the casting's layout
 * (user 2026-12-08: "PCS/BASE needs to live in the layout"); the type master list holds the base SIZE only.
 *
 * Pure helpers only (no database, no page state): the page loads and saves the row.
 * @module utils/layout-forms
 */

/** The test site keeps its rows under its own key so a trial never becomes a real casting's setting. */
export const LAYOUT_FORMS_PREFIX = (typeof window !== 'undefined' && window.__LAYOUT_FORMS_PREFIX) || 'layout_forms:';

const typeKey = (t) => String(t ?? '').trim().toLowerCase();
const inches = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 16) / 16 : 0; };
export const newBaseId = () => 'b' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

export const BASE_NAME_MAX = 40;
/**
 * Names for `qty` new bases (user 2026-12-17: "it takes the name of the base, and names it the same as the original,
 * with base number added to the name. so 2nd 6\"rubber base is 6\"rubber base 2, 3, 4 and so on"). The first keeps the
 * name as typed; names already on the casting are skipped, so making more later goes on counting. "Base 3" and a
 * name that only adds a number to one already there count on from that number.
 * @param {string} name @param {number} qty @param {Array<string>} used - the names already on the casting
 */
export function newBaseNames(name, qty, used = []) {
    const key = (x) => String(x || '').trim().toLowerCase();
    const taken = new Set(used.map(key));
    let stem = String(name ?? '').trim().slice(0, BASE_NAME_MAX).trim() || 'Base', n = 1;
    const m = stem.match(/^(.*\S)\s+(\d{1,3})$/);
    if (m && (key(m[1]) === 'base' || taken.has(key(m[1])))) { stem = m[1]; n = Math.max(1, parseInt(m[2], 10)); }
    const plainFirst = key(stem) !== 'base';      // "Base" alone is the suggested name: it always carries its number
    const label = (k) => {
        const tail = k === 1 && plainFirst ? '' : ` ${k}`;
        return stem.slice(0, BASE_NAME_MAX - tail.length).trimEnd() + tail;
    };
    const out = [];
    for (; out.length < qty; n++) {
        const t = label(n);
        if (taken.has(key(t))) continue;
        taken.add(key(t)); out.push(t);
    }
    return out;
}
/** A typed number of bases: 1 to 99, else 0. */
export function baseQty(v) {
    const t = String(v ?? '').trim();
    return /^\d{1,2}$/.test(t) ? parseInt(t, 10) : 0;
}

/** Whatever is stored (or nothing) as { ignoreAll, ignore: [...], pcs: {...}, bases: [...] }. A piece sits on one base only. */
export function normLayoutForms(v) {
    const o = v && typeof v === 'object' ? v : {};
    const ignore = [...new Set((Array.isArray(o.ignore) ? o.ignore : []).map(typeKey).filter(Boolean))].sort();
    const bases = [], taken = new Set();
    for (const b of Array.isArray(o.bases) ? o.bases : []) {
        const w = inches(b?.w), l = inches(b?.l);
        if (!w || !l) continue;
        const members = [...new Set((Array.isArray(b.members) ? b.members : []).map(x => String(x || '')).filter(Boolean))].filter(id => !taken.has(id));
        members.forEach(id => taken.add(id));
        bases.push({ id: String(b.id || '') || newBaseId(), name: String(b.name ?? '').trim().slice(0, BASE_NAME_MAX), w, l, members });
    }
    const pcs = {};
    if (o.pcs && typeof o.pcs === 'object') for (const t of Object.keys(o.pcs).sort()) {
        const k = typeKey(t), n = pcsPerBase(o.pcs[t]);
        if (k && n >= 2) pcs[k] = n;
    }
    return { ignoreAll: !!o.ignoreAll, ignore, pcs, bases };
}

/** Nothing set: the row is not kept. */
export function layoutFormsEmpty(cfg) {
    return !cfg || (!cfg.ignoreAll && !(cfg.ignore || []).length && !Object.keys(cfg.pcs || {}).length && !(cfg.bases || []).length);
}

/** The value to store (null = delete the row). */
export function layoutFormsStore(cfg) {
    const c = normLayoutForms(cfg);
    if (layoutFormsEmpty(c)) return null;
    const out = { v: 1 };
    if (c.ignoreAll) out.ignoreAll = true;
    if (c.ignore.length) out.ignore = c.ignore;
    if (Object.keys(c.pcs).length) out.pcs = c.pcs;
    if (c.bases.length) out.bases = c.bases;
    return out;
}

/** Is the master's base size of this type left out on this casting? */
export function baseIgnored(cfg, type) {
    return !!cfg && (!!cfg.ignoreAll || (cfg.ignore || []).includes(typeKey(type)));
}

/** Pieces of this type on one base, on this casting (1 = each piece has a base of its own). */
export function basePcs(cfg, type) {
    return pcsPerBase(cfg && cfg.pcs ? cfg.pcs[typeKey(type)] : null);
}

/** A typed number of pieces per base: a whole number of 2 or more, else 1. */
export function pcsPerBase(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 2 ? Math.min(n, 99) : 1;
}

/** The boards added on the tab as one comparable text (their sizes and their pieces, order ignored); '' = none. */
export function layoutFormsBasesText(cfg) {
    const list = (cfg && cfg.bases) || [];
    return list.filter(b => b.members.length)
        .map(b => `${Math.max(b.l, b.w)}x${Math.min(b.l, b.w)}:${[...b.members].sort().join(',')}`).sort().join(';');
}
