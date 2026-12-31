/**
 * "Manage lists" for the Color Log (user, 2026-12-31): the names every color log picks from are kept in ONE place,
 * so there are not five ways of writing the same thing. The lists are one row of plant_schedule_settings
 * (key color_log_items); with no row the built-in lists of utils/color-log-items.js are used.
 *
 * Removing or renaming an item never changes a color log that already uses it: the log keeps its text and shows it
 * outlined. The lines the batch ticket reads by name (Sand, Portland, Pozzotive, Forton, Water, Fibers) cannot be
 * removed or renamed here, and the ticket's reading of them does not depend on these lists at all.
 */
import { logger } from '../../utils/logger.js';
import { escapeHtml } from '../../utils/security-utils.js';
import { CL_SECTIONS, CL_LOCKED, clGetItems, clSetItems, clNormItems, clNorm } from '../../utils/color-log-items.js?v=20261231-2';
import { loadSettingRows, setSettingRow } from '../../services/schedule-service.js?v=20261120-1';

/** A test copy sets window.__COLOR_LOG_ITEMS_KEY so a list tried there never becomes the shop's list. */
const storeKey = () => (typeof window !== 'undefined' && window.__COLOR_LOG_ITEMS_KEY) || 'color_log_items';
const UNITS = ['lbs', 'oz', 'g', 'kg', 'ml', 'fl oz', 'qt', 'gal'];
const esc = (v) => escapeHtml(String(v == null ? '' : v));
const attr = (v) => esc(v).replace(/"/g, '&quot;');

let onChange = () => {};
let lastStored = '';        // what the last read of the row said, to tell a real change from a re-read

export function initColorLogLists(opts = {}) {
    if (typeof opts.onChange === 'function') onChange = opts.onChange;
}

/** Read the saved lists and put them in use. True when the lists in use changed. Never throws. */
export async function loadColorLogLists() {
    try {
        const rows = await loadSettingRows([storeKey()]);
        const raw = rows.get(storeKey()) || null;
        const sig = JSON.stringify(clNormItems(raw));
        if (sig === lastStored && sig === JSON.stringify(clGetItems())) return false;
        const changed = sig !== JSON.stringify(clGetItems());
        clSetItems(raw);
        lastStored = sig;
        return changed;
    } catch (err) {
        logger.warn('[color-log-lists] lists not read, the lists in use stay:', err);
        return false;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------------------------------------------
const CSS = `
.pp-cll-overlay { position: fixed; inset: 0; z-index: 10050; background: rgba(15, 23, 42, 0.45); display: flex; align-items: center; justify-content: center; }
.pp-cll-box { background: #fff; color: #0f172a; width: min(900px, 94vw); max-height: 88vh; border-radius: 8px; box-shadow: 0 20px 50px rgba(0,0,0,.3); display: flex; flex-direction: column; font: 13px/1.4 inherit; }
.pp-cll-head { padding: 14px 18px 8px; border-bottom: 1px solid #e2e8f0; }
.pp-cll-head h3 { margin: 0 0 4px; font-size: 17px; }
.pp-cll-head p { margin: 0; color: #475569; font-size: 12.5px; }
.pp-cll-tabs { display: flex; gap: 4px; padding: 10px 18px 0; flex-wrap: wrap; }
.pp-cll-tab { border: 1px solid #cbd5e1; background: #f1f5f9; border-radius: 6px 6px 0 0; padding: 6px 12px; font: inherit; font-weight: 600; cursor: pointer; color: #334155; }
.pp-cll-tab.on { background: #1e293b; color: #fff; border-color: #1e293b; }
.pp-cll-body { padding: 10px 18px; overflow: auto; flex: 1 1 auto; border-top: 1px solid #1e293b; }
.pp-cll-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
.pp-cll-table th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .3px; color: #475569; padding: 4px 6px; }
.pp-cll-table td { padding: 3px 4px; vertical-align: middle; }
.pp-cll-table input, .pp-cll-table select { width: 100%; padding: 5px 6px; border: 1px solid #cbd5e1; border-radius: 4px; font: inherit; background: #fff; color: inherit; min-width: 0; }
.pp-cll-table input:disabled { background: #f1f5f9; color: #334155; font-weight: 600; }
.pp-cll-table input.bad { border-color: #dc2626; background: #fef2f2; }
.pp-cll-x { border: none; background: none; color: #94a3b8; font-size: 17px; cursor: pointer; padding: 2px 8px; border-radius: 4px; }
.pp-cll-x:hover { color: #dc2626; background: #fef2f2; }
.pp-cll-lock { color: #64748b; font-size: 11px; white-space: nowrap; }
.pp-cll-add { margin-top: 8px; border: 1px dashed #94a3b8; background: #f8fafc; color: #334155; border-radius: 4px; padding: 6px 12px; font: inherit; cursor: pointer; color: #334155; }
.pp-cll-note { margin: 8px 0 0; color: #64748b; font-size: 12px; }
.pp-cll-foot { padding: 10px 18px 14px; border-top: 1px solid #e2e8f0; display: flex; align-items: center; gap: 10px; }
.pp-cll-msg { flex: 1 1 auto; color: #b91c1c; font-weight: 600; font-size: 12.5px; }
.pp-cll-btn { border: 1px solid #cbd5e1; background: #fff; color: #0f172a; border-radius: 6px; padding: 7px 16px; font: inherit; font-weight: 600; cursor: pointer; }
.pp-cll-btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
.pp-cll-btn:disabled { opacity: .6; cursor: default; }
`;
function ensureCss() {
    if (document.getElementById('pp-cll-css')) return;
    const st = document.createElement('style');
    st.id = 'pp-cll-css';
    st.textContent = CSS;
    document.head.appendChild(st);
}

let state = null;       // { draft, type, dirty, el }

const isLocked = (type, name) => (CL_LOCKED[type] || []).includes(name);
const draftOf = () => JSON.parse(JSON.stringify(clGetItems()));

function rowHtml(sec, it, i) {
    const locked = isLocked(sec.type, it.name) && !it._new;
    return `<tr data-i="${i}">
        <td><input type="text" data-f="name" value="${attr(it.name)}"${locked ? ' disabled title="The batch ticket reads this name: it cannot be renamed or removed"' : ' placeholder="Name"'}></td>
        ${sec.hasUnit ? `<td><select data-f="unit">${UNITS.map(u => `<option value="${u}"${u === it.unit ? ' selected' : ''}>${u}</option>`).join('')}</select></td>` : ''}
        <td><input type="text" data-f="also" value="${attr((it.also || []).join(', '))}" placeholder="other spellings, with commas"></td>
        ${sec.hasNotes ? `<td><input type="text" data-f="notes" value="${attr((it.notes || []).join(', '))}" placeholder="usual notes, with commas"></td>` : ''}
        <td>${locked ? '<span class="pp-cll-lock">on the ticket</span>' : '<button type="button" class="pp-cll-x" data-x title="Take this item off the list">&times;</button>'}</td>
    </tr>`;
}

function draw() {
    const { draft, type, el } = state;
    const sec = CL_SECTIONS.find(s => s.type === type);
    el.querySelector('.pp-cll-tabs').innerHTML = CL_SECTIONS.map(s =>
        `<button type="button" class="pp-cll-tab${s.type === type ? ' on' : ''}" data-tab="${s.type}">${esc(s.label)} <span style="opacity:.7;font-weight:400">${draft[s.type].length}</span></button>`).join('');
    const extra = type === 'pigment' ? 'Fill Coat offers these pigments too, and the grouts.'
        : type === 'grout' ? 'The Grout list of a color log also offers the pigments.'
        : type === 'base' ? 'The batch ticket prints Sand, Portland, Pozzotive, Forton and Water only. Any other ingredient added here is stored in the color log and counted in Mix Day Totals, but has no line on the ticket.'
        : type === 'additive' ? 'Every additive prints on the batch ticket as a wet additive, except the fibers.' : '';
    el.querySelector('.pp-cll-body').innerHTML = `
        <table class="pp-cll-table">
            <thead><tr>
                <th style="width:${sec.hasNotes ? 26 : 34}%">Name on the list</th>
                ${sec.hasUnit ? '<th style="width:84px">Usual unit</th>' : ''}
                <th>Also read as (not offered)</th>
                ${sec.hasNotes ? '<th style="width:24%">Usual notes</th>' : ''}
                <th style="width:92px"></th>
            </tr></thead>
            <tbody>${draft[type].map((it, i) => rowHtml(sec, it, i)).join('')}</tbody>
        </table>
        <button type="button" class="pp-cll-add" data-add>+ Add an item to ${esc(sec.label)}</button>
        ${extra ? `<p class="pp-cll-note">${esc(extra)}</p>` : ''}`;
}

function addRow() {
    const { draft, type, el } = state;
    const sec = CL_SECTIONS.find(s => s.type === type);
    const it = { name: '', _new: true };
    if (sec.hasUnit) it.unit = type === 'additive' ? 'oz' : type === 'pigment' ? 'g' : 'lbs';
    draft[type].push(it);
    state.dirty = true;
    draw();
    const inputs = el.querySelectorAll('.pp-cll-body input[data-f="name"]');
    const last = inputs[inputs.length - 1];
    if (last) { last.scrollIntoView({ block: 'nearest' }); last.focus(); }
}

/** Something to lose? An added row left empty is nothing. */
function isDirty() {
    if (!state?.dirty) return false;
    const kept = {};
    for (const sec of CL_SECTIONS) kept[sec.type] = state.draft[sec.type].filter(it => String(it.name || '').trim());
    return JSON.stringify(clNormItems(kept)) !== JSON.stringify(clGetItems());
}

function close(force = false) {
    if (!state) return;
    if (!force && isDirty() && !window.confirm('Leave without saving the changes to the lists?')) return;
    document.removeEventListener('keydown', onKey, true);
    state.el.remove();
    state = null;
}
function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

function msg(text) { const m = state?.el.querySelector('.pp-cll-msg'); if (m) m.textContent = text || ''; }

async function save() {
    const { draft, el } = state;
    // empty rows are dropped; a name twice in one list is refused, by name
    for (const sec of CL_SECTIONS) {
        draft[sec.type] = draft[sec.type].filter(it => String(it.name || '').trim());
        const seen = new Map();
        for (const it of draft[sec.type]) {
            for (const n of [it.name, ...(it.also || [])]) {
                const k = clNorm(n);
                if (seen.has(k) && seen.get(k) !== it) {
                    state.type = sec.type; draw();
                    msg(`"${String(n).trim()}" is on the ${sec.label} list twice. Keep it once.`);
                    return;
                }
                seen.set(k, it);
            }
        }
    }
    const clean = clNormItems(draft);
    const btn = el.querySelector('[data-save]');
    btn.disabled = true; msg('');
    try {
        await setSettingRow(storeKey(), { v: 1, ...clean, savedAt: new Date().toISOString() });
    } catch (err) {
        logger.error('[color-log-lists] save failed', err);
        btn.disabled = false;
        msg('Could not save the lists. Nothing was changed. Try again.');
        return;
    }
    clSetItems(clean);
    lastStored = JSON.stringify(clean);
    close(true);
    try { onChange(); } catch (err) { logger.warn('[color-log-lists] redraw after save', err); }
}

/**
 * Open the window on one list. type = a color log list ('base', 'additive', 'aggregate', 'pigment', 'grout';
 * 'fillCoat' opens Pigments). addNew = start with an empty row at the foot, cursor in it.
 */
export async function openColorLogLists(type = 'base', { addNew = false } = {}) {
    if (state) return;
    ensureCss();
    if (await loadColorLogLists()) { try { onChange(); } catch { /* the window still opens */ } }     // somebody else's edit first
    if (state) return;
    const t = type === 'fillCoat' ? 'pigment' : type;
    const el = document.createElement('div');
    el.className = 'pp-cll-overlay';
    el.innerHTML = `
        <div class="pp-cll-box" role="dialog" aria-label="Color Log lists">
            <div class="pp-cll-head">
                <h3>Color Log lists</h3>
                <p>These are the names every color log picks from, and the unit each one starts with. Add an item here once and everybody picks the same spelling.
                   Taking an item off the list does not change the color logs that already use it.</p>
            </div>
            <div class="pp-cll-tabs"></div>
            <div class="pp-cll-body"></div>
            <div class="pp-cll-foot">
                <span class="pp-cll-msg"></span>
                <button type="button" class="pp-cll-btn" data-cancel>Cancel</button>
                <button type="button" class="pp-cll-btn primary" data-save>Save the lists</button>
            </div>
        </div>`;
    state = { draft: draftOf(), type: CL_SECTIONS.some(s => s.type === t) ? t : 'base', dirty: false, el };
    document.body.appendChild(el);
    draw();

    el.addEventListener('mousedown', (e) => { if (e.target === el) close(); });
    el.addEventListener('click', (e) => {
        const tab = e.target.closest('[data-tab]');
        if (tab) { state.type = tab.dataset.tab; msg(''); draw(); return; }
        if (e.target.closest('[data-add]')) { addRow(); return; }
        const x = e.target.closest('[data-x]');
        if (x) {
            const i = parseInt(x.closest('tr').dataset.i, 10);
            state.draft[state.type].splice(i, 1);
            state.dirty = true; msg(''); draw();
            return;
        }
        if (e.target.closest('[data-cancel]')) { close(); return; }
        if (e.target.closest('[data-save]')) { save(); return; }
    });
    const edit = (e) => {
        const f = e.target.dataset?.f;
        const tr = e.target.closest('tr[data-i]');
        if (!f || !tr) return;
        const it = state.draft[state.type][parseInt(tr.dataset.i, 10)];
        if (!it) return;
        if (f === 'name') it.name = e.target.value;
        else if (f === 'unit') it.unit = e.target.value;
        else it[f] = e.target.value.split(',').map(s => s.trim()).filter(Boolean);
        state.dirty = true; msg('');
    };
    el.addEventListener('input', edit);
    el.addEventListener('change', edit);
    document.addEventListener('keydown', onKey, true);
    if (addNew) addRow();
}
