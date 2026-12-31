/**
 * Color Log item lists (user, 2026-12-31): names are PICKED, not typed, and every item brings its usual unit.
 * The built-in lists below come from the 26 standard colors and the 78 job color logs as they stood on 2026-12-31.
 * The shop can change the lists in the portal ("Manage lists" on the Color Log tab): the saved lists live in one
 * settings row (see pages/project-portal/color-log-lists.js) and replace the built-in ones through clSetItems().
 *
 * THE BATCH TICKET FINDS ITS LINES BY NAME (services/batch-ticket-render.js and jane-street-batching.html).
 * That reading is fixed here, in clBaseLine() and clIsFiber(), and does NOT depend on the lists, so a list edit can
 * never take a line off a ticket:
 *   base ingredients  Sand, Portland, Pozzotive, Forton, Water. Capitals and stray spaces do not matter (user,
 *                     2026-12-31: "absolutely ignore stray spaces ... the system should recognize both").
 *                     "Royal Cement" / "Cement" read as Portland, any "Poz..." spelling as Pozzotive.
 *   additives         "fiber" / "fibre" / "Nycon" / "Cemfil" in the name = the fiber line; anything else is a wet additive.
 *
 * name   what is stored in the log when the item is picked
 * unit   the unit a row gets when the item is picked
 * also   other spellings that are fine as they are
 * notes  the usual notes of the item, offered in the Note box
 */

const PIGMENTS = [
    { name: '860 Black', unit: 'g' },
    { name: '8452 Black', unit: 'g' },
    { name: '807 Black', unit: 'g' },
    { name: 'Burnt Umber', unit: 'g' },
    { name: 'Green', unit: 'g' },
    { name: 'Light Oak', unit: 'g' },
    { name: 'Yellow', unit: 'g' },
    { name: 'Red', unit: 'g' },
    { name: 'TW SB-01', unit: 'g' },
    { name: '44 Bright White', unit: 'g' },
    { name: '1117 Iron Oxide Red', unit: 'g' },
    { name: '5844 Iron Oxide Gold', unit: 'g' },
    { name: 'Blue C-312', unit: 'g' },
    { name: 'Cobalt Blue 11L636', unit: 'g' },
];

/** The built-in lists. Fill Coat has no list of its own: it offers the pigments and the grouts. */
export const CL_DEFAULT_ITEMS = {
    base: [
        { name: 'Sand', unit: 'lbs', notes: ['Qrok', 'Cowbay'] },
        { name: 'Portland', unit: 'lbs', also: ['Royal Cement', 'Cement'], notes: ['Royal Cement'] },
        { name: 'Pozzotive', unit: 'lbs', also: ['Pozzitive'] },
        { name: 'Forton', unit: 'lbs' },
        { name: 'Water', unit: 'lbs' },
    ],
    additive: [
        { name: 'Adva', unit: 'oz' },
        { name: 'Fibers', unit: 'g', also: ['Fiber', 'Nycon', 'Cemfil', 'Cemfill'], notes: ['Nycon', 'Cemfil'] },
        { name: 'Eclipset', unit: 'oz', also: ['Eclipse'] },          // user 2026-12-31: interchangeable, the list says Eclipset
        { name: 'Face Fibers', unit: 'g', notes: ['Nycon'] },
        { name: 'Polarset', unit: 'oz' },
        { name: 'Daravair', unit: 'g' },
        { name: 'Mira', unit: 'g' },
    ],
    aggregate: [
        { name: '#2 Yellow Sienna', unit: 'lbs' },
        { name: '#2 Yellow Verona', unit: 'lbs' },
        { name: '#2 Red Verona', unit: 'lbs' },
        { name: '#4 Red Verona', unit: 'lbs' },
        { name: '4-6 Red Verona', unit: 'lbs' },
        { name: '#2 Italian Botticino', unit: 'lbs' },
        { name: '#10 Italian Botticino', unit: 'lbs' },
        { name: '#2 All Side Mirror', unit: 'lbs' },
        { name: '#2 Clear Glass', unit: 'lbs' },
        { name: '#2 Dolphin Grey', unit: 'lbs' },
        { name: '#2 Mother of Pearl', unit: 'lbs' },
        { name: '#2 Royal Green', unit: 'lbs' },
        { name: '#2 New Royal Green', unit: 'lbs' },
        { name: '#2 Tuscan Cider', unit: 'lbs' },
        { name: '1/8 Screen Grit', unit: 'lbs' },
        { name: '3/8 Arctic White Stone', unit: 'lbs' },
        { name: 'Native Washed Stone', unit: 'lbs' },
        { name: 'Rice Hulls', unit: 'g' },
        { name: 'Coarse Perlite', unit: 'qt' },
    ],
    pigment: PIGMENTS,
    grout: [
        { name: 'Antique White' },
        { name: 'Bright White' },
        { name: 'Bone White' },
    ],
};

/** The sections "Manage lists" shows, in order. */
export const CL_SECTIONS = [
    { type: 'base', label: 'Ingredients', hasUnit: true, hasNotes: true },
    { type: 'additive', label: 'Additives', hasUnit: true, hasNotes: true },
    { type: 'aggregate', label: 'Aggregates', hasUnit: true, hasNotes: false },
    { type: 'pigment', label: 'Pigments', hasUnit: true, hasNotes: false },
    { type: 'grout', label: 'Grout', hasUnit: false, hasNotes: false },
];

/** Items a list can never lose or rename: the batch ticket reads these lines by name. */
export const CL_LOCKED = { base: ['Sand', 'Portland', 'Pozzotive', 'Forton', 'Water'], additive: ['Fibers'] };

/** The rows a new color log starts with: the lines of the blank color log sheet, under the names the ticket reads. */
export const CL_TEMPLATE = {
    base: ['Sand', 'Portland', 'Pozzotive', 'Forton', 'Water'],
    additive: ['Adva', 'Fibers', 'Eclipset'],
};

export const CL_ADD = '__add__';        // "Add to the list…" at the foot of every name list

/** A name as it is compared: no capitals, no spaces before or after, one space between words. */
export const clNorm = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase();

// ------------------------------------------------------------------------------------------------------------
// What the batch ticket reads. Fixed: not part of the lists.
// ------------------------------------------------------------------------------------------------------------
const PORTLAND_NAMES = ['portland', 'royal cement', 'cement', 'portland cement', 'white portland', 'gray portland', 'grey portland', 'royal white', 'royal'];

/** Which line of the batch ticket a BASE ingredient is: 'sand' | 'portland' | 'pozzotive' | 'forton' | 'water' | ''. */
export function clBaseLine(name) {
    const n = clNorm(name);
    if (!n) return '';
    if (n === 'sand') return 'sand';
    if (PORTLAND_NAMES.includes(n)) return 'portland';
    if (/^poz/.test(n)) return 'pozzotive';
    if (n === 'forton') return 'forton';
    if (n === 'water') return 'water';
    return '';
}

/** An additive that is the fiber of the mix (printed on the ticket's Fibers line, never as a wet additive). */
export function clIsFiber(name) {
    return /fiber|fibre|nycon|cemfil/i.test(String(name || ''));
}

/** A product typed where the ingredient goes ("Royal Cement" for Portland, "Nycon" for Fibers): the TYPE the ticket
 *  shows when the row has no note. '' for a plain name. */
export function clTypeFromName(name) {
    const n = clNorm(name);
    if (/royal/.test(n)) return 'Royal Cement';
    if (/nycon/.test(n)) return 'Nycon';
    if (/cemfil/.test(n)) return 'Cemfil';
    return '';
}


/** The additive row that is the fiber of the mix: the first row named fiber / fibre; with none, the first row named
 *  after a fiber product (Nycon, Cemfil). */
export function clFiberRow(additives) {
    const list = (additives || []).filter(a => a && a.name);
    return list.find(a => /fiber|fibre/i.test(a.name)) || list.find(a => /nycon|cemfil/i.test(a.name)) || null;
}

/** A row that never prints as a wet additive: every row named fiber, and the row that is the fiber of the mix. */
export function clIsFiberRow(add, additives) {
    return /fiber|fibre/i.test(add?.name || '') || (!!add && add === clFiberRow(additives));
}

/** The TYPE the ticket shows for a row: its note; a product typed as the name ("Royal Cement", "Nycon") comes first. */
export function clTypeText(item) {
    const product = clTypeFromName(item?.name);
    const note = item?.note || '';
    if (!product) return note;
    if (!String(note).trim()) return product;
    return clNorm(note).includes(clNorm(product)) ? note : product + ' - ' + note;
}

// ------------------------------------------------------------------------------------------------------------
// The lists in use: built-in until the portal's saved lists are loaded (clSetItems).
// ------------------------------------------------------------------------------------------------------------
const UNITS = ['lbs', 'oz', 'g', 'kg', 'ml', 'fl oz', 'qt', 'gal'];
const clean = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
const words = (v) => (Array.isArray(v) ? v : String(v == null ? '' : v).split(',')).map(clean).filter(Boolean);

/** Any stored value -> well-formed lists. A section that is missing falls back to the built-in one; the items the
 *  ticket reads are always there, under their own names. */
export function clNormItems(raw) {
    const out = {};
    for (const { type, hasUnit, hasNotes } of CL_SECTIONS) {
        const src = Array.isArray(raw?.[type]) ? raw[type] : CL_DEFAULT_ITEMS[type];
        const seen = new Set();
        const list = [];
        for (const it of src) {
            const name = clean(it?.name);
            if (!name || seen.has(clNorm(name))) continue;
            seen.add(clNorm(name));
            const item = { name };
            if (hasUnit) item.unit = UNITS.includes(it?.unit) ? it.unit : (type === 'additive' ? 'oz' : type === 'pigment' ? 'g' : 'lbs');
            const also = words(it?.also).filter(a => clNorm(a) !== clNorm(name));
            if (also.length) item.also = also;
            const notes = hasNotes ? words(it?.notes) : [];
            if (notes.length) item.notes = notes;
            list.push(item);
        }
        for (const lockedName of (CL_LOCKED[type] || [])) {
            if (!list.some(it => it.name === lockedName)) {
                const builtin = CL_DEFAULT_ITEMS[type].find(it => it.name === lockedName);
                const at = list.findIndex(it => clNorm(it.name) === clNorm(lockedName));
                if (at >= 0) list[at] = { ...list[at], name: lockedName }; else list.unshift({ ...builtin });
            }
        }
        out[type] = list;
    }
    return out;
}

let items = clNormItems(null);

/** The lists in use (a copy is not made: do not change it, use clSetItems). */
export function clGetItems() { return items; }
/** Replace the lists in use (null = the built-in ones). */
export function clSetItems(raw) { items = clNormItems(raw); return items; }

/** The items offered in one list of a color log. Fill Coat = the pigments, then the grouts. */
export function clItemsFor(type) {
    if (type === 'fillCoat') {
        const seen = new Set(items.pigment.map(it => clNorm(it.name)));
        return [...items.pigment, ...items.grout.filter(it => !seen.has(clNorm(it.name))).map(it => ({ ...it, unit: 'g' }))];
    }
    if (type === 'grout') {     // a grout mixed from pigment: the pigments are offered after the grouts
        const seen = new Set(items.grout.map(it => clNorm(it.name)));
        return [...items.grout, ...items.pigment.filter(it => !seen.has(clNorm(it.name))).map(it => ({ name: it.name, also: it.also }))];
    }
    return items[type] || [];
}

/** The listed item a stored name stands for, or null. Capitals and stray spaces do not matter. */
export function clItemOf(type, name) {
    const n = clNorm(name);
    if (!n) return null;
    const list = clItemsFor(type);
    const hit = list.find(it => clNorm(it.name) === n || (it.also || []).some(a => clNorm(a) === n));
    if (hit) return hit;
    // what the ticket reads as one of its lines stands for that line's item, however it is spelled
    if (type === 'base') {
        const line = clBaseLine(name);
        if (line) return list.find(it => clNorm(it.name) === line) || null;
    }
    return null;
}

/** The unit a listed item normally has ('' = not listed, or the list has no unit for it). */
export function clTypicalUnit(type, name) {
    return clItemOf(type, name)?.unit || '';
}

/** Why a name is marked, in the words shown on hover ('' = nothing to say). */
export function clNameRemark(type, name) {
    if (!clean(name)) return '';
    if (clItemOf(type, name)) return '';
    return type === 'base'
        ? 'Not on the list. The batch ticket prints Sand, Portland, Pozzotive, Forton and Water only: this ingredient will not be on the ticket. Pick the listed name if it is one of those.'
        : 'Not on the list. Pick the listed name if this is the same item spelled another way, or add it to the list.';
}

/** Starting rows for a blank log, in the shape the log stores. */
export function clTemplateRows() {
    const unitOf = (type, name) => clTypicalUnit(type, name) || (type === 'additive' ? 'oz' : 'lbs');
    return {
        baseIngredients: CL_TEMPLATE.base.map(name => ({ name, weight: '', unit: unitOf('base', name), note: '' })),
        additives: CL_TEMPLATE.additive.map(name => ({ name, amount: '', unit: unitOf('additive', name), note: '' })),
    };
}
