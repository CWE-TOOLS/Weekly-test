/**
 * Color Log item lists (user, 2026-12-31): names are PICKED, not typed, and every item brings its typical unit.
 * Built from the 26 standard colors and the 78 job color logs as they stood on 2026-12-31, and from the blank
 * color log sheet Rev. 11/19/2026.
 *
 * The batch ticket finds its lines by NAME (services/batch-ticket-render.js and jane-street-batching.html):
 *   base ingredients  Sand, Portland, Pozzotive, Forton, Water  - exact name, capitals do not matter
 *   additives         anything with "fiber" in its name is the fiber line; every other additive is a wet additive
 * so the listed names below are the ones the ticket reads. "Royal Cement" is the TYPE of Portland (its note),
 * "Nycon" / "Cemfil" the TYPE of Fibers (its note), "Qrok" / "Cowbay" the TYPE of Sand (its note).
 *
 * name   what is stored in the log
 * unit   the unit a row gets when the item is picked
 * also   other spellings that are fine as they are (the ticket reads them the same way)
 * notes  the usual notes of the item, offered in the Note box
 * ticket false = the batch ticket has no line for it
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

export const CL_ITEMS = {
    base: [
        { name: 'Sand', unit: 'lbs', notes: ['Qrok', 'Cowbay'] },
        { name: 'Portland', unit: 'lbs', notes: ['Royal Cement'] },
        { name: 'Pozzotive', unit: 'lbs' },
        { name: 'Forton', unit: 'lbs' },
        { name: 'Water', unit: 'lbs' },
        { name: 'Backmix', unit: 'lbs', ticket: false },
    ],
    additive: [
        { name: 'Adva', unit: 'oz' },
        { name: 'Fibers', unit: 'g', also: ['Fiber'], notes: ['Nycon', 'Cemfil'] },
        { name: 'Eclipse', unit: 'oz', also: ['Eclipset'] },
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
        { name: '860 Black' },
        { name: 'Burnt Umber' },
        { name: 'Green' },
        { name: 'Light Oak' },
        { name: 'Yellow' },
    ],
    fillCoat: [
        ...PIGMENTS,
        { name: 'Antique White', unit: 'g' },
        { name: 'Bright White', unit: 'g' },
    ],
};

/** The rows a new color log starts with: the pre-printed lines of the blank sheet, under the names the ticket reads.
 *  (Backmix is on the sheet but has no line on the batch ticket: it is in the list, not in the starting rows.) */
export const CL_TEMPLATE = {
    base: ['Sand', 'Portland', 'Pozzotive', 'Forton', 'Water'],
    additive: ['Adva', 'Fibers', 'Eclipse'],
};

export const CL_OTHER = '__other__';

const low = (v) => String(v == null ? '' : v).toLowerCase();

/** The listed item a stored name stands for, or null. Capitals do not matter; a stray space does (the ticket
 *  does not trim, so "Forton " is a name it cannot find). */
export function clItemOf(type, name) {
    const n = low(name);
    if (!n) return null;
    return (CL_ITEMS[type] || []).find(it => low(it.name) === n || (it.also || []).some(a => low(a) === n)) || null;
}

/** The unit a listed item normally has ('' = not listed, or the list has no unit for it). */
export function clTypicalUnit(type, name) {
    return clItemOf(type, name)?.unit || '';
}

/** Why a name is marked, in the words shown on hover ('' = nothing to say). */
export function clNameRemark(type, name) {
    if (!String(name || '').trim()) return '';
    const it = clItemOf(type, name);
    if (!it) {
        return type === 'base'
            ? 'Not on the list. The batch ticket reads Sand, Portland, Pozzotive, Forton and Water by name: pick the listed name, or the ticket will not show this line.'
            : 'Not on the list. Pick the listed name if this is the same item spelled another way.';
    }
    if (it.ticket === false) return 'The batch ticket has no line for this ingredient.';
    return '';
}

/** Starting rows for a blank log, in the shape the log stores. */
export function clTemplateRows() {
    const unitOf = (type, name) => clTypicalUnit(type, name) || (type === 'additive' ? 'oz' : 'lbs');
    return {
        baseIngredients: CL_TEMPLATE.base.map(name => ({ name, weight: '', unit: unitOf('base', name), note: '' })),
        additives: CL_TEMPLATE.additive.map(name => ({ name, amount: '', unit: unitOf('additive', name), note: '' })),
    };
}
