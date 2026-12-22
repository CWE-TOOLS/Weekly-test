/**
 * Google Sheets Cache Service
 *
 * Manages cached Google Sheets data in Supabase to reduce API calls
 * and eliminate throttling issues. Uses leader election to ensure
 * only one client fetches from Google Sheets API at a time.
 *
 * @module services/sheets-cache-service
 */

import { getSupabaseClient, initializeSupabase } from './supabase-service.js';
import { logger } from '../utils/logger.js';

// Configuration
const CACHE_CONFIG = {
    CACHE_TTL_MS: 5 * 60 * 1000,           // 5 minutes default cache lifetime
    MAX_STALE_MS: 30 * 60 * 1000,          // 30 minutes max stale before forcing refresh
    LOCK_TIMEOUT_MS: 120 * 1000,           // 2 minutes lock timeout (matches SQL function)
    UPDATE_RETRY_DELAY_MS: 2000,           // Wait 2s before retrying if lock is held
    MAX_UPDATE_RETRIES: 3,                 // Max retries if cache update fails
    ENABLE_CACHE: true,                    // Master switch to enable/disable caching
    BROADCAST_CHANNEL: 'sheets_cache_updates', // Real-time broadcast channel name
    LOCAL_STORAGE_TTL_MS: 90 * 1000,       // Browser-side cache TTL (skips Supabase round-trip on cross-page nav)
    LOCAL_STORAGE_PREFIX: 'sheets_cache_'
};

// Client state
let cacheSubscription = null;
let clientId = generateClientId();

// Realtime reconnect state — the websocket can silently die after the
// laptop sleeps or the network blips; reconnect with exponential backoff so
// the board keeps receiving cache updates without a manual page reload.
let cacheOnUpdate = null;          // the app's PERSISTENT callback (setupCacheSubscription)
let oneShotWaiters = [];           // waitForCacheUpdate resolvers — fired once, then dropped
let cacheReconnectAttempts = 0;
let cacheReconnectTimer = null;

function scheduleCacheReconnect() {
    // Don't reconnect if we've been intentionally torn down and nobody waits.
    if (!cacheOnUpdate && oneShotWaiters.length === 0) return;
    if (cacheReconnectTimer) return; // one pending reconnect at a time
    cacheReconnectAttempts += 1;
    const delay = Math.min(30000, 1000 * Math.pow(2, cacheReconnectAttempts - 1)); // 1s,2s,4s… cap 30s
    logger.warn(`[Cache] Reconnecting cache subscription in ${delay}ms (attempt ${cacheReconnectAttempts})`);
    cacheReconnectTimer = setTimeout(() => {
        cacheReconnectTimer = null;
        ensureCacheChannel(true); // force a fresh channel; handlers re-resolve from module state
    }, delay);
}

/**
 * Generate unique client identifier for debugging
 * @returns {string} Unique client ID
 */
function generateClientId() {
    return `client-${Math.random().toString(36).substring(2, 9)}-${Date.now()}`;
}

/**
 * Browser-side cache helpers — survive page reloads (cross-page navigation),
 * unlike in-memory state. Sit in front of the Supabase cache layer to skip
 * the Supabase round-trip when jumping between weekly view and project portal.
 */
function localStorageKeyFor(cacheKey) {
    return `${CACHE_CONFIG.LOCAL_STORAGE_PREFIX}${cacheKey}`;
}

function readLocalCache(cacheKey) {
    try {
        const raw = localStorage.getItem(localStorageKeyFor(cacheKey));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.timestamp !== 'number' || !Array.isArray(parsed.data)) return null;
        if (Date.now() - parsed.timestamp > CACHE_CONFIG.LOCAL_STORAGE_TTL_MS) return null;
        return parsed.data;
    } catch (err) {
        return null;
    }
}

function writeLocalCache(cacheKey, data) {
    try {
        localStorage.setItem(localStorageKeyFor(cacheKey), JSON.stringify({
            data,
            timestamp: Date.now()
        }));
    } catch (err) {
        logger.warn(`[Cache:${cacheKey}] localStorage write failed:`, err);
    }
}

function clearLocalCache(cacheKey) {
    try {
        localStorage.removeItem(localStorageKeyFor(cacheKey));
    } catch (err) {
        // ignore
    }
}

/**
 * Get cache configuration (can be overridden)
 * @returns {Object} Current cache configuration
 */
export function getCacheConfig() {
    return { ...CACHE_CONFIG };
}

/**
 * Update cache configuration
 * @param {Object} updates - Configuration updates
 */
export function updateCacheConfig(updates) {
    Object.assign(CACHE_CONFIG, updates);
    logger.debug(`[Cache] Configuration updated:`, updates);
}

/**
 * Check if cache is fresh (within TTL)
 * @param {Object} cache - Cache object from database
 * @returns {boolean} True if cache is fresh
 */
function isCacheFresh(cache) {
    if (!cache || !cache.last_updated) return false;

    const cacheAge = Date.now() - new Date(cache.last_updated).getTime();
    const isFresh = cacheAge < CACHE_CONFIG.CACHE_TTL_MS;

    logger.debug(`[Cache] Cache age: ${(cacheAge / 1000).toFixed(0)}s, Fresh: ${isFresh}`);
    return isFresh;
}

/**
 * Check if cache is too stale to use
 * @param {Object} cache - Cache object from database
 * @returns {boolean} True if cache is too stale
 */
function isCacheTooStale(cache) {
    if (!cache || !cache.last_updated) return true;

    const cacheAge = Date.now() - new Date(cache.last_updated).getTime();
    return cacheAge > CACHE_CONFIG.MAX_STALE_MS;
}

/* ---------------------------------------------------------------------------------------------------------
 * Quiet database (2026-12-21). The shared copy is one row of about 0.6 MB. Until now every screen downloaded
 * the whole row on each 5-minute tick, and whoever refreshed it wrote the whole row back, changed or not
 * (about 60,000 rewrites). Now:
 *   - a write that CHANGES the copy stamps the row with a content marker in `updated_by`
 *     ("<client>@c<time>"); a refresh that found the SAME schedule only moves `last_updated`;
 *   - a screen first reads the small columns; when the marker is the one it already holds, it reuses the
 *     data it has (a fresh JSON.parse each time, so nothing a caller adds to a task leaks into the next load).
 * A row written by a page that predates this (plain client id, no "@c") is always downloaded in full.
 * --------------------------------------------------------------------------------------------------------- */
const META_COLUMNS = 'id,last_updated,updated_by,is_updating,update_lock_client,update_started_at,total_fetches,total_errors,consecutive_errors,last_error,last_error_at,version,created_at';
const heldCopies = new Map();   // cacheKey -> { marker, json, canon } of the row as this page last downloaded / wrote it
const isContentMarker = (v) => typeof v === 'string' && v.includes('@c');
const newContentMarker = () => `${clientId}@c${Date.now().toString(36)}`;
const wasCleared = (row) => !(new Date(row && row.last_updated).getTime() > 86400000);   // clearCache() sets 1970
/** The same data gives the same text whatever order the database returns an object's keys in. */
function canonicalJson(value) {
    return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v))
        ? Object.keys(v).sort().reduce((o, k) => { o[k] = v[k]; return o; }, {})
        : v);
}
function holdCopy(cacheKey, marker, tasksData) {
    try { heldCopies.set(cacheKey, { marker: marker == null ? null : String(marker), json: JSON.stringify(tasksData), canon: null }); }
    catch (_) { heldCopies.delete(cacheKey); }
}

/**
 * Get current cache from Supabase
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @returns {Promise<Object|null>} Cache object or null if not found
 */
async function getCache(cacheKey = 'primary') {
    const startTime = performance.now();

    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        // Small columns first: the data itself is downloaded only when its marker is not the one held here.
        const held = heldCopies.get(cacheKey);
        if (held && isContentMarker(held.marker)) {
            const { data: meta, error: metaError } = await supabase
                .from('sheets_cache')
                .select(META_COLUMNS)
                .eq('id', cacheKey)
                .single();
            if (!metaError && meta && meta.updated_by === held.marker && !wasCleared(meta)) {
                logger.debug(`[Cache:${cacheKey}] copy unchanged (${(performance.now() - startTime).toFixed(0)}ms) - data not downloaded again`);
                return { ...meta, tasks_data: JSON.parse(held.json) };
            }
        }

        const { data, error } = await supabase
            .from('sheets_cache')
            .select('*')
            .eq('id', cacheKey)
            .single();

        const duration = (performance.now() - startTime).toFixed(0);

        if (error) {
            logger.error(`[Cache:${cacheKey}] Failed to get cache (${duration}ms):`, error);
            return null;
        }
        if (data) holdCopy(cacheKey, data.updated_by, data.tasks_data);

        logger.debug(`[Cache:${cacheKey}] Retrieved cache in ${duration}ms`);
        return data;
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Exception getting cache:`, err);
        return null;
    }
}

/**
 * Attempt to acquire update lock using Supabase function
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @returns {Promise<boolean>} True if lock acquired
 */
async function acquireUpdateLock(cacheKey = 'primary') {
    const startTime = performance.now();

    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        const { data, error } = await supabase
            .rpc('acquire_cache_update_lock', {
                client_identifier: clientId,
                cache_identifier: cacheKey
            });

        const duration = (performance.now() - startTime).toFixed(0);

        if (error) {
            logger.error(`[Cache:${cacheKey}] Failed to acquire lock (${duration}ms):`, error);
            return false;
        }

        const lockAcquired = data === true;
        if (lockAcquired) {
            logger.info(`[Cache:${cacheKey}] Lock acquired - this client is now the leader (${duration}ms)`);
        } else {
            logger.debug(`[Cache:${cacheKey}] Lock acquisition failed - another client is leader (${duration}ms)`);
        }

        return lockAcquired;
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Exception acquiring lock:`, err);
        return false;
    }
}

/**
 * Release update lock
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @returns {Promise<void>}
 */
async function releaseUpdateLock(cacheKey = 'primary') {
    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        const { error } = await supabase
            .rpc('release_cache_update_lock', {
                cache_identifier: cacheKey
            });

        if (error) {
            logger.error(`[Cache:${cacheKey}] Failed to release lock:`, error);
        } else {
            logger.debug(`[Cache:${cacheKey}] Lock released`);
        }
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Exception releasing lock:`, err);
    }
}

/**
 * Update cache with fresh Google Sheets data
 * @param {Array} tasksData - Fresh tasks data from Google Sheets
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @param {Object|null} prev - The row this page read before it fetched (to tell "same schedule" from "changed")
 * @returns {Promise<{ok: boolean, changed: boolean}>} ok = stored; changed = the copy's data was rewritten
 */
async function updateCache(tasksData, cacheKey = 'primary', prev = null) {
    const startTime = performance.now();

    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        // First, get current stats
        const { data: currentCache } = await supabase
            .from('sheets_cache')
            .select('total_fetches')
            .eq('id', cacheKey)
            .single();

        const bookkeeping = {
            last_updated: new Date().toISOString(),
            last_error: null,
            last_error_at: null,
            consecutive_errors: 0,
            total_fetches: ((currentCache && currentCache.total_fetches) || 0) + 1
        };

        // Same schedule as the copy this page read a moment ago: move the time, leave the 0.6 MB of data alone.
        // The write is tied to the marker that was read, so it lands only if nobody rewrote the copy meanwhile.
        const held = heldCopies.get(cacheKey);
        if (prev && prev.updated_by && !wasCleared(prev) && held && held.marker === prev.updated_by) {
            let same = false;
            try {
                if (held.canon == null) held.canon = canonicalJson(JSON.parse(held.json));
                same = held.canon === canonicalJson(JSON.parse(JSON.stringify(tasksData)));
            } catch (_) { same = false; }
            if (same) {
                const marker = isContentMarker(prev.updated_by) ? prev.updated_by : newContentMarker();
                const { data: touched, error: touchError } = await supabase
                    .from('sheets_cache')
                    .update({ ...bookkeeping, updated_by: marker })
                    .eq('id', cacheKey)
                    .eq('updated_by', prev.updated_by)
                    .select('id');
                if (!touchError) {
                    if (touched && touched.length) held.marker = marker;
                    // no row touched = another screen rewrote the copy in between: theirs stands
                    logger.debug(`[Cache:${cacheKey}] schedule unchanged - data not rewritten (${(performance.now() - startTime).toFixed(0)}ms)`);
                    return { ok: true, changed: false };
                }
                logger.warn(`[Cache:${cacheKey}] light update failed, writing the whole copy:`, touchError);
            }
        }

        const marker = newContentMarker();
        const { error } = await supabase
            .from('sheets_cache')
            .update({ ...bookkeeping, tasks_data: tasksData, updated_by: marker })
            .eq('id', cacheKey);

        const duration = (performance.now() - startTime).toFixed(0);

        if (error) {
            logger.error(`[Cache:${cacheKey}] Failed to update cache (${duration}ms):`, error);
            return { ok: false, changed: false };
        }

        holdCopy(cacheKey, marker, tasksData);
        logger.debug(`[Cache:${cacheKey}] Cache updated in database in ${duration}ms (${tasksData.length} items)`);
        return { ok: true, changed: true };
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Exception updating cache:`, err);
        return { ok: false, changed: false };
    }
}

/**
 * Record cache update error
 * @param {Error} error - Error that occurred
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 */
async function recordCacheError(error, cacheKey = 'primary') {
    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        // First, get current error counts
        const { data: currentCache } = await supabase
            .from('sheets_cache')
            .select('consecutive_errors, total_errors')
            .eq('id', cacheKey)
            .single();

        await supabase
            .from('sheets_cache')
            .update({
                last_error: error.message || String(error),
                last_error_at: new Date().toISOString(),
                consecutive_errors: ((currentCache && currentCache.consecutive_errors) || 0) + 1,
                total_errors: ((currentCache && currentCache.total_errors) || 0) + 1
            })
            .eq('id', cacheKey);

        logger.debug(`[Cache:${cacheKey}] Error recorded in cache stats`);
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Failed to record error:`, err);
    }
}

/**
 * Broadcast cache update to all clients via real-time channel
 * @param {Object} info - Update information
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 */
async function broadcastCacheUpdate(info = {}, cacheKey = 'primary') {
    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        const channel = supabase.channel(CACHE_CONFIG.BROADCAST_CHANNEL);

        await channel.send({
            type: 'broadcast',
            event: 'cache_updated',
            payload: {
                timestamp: new Date().toISOString(),
                client_id: clientId,
                cache_key: cacheKey,
                tasks_count: info.tasksCount || 0,
                ...info
            }
        });

        logger.debug(`[Cache:${cacheKey}] Broadcast sent to all clients`);
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Failed to broadcast update:`, err);
    }
}

/**
 * Fetch fresh data from Google Sheets and update cache
 * This function assumes the update lock has already been acquired
 *
 * @param {Function} fetchFunction - Function to fetch data from Google Sheets
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @returns {Promise<Array|null>} Fresh data or null if failed
 */
async function fetchAndUpdateCache(fetchFunction, cacheKey = 'primary', prev = null) {
    const startTime = performance.now();
    logger.info(`[Cache:${cacheKey}] 🔄 Fetching fresh data from Google Sheets API... (leader: ${clientId.substring(0, 12)}...)`);

    try {
        // Fetch from Google Sheets API
        const tasksData = await fetchFunction();

        if (!tasksData || !Array.isArray(tasksData)) {
            throw new Error('Invalid data from Google Sheets');
        }

        // Update cache
        const written = await updateCache(tasksData, cacheKey, prev);

        if (!written.ok) {
            throw new Error('Failed to update cache in Supabase');
        }

        // Broadcast to all clients ("unchanged" = same schedule as before: pages waiting for this refresh are
        // released, pages that only listen have nothing to reload)
        await broadcastCacheUpdate({ tasksCount: tasksData.length, unchanged: !written.changed }, cacheKey);

        const duration = (performance.now() - startTime).toFixed(0);
        logger.info(`[Cache:${cacheKey}] ✅ Fetched ${tasksData.length} items from Google Sheets API in ${duration}ms`);

        return tasksData;

    } catch (err) {
        const duration = (performance.now() - startTime).toFixed(0);
        logger.error(`[Cache:${cacheKey}] Cache refresh failed after ${duration}ms:`, err);

        await recordCacheError(err, cacheKey);
        return null;

    } finally {
        // Always release lock
        await releaseUpdateLock(cacheKey);
    }
}

/**
 * Wait for another client to finish updating cache
 * @param {number} timeoutMs - How long to wait (default: 30s)
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @returns {Promise<Array|null>} Updated cache data or null if timeout
 */
async function waitForCacheUpdate(timeoutMs = 30000, cacheKey = 'primary') {
    logger.debug(`[Cache:${cacheKey}] Waiting for another client to update cache...`);

    return new Promise((resolve) => {
        const startTime = Date.now();
        let resolved = false;

        // Set timeout
        const timeout = setTimeout(() => {
            if (!resolved) {
                resolved = true;
                // Drop our waiter so it can't linger in the list forever.
                const i = oneShotWaiters.indexOf(handleUpdate);
                if (i >= 0) oneShotWaiters.splice(i, 1);
                logger.warn(`[Cache:${cacheKey}] ⚠️ Wait timeout - fetching cache anyway`);
                getCache(cacheKey).then(cache => {
                    resolve(cache ? cache.tasks_data : null);
                });
            }
        }, timeoutMs);

        // One-shot waiter, notified by the shared broadcast handler. Must NOT
        // replace the app's persistent subscription callback — doing so used to
        // permanently kill the page's realtime cache updates the first time it
        // lost a lock election to another client.
        const handleUpdate = async () => {
            if (!resolved) {
                resolved = true;
                clearTimeout(timeout);

                const duration = (Date.now() - startTime).toFixed(0);
                logger.debug(`[Cache:${cacheKey}] Received cache update after ${duration}ms`);

                const cache = await getCache(cacheKey);
                resolve(cache ? cache.tasks_data : null);
            }
        };

        oneShotWaiters.push(handleUpdate);
        ensureCacheChannel();
    });
}

/**
 * Shared broadcast handler: invalidates the local copy, notifies the app's
 * persistent callback, and flushes any one-shot waiters. Reads module state
 * at dispatch time so the channel never needs re-wiring when callbacks change.
 * @param {Object} payload - Broadcast payload
 */
function dispatchCacheUpdate(payload) {
    logger.debug('[Cache] Received cache update broadcast:', payload);
    // Invalidate local copy so the next read pulls fresh data
    const broadcastedKey = payload && payload.payload && payload.payload.cache_key;
    const unchanged = !!(payload && payload.payload && payload.payload.unchanged === true);   // same schedule (2026-12-21)
    if (broadcastedKey && !unchanged) {
        clearLocalCache(broadcastedKey);
    }
    if (cacheOnUpdate && !unchanged) {
        try {
            cacheOnUpdate(payload);
        } catch (err) {
            logger.error('[Cache] onUpdate callback threw:', err);
        }
    }
    if (oneShotWaiters.length > 0) {
        const waiters = oneShotWaiters.splice(0);
        for (const waiter of waiters) {
            try {
                waiter(payload);
            } catch (_) { /* waiter already guards itself */ }
        }
    }
}

/**
 * Subscribe to the broadcast channel if not already subscribed. All consumers
 * (the app's persistent callback and one-shot waiters) share this single
 * channel via dispatchCacheUpdate.
 * @param {boolean} recreate - Tear down and re-subscribe (reconnect path)
 */
async function ensureCacheChannel(recreate = false) {
    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        if (!supabase) {
            logger.warn('[Cache] Supabase client not available, skipping cache subscription');
            return;
        }

        if (cacheSubscription) {
            if (!recreate) return;
            cacheSubscription.unsubscribe();
            cacheSubscription = null;
        }

        cacheSubscription = supabase
            .channel(CACHE_CONFIG.BROADCAST_CHANNEL)
            .on('broadcast', { event: 'cache_updated' }, dispatchCacheUpdate)
            .subscribe((status) => {
                if (status === 'SUBSCRIBED') {
                    logger.info('[Cache] Subscribed to real-time cache updates');
                    // Healthy again — reset backoff and cancel any pending reconnect.
                    cacheReconnectAttempts = 0;
                    if (cacheReconnectTimer) { clearTimeout(cacheReconnectTimer); cacheReconnectTimer = null; }
                } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                    logger.warn(`[Cache] Cache subscription ${status} — scheduling reconnect`);
                    scheduleCacheReconnect();
                }
            });
    } catch (error) {
        logger.error('[Cache] Failed to setup cache subscription:', error);
    }
}

/**
 * Setup real-time subscription for cache updates
 * @param {Function} onUpdate - Persistent callback when cache is updated
 */
export async function setupCacheSubscription(onUpdate) {
    cacheOnUpdate = onUpdate;
    await ensureCacheChannel();
}

/**
 * Remove cache subscription
 */
export function removeCacheSubscription() {
    // Intentional teardown — stop reconnect attempts.
    cacheOnUpdate = null;
    if (cacheReconnectTimer) { clearTimeout(cacheReconnectTimer); cacheReconnectTimer = null; }
    if (cacheSubscription) {
        cacheSubscription.unsubscribe();
        cacheSubscription = null;
        logger.debug('[Cache] Cache subscription removed');
    }
}

/**
 * Main function: Load Google Sheets data from cache or fetch fresh
 *
 * This is the primary entry point for getting Google Sheets data.
 * It implements a smart caching strategy with leader election:
 *
 * 1. Check if cache exists and is fresh → return cached data
 * 2. If stale, try to acquire update lock → fetch and update
 * 3. If lock is held by another client → wait for their update
 * 4. If cache is too stale → force fetch regardless of lock
 *
 * @param {boolean} forceRefresh - Force refresh from Google Sheets
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @param {Function} fetchFunction - Function to fetch data from Google Sheets (required if caching disabled)
 * @returns {Promise<Array>} Data array
 */
export async function loadFromCacheOrFetch(forceRefresh = false, cacheKey = 'primary', fetchFunction = null) {
    // Hot path: localStorage check skips the Supabase round-trip entirely on cross-page nav
    if (!forceRefresh && CACHE_CONFIG.ENABLE_CACHE) {
        const localData = readLocalCache(cacheKey);
        if (localData !== null) {
            logger.info(`[Cache:${cacheKey}] ⚡ localStorage hit - ${localData.length} items (skipped Supabase)`);
            return localData;
        }
    }

    const result = await _loadFromCacheOrFetchImpl(forceRefresh, cacheKey, fetchFunction);

    if (Array.isArray(result) && CACHE_CONFIG.ENABLE_CACHE) {
        writeLocalCache(cacheKey, result);
    }

    return result;
}

const backgroundRefreshes = new Map();   // cacheKey -> Promise while a refresh is running from this page
/** Refresh the shared cache without blocking the caller: one attempt at the lock; if someone else holds it, they
 *  are refreshing already and their broadcast reaches every open page. */
function refreshCacheInBackground(fetchFunction, cacheKey = 'primary', prev = null) {
    if (backgroundRefreshes.has(cacheKey)) return backgroundRefreshes.get(cacheKey);
    const p = (async () => {
        try {
            const lockAcquired = await acquireUpdateLock(cacheKey);
            if (!lockAcquired) { logger.info(`[Cache:${cacheKey}] background refresh: someone else is refreshing`); return; }
            const fresh = await fetchAndUpdateCache(fetchFunction, cacheKey, prev);
            if (Array.isArray(fresh)) writeLocalCache(cacheKey, fresh);
            logger.info(`[Cache:${cacheKey}] background refresh done (${Array.isArray(fresh) ? fresh.length : 0} tasks)`);
        } catch (err) {
            logger.warn(`[Cache:${cacheKey}] background refresh failed (stale data stays on screen):`, err);
        } finally {
            backgroundRefreshes.delete(cacheKey);
        }
    })();
    backgroundRefreshes.set(cacheKey, p);
    return p;
}

async function _loadFromCacheOrFetchImpl(forceRefresh, cacheKey, fetchFunction) {
    const startTime = performance.now();
    logger.debug(`[Cache:${cacheKey}] loadFromCacheOrFetch() called (force: ${forceRefresh}, enabled: ${CACHE_CONFIG.ENABLE_CACHE})`);

    // If caching is disabled, always fetch directly
    if (!CACHE_CONFIG.ENABLE_CACHE) {
        logger.debug(`[Cache:${cacheKey}] Caching disabled, fetching directly from Google Sheets`);
        if (fetchFunction) {
            return await fetchFunction();
        }
        throw new Error('fetchFunction is required when caching is disabled');
    }

    // Validate fetchFunction is provided
    if (!fetchFunction) {
        throw new Error('fetchFunction parameter is required');
    }

    try {
        // Get current cache
        const cache = await getCache(cacheKey);

        // Stale but usable (older than the 5-min TTL, younger than MAX_STALE): show it NOW and refresh behind the
        // scenes. Nobody waits for whoever is refreshing any more (that wait was up to 30 s). 2026-10-23
        if (!forceRefresh && cache && Array.isArray(cache.tasks_data) && cache.tasks_data.length > 0 && !isCacheFresh(cache) && !isCacheTooStale(cache)) {
            refreshCacheInBackground(fetchFunction, cacheKey, cache);
            return cache.tasks_data;
        }

        // Check if cache is fresh and force refresh not requested
        if (!forceRefresh && cache && isCacheFresh(cache)) {
            const duration = (performance.now() - startTime).toFixed(0);
            const cacheAge = Math.round((Date.now() - new Date(cache.last_updated).getTime()) / 1000);
            logger.info(`[Cache:${cacheKey}] ✅ Cache hit - loaded ${cache.tasks_data.length} items in ${duration}ms (cache age: ${cacheAge}s)`);
            return cache.tasks_data;
        }

        // Cache is stale or doesn't exist - try to update
        logger.info(`[Cache:${cacheKey}] ⚠️ Cache miss - cache is stale or missing, attempting refresh...`);

        // Try to acquire update lock (with retries)
        let lockAcquired = false;
        for (let i = 0; i < CACHE_CONFIG.MAX_UPDATE_RETRIES; i++) {
            lockAcquired = await acquireUpdateLock(cacheKey);

            if (lockAcquired) {
                break;
            }

            // A forced refresh (the Refresh buttons) does not queue behind whoever is refreshing: it reads the sheet itself
            if (forceRefresh) break;

            // Lock not acquired - another client is updating
            if (i < CACHE_CONFIG.MAX_UPDATE_RETRIES - 1) {
                logger.debug(`[Cache:${cacheKey}] Lock held by another client, retrying in ${CACHE_CONFIG.UPDATE_RETRY_DELAY_MS}ms...`);
                await new Promise(resolve => setTimeout(resolve, CACHE_CONFIG.UPDATE_RETRY_DELAY_MS));
            }
        }

        if (lockAcquired) {
            // We got the lock - we're the leader, fetch and update
            const freshData = await fetchAndUpdateCache(fetchFunction, cacheKey, cache);

            if (freshData) {
                return freshData;
            }

            // A forced refresh never settles for the saved copy: the catch below reads the sheet once more and, if
            // that fails too, the error reaches the button (2026-12-08)
            if (forceRefresh) throw new Error('Forced refresh: the Google Sheet read or the shared-copy update failed');

            // Fetch failed - use stale cache if available
            if (cache && cache.tasks_data) {
                logger.warn(`[Cache:${cacheKey}] ⚠️ Fetch failed, using stale cache`);
                return cache.tasks_data;
            }

            // No cache available - must throw error
            throw new Error('Cache update failed and no stale cache available');
        } else {
            // Lock not acquired - another client is updating
            // A forced refresh reads the sheet itself right now (their read may have started before the edit the user
            // is waiting for) and stores what it found for everyone (2026-12-08)
            if (forceRefresh) {
                logger.info(`[Cache:${cacheKey}] forced refresh while someone else is refreshing: reading the sheet directly`);
                const direct = await fetchFunction();
                if (Array.isArray(direct)) {
                    const written = await updateCache(direct, cacheKey, cache);
                    if (written.ok) await broadcastCacheUpdate({ tasksCount: direct.length, unchanged: !written.changed }, cacheKey);
                }
                return direct;
            }
            // Check if cache is too stale to wait
            if (isCacheTooStale(cache)) {
                logger.warn(`[Cache:${cacheKey}] ⚠️ Cache too stale, fetching directly`);
                return await fetchFunction();
            }

            // Wait for other client's update
            const updatedData = await waitForCacheUpdate(30000, cacheKey);

            if (updatedData) {
                const duration = (performance.now() - startTime).toFixed(0);
                logger.debug(`[Cache:${cacheKey}] Received update from other client (${duration}ms)`);
                return updatedData;
            }

            // Wait timed out - use stale cache if available
            if (cache && cache.tasks_data) {
                logger.warn(`[Cache:${cacheKey}] ⚠️ Wait timeout, using stale cache`);
                return cache.tasks_data;
            }

            // Fallback to direct fetch
            logger.warn(`[Cache:${cacheKey}] ⚠️ No cache available, fetching directly`);
            return await fetchFunction();
        }

    } catch (err) {
        const duration = (performance.now() - startTime).toFixed(0);
        logger.error(`[Cache:${cacheKey}] ❌ loadFromCacheOrFetch failed after ${duration}ms:`, err);

        // Last resort - try direct fetch
        logger.warn(`[Cache:${cacheKey}] Falling back to direct Google Sheets fetch`);
        return await fetchFunction();
    }
}

/**
 * Force refresh cache from Google Sheets
 * @returns {Promise<Array>} Fresh tasks data
 */
export async function forceRefreshCache() {
    logger.debug('[Cache] Force refresh requested');
    return await loadFromCacheOrFetch(true);
}

/**
 * Get cache statistics for monitoring
 * @returns {Promise<Object|null>} Cache statistics
 */
export async function getCacheStats() {
    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        const { data, error } = await supabase
            .from('sheets_cache_status')
            .select('*')
            .eq('id', 'primary')
            .single();

        if (error) {
            logger.error('[Cache] Failed to get cache stats:', error);
            return null;
        }

        return data;
    } catch (err) {
        logger.error('[Cache] Exception getting cache stats:', err);
        return null;
    }
}

/**
 * Clear cache (for debugging/testing)
 * @param {string} cacheKey - Cache identifier (default: 'primary')
 * @returns {Promise<boolean>} True if successful
 */
export async function clearCache(cacheKey = 'primary') {
    try {
        // Ensure Supabase is initialized
        if (!getSupabaseClient()) {
            await initializeSupabase();
        }

        const supabase = getSupabaseClient();

        const { error } = await supabase
            .from('sheets_cache')
            .update({
                tasks_data: [],
                updated_by: clientId,                    // no content marker: nobody may reuse the data they hold
                last_updated: new Date(0).toISOString(), // Force stale
                is_updating: false,
                update_lock_client: null,
                update_started_at: null
            })
            .eq('id', cacheKey);

        if (error) {
            logger.error(`[Cache:${cacheKey}] Failed to clear cache:`, error);
            return false;
        }

        clearLocalCache(cacheKey);
        heldCopies.delete(cacheKey);
        logger.info(`[Cache:${cacheKey}] ✅ Cache cleared`);
        return true;
    } catch (err) {
        logger.error(`[Cache:${cacheKey}] Exception clearing cache:`, err);
        return false;
    }
}

/**
 * Load tasks sheet from cache or fetch from Google Sheets
 * To be used by sheets-service.js fetchTasks()
 * @param {Function} fetchFunction - Function to fetch tasks from Google Sheets
 * @param {boolean} forceRefresh - Force refresh from API
 * @returns {Promise<Array>} Tasks data
 */
export async function loadTasksFromCacheOrFetch(fetchFunction, forceRefresh = false) {
    return await loadFromCacheOrFetch(forceRefresh, 'tasks', fetchFunction);
}

/**
 * Load staging sheet from cache or fetch from Google Sheets
 * To be used by sheets-service.js getStagingData()
 * @param {Function} fetchFunction - Function to fetch staging data from Google Sheets
 * @param {boolean} forceRefresh - Force refresh from API
 * @returns {Promise<Array>} Staging sheet data (2D array)
 */
export async function loadStagingFromCacheOrFetch(fetchFunction, forceRefresh = false) {
    return await loadFromCacheOrFetch(forceRefresh, 'staging', fetchFunction);
}
