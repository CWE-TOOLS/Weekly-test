/**
 * Approximate weight of a cast piece (2026-12-10).
 *
 *   weight of one piece (lb) = its Cu Ft  x  the weight of one cubic foot of its mix
 *
 * The weight of a cubic foot comes from the piece's own colour log recipe: every ingredient's weight and the room
 * it takes up (its weight / its specific gravity), plus a little entrapped air. The standard spray-up mix works out
 * to about 133 lb per cu ft; the shop's other recipes land within a few pounds of that. It is the weight AS CAST: a panel dries out a
 * few percent lighter, so the number sits slightly on the heavy side, which is the safe side for lifting and trucks.
 *
 * A recipe that cannot be trusted (no sand, no water, a water / cement ratio no real mix has, a result no concrete
 * weighs) is not used: the typical figure for the cast method stands in, and the hover text says so.
 *
 * Nothing is stored: the weight is worked out on screen from the Cu Ft and the colour log, wherever it is shown
 * (Casting Inventory rows and titles, the type master list, the Shipping crates). Concrete only: no embedded steel,
 * no crate.
 */

const WATER_LB_PER_CUFT = 62.4;
const AIR = 0.03;                                   // entrapped air in a sprayed / vibrated mix
const FIBER_LB_PER_250_SAND = 18;                   // the Cemfil the batch tickets add to the back-up batches
/** Typical weight of a cubic foot when the recipe cannot be used. */
export const TYPICAL_LB_PER_CUFT = { sprayUp: 133, directCast: 135, other: 134 };   // where the shop's own recipes land (2026-12-10: 88 of 98 logs give 132-134)
const SANE = { min: 115, max: 160 };                // no GFRC / architectural concrete falls outside this

const TO_LBS = { lbs: 1, lb: 1, oz: 1 / 16, g: 1 / 453.592, kg: 2.20462, ml: 1 / 453.592, 'fl oz': 1 / 16, qt: 8.345 / 4, gal: 8.345 };

/** Specific gravity by what the ingredient is called on the colour log. First match wins. */
const SG = [
    [/water/, 1.0],
    [/forton|polymer|acrylic|latex/, 1.06],
    [/fiber|fibre|cemfil|nycon|pva/, 2.68],
    [/pozz|metakaolin|vcas|fume|fly ?ash|slag/, 2.5],
    [/portland|cement/, 3.15],
    [/sand|q-?rok|cowbay|silica/, 2.65],
    [/stone|marble|granite|gravel|chip|aggregate|quartz|limestone|glass/, 2.65]
];
const DEFAULT_SG = { base: 2.65, aggregate: 2.65, additive: 1.1, pigment: 4.5 };

const nameOf = (i) => String(i?.name || '').trim().toLowerCase();
const sgOf = (i, kind) => { const n = nameOf(i); const hit = SG.find(([re]) => re.test(n)); return hit ? hit[1] : DEFAULT_SG[kind]; };
const lbOf = (i, kind) => {
    const raw = kind === 'additive' ? (i?.amount ?? i?.weight) : (i?.weight ?? i?.amount);
    const v = Number(raw), f = TO_LBS[String(i?.unit || 'lbs').trim().toLowerCase()];
    return v > 0 && f ? v * f : 0;
};

const cache = new WeakMap();

/**
 * The weight of one cubic foot of a colour log's mix.
 * @param {object|null} log a colour log as the services hand it out (baseIngredients, additives, aggregates, pigments, castMethod)
 * @returns {{lb:number, from:'recipe'|'typical', method:string, name:string}}
 */
export function mixDensity(log) {
    if (log && cache.has(log)) return cache.get(log);
    const method = log?.castMethod || 'sprayUp';
    const typical = { lb: TYPICAL_LB_PER_CUFT[method] || TYPICAL_LB_PER_CUFT.other, from: 'typical', method, name: String(log?.name || '').trim() };
    if (!log) return typical;
    let out = typical;
    try {
        const base = Array.isArray(log.baseIngredients) ? log.baseIngredients : [];
        const sand = base.filter(i => /sand/.test(nameOf(i))).reduce((s, i) => s + lbOf(i, 'base'), 0);
        if (sand > 0) {
            let lb = 0, vol = 0, water = 0, binder = 0;
            const add = (w, sg) => { if (w > 0 && sg > 0) { lb += w; vol += w / sg; } };
            for (const i of base) {
                const w = lbOf(i, 'base'), n = nameOf(i);
                add(w, sgOf(i, 'base'));
                if (/water/.test(n)) water += w;
                else if (/forton|polymer|acrylic|latex/.test(n)) water += w * 0.5;      // about half of a polymer is water
                else if (/portland|cement|pozz|metakaolin|vcas|fume|fly ?ash|slag/.test(n)) binder += w;
            }
            for (const i of (Array.isArray(log.aggregates) ? log.aggregates : [])) add(lbOf(i, 'aggregate'), sgOf(i, 'aggregate'));
            for (const i of (Array.isArray(log.additives) ? log.additives : [])) {
                if (/fiber|fibre|cemfil|nycon|pva/.test(nameOf(i))) continue;          // the tickets put their own fibres in (below)
                add(lbOf(i, 'additive'), sgOf(i, 'additive'));
            }
            for (const p of (Array.isArray(log.pigments) ? log.pigments : [])) { const pct = Number(p?.pct); if (pct > 0) add(sand * pct / 100, DEFAULT_SG.pigment); }
            add(sand * FIBER_LB_PER_250_SAND / 250, 2.68);
            const wc = binder > 0 ? water / binder : 0;
            const density = vol > 0 ? lb / (vol / (1 - AIR)) * WATER_LB_PER_CUFT : 0;
            if (wc >= 0.2 && wc <= 0.6 && density >= SANE.min && density <= SANE.max) out = { lb: Math.round(density), from: 'recipe', method, name: typical.name };
        }
    } catch { out = typical; }
    cache.set(log, out);
    return out;
}

/** Nearest half pound. */
export const roundHalf = (n) => Math.round(n * 2) / 2;
/** One piece: "1,234.5" */
export const fmtLb = (n) => roundHalf(n).toLocaleString(undefined, { maximumFractionDigits: 1 });
/** A total (casting, job, crate, truck): whole pounds, "12,345" */
export const fmtLbTotal = (n) => Math.round(n).toLocaleString();

/** The colour log a row weighs with: its own, else the job's only one, else none (the typical figure is used). */
export function logFor(logs, colorLogId) {
    const list = Array.isArray(logs) ? logs : [];
    return list.find(l => l && l.id === colorLogId) || (list.length === 1 ? list[0] : null);
}

/**
 * The weight of ONE piece.
 * @returns {{each:number, cuFt:number, density:{lb:number, from:string, method:string, name:string}}|null} null while the piece has no Cu Ft
 */
export function pieceWeight(cuFt, log) {
    const v = Number(cuFt);
    if (!(v > 0)) return null;
    const density = mixDensity(log);
    return { each: roundHalf(v * density.lb), cuFt: v, density };
}

/** Hover text: how the number was reached. */
export function weightTip(w, units = null, borrowed = '') {
    if (!w) return 'Approx. weight needs the Cu Ft of one piece. It is worked out by itself: Cu Ft x the weight of a cubic foot of the mix.';
    const d = w.density;
    const how = d.from === 'recipe'
        ? `worked out from the colour log recipe${d.name ? ` (${d.name})` : ''}`
        : `the typical figure for ${d.method === 'directCast' ? 'a direct-cast' : d.method === 'sprayUp' ? 'a spray-up' : 'this kind of'} mix${d.name ? `: the recipe of ${d.name} could not be used` : ', no colour log picked'}`;
    const total = units != null && units !== 1 ? ` x ${units} pcs = ${fmtLbTotal(w.each * units)} lb` : '';
    const lent = borrowed === 'master' ? ` No Cu Ft here yet: ${w.cuFt} is this type's Cu Ft on the master list.`
        : borrowed === 'castings' ? ` No Cu Ft here yet: ${w.cuFt} is the Cu Ft this type has in the other castings.` : '';
    return `${w.cuFt} cu ft x ${d.lb} lb per cu ft = ${fmtLb(w.each)} lb each${total}. ${d.lb} lb per cu ft is ${how}. Approximate: concrete only, as cast. Worked out by itself, nothing to type.${lent}`;
}
