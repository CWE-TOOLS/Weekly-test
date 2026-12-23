/**
 * The name a Releasability Board row shows (2026-12-23), like the folder tab label of its casting:
 *   1. the text typed in the casting's "Folder tab label" box
 *   2. the name of its phase, once the phase has a name of its own
 *   3. the project name from the portal (the schedule's own name when the portal has none)
 * The data service puts 1 or 2 on the row as `labelName`. Display only: the board still finds its rows by
 * job number + cast number, and its search still knows the project name.
 * @module utils/board-row-name
 */

const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();

/** The name shown on the row. */
export function boardRowName(p) {
    return clean(p && p.labelName) || (p && (p.displayName || p.project)) || '';
}

/** The phase tag beside the cast number: left out when the row's name already is the phase. */
export function boardRowPhase(p) {
    const phase = p && p.phaseName;
    return phase && clean(phase) === clean(p.labelName) ? '' : (phase || '');
}
