/**
 * Portal sign-in switch (2026-12-07).
 *
 * false = the site opens as it always did (no sign-in screen).
 * true  = every page asks for the work email and password before it reads or saves anything
 *         (src/services/sign-in.js, called from initializeSupabase in supabase-service.js).
 *
 * A test copy sets window.__SIGN_IN_REQUIRED = true to try the screen while this stays false.
 *
 * @module config/sign-in-config
 */
export const SIGN_IN_REQUIRED = false;

/** Shown on the sign-in screen. */
export const SIGN_IN_TITLE = 'Concrete Works East';
export const SIGN_IN_SUBTITLE = 'Company portal — employees only';
