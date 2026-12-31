/**
 * Releasability Grid Renderer
 *
 * Renders the main releasability grid with weeks, projects, and tracking items.
 * Uses CSS Grid layout with sticky headers for both rows and columns.
 *
 * @module pages/releasability/releasability-grid
 */

import { getMonday, getWeekMonth, getWeekOfMonth } from '../../utils/date-utils.js';
import { TRACKING_ITEMS, TRACKING_ITEM_LABELS, TRACKING_ITEM_ABBREVIATIONS, STATUS, STATUS_DISPLAY, FOLDABLE_ITEMS, FOLD_TOGETHER, defaultStatusOf } from '../../config/releasability-config.js?v=20261222-2';
import { isWeekCollapsed } from './releasability-state.js?v=20261223-1';
import { boardRowName, boardRowPhase } from '../../utils/board-row-name.js';   // 2026-12-23: rows named like the folder tab label
import { AUTO_MILESTONES, NEVER_CLICKED_MILESTONES, PORTAL_MANUAL_MILESTONES, BOARD_TAG_OVERRIDE, MS_TO_BOARD, milestonesApply, MILESTONE_HOW } from '../../config/milestones-config.js?v=20261222-2';

// Portal-driven milestones (2026-10-15): "<project#>#<CAST#>" and "<project#>#<CAST#>@<phaseId>" -> Map(milestone -> row)
let milestoneLookup = new Map();
export function setMilestoneLookup(map) { milestoneLookup = map || new Map(); }
function milestoneRowFor(project, item) {
  const p = (project.projectNumber || '').toString().trim();
  const c = (project.castingNumber || '').toString().trim().toUpperCase();
  if (!p || !c) return null;
  const ph = (project.phaseId || '').toString().trim();
  const m = (ph && milestoneLookup.get(`${p}#${c}@${ph}`)) || milestoneLookup.get(`${p}#${c}`);
  return m ? (m.get(item) || null) : null;
}
/** True when this row's AUTO columns are driven by the portal (new rules apply to its project). */
function isAutoRow(project) { return milestonesApply(project.projectNumber); }

// ---------- Folded columns (2026-11-18) ----------
// A foldable column (FOLDABLE_ITEMS: the Classrooms, Mitti QC Template) shrinks to a thin strip when its header is
// clicked and opens again the same way. The strip keeps each job's colour, so nothing is hidden. Remembered per
// browser; folded until someone opens it there. Display only: nothing is saved to the database.
// What is remembered is the list of OPENED columns (2026-12-17), so a column made foldable later starts folded
// everywhere. The older record listed the folded ones; it is still read for Mitti, the only column it knew.
const OPEN_KEY = 'releasability-open-columns';
const OLD_FOLD_KEY = 'releasability-folded-columns';
let foldedItems = loadFoldedItems();
function loadFoldedItems() {
  const folded = new Set(FOLDABLE_ITEMS);
  try {
    const open = JSON.parse(localStorage.getItem(OPEN_KEY) || 'null');
    if (Array.isArray(open)) {
      open.forEach(item => folded.delete(item));
    } else {
      const old = JSON.parse(localStorage.getItem(OLD_FOLD_KEY) || 'null');
      if (Array.isArray(old) && !old.includes('Mitti QC Template')) folded.delete('Mitti QC Template');
    }
  } catch (e) { /* private window or blocked storage: use the default */ }
  return folded;
}
/** The columns that fold together with this one (itself included). */
function foldMates(item) { return FOLD_TOGETHER.find(g => g.items.includes(item))?.items || [item]; }
/** True for a column that disappears into its first mate's strip while they are folded (Classroom #2 and #3). */
function isTucked(item) { return foldedItems.has(item) && foldMates(item)[0] !== item; }
/** One strip for several columns takes the colour of the least finished one, so a red is never hidden. */
const FOLD_STATUS_ORDER = [STATUS.INCOMPLETE, STATUS.IN_PROGRESS, STATUS.COMPLETE, STATUS.NOT_APPLICABLE];
function paintFoldStrip(cell) {
  const mates = foldMates(cell.dataset.trackingItem);
  if (mates.length < 2 || mates[0] !== cell.dataset.trackingItem) return;
  if (cell.dataset.ownTitle === undefined) { if (!foldedItems.has(mates[0])) return; cell.dataset.ownTitle = cell.title; }
  if (!foldedItems.has(mates[0])) {
    cell.title = cell.dataset.ownTitle;
    delete cell.dataset.ownTitle;
    delete cell.dataset.foldStatus;
    return;
  }
  const cells = [cell];
  while (cells.length < mates.length) cells.push(cells[cells.length - 1].nextElementSibling);
  cell.dataset.foldStatus = FOLD_STATUS_ORDER.find(st => cells.some(c => c.dataset.status === st)) || STATUS.INCOMPLETE;
  cell.title = cells.map(c => `${TRACKING_ITEM_LABELS[c.dataset.trackingItem] || c.dataset.trackingItem}: ${STATUS_DISPLAY[c.dataset.status]?.label || c.dataset.status}`).join('\n') + '\n\nClick to open these columns.';
}
/** Put the fold state on a rendered grid: column widths, and a class on the header + cells of a folded column. */
function applyColumnFolds(wrapper) {
  if (!wrapper) return;
  const columns = foldedItems.size
    ? 'var(--grid-project-column-width) 70px ' + TRACKING_ITEMS.filter(item => !isTucked(item))
      .map(item => !foldedItems.has(item) ? 'var(--tracking-col)' : foldMates(item).length > 1 ? 'var(--fold-col-group)' : 'var(--fold-col)').join(' ')
    : '';
  wrapper.querySelectorAll('.releasability-grid-header, .releasability-grid-body').forEach(g => { g.style.gridTemplateColumns = columns; });
  wrapper.querySelectorAll('.tracking-item-header[data-tracking-item], .status-cell[data-tracking-item]').forEach(el => {
    el.classList.toggle('col-folded', foldedItems.has(el.dataset.trackingItem));
    el.classList.toggle('col-tucked', isTucked(el.dataset.trackingItem));
    if (el.classList.contains('status-cell')) paintFoldStrip(el);
  });
  wrapper.querySelectorAll('.group-header-cell.group-foldable').forEach(el => {
    const folded = foldedItems.has(el.dataset.trackingItem);
    el.classList.toggle('group-folded', folded);
    el.style.gridColumn = `span ${folded ? 1 : foldMates(el.dataset.trackingItem).length}`;
  });
}
/**
 * Fold or open a column on the grid that is on screen.
 * @param {string} item - the tracking item (column) name
 * @param {HTMLElement} wrapper - the rendered grid
 */
export function toggleColumnFold(item, wrapper) {
  if (!FOLDABLE_ITEMS.includes(item)) return;
  const opening = foldedItems.has(item);
  foldMates(item).forEach(i => { if (opening) foldedItems.delete(i); else foldedItems.add(i); });
  try { localStorage.setItem(OPEN_KEY, JSON.stringify(FOLDABLE_ITEMS.filter(i => !foldedItems.has(i)))); } catch (e) { /* not remembered, still works */ }
  applyColumnFolds(wrapper);
}

// Callbacks for project actions (set by releasability-page.js to avoid circular dependency)
let projectActions = {
  hasCopiedStatus: () => false,
  handleCopyStatus: () => {},
  handlePasteStatus: async () => {},
  handleDeleteProject: async () => {}
};

/**
 * Set the project action callbacks
 * Called by releasability-page.js to provide action handlers
 * @param {Object} actions - Object containing action callback functions
 */
export function setProjectActions(actions) {
  projectActions = { ...projectActions, ...actions };
}

// ============================================================================
// MAIN RENDERING FUNCTION
// ============================================================================

/**
 * Render the complete releasability grid
 * @param {Array<Object>} projects - Array of project objects
 * @param {Array<Object|string>} manualWeeks - Array of manual week objects {id, name, position} or date strings
 * @returns {HTMLElement} The rendered grid container
 */
export function renderReleasabilityGrid(projects, manualWeeks = []) {
  if (!projects || projects.length === 0) {
    return createEmptyGrid();
  }

  // Group projects by week
  const projectsByWeek = groupProjectsByWeek(projects);

  // Get week range (1 past week + all future weeks with projects + manual weeks)
  const weeks = getWeekRange(projectsByWeek, manualWeeks);

  // Create wrapper container for header + body
  const wrapper = document.createElement('div');
  wrapper.className = 'grid-with-header';

  // Create header grid (sticky at top)
  const headerGrid = document.createElement('div');
  headerGrid.className = 'releasability-grid-header';
  const headerRow = createHeaderRow();
  headerRow.forEach(cell => headerGrid.appendChild(cell));

  // Create body grid (scrollable content)
  const bodyGrid = document.createElement('div');
  bodyGrid.className = 'releasability-grid-body';

  // Create week sections for body
  weeks.forEach(week => {
    // Handle both date-based weeks (strings) and manual weeks (objects)
    const weekKey = typeof week === 'string' ? week : week.id;
    const weekProjects = projectsByWeek[weekKey] || [];
    const weekSection = createWeekSection(week, weekProjects);
    weekSection.forEach(element => bodyGrid.appendChild(element));
  });

  // Assemble the complete grid
  wrapper.appendChild(headerGrid);
  wrapper.appendChild(bodyGrid);
  applyColumnFolds(wrapper);

  return wrapper;
}

// ============================================================================
// GRID STRUCTURE FUNCTIONS
// ============================================================================

/**
 * Department group definitions for column headers.
 * Each group spans a range of tracking item indices.
 */
const COLUMN_GROUPS = [
  { label: 'Classroom', startIndex: 0, endIndex: 2, className: 'group-classroom' },
  { label: 'Project Manager', startIndex: 3, endIndex: 10, className: 'group-pm' },         // + Folder Tab Label (2026-12-21)
  { label: 'Fab Coordinator', startIndex: 11, endIndex: 15, className: 'group-fab-coordinator' },
  { label: 'Engineering', startIndex: 16, endIndex: 21, className: 'group-engineering' },   // Casting Layout is Engineering's since 2026-12-08
  { label: 'Release', startIndex: 22, endIndex: 22, className: 'group-release' }
];

/**
 * Create the header rows (group header + tracking item headers)
 * @returns {Array<HTMLElement>} Array of header cell elements (group row first, then item row)
 */
function createHeaderRow() {
  const cells = [];

  // === Group header row ===
  // Empty cell spanning Project column
  const groupProjectSpacer = document.createElement('div');
  groupProjectSpacer.className = 'group-header-cell group-spacer';
  cells.push(groupProjectSpacer);

  // Empty cell spanning Start Date column
  const groupDateSpacer = document.createElement('div');
  groupDateSpacer.className = 'group-header-cell group-spacer';
  cells.push(groupDateSpacer);

  // Group header cells spanning tracking columns
  COLUMN_GROUPS.forEach(group => {
    const span = group.endIndex - group.startIndex + 1;
    const groupCell = document.createElement('div');
    groupCell.className = `group-header-cell ${group.className}`;
    groupCell.textContent = group.label;
    const firstItem = TRACKING_ITEMS[group.startIndex];
    if (FOLD_TOGETHER.some(g => g.items[0] === firstItem)) {
      // The whole department folds from its band (2026-12-17: Classroom)
      groupCell.classList.add('group-foldable');
      groupCell.dataset.trackingItem = firstItem;
      groupCell.title = `${group.label}: click to fold these columns to one thin strip, or to open them again. The strip is red while any of them is red.`;
    }
    groupCell.style.gridColumn = `span ${span}`;
    cells.push(groupCell);
  });

  // === Tracking item header row ===
  // Project name header (first column)
  const projectHeader = document.createElement('div');
  projectHeader.className = 'header-cell project-header';
  projectHeader.textContent = 'Project';
  cells.push(projectHeader);

  // Start date header (second column)
  const startDateHeader = document.createElement('div');
  startDateHeader.className = 'header-cell start-date-header';
  startDateHeader.textContent = 'Start Date';
  cells.push(startDateHeader);

  // Tracking item headers (one for each tracking item)
  TRACKING_ITEMS.forEach((item, index) => {
    const headerCell = document.createElement('div');
    headerCell.className = 'header-cell tracking-item-header';
    const label = TRACKING_ITEM_LABELS[item] || item;
    const labelEl = document.createElement('span');
    labelEl.className = 'tracking-item-label';
    labelEl.textContent = label.replace(/\//g, '/​');   // zero-width space: upright titles may break after a slash ("3D Drawings/ Parts List")
    headerCell.appendChild(labelEl);
    const auto = AUTO_MILESTONES.includes(item);
    const pman = PORTAL_MANUAL_MILESTONES.includes(item);
    const tag = document.createElement('span');
    const tagText = BOARD_TAG_OVERRIDE[item] || (auto ? 'AUTO' : pman ? 'P. MANUAL' : 'MANUAL');
    tag.className = 'tracking-mode-tag ' + (tagText === 'AUTO' ? 'tracking-mode-auto' : tagText === 'P. MANUAL' ? 'tracking-mode-pmanual' : 'tracking-mode-manual');
    tag.textContent = tagText;
    headerCell.appendChild(tag);
    headerCell.title = label + (auto ? ' — AUTO: set by the portal'
        : pman ? ' — P. MANUAL: tick it here or on the portal tab, both stay in step'
        : ' — MANUAL: click the cell')
        + (MILESTONE_HOW[item] ? '\n\nHow: ' + MILESTONE_HOW[item] : ''); // Tooltip with full name + how it is set
    headerCell.dataset.trackingIndex = index; // Add index for individual targeting
    headerCell.dataset.trackingItem = item;   // the key, for per-column styling (Casting Inventory stands out)
    if (FOLDABLE_ITEMS.includes(item)) {
      // Foldable column: the whole header is the switch. Folded, it shows a thin upright name and an arrow.
      const together = foldMates(item).length > 1;   // its department band carries the arrow for all of them
      headerCell.classList.add('col-foldable');
      if (!together) {
        const arrow = document.createElement('span');
        arrow.className = 'col-fold-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        headerCell.insertBefore(arrow, headerCell.firstChild);
      }
      const thinName = document.createElement('span');
      thinName.className = 'col-fold-name';
      thinName.textContent = together ? FOLD_TOGETHER.find(g => g.items.includes(item)).name : (TRACKING_ITEM_ABBREVIATIONS[item] || label);
      headerCell.appendChild(thinName);
      headerCell.title += together
        ? '\n\nClick this header to fold these columns to one thin strip, or to open them again. The strip is red while any of them is red.'
        : '\n\nClick this header to fold the column to a thin strip, or to open it again. The strip keeps each job\'s colour.';
    }
    if (defaultStatusOf(item) === STATUS.NOT_APPLICABLE) {
      headerCell.title += '\n\nStarts as N/A on a new job: click the cell on the jobs that need it.';
    }
    cells.push(headerCell);
  });

  return cells;
}

/**
 * Create a week section with header and project rows
 * @param {string|Object} week - Monday date in YYYY-MM-DD format OR manual week object {id, name, position}
 * @param {Array<Object>} projects - Projects for this week
 * @returns {Array<HTMLElement>} Array of elements for this week section
 */
function createWeekSection(week, projects) {
  const elements = [];
  const isManualWeek = typeof week === 'object';
  const weekIdentifier = isManualWeek ? week.id : week;
  const collapsed = isWeekCollapsed(weekIdentifier);

  // Week header (spans all columns)
  const weekHeader = createWeekHeader(week);

  // The chase (2026-11-11): the goal is to be released 4 weeks ahead of the current week, so the four weeks after
  // this one stand out (dark header band + tinted project and date cells). Typed weeks have no date and never do.
  const ahead = isManualWeek ? null : weeksAheadOfNow(week);
  const isTarget = ahead !== null && ahead >= 1 && ahead <= WEEKS_AHEAD_TARGET;
  if (isTarget || ahead === 0) {
    const pill = document.createElement('span');
    pill.className = 'week-ahead-pill';
    pill.textContent = ahead === 0 ? 'THIS WEEK' : `${WEEKS_AHEAD_TARGET} WEEKS AHEAD \u00b7 ${ahead} of ${WEEKS_AHEAD_TARGET}`;
    pill.title = ahead === 0
      ? `The current week. The goal is to have the next ${WEEKS_AHEAD_TARGET} weeks released.`
      : `The goal: every job in the ${WEEKS_AHEAD_TARGET} weeks after the current week is released. This is week ${ahead} of ${WEEKS_AHEAD_TARGET}.`;
    weekHeader.classList.add(ahead === 0 ? 'week-current' : 'week-ahead');
    const label = weekHeader.querySelector('.week-header-label');
    if (label) label.after(pill); else weekHeader.appendChild(pill);
  }

  // Add collapsed class to header if needed
  if (collapsed) {
    weekHeader.classList.add('collapsed');
  }

  elements.push(weekHeader);

  // Project rows for this week
  projects.forEach(project => {
    const projectRow = createProjectRow(project);
    projectRow.forEach(cell => {
      // Add data attribute to mark which week this cell belongs to
      if (isManualWeek) {
        cell.dataset.weekId = week.id;
      } else {
        cell.dataset.weekMonday = week;
      }

      // Add collapsed class to hide cells when week is collapsed
      if (collapsed) {
        cell.classList.add('week-collapsed');
      }
      if (isTarget && (cell.classList.contains('project-name-cell') || cell.classList.contains('start-date-cell'))) {
        cell.classList.add('week-ahead-cell');
      }

      elements.push(cell);
    });
  });

  return elements;
}

/** How many weeks ahead the board chases (the four weeks after the current one). */
export const WEEKS_AHEAD_TARGET = 4;

/**
 * Whole weeks between the current week and a week on the board: 0 = this week, 1 = next week, -1 = last week.
 * @param {string} weekMonday - Monday date in YYYY-MM-DD format
 * @returns {number|null} null when the text is not a date
 */
export function weeksAheadOfNow(weekMonday) {
  const monday = parseLocalDate(weekMonday);
  if (!monday || isNaN(monday.getTime())) return null;
  const thisMonday = getMonday(new Date());
  thisMonday.setHours(0, 0, 0, 0);
  monday.setHours(0, 0, 0, 0);
  return Math.round((monday - thisMonday) / (7 * 24 * 60 * 60 * 1000));   // rounded: a clock change moves it by an hour
}

/**
 * Create week header cell
 * @param {string|Object} week - Monday date in YYYY-MM-DD format OR manual week object {id, name, position}
 * @returns {HTMLElement} Week header element
 */
function createWeekHeader(week) {
  const isManualWeek = typeof week === 'object';
  const weekId = isManualWeek ? week.id : week;
  const weekMonday = isManualWeek ? null : week;

  let weekLabel;

  if (isManualWeek) {
    // Manual week: use the custom name
    weekLabel = week.name;
  } else {
    // Date-based week: calculate week label
    const monday = parseLocalDate(weekMonday);

    // Handle invalid dates gracefully
    if (!monday) {
      // Silently skip invalid dates (e.g., UUIDs from manual weeks)
      const header = document.createElement('div');
      header.className = 'week-header-cell error';
      header.textContent = `Invalid date: ${weekMonday}`;
      header.dataset.weekMonday = weekMonday;
      return header;
    }

    // Use the same logic as the main app
    const month = getWeekMonth(monday);
    const weekNum = getWeekOfMonth(monday, month);

    // Format week label (e.g., "Week 2: Nov 10-15")
    weekLabel = formatWeekLabel(monday, month, weekNum);
  }

  const header = document.createElement('div');
  header.className = 'week-header-cell drop-zone';

  // Set appropriate data attributes based on week type
  if (isManualWeek) {
    header.dataset.weekId = week.id;
    header.dataset.dropWeekId = week.id;
    header.classList.add('manual-week');
  } else {
    header.dataset.weekMonday = weekMonday;
    header.dataset.dropWeekMonday = weekMonday;
  }

  // Collapse/expand button (before the label)
  const weekIdentifier = isManualWeek ? week.id : weekMonday;
  const collapsed = isWeekCollapsed(weekIdentifier);

  const collapseBtn = document.createElement('button');
  collapseBtn.className = 'week-collapse-btn';
  collapseBtn.innerHTML = collapsed ? '▶' : '▼'; // Right arrow when collapsed, down arrow when expanded
  collapseBtn.title = collapsed ? 'Expand week' : 'Collapse week';
  collapseBtn.dataset.action = 'toggle-week-collapse';

  if (isManualWeek) {
    collapseBtn.dataset.weekId = week.id;
  } else {
    collapseBtn.dataset.weekMonday = weekMonday;
  }

  header.appendChild(collapseBtn);

  // Week label text
  const labelSpan = document.createElement('span');
  labelSpan.className = 'week-header-label';
  labelSpan.textContent = weekLabel;
  header.appendChild(labelSpan);

  // Add project button (appears on hover)
  const addProjectBtn = document.createElement('button');
  addProjectBtn.className = 'week-add-btn';
  addProjectBtn.innerHTML = '+ Add Project';
  addProjectBtn.title = 'Add manual project to this week';
  addProjectBtn.dataset.action = 'add-project';

  // Set appropriate identifier for add project button
  if (isManualWeek) {
    addProjectBtn.dataset.weekId = week.id;
  } else {
    addProjectBtn.dataset.weekMonday = weekMonday;
  }
  header.appendChild(addProjectBtn);

  // Week controls container (only for manual weeks - date-based weeks maintain chronological order)
  if (isManualWeek) {
    const controls = document.createElement('div');
    controls.className = 'week-controls';

    // Move up button
    const moveUpBtn = document.createElement('button');
    moveUpBtn.className = 'week-control-btn';
    moveUpBtn.innerHTML = '&#9650;'; // ▲
    moveUpBtn.title = 'Move week earlier (swap with previous week)';
    moveUpBtn.dataset.action = 'move-week-up';
    moveUpBtn.dataset.weekId = week.id;
    controls.appendChild(moveUpBtn);

    // Move down button
    const moveDownBtn = document.createElement('button');
    moveDownBtn.className = 'week-control-btn';
    moveDownBtn.innerHTML = '&#9660;'; // ▼
    moveDownBtn.title = 'Move week later (swap with next week)';
    moveDownBtn.dataset.action = 'move-week-down';
    moveDownBtn.dataset.weekId = week.id;
    controls.appendChild(moveDownBtn);

    // Edit button
    const editBtn = document.createElement('button');
    editBtn.className = 'week-control-btn week-edit-btn';
    editBtn.innerHTML = '&#9998;'; // ✎
    editBtn.title = 'Edit week name';
    editBtn.dataset.action = 'edit-week';
    editBtn.dataset.weekId = week.id;
    controls.appendChild(editBtn);

    // Delete button
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'week-control-btn week-delete-btn';
    deleteBtn.innerHTML = '&#10005;'; // ✕
    deleteBtn.title = 'Delete this week';
    deleteBtn.dataset.action = 'delete-week';
    deleteBtn.dataset.weekId = week.id;
    controls.appendChild(deleteBtn);

    header.appendChild(controls);
  }

  return header;
}

/**
 * Create a project row with name cell and status cells
 * @param {Object} project - Project object
 * @returns {Array<HTMLElement>} Array of cells for this project row
 */
function createProjectRow(project) {
  const cells = [];

  // Project name cell (first column)
  const nameCell = createProjectNameCell(project);
  cells.push(nameCell);

  // Start date cell (second column)
  const startDateCell = createStartDateCell(project);
  cells.push(startDateCell);

  // Status cells (one for each tracking item)
  TRACKING_ITEMS.forEach(trackingItem => {
    const statusCell = createStatusCell(project, trackingItem);
    cells.push(statusCell);
  });

  return cells;
}

/**
 * Create project name cell with controls
 * @param {Object} project - Project object
 * @returns {HTMLElement} Project name cell element
 */
function createProjectNameCell(project) {
  const cell = document.createElement('div');
  cell.className = 'project-name-cell';
  cell.dataset.projectId = project.id;

  // Add 'manual' class if this is a manually added project
  if (project.source === 'manual') {
    cell.classList.add('manual');
    // Make manual projects draggable
    cell.draggable = true;
    cell.dataset.projectName = project.project;
    cell.dataset.weekMonday = project.weekMonday;
    cell.dataset.manualWeekId = project.manualWeekId || '';
  }

  // Drag icon for manual projects
  if (project.source === 'manual') {
    const dragIcon = document.createElement('span');
    dragIcon.className = 'drag-handle';
    dragIcon.innerHTML = '&#8942;&#8942;'; // ⋮⋮ (vertical dots)
    dragIcon.title = 'Drag to move to another week';
    cell.appendChild(dragIcon);
  }

  // Project number badge in a fixed-width slot so titles start at the same x on
  // every row. Always render the slot (even empty) to keep titles aligned.
  const badges = document.createElement('span');
  badges.className = 'project-badges';
  if (project.projectNumber) {
    const numBadge = document.createElement('span');
    numBadge.className = 'project-number-badge';
    // Turn the project# flag green once the project's Green Sticker is complete.
    if (project.trackingStatus && project.trackingStatus['Green Sticker'] === STATUS.COMPLETE) {
      numBadge.classList.add('green-sticker-complete');
    }
    numBadge.textContent = project.projectNumber;
    numBadge.title = `Project #${project.projectNumber}`;
    badges.appendChild(numBadge);
  }
  cell.appendChild(badges);

  // Project name — prefer the authoritative portal name (looked up by project#),
  // falling back to the Google Sheet name. Surface the Sheet name in the tooltip
  // when it differs, so name mismatches stay visible.
  // 2026-12-23: named like the folder tab label of the casting: its own label text, else its phase, else the project name.
  const portalName = project.displayName || project.project;
  const displayName = boardRowName(project);
  const nameSpan = document.createElement('span');
  nameSpan.className = 'project-name';
  nameSpan.textContent = displayName;
  nameSpan.title = [displayName, displayName !== portalName ? `(project: ${portalName})` : '', portalName !== project.project ? `(sheet: ${project.project})` : ''].filter(Boolean).join('\n');
  cell.appendChild(nameSpan);

  // Samples are checked off by themselves: say so next to the name, so an all-green row explains itself.
  if (project.autoComplete === 'sample') {
    const sampleTag = document.createElement('span');
    sampleTag.className = 'sample-auto-tag';
    sampleTag.textContent = 'SAMPLE';
    sampleTag.title = 'A sample from the schedule (casting designation "CS"): every column is checked off automatically.';
    cell.appendChild(sampleTag);
  }

  // To the RIGHT of the title: the phase tag, then a small "Cast" label + the colored cast tag.
  if (project.castingNumber) {
    const castWrap = document.createElement('span');
    castWrap.className = 'cast-number-wrap';

    // Phase tag first — phased projects reuse cast numbers per phase, so "Cast #2" alone is ambiguous without it.
    // The phase name is what says which folder this is (2026-12-22): it is never cut short. On a row with a phase
    // the PROJECT name gives way instead (.has-phase in releasability.css), and "Cast" stands in front of the cast
    // number, not in front of the phase (it used to read "CAST <phase> #4").
    const phaseTag = boardRowPhase(project);   // not when the row's name already is the phase
    if (phaseTag) {
      const phaseBadge = document.createElement('span');
      phaseBadge.className = 'phase-badge';
      phaseBadge.textContent = phaseTag;
      phaseBadge.title = `Phase: ${phaseTag}`;
      castWrap.appendChild(phaseBadge);
      cell.classList.add('has-phase');
    }

    const castLabel = document.createElement('span');
    castLabel.className = 'cast-number-label';
    castLabel.textContent = 'Cast';
    castWrap.appendChild(castLabel);

    const castBadge = document.createElement('span');
    castBadge.className = 'cast-number-badge';
    castBadge.textContent = `#${project.castingNumber}`;
    castBadge.title = `Cast #${project.castingNumber}`;
    castWrap.appendChild(castBadge);

    cell.appendChild(castWrap);
  }

  // Project controls (copy/paste for all projects, delete for manual only)
  const controls = createProjectControls(project);
  cell.appendChild(controls);

  return cell;
}

/**
 * Create start date cell
 * @param {Object} project - Project object
 * @returns {HTMLElement} Start date cell element
 */
function createStartDateCell(project) {
  const cell = document.createElement('div');
  cell.className = 'start-date-cell';

  // Show "--" for manual projects (not from database)
  if (project.source === 'manual') {
    cell.textContent = '--';
    cell.title = 'Manual project (no start date)';
    return cell;
  }

  // Use actualStartDate if available, otherwise fall back to weekMonday
  const startDateStr = project.actualStartDate || project.weekMonday;

  // Parse and format the start date
  const startDate = parseLocalDate(startDateStr);
  if (startDate) {
    // Format as "Day DD" (e.g., "Wed 13")
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const dayName = dayNames[startDate.getDay()];
    const day = startDate.getDate();
    cell.textContent = `${dayName} ${day}`;
    cell.title = startDateStr; // Tooltip with full date
    // CNC ran in an earlier week: the row sits in the week of its next department (2026-12-24), say so on hover.
    if (project.cncStartDate) {
      const cnc = parseLocalDate(project.cncStartDate);
      const cncText = cnc ? `${dayNames[cnc.getDay()]} ${cnc.getMonth() + 1}/${cnc.getDate()}` : project.cncStartDate;
      cell.title = `${startDateStr}\nCNC starts earlier: ${cncText}. This cast is listed in the week of its next department.`;
    }
  } else {
    cell.textContent = startDateStr;
  }

  return cell;
}

/**
 * Create project control buttons (copy/paste for all, delete for manual)
 * @param {Object} project - Project object
 * @returns {HTMLElement} Controls container
 */
function createProjectControls(project) {
  const controls = document.createElement('div');
  controls.className = 'project-controls';

  // Copy button
  const copyBtn = document.createElement('button');
  copyBtn.className = 'project-action-btn copy-btn';
  copyBtn.textContent = 'copy';
  copyBtn.title = 'Copy status';
  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    projectActions.handleCopyStatus(project.id);
  });
  controls.appendChild(copyBtn);

  // Paste button
  const pasteBtn = document.createElement('button');
  pasteBtn.className = 'project-action-btn paste-btn paste-item';
  pasteBtn.textContent = 'paste';
  pasteBtn.title = 'Paste status';
  if (projectActions.hasCopiedStatus()) {
    pasteBtn.classList.add('has-copied-status');
  }
  pasteBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await projectActions.handlePasteStatus(project.id);
  });
  controls.appendChild(pasteBtn);

  // Delete button (manual projects only)
  if (project.source === 'manual') {
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'project-action-btn delete-btn';
    deleteBtn.innerHTML = '&#x2715;';
    deleteBtn.title = 'Delete project';
    deleteBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await projectActions.handleDeleteProject(project.id);
    });
    controls.appendChild(deleteBtn);
  }

  return controls;
}

/**
 * Create a status cell for a tracking item
 * @param {Object} project - Project object
 * @param {string} trackingItem - Tracking item name
 * @returns {HTMLElement} Status cell element
 */
function createStatusCell(project, trackingItem) {
  // A sample from the schedule (casting designation "CS") needs no release steps: every column is
  // green by itself and nothing is clickable (2026-11-11). The portal records are not read for it.
  if (project.autoComplete === 'sample') {
    const done = STATUS_DISPLAY[STATUS.COMPLETE];
    const sampleCell = document.createElement('div');
    sampleCell.className = 'status-cell status-complete status-auto status-sample';
    sampleCell.dataset.projectId = project.id;
    sampleCell.dataset.trackingItem = trackingItem;
    sampleCell.dataset.status = STATUS.COMPLETE;
    sampleCell.dataset.auto = '1';
    sampleCell.title = `${project.project} - ${TRACKING_ITEM_LABELS[trackingItem] || trackingItem}: ${done.label}\nSAMPLE (casting CS): checked off automatically. Samples need no release steps.`;
    const sampleIcon = document.createElement('span');
    sampleIcon.className = 'status-icon';
    sampleIcon.textContent = done.icon;
    sampleCell.appendChild(sampleIcon);
    return sampleCell;
  }
  // AUTO columns on new-rules projects come from the portal's casting_milestones rows, never from clicks.
  // "Touched follows the new format": a cell with a portal record is the portal's; without one it is the
  // old hand-set cell (same colour as before the release, clicked the old way). A P. MANUAL cell is always
  // clickable — its first click creates the record.
  const msRow0 = (AUTO_MILESTONES.includes(trackingItem) || PORTAL_MANUAL_MILESTONES.includes(trackingItem)) && isAutoRow(project)
    ? milestoneRowFor(project, trackingItem) : null;
  const auto = AUTO_MILESTONES.includes(trackingItem) && isAutoRow(project) && (!!msRow0 || NEVER_CLICKED_MILESTONES.includes(trackingItem));
  const pman = PORTAL_MANUAL_MILESTONES.includes(trackingItem) && isAutoRow(project);
  const msRow = msRow0;
  const status = msRow
    ? (MS_TO_BOARD[msRow.status] || STATUS.INCOMPLETE)
    : (project.trackingStatus[trackingItem] || defaultStatusOf(trackingItem));
  const statusConfig = STATUS_DISPLAY[status];

  const cell = document.createElement('div');
  // Convert underscore to hyphen for CSS class (in_progress -> in-progress)
  const cssStatus = status.replace(/_/g, '-');
  cell.className = `status-cell status-${cssStatus}${auto ? ' status-auto' : ''}${pman ? ' status-pmanual' : ''}`;
  cell.dataset.projectId = project.id;
  cell.dataset.trackingItem = trackingItem;
  cell.dataset.status = status;
  if (pman) {
    // Portal-manual: clickable here (red <-> green) and on the portal tab; both write the portal's row.
    cell.dataset.pmanual = '1';
    const when = msRow?.stamped_at ? new Date(msRow.stamped_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
    cell.title = `${project.project} - ${TRACKING_ITEM_LABELS[trackingItem] || trackingItem}: ${statusConfig.label} (P. MANUAL — click here or tick it on the portal)` + (MILESTONE_HOW[trackingItem] ? `\n\nHow: ${MILESTONE_HOW[trackingItem]}` : '')
      + (msRow?.note ? `\n${String(msRow.note).replace(/\s*\[inv:[^\]]+\]$/, '')}` : '') + (when ? `\nSince ${when}` : '');
    const icon = document.createElement('span');
    icon.className = 'status-icon';
    icon.textContent = statusConfig.icon;
    cell.appendChild(icon);
    return cell;
  }
  if (auto) {
    cell.dataset.auto = '1';
    const when = msRow?.stamped_at ? new Date(msRow.stamped_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '';
    cell.title = `${project.project} - ${TRACKING_ITEM_LABELS[trackingItem] || trackingItem}: ${statusConfig.label} (AUTO — set by the portal)` + (MILESTONE_HOW[trackingItem] ? `\n\nHow: ${MILESTONE_HOW[trackingItem]}` : '')
      + (msRow?.note ? `\n${String(msRow.note).replace(/\s*\[inv:[^\]]+\]$/, '')}` : '') + (when ? `\nSince ${when}` : '');
    const icon = document.createElement('span');
    icon.className = 'status-icon';
    icon.textContent = statusConfig.icon;
    cell.appendChild(icon);
    return cell;
  }

  // Status icon
  const icon = document.createElement('span');
  icon.className = 'status-icon';
  icon.textContent = statusConfig.icon;
  cell.appendChild(icon);

  // Tooltip
  cell.title = `${project.project} - ${TRACKING_ITEM_LABELS[trackingItem] || trackingItem}: ${statusConfig.label}`;

  return cell;
}

/**
 * Create empty grid placeholder
 * @returns {HTMLElement} Empty grid message
 */
function createEmptyGrid() {
  const container = document.createElement('div');
  container.className = 'empty-grid';
  container.innerHTML = `
    <p>No projects to display. Add a project to get started.</p>
  `;
  return container;
}

// ============================================================================
// DATA PROCESSING FUNCTIONS
// ============================================================================

/**
 * Group projects by their week (Monday date or manual week ID)
 * Exported so releasability-page.js can build the same grouping the grid renders
 * @param {Array<Object>} projects - Array of project objects
 * @returns {Object} Map of weekMonday/weekId -> array of projects
 */
export function groupProjectsByWeek(projects) {
  const grouped = {};

  projects.forEach(project => {
    // Use manualWeekId if assigned to a manual week, otherwise use weekMonday
    const weekKey = project.manualWeekId || project.weekMonday;
    if (!grouped[weekKey]) {
      grouped[weekKey] = [];
    }
    grouped[weekKey].push(project);
  });

  // Sort projects within each week: real (sheets) projects first by start date, then manual projects alphabetically
  Object.keys(grouped).forEach(week => {
    grouped[week].sort((a, b) => {
      const aIsManual = a.source === 'manual';
      const bIsManual = b.source === 'manual';

      // Manual projects always come after real projects
      if (aIsManual !== bIsManual) {
        return aIsManual ? 1 : -1;
      }

      // Both manual: sort alphabetically by project name
      if (aIsManual) {
        return a.project.localeCompare(b.project);
      }

      // Both real: sort by actual start date, then alphabetically
      const dateA = a.actualStartDate || a.weekMonday || '';
      const dateB = b.actualStartDate || b.weekMonday || '';
      const dateCompare = dateA.localeCompare(dateB);
      if (dateCompare === 0) {
        return a.project.localeCompare(b.project);
      }
      return dateCompare;
    });
  });

  return grouped;
}

/**
 * Get the range of weeks to display (1 past week + all future weeks + manual weeks)
 * User-generated (manual) weeks always come after the actual date-based weeks;
 * position only determines their order relative to each other.
 * Exported so releasability-page.js can build the exact list the grid renders.
 * @param {Object} projectsByWeek - Map of weekMonday -> projects
 * @param {Array<Object|string>} manualWeeks - Array of manual week objects {id, name, position} or date strings
 * @returns {Array<string|Object>} Mixed array of date strings and manual week objects, sorted by position/date
 */
export function getWeekRange(projectsByWeek, manualWeeks = []) {
  const today = new Date();
  const currentMonday = getMonday(today);

  // Get previous week's Monday
  const previousMonday = new Date(currentMonday);
  previousMonday.setDate(previousMonday.getDate() - 7);
  const previousMondayStr = formatDateToYYYYMMDD(previousMonday);

  // Get all weeks with projects (these are date strings or manual week IDs)
  const projectWeeks = Object.keys(projectsByWeek);

  // Separate manual weeks (objects) from date-based weeks (strings)
  const manualWeekObjects = manualWeeks.filter(w => typeof w === 'object');
  const manualWeekDateStrings = manualWeeks.filter(w => typeof w === 'string');

  // Include previous week, project weeks (excluding manual week IDs), and manual week date strings
  const dateWeeks = new Set([
    previousMondayStr,
    ...projectWeeks.filter(w => !manualWeekObjects.some(mw => mw.id === w)),
    ...manualWeekDateStrings
  ]);

  // Convert date weeks to array and filter to include previous week and future
  const sortedDateWeeks = Array.from(dateWeeks)
    .sort()
    .filter(weekStr => weekStr >= previousMondayStr);

  // Manual weeks always follow the date-based weeks, ordered by position
  const sortedManualWeeks = [...manualWeekObjects].sort((a, b) => a.position - b.position);

  return [...sortedDateWeeks, ...sortedManualWeeks];
}

// ============================================================================
// FORMATTING FUNCTIONS
// ============================================================================

/**
 * Format week label (e.g., "Week 2: Nov 10-15")
 * @param {Date} monday - Monday date
 * @param {number} month - Month index (0-11) that this week belongs to
 * @param {number} weekNum - Week number within month
 * @returns {string} Formatted week label
 */
function formatWeekLabel(monday, month, weekNum) {
  // Defensive check for null/invalid dates
  if (!monday || !(monday instanceof Date) || isNaN(monday.getTime())) {
    return 'Invalid Week';
  }

  // Month name abbreviation
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthName = monthNames[month];

  // Get Saturday (end of week) - copy the date to avoid mutation
  const saturday = new Date(monday.getTime());
  saturday.setDate(saturday.getDate() + 5);

  // Format dates
  const startDay = monday.getDate();
  const endDay = saturday.getDate();

  // Check if week spans two months
  let dateRange;
  if (monday.getMonth() === saturday.getMonth()) {
    // Same month: "Nov 10-15"
    dateRange = `${monthName} ${startDay}-${endDay}`;
  } else {
    // Different months: "Nov 28-Dec 3"
    const endMonthName = monthNames[saturday.getMonth()];
    dateRange = `${monthName} ${startDay}-${endMonthName} ${endDay}`;
  }

  return `Week ${weekNum}: ${dateRange}`;
}

/**
 * Parse a YYYY-MM-DD date string as local timezone
 * @param {string} dateStr - Date string in YYYY-MM-DD format
 * @returns {Date} Date object in local timezone
 */
function parseLocalDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') {
    return null;
  }
  const parts = dateStr.split('-');
  if (parts.length !== 3) {
    // Silently return null for invalid date formats (e.g., UUIDs)
    return null;
  }
  const [year, month, day] = parts.map(Number);
  if (isNaN(year) || isNaN(month) || isNaN(day)) {
    return null;
  }
  const date = new Date(year, month - 1, day);
  if (isNaN(date.getTime())) {
    return null;
  }
  return date;
}

/**
 * Format date to YYYY-MM-DD
 * @param {Date} date - Date object
 * @returns {string} Formatted date string
 */
function formatDateToYYYYMMDD(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Check if a date is today
 * @param {Date} date - Date to check
 * @returns {boolean} True if date is today
 */
function isToday(date) {
  const today = new Date();
  return date.getDate() === today.getDate() &&
         date.getMonth() === today.getMonth() &&
         date.getFullYear() === today.getFullYear();
}

/**
 * Get all unique departments from projects
 * @param {Array<Object>} projects - Array of project objects
 * @returns {Array<string>} Sorted array of unique department names
 */
export function getUniqueDepartments(projects) {
  const departments = new Set();

  projects.forEach(project => {
    if (project.department) {
      departments.add(project.department);
    }
  });

  return Array.from(departments).sort();
}
