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
 *     bases: [{ id, name, w, l, members: [<casting_components id>, ...] }] }   boards added on the Casting Layout
 *                                      tab: one form at w x l inches holding these pieces
 * No row = nothing set: the layout is drawn exactly as before. "Pieces per base" is NOT here: it belongs to the
 * type (type master list, base_pcs) and every casting of the job follows it.
 *
 * Pure helpers only (no database, no page state): the page loads and saves the row.
 * @module utils/layout-forms
 */

/** The test site keeps its rows under its own key so a trial never becomes a real casting's setting. */
export const LAYOUT_FORMS_PREFIX = (typeof window !== 'undefined' && window.__LAYOUT_FORMS_PREFIX) || 'layout_forms:';

const typeKey = (t) => String(t ?? '').trim().toLowerCase();
const inches = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 16) / 16 : 0; };
export const newBaseId = () => 'b' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

/** Whatever is stored (or nothing) as { ignoreAll, ignore: [...], bases: [...] }. A piece sits on one base only. */
export function normLayoutForms(v) {
    const o = v && typeof v === 'object' ? v : {};
    const ignore = [...new Set((Array.isArray(o.ignore) ? o.ignore : []).map(typeKey).filter(Boolean))].sort();
    const bases = [], taken = new Set();
    for (const b of Array.isArray(o.bases) ? o.bases : []) {
        const w = inches(b?.w), l = inches(b?.l);
        if (!w || !l) continue;
        const members = [...new Set((Array.isArray(b.members) ? b.members : []).map(x => String(x || '')).filter(Boolean))].filter(id => !taken.has(id));
        members.forEach(id => taken.add(id));
        bases.push({ id: String(b.id || '') || newBaseId(), name: String(b.name ?? '').trim().slice(0, 40), w, l, members });
    }
    return { ignoreAll: !!o.ignoreAll, ignore, bases };
}

/** Nothing set: the row is not kept. */
export function layoutFormsEmpty(cfg) {
    return !cfg || (!cfg.ignoreAll && !(cfg.ignore || []).length && !(cfg.bases || []).length);
}

/** The value to store (null = delete the row). */
export function layoutFormsStore(cfg) {
    const c = normLayoutForms(cfg);
    if (layoutFormsEmpty(c)) return null;
    const out = { v: 1 };
    if (c.ignoreAll) out.ignoreAll = true;
    if (c.ignore.length) out.ignore = c.ignore;
    if (c.bases.length) out.bases = c.bases;
    return out;
}

/** Is the master's base size of this type left out on this casting? */
export function baseIgnored(cfg, type) {
    return !!cfg && (!!cfg.ignoreAll || (cfg.ignore || []).includes(typeKey(type)));
}

/** Pieces per base of a master entry: a whole number of 2 or more, else 1. */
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
