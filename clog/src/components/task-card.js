/**
 * Task Card Component
 * Handles rendering of individual task cards in the schedule grid
 * @module components/task-card
 */

import { getIsEditingUnlocked } from '../core/state.js';
import { invSummaryLine, invSummaryTitle, batchPrintText, invMissingText, layoutConditionText, castingSideText, INV_TYPES_COLLAPSE_AT } from '../utils/inventory-card.js';
import { getActualHours } from './modals/actual-hours-modal.js';
import { RENDERING } from '../config/rendering-constants.js';
import { normalizeDepartmentClass } from '../config/department-config.js';
import { sanitizeDescription } from '../utils/security-utils.js';

/**
 * Build the inner HTML for a task's `.task-details` div. Single source of truth
 * for the planned + (optional) actual-hours display, shared by initial render,
 * smart-update, and the actual-hours-updated DOM patch.
 */
export function buildTaskDetailsHTML(task) {
    let html = '';
    if (task.missingDate) {
        html += '<strong>Date:</strong> Missing<br>';
    }
    const actualHours = getActualHours(task);
    if (actualHours !== null) {
        html += `<strong>Hours:</strong> ${task.hours} | <strong class="actual-hours">Actual:</strong> <span class="actual-hours-value">${actualHours}</span>`;
    } else {
        html += `<strong>Hours:</strong> ${task.hours}`;
    }
    return html;
}

/**
 * Create a task card element
 * @param {Object} task - Task data object
 * @param {string} task.id - Unique task identifier
 * @param {string} task.project - Project name
 * @param {string} task.projectDescription - Project description
 * @param {string} task.description - Task description
 * @param {string} task.department - Department name
 * @param {string} task.dayCounter - Day counter (e.g., "Day 1 of 3")
 * @param {string} task.hours - Hours allocated
 * @param {boolean} task.isManual - Whether this is a manually added task
 * @param {boolean} task.missingDate - Whether the task has a missing date
 * @param {string} rowClass - CSS class for row alignment
 * @param {boolean} [isEditingUnlocked] - Whether editing is unlocked (falls back to state if omitted)
 * @returns {HTMLElement} Task card element
 */
export function createTaskCard(task, rowClass, isEditingUnlocked) {
    if (isEditingUnlocked === undefined) isEditingUnlocked = getIsEditingUnlocked();
    const showHours = task.isSynthetic ? false : RENDERING.shouldShowHours(task.department);
    const isDraggable = task.isManual && isEditingUnlocked;

    const card = document.createElement('div');
    card.className = `task-card ${rowClass} department-${normalizeDepartmentClass(task.department)} ${isDraggable ? '' : 'not-draggable'}`;
    card.dataset.taskId = task.id;

    if (isDraggable) {
        card.draggable = true;
        card.title = 'Drag to move to different date';
    } else {
        card.title = 'Click for options';
    }

    // Task title — prefer the canonical project name from the projects table when
    // the task's project number resolved to one. Cast # renders on its own line.
    const titleDiv = document.createElement('div');
    titleDiv.className = 'task-title';
    // 2026-12-23: named like the folder tab label: the casting's own label text, else its phase, else the project name.
    titleDiv.textContent = task.labelName || task.resolvedProjectName || task.project;
    card.appendChild(titleDiv);

    if (task.resolvedProjectName && task.castingNumber) {
        const castDiv = document.createElement('div');
        castDiv.className = 'task-cast-number';
        castDiv.textContent = `Cast ${task.castingNumber}`;
        // 2026-12-23: the job number beside the cast. The name above can be a phase or a typed label ("East"); the number says whose it is.
        const jobNo = String(task.projectNumber || '').trim();
        if (jobNo) { const noSpan = document.createElement('span'); noSpan.className = 'task-job-number'; noSpan.textContent = jobNo; castDiv.appendChild(noSpan); }
        card.appendChild(castDiv);
    }
    // The casting's description from the Casting Inventory header (2026-11-06), e.g. "LH Broadway".
    if (task.castingDescription) {
        const descDiv = document.createElement('div');
        descDiv.className = 'task-casting-desc';
        descDiv.textContent = task.castingDescription;
        card.appendChild(descDiv);
    }

    // Casting side (A/B) — Cast-department only, rendered when a side has been
    // selected for this task. Stored in task_descriptions.casting_side.
    if (castingSideText(task.castingSide)) {
        const sideDiv = document.createElement('div');
        sideDiv.className = 'task-casting-side';
        sideDiv.textContent = castingSideText(task.castingSide);
        card.appendChild(sideDiv);
    }
    // Special layout condition from the portal's Casting Layout tab (Cast cards; 2026-10-22).
    if (task.department === 'Cast' && layoutConditionText(task)) {
        const condDiv = document.createElement('div');
        condDiv.className = 'task-layout-cond';
        condDiv.textContent = layoutConditionText(task);
        condDiv.title = 'Set in the portal: Casting Layout tab, special condition';
        card.appendChild(condDiv);
    }

    // Project manager (from projects table) — falls back to the Google Sheet
    // description (column C) when the task has no project-number match or the
    // matched project has no PM set. Mirrors how the title falls back from
    // resolvedProjectName to the sheet's project name.
    const projectDescDiv = document.createElement('div');
    projectDescDiv.className = 'project-description';
    projectDescDiv.textContent = task.resolvedProjectManager || task.projectDescription || '';
    card.appendChild(projectDescDiv);

    // Day counter
    const dayCounterDiv = document.createElement('div');
    dayCounterDiv.className = 'task-day-counter';
    dayCounterDiv.textContent = task.dayCounter || '';
    card.appendChild(dayCounterDiv);

    // Cast-department cards linked to a portal casting show explicit "Missing …"
    // placeholders when a readout has no data (instead of hiding the line).
    const isCastCastingLinked = task.department === 'Cast'
        && String(task.projectNumber || '').trim() !== ''
        && String(task.castingNumber || '').trim() !== '';
    const appendBand = (className, text, missing) => {
        const div = document.createElement('div');
        div.className = missing ? `${className} task-missing-data` : className;
        div.textContent = text;
        card.appendChild(div);
    };

    // Pieces count — for tasks linked to a casting in the project portal, show
    // the casting's total inventory pieces (quantity + extras) as a slim band
    // directly below the day counter. Set during load by enrichTasksWithPieces.
    if (task.invSummary && task.invSummary.pcs > 0) {
        const inv = task.invSummary;
        const line = document.createElement('div');
        line.className = 'task-pieces-count task-inv-summary';
        line.textContent = invSummaryLine(inv);
        line.title = invSummaryTitle(inv);
        card.appendChild(line);
        // Pieces per type: open when short, folded behind a "N types" toggle when long.
        const list = document.createElement('div');
        list.className = 'task-inv-types';
        const collapsible = inv.byType.length > INV_TYPES_COLLAPSE_AT;
        if (collapsible) {
            list.classList.add('task-inv-types-collapsed');
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'task-inv-toggle';
            toggle.textContent = `\u25B8 Show ${inv.byType.length} types`;
            toggle.title = 'Show the pieces per type';
            toggle.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                const open = list.classList.toggle('task-inv-types-collapsed') === false;
                toggle.textContent = `${open ? '\u25BE Hide' : '\u25B8 Show'} ${inv.byType.length} types`;
                toggle.title = open ? 'Hide the pieces per type' : 'Show the pieces per type';
            });
            list.appendChild(toggle);
        }
        for (const { type, qty } of inv.byType) {
            const row = document.createElement('div');
            row.className = 'task-inv-type';
            const name = document.createElement('span');
            name.className = 'task-inv-type-name';
            name.textContent = type;
            const n = document.createElement('span');
            n.className = 'task-inv-type-qty';
            n.textContent = String(qty);
            row.append(name, n);
            list.appendChild(row);
        }
        card.appendChild(list);
    } else if (typeof task.piecesCount === 'number' && task.piecesCount > 0) {
        appendBand('task-pieces-count', `${task.piecesCount} pcs`);
    } else if (invMissingText(task)) {
        // Any department of a casting-linked job: say plainly that the portal has no inventory for this cast (2026-10-22).
        appendBand('task-pieces-count task-inv-missing', invMissingText(task), true);
    }

    // Color log title — name(s) of the color log(s) used by this casting's
    // batch tickets. Set during load by enrichTasksWithPieces.
    const colorLogTitle = typeof task.colorLogTitle === 'string' ? task.colorLogTitle.trim() : '';
    if (colorLogTitle || isCastCastingLinked) appendBand('task-section-label', 'Color log');   // a part type can share the log's name
    if (colorLogTitle) {
        appendBand('task-color-log', colorLogTitle);
    } else if (isCastCastingLinked) {
        appendBand('task-color-log', 'Missing color log', true);
    }

    // Cast method — "Spray Up" / "Direct Cast" from the resolved color log(s).
    // Only rendered when a color log exists (the "Missing color log" line
    // covers the no-log case). Set during load by enrichTasksWithPieces.
    const castMethod = typeof task.castMethod === 'string' ? task.castMethod.trim() : '';
    if (castMethod) {
        appendBand('task-cast-method', castMethod);
    } else if (isCastCastingLinked && colorLogTitle) {
        appendBand('task-cast-method', 'Missing cast method', true);
    }

    // Batch count — total batches across the casting's batch tickets
    // (buildBatchPlan summary totals). Set during load by enrichTasksWithPieces.
    if (typeof task.batchCount === 'number' && task.batchCount > 0) {
        appendBand('task-batch-count', `${task.batchCount} ${task.batchCount === 1 ? 'batch' : 'batches'}`);
    } else if (isCastCastingLinked) {
        appendBand('task-batch-count', 'Missing batching', true);
    }

    // Batch tickets still to be printed (Cast cards; from the Releasability Board's Batching Sheets cell).
    if (batchPrintText(task.batchPrintState)) {
        appendBand('task-batch-print', batchPrintText(task.batchPrintState));
    }

    // The shop's tickets are out of date (2026-12-10): the batching changed after the weekly printed them. An orange
    // see-through layer over the WHOLE card with the warning in red, readable from across the shop; a click opens
    // the week print pop-up with this casting ticked (features/week-batch/week-batch-picker.js). The card's own
    // content stays visible underneath (nothing is hidden or folded).
    if (task.batchShopNeed) {
        card.classList.add('task-shop-need');
        const layer = document.createElement('div');
        layer.className = 'task-shop-need-layer';
        layer.dataset.shopNeed = `${String(task.projectNumber || '').trim()}|${String(task.castingNumber || '').trim()}`;
        layer.title = 'The batching changed after these tickets were printed for the shop. Click to print the new tickets.';
        const label = document.createElement('span');
        label.className = 'task-shop-need-text';
        label.textContent = 'NEEDS NEW BATCH TICKETS';
        layer.appendChild(label);
        card.appendChild(layer);
    } else if (task.batchShopUnprinted) {
        // Casts this week or next week and nobody printed its tickets from the weekly yet: a band across the top of
        // the card (2026-12-10). A click opens the week print pop-up.
        const band = document.createElement('div');
        band.className = 'task-shop-unprinted';
        band.dataset.shopNeed = `${String(task.projectNumber || '').trim()}|${String(task.castingNumber || '').trim()}`;
        band.title = 'These batch tickets have not been printed for the shop yet. Click to print.';
        band.textContent = 'NOT PRINTED FOR THE SHOP YET';
        card.insertBefore(band, card.firstChild);
    }

    // Task description
    const descDiv = document.createElement('div');
    descDiv.className = 'task-description';
    if (task.description && task.description.trim()) {
        // Use innerHTML for synthetic Batch/Layout tasks to support <br> tags, textContent for others for safety
        if (task.isSynthetic && RENDERING.shouldUseHtmlDescription(task.department)) {
            descDiv.innerHTML = sanitizeDescription(task.description);
        } else {
            descDiv.textContent = task.description;
        }
    } else {
        descDiv.innerHTML = '<span class="missing-description">Staging Missing</span>';
    }
    card.appendChild(descDiv);

    // Task details (hours) - only for non-Batch/Layout tasks
    if (showHours) {
        const detailsDiv = document.createElement('div');
        detailsDiv.className = 'task-details';
        detailsDiv.dataset.taskId = task.id; // For updating later
        detailsDiv.innerHTML = buildTaskDetailsHTML(task);
        card.appendChild(detailsDiv);
    }

    // Edit buttons (when editing is unlocked)
    if (isEditingUnlocked) {
        const planBtn = document.createElement('button');
        planBtn.className = 'task-plan-btn';
        planBtn.dataset.taskId = task.id;
        planBtn.textContent = 'Plan';
        card.appendChild(planBtn);

        const editBtn = document.createElement('button');
        editBtn.className = 'task-edit-btn';
        editBtn.dataset.taskId = task.id;
        editBtn.textContent = 'Edit';
        card.appendChild(editBtn);
    }

    // Delete button (only for manual tasks when editing is unlocked)
    if (isDraggable) {
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'task-delete-btn';
        deleteBtn.dataset.taskId = task.id;
        deleteBtn.title = 'Delete this manual task';
        deleteBtn.textContent = '🗑️';
        card.appendChild(deleteBtn);
    }

    // Plant Scheduler crew preview — defined on the test site only (src/features/scheduler-crew-preview.js)
    if (typeof window !== 'undefined' && typeof window.__crewDecorate === 'function') { try { window.__crewDecorate(card, task); } catch (_) { /* preview only */ } }
    return card;
}

/**
 * Create a task card placeholder for empty cells
 * @param {string} department - Department name
 * @param {string} dateString - Date in YYYY-MM-DD format
 * @param {string} weekString - Week start date string
 * @param {string} rowClass - CSS class for row alignment
 * @param {boolean} [isEditingUnlocked] - Whether editing is unlocked (falls back to state if omitted)
 * @returns {HTMLElement} Placeholder element
 */
export function createTaskCardPlaceholder(department, dateString, weekString, rowClass, isEditingUnlocked) {
    if (isEditingUnlocked === undefined) isEditingUnlocked = getIsEditingUnlocked();

    const placeholder = document.createElement('div');
    placeholder.className = `task-card-placeholder ${rowClass}${isEditingUnlocked ? ' add-enabled' : ''}`;
    placeholder.dataset.department = department;
    placeholder.dataset.date = dateString;
    placeholder.dataset.week = weekString;

    return placeholder;
}

/**
 * Normalize department class (exposed for backward compatibility)
 * @param {string} dept - Department name
 * @returns {string} Normalized class name
 */
export { normalizeDepartmentClass } from '../config/department-config.js';
