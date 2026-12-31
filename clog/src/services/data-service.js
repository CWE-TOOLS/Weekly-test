/**
 * Data Service Module
 * Handles data orchestration between Google Sheets and Supabase
 * Merges tasks from both sources and manages task lifecycle
 *
 * @module services/data-service
 *
 * @claude-context
 * @purpose Orchestrate data fetching from multiple sources and merge results
 * @dependencies sheets-service.js, supabase-service.js, state.js, date-utils.js
 * @used-by app-controller.js (initialization), UI components (refresh)
 * @exports fetchAllTasks, refreshData, mergeTaskSources
 * @modifies state.tasks, state.lastSync
 * @events-emitted data-loaded, data-refreshed
 * @events-listened None directly (services are stateless)
 * @key-functions
 *   - fetchAllTasks() - Fetch and merge from all sources
 *   - refreshData() - Manual refresh trigger
 *   - mergeTasks() - Merge Google Sheets + Supabase tasks
 * @data-flow
 *   1. Fetch from Google Sheets (read-only source)
 *   2. Fetch from Supabase (read/write manual tasks)
 *   3. Merge with manual tasks overriding sheets data
 *   4. Calculate aggregates (day counts)
 *   5. Update global state
 *   6. Emit data-loaded event
 */

import { fetchTasks as fetchSheetsTasks } from './sheets-service.js';
import { loadManualTasks, fetchTaskDescriptions } from './supabase-service.js';
import { loadAllProjects } from './projects-service.js';
import { loadCastingsForProjects } from './castings-service.js';
import { loadAllInventoryForProject } from './inventory-service.js';
import { loadBatchTicketsForCastings } from './batch-ticket-service.js';
import { loadColorLogsForProjects } from './color-log-service.js';
import { buildBatchPlan, getColorLogSandLbs, roundSig } from '../utils/batch-calc.js';
import { loadMilestonesForProjects, parseLayoutCondition } from './milestones-service.js';
import { getSpecialBatching } from '../config/special-batching.js';
import { loadWeekBatch, weekPrintedAt, shopNeeds } from '../utils/week-batch-track.js?v=20261210-1';
import { parseDate } from '../utils/date-utils.js';
import { loadSettingRows } from './schedule-service.js';
import { loadBatchRulesMap, rulesSizing } from './batch-rules.js';
import { LAYOUT_DAYS_PREFIX, normLayoutDays, resolveLayoutDays, castDayDates, layoutDayOf, layoutDaysSplit, layoutDaySide, inventoryPieceRows, isBatchDaysNote, batchDaysPrinted, batchDaysChanged } from '../utils/layout-days.js?v=20261203-1';
import { setAllTasks, getAllTasks } from '../core/state.js';

import { logger } from '../utils/logger.js';
import { normalizeProjectName, taskDescCastingKey, taskDescNameKey } from '../utils/ui-utils.js';
import { debug } from '../utils/debug.js';
import { loadPhaseNames, loadTabLabels, pickLabelName, labelNamesAreLocal } from './label-name-service.js';   // 2026-12-23: a NEW file, see its header
import { memoRead, forgetAllReads } from '../utils/db-read-memo.js';   // 2026-12-21: the weekly re-reads a table only after a save to it was announced

/**
 * Race a promise against a timeout
 * @param {Promise} promise - The promise to race
 * @param {number} timeoutMs - Timeout in milliseconds
 * @param {string} source - Name of the data source (for logging)
 * @returns {Promise} The promise result or empty array on timeout
 */
async function fetchWithTimeout(promise, timeoutMs, source) {
    const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => {
            reject(new Error(`${source} fetch timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });

    try {
        return await Promise.race([promise, timeoutPromise]);
    } catch (error) {
        // Re-throw timeout errors
        if (error.message && error.message.includes('timed out')) {
            throw error;
        }
        // Log other errors and re-throw
        logger.error(`❌ ${source} fetch failed:`, error);
        throw error;
    }
}

/**
 * Main data orchestration function
 *
 * Fetches tasks from Google Sheets and Supabase, merges them with manual tasks
 * taking precedence, calculates project day counts, and updates global state.
 *
 * @param {boolean} [suppressEvents=false] - If true, don't emit events during state update
 * @returns {Promise<Array>} Combined array of all tasks from both sources
 * @throws {Error} If fetching from either data source fails
 *
 * @example
 * // Normal fetch (emits events)
 * const tasks = await fetchAllTasks();
 *
 * @example
 * // Fetch without emitting events
 * const tasks = await fetchAllTasks(false);
 */
export async function fetchAllTasks(suppressEvents = false, opts = undefined) {
    // opts (2026-12-08): { force: true } = the Refresh Data button — read the schedule itself, no saved copy of any age;
    // { skipLocal: true } = another screen pressed it — skip only this browser's short-lived copy.
    const sheetOpts = opts && (opts.force === true || opts.skipLocal === true) ? { force: opts.force === true, skipLocal: opts.skipLocal === true } : undefined;
    if (sheetOpts) forgetAllReads();   // Refresh Data (here or on another screen): read everything again
    debug.log('[Startup] Starting fetchAllTasks');
    debug.time('[Startup] fetchAllTasks');

    try {
        // Fetch Google Sheets data, Supabase manual tasks, and task descriptions in parallel for faster loading
        // Google Sheets has a 45s timeout, Supabase has 15s timeout to prevent infinite hanging
        logger.info('🚀 Starting parallel data fetch...');
        debug.log('[Startup] Starting parallel data fetch (Google Sheets + Supabase manual tasks + Task descriptions)');
        debug.time('[Startup] Parallel data fetch');
        const startTime = performance.now();

        debug.log('[Startup] Starting Google Sheets fetch');
        debug.time('[Startup] Google Sheets fetch');
        debug.log('[Startup] Starting Supabase manual tasks fetch');
        debug.time('[Startup] Supabase manual tasks fetch');
        debug.log('[Startup] Starting Supabase task descriptions fetch');
        debug.time('[Startup] Supabase task descriptions fetch');

        const [sheetsTasks, manualTasks, taskDescriptions, projects] = await Promise.all([
            fetchWithTimeout(fetchSheetsTasks(sheetOpts), 45000, 'Google Sheets'),
            fetchWithTimeout(memoRead('manualTasks', ['weekly_tasks'], null, () => loadManualTasks()), 15000, 'Supabase'),
            fetchWithTimeout(memoRead('taskDescriptions', ['task_descriptions'], null, () => fetchTaskDescriptions()), 15000, 'Supabase task descriptions'),
            fetchWithTimeout(memoRead('projects', ['projects'], null, () => loadAllProjects()), 15000, 'Supabase projects')
        ]);

        debug.timeEnd('[Startup] Google Sheets fetch');
        debug.timeEnd('[Startup] Supabase manual tasks fetch');
        debug.timeEnd('[Startup] Supabase task descriptions fetch');
        debug.timeEnd('[Startup] Parallel data fetch');

        const fetchTime = (performance.now() - startTime).toFixed(0);
        logger.info(`✅ Parallel data fetch complete in ${fetchTime}ms`);
        logger.info(`   Sheets: ${sheetsTasks.length} tasks, Supabase: ${manualTasks.length} tasks, Descriptions: ${taskDescriptions.size} entries, Projects: ${projects.length}`);

        // Merge tasks, with manual tasks taking precedence for same ID
        debug.log('[Startup] Starting task merge');
        debug.time('[Startup] Task merge');
        const allTasks = mergeTasks(sheetsTasks, manualTasks);
        debug.timeEnd('[Startup] Task merge');

        // Merge task descriptions from Supabase into all tasks
        debug.log('[Startup] Starting description merge');
        debug.time('[Startup] Description merge');
        mergeTaskDescriptions(allTasks, taskDescriptions);
        // Casting side is only ever entered on the Cast row, but it's a
        // property of the casting itself — so Demold tasks for the same
        // (project, casting #) share that side and should show it too. Mirror
        // the board-print renderer's sideByKey trick: index Cast sides, then
        // back-fill onto Demold rows that match. After this, task-card.js's
        // existing castingSide-aware badge renders on Demold cards automatically.
        propagateCastingSideToDemold(allTasks);
        debug.timeEnd('[Startup] Description merge');

        // Resolve project names from the projects table by project_number
        enrichTasksWithProject(allTasks, projects);

        // For tasks linked to a casting in the project portal, attach the
        // casting's total inventory pieces (qty + extras). Non-fatal: on any
        // failure the schedule still renders without pieces counts.
        debug.log('[Startup] Starting pieces enrichment');
        debug.time('[Startup] Pieces enrichment');
        await enrichTasksWithPieces(allTasks);
        debug.timeEnd('[Startup] Pieces enrichment');

        // Calculate day counts
        debug.log('[Startup] Starting day count calculation');
        debug.time('[Startup] Day count calculation');
        calculateProjectDayCounts(allTasks);
        debug.timeEnd('[Startup] Day count calculation');

        // Update state with fetched tasks (will emit 'tasks:loaded' event unless suppressed)
        debug.log('[Startup] Starting state update');
        debug.time('[Startup] State update');
        setAllTasks(allTasks, suppressEvents);
        debug.timeEnd('[Startup] State update');

        debug.log('[Startup] Emitting TASKS_LOADED event');
        debug.timeEnd('[Startup] fetchAllTasks');
        return allTasks;
    } catch (error) {
        debug.timeEnd('[Startup] fetchAllTasks');
        logger.error('❌ Failed to fetch tasks:', error);

        // On timeout or fetch failure, keep existing data
        const existingTasks = getAllTasks();

        if (existingTasks && existingTasks.length > 0) {
            logger.warn('⚠️ Keeping existing data due to fetch failure');
            // Don't update state - keep what we have
            throw error; // Re-throw so caller knows it failed
        } else {
            // No existing data, set empty but still throw
            setAllTasks([], suppressEvents);
            throw error;
        }
    }
}

/**
 * Merge tasks from Google Sheets and Supabase
 *
 * Combines tasks from both sources, with manual tasks taking precedence
 * when IDs conflict. This allows manual tasks to override sheet data.
 *
 * @param {Array<Object>} sheetsTasks - Tasks from Google Sheets
 * @param {Array<Object>} manualTasks - Manual tasks from Supabase
 * @returns {Array<Object>} Merged tasks array with no duplicates
 *
 * @example
 * const sheetsTasks = [{id: '1', project: 'A'}, {id: '2', project: 'B'}];
 * const manualTasks = [{id: '1', project: 'A-Modified'}];
 * const merged = mergeTasks(sheetsTasks, manualTasks);
 * // Result: [{id: '1', project: 'A-Modified'}, {id: '2', project: 'B'}]
 */
export function mergeTasks(sheetsTasks, manualTasks) {
    const manualTaskIds = new Set(manualTasks.map(t => t.id));
    return [...sheetsTasks.filter(t => !manualTaskIds.has(t.id)), ...manualTasks];
}

/**
 * Merge task descriptions from Supabase into task objects
 *
 * Updates tasks with descriptions from the task_descriptions table by matching
 * project, department, and day_number. Manual tasks already have descriptions
 * and are skipped.
 *
 * IMPORTANT: Preserves exact project names (no trimming) when matching.
 *
 * @param {Array<Object>} tasks - Array of task objects to update (modified in-place)
 * @param {Map<string, {description: string, castingSide: string|null}>} descriptionsMap
 *   Map keyed by "project|department|day_number". Each entry carries the
 *   description override plus the optional casting side (Cast-department only).
 * @modifies {Array<Object>} tasks - Adds description and castingSide to each task
 *
 * @example
 * const tasks = [{project: 'Project A', department: 'Mill 1', dayNumber: '1'}];
 * const descriptions = new Map([
 *   ['Project A|Mill 1|1', { description: 'Task description', castingSide: null }]
 * ]);
 * mergeTaskDescriptions(tasks, descriptions);
 */
// Per-(project, casting, department) day index for the given task list — mirrors
// sheets-service computeDayNumbers so the indices match what Staging writes. Computed
// here (not read off task.castingDayNumber) so the weekly merge is robust even when the
// shared task cache still holds tasks parsed before castingDayNumber existed.
function computeCastingDayMap(tasks) {
    const groups = new Map();
    for (const t of tasks) {
        if (t.isManual) continue;
        const proj = (t.projectNumber || '').toString().trim();
        const cast = (t.castingNumber || '').toString().trim();
        if (!proj || !cast || !t.department) continue;
        const key = `${proj}|${cast}|${t.stagingDepartment || t.department}`;   // a task moved to another team's column keeps its staging day
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
    }
    const dayByTask = new Map();
    // Tasks from the Plant Scheduler carry the Staging-tab day they were imported from (numbered over the
    // whole live list); that day wins over a recount, which would start at 1 with the scheduler's first row.
    for (const t of tasks) if (!t.isManual && t.stagingDayNumber) dayByTask.set(t, String(t.stagingDayNumber));
    for (const list of groups.values()) {
        list.sort((a, b) => {
            const da = Date.parse(a.date) || 0;
            const db = Date.parse(b.date) || 0;
            if (da !== db) return da - db;
            const ai = parseInt((a.id || '').replace('task-', ''), 10) || 0;
            const bi = parseInt((b.id || '').replace('task-', ''), 10) || 0;
            return ai - bi;
        });
        list.forEach((t, idx) => { if (!dayByTask.has(t)) dayByTask.set(t, String(idx + 1)); });
    }
    return dayByTask;
}

export function mergeTaskDescriptions(tasks, descriptionsMap) {
    let matchedCount = 0;
    let skippedManualCount = 0;
    let missingCount = 0;

    // Per-casting day index, computed locally so the merge doesn't depend on cached tasks
    // already carrying castingDayNumber. Same ordering as sheets-service computeDayNumbers.
    const castingDayByTask = computeCastingDayMap(tasks);

    tasks.forEach(task => {
        // Skip manual tasks - they already have descriptions from weekly_tasks table
        if (task.isManual) {
            skippedManualCount++;
            return;
        }

        // Prefer the casting-aware key (a description pinned to this casting's day);
        // fall back to the legacy name+global-day key for rows not yet upgraded.
        const pnum = (task.projectNumber || '').toString().trim();
        const cnum = (task.castingNumber || '').toString().trim();
        const cday = castingDayByTask.get(task) || (task.castingDayNumber || '').toString().trim();
        // Keep the task object consistent so a later weekly-card edit (saveToStaging)
        // writes a casting-aware row rather than a legacy one when the cache is stale.
        if (cday) task.castingDayNumber = cday;

        let entry = null;
        if (pnum && cnum && cday) {
            entry = descriptionsMap.get(taskDescCastingKey(pnum, cnum, task.stagingDepartment || task.department, cday));
        }
        if (!entry) {
            entry = descriptionsMap.get(taskDescNameKey(task.project, task.stagingDepartment || task.department, task.dayNumber));
        }

        if (entry) {
            task.description = entry.description;
            task.castingSide = entry.castingSide;
            matchedCount++;
        } else {
            // No description found - set to empty string (graceful fallback)
            task.description = task.description || '';
            task.castingSide = null;
            missingCount++;
        }
    });

    logger.info(`📝 Description merge complete: ${matchedCount} matched, ${skippedManualCount} manual tasks skipped, ${missingCount} not found`);

    // Log sample of missing descriptions for debugging (limit to 5)
    if (missingCount > 0) {
        const missingTasks = tasks.filter(t => !t.isManual && !t.description).slice(0, 5);
        if (missingTasks.length > 0) {
            logger.debug('Sample tasks with missing descriptions:', missingTasks.map(t => ({
                project: t.project,
                department: t.department,
                dayNumber: t.dayNumber,
                key: `${t.project}|${t.department}|${t.dayNumber}`
            })));
        }
    }
}

/**
 * Back-fill `castingSide` on Demold tasks from the matching Cast task's side.
 *
 * The task_descriptions table is keyed by (project, department, day_number),
 * so when the user marks Side A/B on a Cast row only the Cast row gets the
 * casting_side. Demold rows for the same physical casting end up with no
 * side and the on-card "Side A/B" badge doesn't render. Side is a property
 * of the casting, not of the day, so it's safe to copy across.
 *
 * Match key is (projectNumber || project) + castingNumber — same composite
 * the board-print renderer uses to resolve sides. Manual tasks carry no
 * castingNumber, so Demolds without one fall back to a project-name-only
 * match, taken only when every sided Cast row with that name agrees. Tasks
 * that already have a side set are left alone; this only fills in nulls.
 *
 * @param {Array<Object>} tasks
 */
function propagateCastingSideToDemold(tasks) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;

    const keyFor = (t) => {
        const proj = (t.projectNumber && String(t.projectNumber).trim())
            || String(t.project || '').trim();
        const cast = String(t.castingNumber || '').trim();
        if (!proj || !cast) return null;
        return `${proj.toLowerCase()}|${cast.toLowerCase()}`;
    };

    // Build (project|castingNumber) -> side index from Cast tasks. First Cast
    // row to claim the key wins, which matches the board-print renderer's
    // semantics (sides shouldn't disagree across rows of the same casting).
    const sideByCasting = new Map();
    // Name-only fallback for manual tasks (no castingNumber → composite key
    // can never match). A name maps to a side only while every sided Cast row
    // sharing it agrees; a conflict poisons the entry (null) so we never guess.
    const sideByName = new Map();
    for (const t of tasks) {
        if (t.department !== 'Cast') continue;
        if (t.castingSide !== 'A' && t.castingSide !== 'B') continue;
        const k = keyFor(t);
        if (k && !sideByCasting.has(k)) sideByCasting.set(k, t.castingSide);
        const name = String(t.project || '').trim().toLowerCase();
        if (name) {
            if (!sideByName.has(name)) sideByName.set(name, t.castingSide);
            else if (sideByName.get(name) !== t.castingSide) sideByName.set(name, null);
        }
    }
    if (sideByCasting.size === 0 && sideByName.size === 0) return;

    let filled = 0;
    for (const t of tasks) {
        if (t.department !== 'Demold') continue;
        if (t.castingSide === 'A' || t.castingSide === 'B') continue;
        const k = keyFor(t);
        let side = k ? sideByCasting.get(k) : null;
        if (!side && !String(t.castingNumber || '').trim()) {
            const name = String(t.project || '').trim().toLowerCase();
            if (name) side = sideByName.get(name) || null;
        }
        if (side) {
            t.castingSide = side;
            filled++;
        }
    }
    if (filled > 0) {
        logger.info(`📍 Propagated casting side to ${filled} Demold task(s) from matching Cast rows.`);
    }
}

/**
 * Resolve canonical project names from the Supabase `projects` table.
 *
 * For each task whose `projectNumber` (sheet column H) matches a row in
 * `projects.project_number`, sets `task.resolvedProjectName` to
 * `projects.project_name` and `task.resolvedProjectManager` to `projects.pm`.
 * The original `task.project` (sheet name) is preserved so other lookups
 * keyed on it (e.g. task_descriptions) keep working.
 *
 * @param {Array<Object>} tasks - All tasks (modified in-place)
 * @param {Array<Object>} projects - Rows from the `projects` table
 */
export function enrichTasksWithProject(tasks, projects) {
    const byNumber = new Map();
    for (const p of projects || []) {
        const num = String(p.project_number || '').trim();
        if (num) byNumber.set(num, p);
    }

    let matched = 0;
    for (const task of tasks) {
        const num = String(task.projectNumber || '').trim();
        if (!num) continue;
        const project = byNumber.get(num);
        if (project && project.project_name) {
            task.resolvedProjectName = project.project_name;
            matched++;
        }
        if (project && typeof project.pm === 'string' && project.pm.trim()) {
            task.resolvedProjectManager = project.pm.trim();
        }
    }

    logger.info(`🔗 Project linking: ${matched} tasks matched to projects table (of ${tasks.length} total)`);
}

const CAST_METHOD_LABELS = {
    sprayUp: 'Spray Up',
    directCast: 'Direct Cast',
    other: 'Other'
};

/** Display label for a color log's cast method — matches the portal's radio labels. */
function formatCastMethod(castMethod) {
    if (!castMethod) return '';
    return CAST_METHOD_LABELS[castMethod] || String(castMethod);
}

/**
 * Attach a pieces count to tasks that are linked to a casting in the project
 * portal. A task is "casting-linked" when it carries both a projectNumber and a
 * castingNumber (sheet columns H/I). The lookup chain is:
 *   (project_number, casting_number) -> project_castings.id -> casting_inventory
 * and pieces = SUM(quantity + extras) across the casting's inventory rows —
 * mirroring the "X pcs" total shown on the project-portal casting cards.
 *
 * Sets `task.piecesCount` (number) only when the linked casting has inventory.
 *
 * The same pass (reusing the one bulk castings query) also stamps, on
 * Cast-department tasks only:
 *   - `task.colorLogTitle` (string) — unique resolved color log names for the
 *     casting's batch tickets, joined with " / "; falls back to the project's
 *     first color log when the casting has no tickets yet.
 *   - `task.castMethod` (string) — display label(s) for the resolved log(s)'
 *     cast method ("Spray Up" / "Direct Cast", matching the portal's labels),
 *     unique values joined with " / ".
 *   - `task.batchCount` (number) — sum of buildBatchPlan(...).summary.total
 *     across the casting's batch tickets (portal batch-ticket math).
 *
 * Resilient by design: any failure is logged and swallowed so a Supabase hiccup
 * never blocks the weekly schedule from rendering.
 *
 * @param {Array<Object>} tasks - All tasks (modified in-place)
 */
export async function enrichTasksWithPieces(tasks) {
    try {
        // Candidates: tasks linked to a casting (both project# and casting#).
        const linked = (tasks || []).filter(t =>
            String(t.projectNumber || '').trim() && String(t.castingNumber || '').trim()
        );
        if (linked.length === 0) return;

        // Resolve (project#, casting#) -> casting id via one bulk castings query.
        const projectNumbers = [...new Set(linked.map(t => String(t.projectNumber).trim()))];
        const pnKey = [...projectNumbers].sort();   // what the kept answers below were asked for
        const castings = await memoRead('castings', ['project_castings'], pnKey, () => loadCastingsForProjects(projectNumbers));
        if (!castings || castings.length === 0) return;

        const idByKey = new Map();
        const sideById = new Map();   // the casting's own Side A/B (project_castings.casting_side)
        const descById = new Map();   // the casting's description from the Casting Inventory header (2026-11-06)
        const phaseIdById = new Map();   // the casting's phase (2026-12-23: the card is named like the folder tab label)
        for (const c of castings) {
            const key = `${String(c.project_number || '').trim()}|${String(c.casting_number || '').trim()}`;
            if (c.id) idByKey.set(key, c.id);
            if (c.id && ['A', 'B', 'AB'].includes(c.casting_side)) sideById.set(c.id, c.casting_side);
            if (c.id && String(c.description || '').trim()) descById.set(c.id, String(c.description).trim());
            if (c.id && c.phase_id) phaseIdById.set(c.id, c.phase_id);
        }

        // Only fetch inventory for castings actually referenced by a task in view.
        const referencedIds = new Set();
        for (const t of linked) {
            const id = idByKey.get(`${String(t.projectNumber).trim()}|${String(t.castingNumber).trim()}`);
            if (id) referencedIds.add(id);
        }
        if (referencedIds.size === 0) return;

        // Sum quantity + extras per casting (same formula as the portal "pcs"
        // total). Batch tickets + color logs load in parallel — they feed the
        // color-log-title / batch-count enrichment below.
        // batchRulesByProject (2026-11-25): jobs with their own batching rules (portal: Batch Tickets, Job Batching)
        // weekBatch (2026-12-10): what the weekly printed for the shop, and which castings' batching changed since
        const idKey = [...referencedIds].sort();
        // phaseNames + tabLabels (2026-12-23): the card's top line follows the folder tab label: the text typed for the
        // casting, else its phase name, else the project name. A failed read leaves the project name on the cards.
        const [inventoryByCasting, ticketsByCasting, colorLogsByProject, batchRulesByProject, milestones, weekBatch, phaseNames, tabLabels] = await Promise.all([
            memoRead('inventory', ['casting_inventory'], idKey, () => loadAllInventoryForProject([...referencedIds])),
            memoRead('batchTickets', ['batch_tickets'], idKey, () => loadBatchTicketsForCastings([...referencedIds])),
            memoRead('colorLogs', ['color_logs'], pnKey, () => loadColorLogsForProjects(projectNumbers)),
            memoRead('batchRules', ['plant_schedule_settings'], pnKey, () => loadBatchRulesMap(projectNumbers)).catch(err => { logger.error('[data-service] batch rules load failed (non-fatal):', err); return new Map(); }),
            memoRead('milestones', ['casting_milestones'], pnKey, () => loadMilestonesForProjects(projectNumbers)).catch(err => { logger.error('[data-service] milestones load failed (non-fatal):', err); return { byCasting: new Map(), touched: new Set() }; }),
            memoRead('weekBatch', ['plant_schedule_settings'], idKey, () => loadWeekBatch([...referencedIds])).catch(err => { logger.error('[data-service] week batch records load failed (non-fatal):', err); return { printed: new Map(), need: new Map() }; }),
            (phaseIdById.size ? memoRead('phaseNames', ['project_phases'], pnKey, () => loadPhaseNames(projectNumbers)) : Promise.resolve(new Map())).catch(err => { logger.error('[data-service] phase names load failed (non-fatal):', err); return new Map(); }),
            (labelNamesAreLocal() ? loadTabLabels() : memoRead('tabLabels', ['plant_schedule_settings'], null, () => loadTabLabels())).catch(err => { logger.error('[data-service] folder tab label texts load failed (non-fatal):', err); return { read: false, rows: new Map() }; })
        ]);
        // Per-casting inventory summary (2026-10-21): the portal's title-block line
        // "N types · pcs · cu ft · ff sq ft" plus the pieces per type (qty + extras), in inventory order.
        const piecesById = new Map();
        const invSummaryById = new Map();
        const blank = (v) => v === null || v === undefined || v === '';
        for (const [castingId, rows] of inventoryByCasting) {
            const list = rows || [];
            const units = (r) => (parseInt(r.quantity, 10) || 0) + (parseInt(r.extras, 10) || 0);
            const total = list.reduce((sum, r) => sum + units(r), 0);
            if (total > 0) piecesById.set(castingId, total);
            if (!list.length) continue;
            const byType = new Map();
            for (const r of list) {
                const name = String(r.type || '').trim() || '(no type)';
                byType.set(name, (byType.get(name) || 0) + units(r));
            }
            invSummaryById.set(castingId, {
                types: list.length,
                pcs: total,
                cuFt: roundSig(list.reduce((s, r) => s + (Number(r.cu_ft) || 0) * units(r), 0), 2),
                ff: roundSig(list.reduce((s, r) => s + (Number(r.ff_sq_ft) || 0) * units(r), 0), 2),
                cuFtComplete: list.every(r => !blank(r.cu_ft)),
                ffComplete: list.every(r => !blank(r.ff_sq_ft)),
                byType: [...byType].map(([type, qty]) => ({ type, qty }))
            });
        }
        // Cast days (2026-11-20): a casting the portal has SPLIT over its Cast days (Casting Inventory or Casting
        // Layout tab) shows, on each day's Cast card, only the pieces of that day (and that day's side). The day
        // number is the place of the card's date among the casting's Cast cards. A casting nobody split keeps the
        // whole inventory on every day. DEMOLD MIMICS CAST: the n-th Demold day carries what Cast day n cast; when
        // Demold has fewer days than Cast, its last day carries the rest.
        const isoOf = (v) => { const d = parseDate(v); return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : ''; };
        const wbToday = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
        // the end of NEXT week (its Sunday): "not printed for the shop yet" is shown for this week and next week only
        const wbWindowEnd = (() => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7) + 13); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
        const castDatesById = new Map();          // casting id -> its Cast days, sorted
        const demoldDatesById = new Map();        // casting id -> its Demold days, sorted
        for (const t of linked) {
            if (t.department !== 'Cast' && t.department !== 'Demold') continue;
            const id = idByKey.get(`${String(t.projectNumber).trim()}|${String(t.castingNumber).trim()}`);
            const iso = id ? isoOf(t.date) : '';
            if (!iso) continue;
            const map = t.department === 'Cast' ? castDatesById : demoldDatesById;
            if (!map.has(id)) map.set(id, []);
            map.get(id).push({ iso, day: t.castingDayNumber });   // the card's Staging-tab day: the split's Day n is that card
        }
        for (const [id, cards] of castDatesById) castDatesById.set(id, castDayDates(cards));
        for (const [id, cards] of demoldDatesById) demoldDatesById.set(id, castDayDates(cards));
        const daysCfgById = new Map();            // casting id -> its stored split (only castings with 2+ Cast days are asked for)
        const dayAccById = new Map();             // SPLIT castings only: casting id -> one tally per cast day
        /** The inventory summary of cast days from..to of a split casting (one day, or several on one Demold day). */
        const sumOfDays = (id, from, to) => {
            const acc = dayAccById.get(id);
            if (!acc) return null;
            const rows = new Set(), byType = new Map();
            let pcs = 0, cu = 0, ff = 0, noCu = false, noFf = false;
            for (let d = from; d <= to && d <= acc.length; d++) {
                const a = acc[d - 1];
                a.rows.forEach(r => rows.add(r));
                pcs += a.pcs; cu += a.cu; ff += a.ff;
                noCu = noCu || a.noCu; noFf = noFf || a.noFf;
                for (const [type, qty] of a.byType) byType.set(type, (byType.get(type) || 0) + qty);
            }
            return {
                types: rows.size, pcs, cuFt: roundSig(cu, 2), ff: roundSig(ff, 2),
                cuFtComplete: !noCu, ffComplete: !noFf,
                byType: [...byType].map(([type, qty]) => ({ type, qty })),
                day: to > from ? { n: from, to, of: acc.length } : { n: from, of: acc.length }
            };
        };
        try {
            const multi = [...castDatesById].filter(([, dates]) => dates.length > 1).map(([id]) => id);
            if (multi.length) {
                const dayKeys = multi.map(id => LAYOUT_DAYS_PREFIX + id);
                const rows = await memoRead('layoutDays', ['plant_schedule_settings'], [...dayKeys].sort(), () => loadSettingRows(dayKeys));
                // read against the inventory as it is now: each row keeps its numbers per day (a renamed type, reordered rows)
                for (const [k, v] of rows) { const id = k.slice(LAYOUT_DAYS_PREFIX.length); daysCfgById.set(id, resolveLayoutDays(v, inventoryByCasting.get(id) || [])); }
            }
            for (const [id, cfg] of daysCfgById) {
                const nDays = castDatesById.get(id).length;
                if (!layoutDaysSplit(cfg, nDays)) continue;
                const acc = Array.from({ length: nDays }, () => ({ rows: new Set(), pcs: 0, cu: 0, ff: 0, noCu: false, noFf: false, byType: new Map() }));
                for (const { key, row } of inventoryPieceRows(inventoryByCasting.get(id) || [])) {
                    const a = acc[layoutDayOf(cfg, key, nDays) - 1];
                    a.rows.add(row); a.pcs++;
                    a.cu += Number(row.cu_ft) || 0; a.ff += Number(row.ff_sq_ft) || 0;
                    if (blank(row.cu_ft)) a.noCu = true;
                    if (blank(row.ff_sq_ft)) a.noFf = true;
                    const name = String(row.type || '').trim() || '(no type)';
                    a.byType.set(name, (a.byType.get(name) || 0) + 1);
                }
                dayAccById.set(id, acc);
            }
        } catch (err) {
            logger.error('[data-service] cast-day split load failed (non-fatal):', err);
        }
        // Batch tickets that still have to be printed (2026-10-21), from the Releasability Board's
        // Batching Sheets cell: never printed (jobs on the board format only) or printed, then the
        // Casting Inventory changed enough that the tickets come out different.
        const INV_CHANGED_NOTE = 'Casting Inventory changed after this was printed — print it again';
        const batchPrintById = new Map();
        const batchPrintedDaysById = new Map();     // split casting printed day by day: casting id -> the days printed so far
        const batchChangedDaysById = new Map();     // ... -> the days whose tickets changed after printing (2026-12-03)
        for (const castingId of referencedIds) {
            const project = (castings.find(c => c.id === castingId) || {}).project_number;
            if (!milestones.touched.has(String(project || '').trim())) continue;
            const row = milestones.byCasting.get(castingId)?.get('Batching Sheets') || null;
            if (!row || row.status === 'red') batchPrintById.set(castingId, 'unprinted');
            else if (row.status === 'orange' && (row.note === INV_CHANGED_NOTE || row.note === 'Batch tickets changed after this was printed — print it again')) batchPrintById.set(castingId, 'reprint');
            else if (row.status === 'orange' && isBatchDaysNote(row.note)) {
                batchPrintedDaysById.set(castingId, new Set(batchDaysPrinted(row.note)));
                const changed = batchDaysChanged(row.note);
                if (changed.length) batchChangedDaysById.set(castingId, new Set(changed));
            }
        }

        // Per-casting color log title + batch count, mirroring the portal's
        // batch-ticket math (buildBatchPlan over each ticket's cu ft, scaled
        // by the resolved color log's sand weight). Log resolution here is the
        // simplified board priority: ticket.colorLogId -> project's first log.
        const projectByCastingId = new Map();
        for (const c of castings) {
            if (c.id) projectByCastingId.set(c.id, String(c.project_number || '').trim());
        }
        const batchInfoById = new Map();
        const batchInfoByDay = new Map();        // SPLIT castings: casting id -> Map(cast day -> that day's tickets' info)
        const ticketDay = (t) => (parseInt(t && t.castDay, 10) > 1 ? parseInt(t.castDay, 10) : 1);
        for (const castingId of referencedIds) {
          // Batch tickets per cast day (2026-11-20): a casting split over its cast days has one ticket set per day.
          // Not split: its Day 1 tickets, as always (a ticket an old split left on a later day is not counted).
          const allTickets = ticketsByCasting.get(castingId) || [];
          const nSplitDays = (dayAccById.has(castingId) && !getSpecialBatching(projectByCastingId.get(castingId))) ? dayAccById.get(castingId).length : 0;
          const ticketSets = nSplitDays
              ? [[0, allTickets.filter(t => ticketDay(t) <= nSplitDays)], ...Array.from({ length: nSplitDays }, (_, i) => [i + 1, allTickets.filter(t => ticketDay(t) === i + 1)])]
              : [[0, allTickets.filter(t => ticketDay(t) === 1)]];
          for (const [dayKey, tickets] of ticketSets) {
            try {
                const projectLogs = colorLogsByProject.get(projectByCastingId.get(castingId)) || [];
                const logById = new Map(projectLogs.map(l => [l.id, l]));
                // Projects batched on a dedicated page plan with their own sizing, so the
                // count shown on the board matches that page (config/special-batching.js).
                // A job batched on the regular tab with its own rules (batch sizes, face thickness, layers) plans with those.
                const sizing = getSpecialBatching(projectByCastingId.get(castingId))?.sizing
                    || rulesSizing(batchRulesByProject.get(String(projectByCastingId.get(castingId) ?? '').trim()) || null);

                const names = [];
                const methods = [];
                const addMethod = (log) => {
                    const label = formatCastMethod(log?.castMethod);
                    if (label && !methods.includes(label)) methods.push(label);
                };
                let batchTotal = 0;
                if (tickets.length > 0) {
                    for (const ticket of tickets) {
                        // Resolve the ticket's log: explicit colorLogId, else first project log.
                        const log = (ticket.colorLogId && logById.get(ticket.colorLogId)) || projectLogs[0] || null;
                        if (log?.name && !names.includes(log.name)) names.push(log.name);
                        addMethod(log);

                        // Same guards as the portal preview: no cu ft or no sand weight -> no plan.
                        const totalCuFt = parseFloat(ticket.cuFt);
                        if (!totalCuFt || totalCuFt <= 0) continue;
                        const sandLbs = getColorLogSandLbs(log);
                        if (!sandLbs) continue;
                        const plan = buildBatchPlan({
                            totalCuFt,
                            faceSqFt: parseFloat(ticket.faceSqFt) || 0,
                            cuFtPer250: parseFloat(ticket.cuFtPer250) || 4.28,
                            castMethod: log?.castMethod || 'sprayUp',
                            colorLogSandLbs: sandLbs,
                            manualOverrides: ticket.batchAssignments,
                            sizing
                        });
                        batchTotal += plan?.summary?.total || 0;
                        // Jane Street page, "Extra Face Mix batch" ticked (2026-12-03): one more batch than the plan.
                        // The tick rides in that page's stamp inside batch_assignments.
                        if (plan?.summary?.total && Array.isArray(ticket.batchAssignments)
                            && ticket.batchAssignments.some(a => a && a.meta === 'jane-street-batching-page' && a.extraFace)) batchTotal += 1;
                    }
                } else if (projectLogs[0]) {
                    // No tickets yet — still show which color log the casting would use.
                    if (projectLogs[0].name) names.push(projectLogs[0].name);
                    addMethod(projectLogs[0]);
                }
                const infoOut = {
                    colorLogTitle: names.join(' / '),
                    castMethod: methods.join(' / '),
                    batchCount: batchTotal,
                    hasTickets: tickets.length > 0
                };
                if (dayKey === 0) batchInfoById.set(castingId, infoOut);
                else { if (!batchInfoByDay.has(castingId)) batchInfoByDay.set(castingId, new Map()); batchInfoByDay.get(castingId).set(dayKey, infoOut); }
            } catch (err) {
                logger.error('[data-service] batch enrichment failed for casting (non-fatal):', castingId, err);
            }
          }
        }

        let matched = 0;
        let batchMatched = 0;
        for (const t of linked) {
            const id = idByKey.get(`${String(t.projectNumber).trim()}|${String(t.castingNumber).trim()}`);
            t.castingInPortal = !!id;   // false = no casting with this job + cast number in the portal (name mismatch, or not entered yet)
            if (id) t.castingId = id;
            if (id && descById.has(id)) t.castingDescription = descById.get(id);   // shows on the card and the prints
            // The name on the card and the prints, in place of the project name: the casting's own folder tab label text,
            // else its phase name. '' = the project name stays (task.resolvedProjectName).
            const labelName = id ? pickLabelName(tabLabels?.rows?.get(id), phaseNames?.get(phaseIdById.get(id))) : '';
            if (labelName) t.labelName = labelName; else delete t.labelName;
            // The casting's Side A/B lives on the casting itself (portal + weekly keep it in sync); it wins over the old per-day value.
            if (id && sideById.has(id) && (t.department === 'Cast' || t.department === 'Demold')) t.castingSide = sideById.get(id);
            // Special layout condition (Casting Layout milestone note) shows on the Cast cards.
            if (id && t.department === 'Cast') {
                const cond = parseLayoutCondition(milestones.byCasting.get(id)?.get('Casting Layout')?.note);
                if (cond) t.layoutCondition = cond;
            }
            const total = id ? piecesById.get(id) : undefined;
            if (total) { t.piecesCount = total; matched++; }
            const inv = id ? invSummaryById.get(id) : undefined;
            if (inv) { t.invSummary = inv; t.invCasting = inv; }   // invCasting stays the WHOLE casting (the maps total it); invSummary can become one day's share below
            // A Cast or Demold card of a casting with 2+ cast days: that day's side, and once the casting is split,
            // that day's pieces. Demold day n = Cast day n; a last Demold day with cast days left over carries them all.
            const nCastDays = id ? (castDatesById.get(id) || []).length : 0;
            if (nCastDays > 1 && (t.department === 'Cast' || t.department === 'Demold')) {
                const own = (t.department === 'Cast' ? castDatesById.get(id) : demoldDatesById.get(id)) || [];
                const dayN = own.indexOf(isoOf(t.date)) + 1;
                const cfg = daysCfgById.get(id);
                const to = (t.department === 'Demold' && dayN === own.length) ? nCastDays : dayN;
                // every cast day on one Demold day is the whole casting: that card stays as it was. Demold on MORE days
                // than Cast cannot be paired day for day: all of its cards stay the whole casting (never a share next
                // to a whole, which would read as double).
                if (cfg && dayN > 0 && own.length <= nCastDays && !(dayN === 1 && to === nCastDays)) {
                    const side = layoutDaySide(sideById.get(id), cfg, dayN);
                    if (side) t.castingSide = side;
                    const daySum = sumOfDays(id, dayN, to);
                    if (daySum) {
                        t.invSummary = daySum;
                        if (daySum.pcs > 0) t.piecesCount = daySum.pcs; else delete t.piecesCount;
                    }
                }
            }
            const bp = (id && t.department === 'Cast') ? batchPrintById.get(id) : undefined;
            if (bp) t.batchPrintState = bp;

            // Color log / cast method / batch count are Cast-department-only
            // readouts (matches t.department === 'Cast' comparisons used
            // throughout, e.g. schedule-utils, print-renderer). The pcs count
            // above keeps its existing visibility on all casting-linked tasks.
            // A Cast card of a casting split over its cast days reads its own day's tickets.
            const cardDay = (id && t.department === 'Cast' && batchInfoByDay.has(id)) ? ((castDatesById.get(id) || []).indexOf(isoOf(t.date)) + 1) : 0;
            // batch tickets printed for some cast days only: the card of a day that is not printed yet says so
            // (a day whose tickets changed after printing says "print again"; the other days of the casting say nothing)
            if (cardDay > 0 && batchPrintedDaysById.has(id) && !batchPrintedDaysById.get(id).has(cardDay)) t.batchPrintState = batchChangedDaysById.get(id)?.has(cardDay) ? 'reprint' : 'unprinted';
            // What the SHOP holds (2026-12-10): the weekly printed this card's tickets and the batching changed after
            // that -> NEEDS NEW BATCH TICKETS until they are printed from the weekly again. Not on days already cast.
            if (id && t.department === 'Cast') {
                const wbSplit = cardDay > 0, wbDay = wbSplit ? cardDay : 1;
                const wbPrinted = weekPrintedAt(weekBatch.printed.get(id), wbDay);
                if (wbPrinted) t.weekBatchPrintedAt = wbPrinted;
                if (wbSplit) { t.castSplitDay = cardDay; t.castSplitOf = (castDatesById.get(id) || []).length; }
                const wbNeed = weekBatch.need.get(id);
                if (shopNeeds(wbNeed, weekBatch.printed.get(id), wbDay, wbSplit) && isoOf(t.date) >= wbToday) {
                    t.batchShopNeed = true;
                    t.batchShopNeedAt = wbNeed.at;
                } else if (wbPrinted && t.batchPrintState) {
                    // the weekly printed this day and nothing changed since: the shop holds the right tickets. What
                    // the board still says ("not printed yet" / "changed, print again") is about the job folder's
                    // copy, printed in the portal: the weekly never touches the board (user 2026-12-10).
                    delete t.batchPrintState;
                } else if (!wbPrinted && isoOf(t.date) >= wbToday && isoOf(t.date) <= wbWindowEnd) {
                    // casts this week or next week and the weekly has no print of it: a reminder that the week is
                    // not printed yet (user 2026-12-10). A different look from the orange layer: that one means the
                    // shop holds WRONG tickets, this one means it holds none.
                    t.batchShopUnprinted = true;
                }
            }
            const wholeInfo = (id && t.department === 'Cast') ? batchInfoById.get(id) : undefined;
            const dayInfo = cardDay > 0 ? batchInfoByDay.get(id).get(cardDay) : null;
            // a day nobody has batched yet: the casting's colour and method, and no batch count
            const info = dayInfo ? (dayInfo.hasTickets ? dayInfo : { colorLogTitle: wholeInfo?.colorLogTitle || dayInfo.colorLogTitle, castMethod: wholeInfo?.castMethod || dayInfo.castMethod, batchCount: 0 }) : wholeInfo;
            if (info) {
                if (info.colorLogTitle) t.colorLogTitle = info.colorLogTitle;
                if (info.castMethod) t.castMethod = info.castMethod;
                if (info.batchCount > 0) t.batchCount = info.batchCount;
                if (info.colorLogTitle || info.castMethod || info.batchCount > 0) batchMatched++;
            }
        }
        logger.info(`🧱 Pieces linking: ${matched} tasks given a pieces count (of ${linked.length} casting-linked)`);
        logger.info(`🎨 Batch linking: ${batchMatched} tasks given a color log / batch count (of ${linked.length} casting-linked)`);
    } catch (err) {
        logger.error('[data-service] enrichTasksWithPieces failed (non-fatal):', err);
    }
}

/**
 * Calculate day counts for all tasks
 *
 * Enriches tasks with formatted day counter strings (e.g., "Day 2 of 5")
 * and flags tasks with missing dates. Modifies tasks in-place.
 *
 * @param {Array<Object>} tasks - Array of task objects to process (modified in-place)
 * @modifies {Array<Object>} tasks - Adds dayCounter and missingDate properties to each task
 *
 * @example
 * const tasks = [{dayNumber: '2', totalDays: '5', date: '2025-01-15'}];
 * calculateProjectDayCounts(tasks);
 * // tasks[0].dayCounter === 'Day 2 of 5'
 * // tasks[0].missingDate === false
 */
export function calculateProjectDayCounts(tasks) {
    tasks.forEach(task => {
        const taskDate = parseDate(task.date);
        if (!taskDate) {
            task.missingDate = true;
        }

        if (task.dayNumber && task.totalDays) {
            const dayNum = parseInt(task.dayNumber);
            const total = parseInt(task.totalDays);
            if (!isNaN(dayNum) && !isNaN(total)) {
                task.dayCounter = `Day ${dayNum} of ${total}`;
            } else {
                task.dayCounter = '';
            }
        } else {
            task.dayCounter = '';
        }
    });
}

/**
 * Get project summaries with total hours and tasks
 *
 * Aggregates tasks by project name, calculating total hours and collecting
 * all tasks for each project. Useful for reporting and project views.
 *
 * @param {Array<Object>} tasks - Array of tasks to summarize
 * @returns {Object<string, {totalHours: number, tasks: Array<Object>}>} Object with project names as keys
 *
 * @example
 * const tasks = [
 *   {project: 'A', hours: '10'},
 *   {project: 'A', hours: '5'},
 *   {project: 'B', hours: '8'}
 * ];
 * const summaries = getProjectSummaries(tasks);
 * // Returns: {
 * //   'A': {totalHours: 15, tasks: [...]},
 * //   'B': {totalHours: 8, tasks: [...]}
 * // }
 */
export function getProjectSummaries(tasks) {
    const projectSummaries = {};

    tasks.forEach(task => {
        if (!task.project) return;

        if (!projectSummaries[task.project]) {
            projectSummaries[task.project] = {
                totalHours: 0,
                tasks: []
            };
        }

        const hours = parseFloat(task.hours);
        if (!isNaN(hours)) {
            projectSummaries[task.project].totalHours += hours;
        }

        projectSummaries[task.project].tasks.push(task);
    });

    return projectSummaries;
}

/**
 * Filter tasks by department names
 *
 * Returns only tasks that belong to the specified departments.
 * Returns empty array if no departments specified.
 *
 * @param {Array<Object>} tasks - Array of tasks to filter
 * @param {Array<string>} departments - Array of department names to include
 * @returns {Array<Object>} Filtered tasks matching the department criteria
 *
 * @example
 * const tasks = [
 *   {department: 'Mill', project: 'A'},
 *   {department: 'Cast', project: 'B'},
 *   {department: 'Finish', project: 'C'}
 * ];
 * const filtered = filterTasksByDepartment(tasks, ['Mill', 'Cast']);
 * // Returns: [{department: 'Mill', ...}, {department: 'Cast', ...}]
 */
export function filterTasksByDepartment(tasks, departments) {
    if (!departments || departments.length === 0) {
        return [];
    }

    return tasks.filter(task => departments.includes(task.department));
}
