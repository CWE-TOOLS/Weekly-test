/**
 * Application Entry Point
 * Weekly Schedule Task Viewer - Phase 8
 *
 * Minimal initialization and app startup.
 * All application logic has been moved to app-controller.js for better organization.
 */

import { initializeApp, setupBackwardCompatibility, getAppStatus } from './core/app-controller.js';
import { initializeErrorHandler } from './core/error-handler.js';
import { logger } from './utils/logger.js';
import { initFreshnessLabel, startVisiblePolling } from './utils/auto-refresh.js';
import { enableReadMemo } from './utils/db-read-memo.js';
import './utils/number-wheel-guard.js';   // the mouse wheel must not change a focused number box (user 2026-11-03)
logger.debug('📋 Weekly Schedule Viewer - Phase 8');
logger.debug('⚡ ES6 Modules: Loading...');

// Initialize error handler first (to catch any initialization errors)
initializeErrorHandler();

// Set up backward compatibility for legacy code
setupBackwardCompatibility();

// The weekly keeps what it read from the portal database until a save to that table is announced (2026-12-21)
enableReadMemo();

// Start the application
initializeApp()
    .then(() => {
        // Auto-refresh + data-freshness: attach the chip and start the
        // refresh engine now that initial data has loaded. markDataUpdated()
        // itself is invoked from the TASKS_LOADED handler (component-events.js).
        // The fetch promise is RETURNED so the engine can retry failed attempts
        // (e.g. the network still reconnecting right after a sleep wake).
        initFreshnessLabel(document.getElementById('data-freshness'));
        startVisiblePolling(() => (window.dataService && window.dataService.fetchAllTasks)
            ? window.dataService.fetchAllTasks(false)
            : Promise.resolve());
    })
    .catch(error => {
    logger.error('💥 Failed to initialize application:', error);

    // Drop the loading overlay so it can't cover the error UI
    const overlay = document.getElementById('loading-overlay');
    if (overlay) {
        overlay.classList.add('hidden');
    }

    // Show critical error UI
    const appError = document.getElementById('app-error');
    if (appError) {
        appError.classList.remove('hidden');

        const errorMessage = document.getElementById('error-message');
        if (errorMessage) {
            errorMessage.textContent = error.message || 'Failed to start application. Please refresh the page.';
        }
    }
});

// Export app status for debugging
window.getAppStatus = getAppStatus;

// Log Phase 8 completion message
logger.debug('✅ Phase 8: Application Controller Active');
logger.debug('💡 Type `window.getAppStatus()` in console for app health check');
