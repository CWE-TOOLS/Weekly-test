/**
 * Portal sign-in (2026-12-07).
 *
 * User: "more and more sensitive company information is basically available to anyone who knows the web address
 * ... it's time to create something that will only allow company employees with a user name and a password
 * access it". Decided the same day: the user name is the WORK EMAIL; office staff have their own account, shop
 * screens and shared computers use a few shared accounts.
 *
 * The accounts live in Supabase Auth (created in the Supabase dashboard, never here; the password is kept by
 * Supabase, not by this site). One screen for every page: supabase-service.js calls requireSignIn() right after
 * it creates the database client, and nothing is read or saved until it resolves. The browser keeps the session,
 * so a computer signs in once and stays signed in; every page of the site shares it.
 *
 * Also handled here:
 *  - "Forgot password": emails a link; the link opens the site with "#...type=recovery" and this screen asks for
 *    the new password. The link of an invitation ("type=invite") is handled the same way: choose a password.
 *  - A small "signed in as ... / Sign out" line at the bottom left of the page (not inside a framed page).
 *  - Signed out in another tab, or the account removed: the page reloads onto the sign-in screen.
 *
 * This screen alone does not protect the data: the database is closed to people who are not signed in by its
 * own rules (row level security, run in Supabase). The screen is what lets everyone sign in before that.
 *
 * @module services/sign-in
 */

import { SIGN_IN_REQUIRED, SIGN_IN_TITLE, SIGN_IN_SUBTITLE } from '../config/sign-in-config.js';
import { logger } from '../utils/logger.js';

// Read before the database library gets to tidy the address bar: did the page open from an emailed link?
const HASH = (typeof location !== 'undefined' && location.hash) || '';
const LINK_KIND = (HASH.match(/[#&]type=(recovery|invite)\b/) || [])[1] || '';
const LINK_ERROR = /[#&]error=/.test(HASH) ? decodeURIComponent(((HASH.match(/[#&]error_description=([^&]*)/) || [])[1] || '').replace(/\+/g, ' ')) : '';

const MIN_PASSWORD = 8;

/** Is the sign-in screen switched on for this page? */
export function signInRequired() {
    if (typeof window !== 'undefined' && window.__SIGN_IN_REQUIRED !== undefined) return !!window.__SIGN_IN_REQUIRED;
    return SIGN_IN_REQUIRED;
}

let currentEmail = '';
/** The email of the person signed in on this computer ('' when nobody is, or the screen is off). */
export function signedInEmail() { return currentEmail; }

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

const STYLE = `
.psi-veil { position: fixed; inset: 0; z-index: 2147483000; background: #0f172a; display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; overflow: auto; font: 15px/1.45 'Segoe UI', Arial, sans-serif; color: #0f172a; }
.psi-card { width: 380px; max-width: 100%; background: #fff; border-radius: 14px; box-shadow: 0 20px 60px rgba(0, 0, 0, .45); padding: 26px 26px 22px; box-sizing: border-box; text-align: left; }
.psi-card h1, .psi-card h2 { text-align: left; border: 0; padding: 0; background: none; text-transform: none; letter-spacing: 0; }
.psi-card h1 { margin: 0; font-size: 21px; font-weight: 700; color: #0f172a; }
.psi-sub { margin: 2px 0 18px; color: #64748b; font-size: 13px; }
.psi-card h2 { margin: 0 0 12px; font-size: 16px; font-weight: 700; color: #0f172a; }
.psi-card label { display: block; margin: 12px 0 4px; font-size: 12px; font-weight: 700; color: #475569; text-transform: uppercase; letter-spacing: .3px; }
.psi-card input { display: block; width: 100%; box-sizing: border-box; font: inherit; padding: 9px 11px; border: 1px solid #94a3b8; border-radius: 8px; background: #fff; color: #0f172a; }
.psi-card input[hidden] { display: none; }
.psi-card input:focus { outline: 2px solid #1e3a8a; outline-offset: 1px; border-color: #1e3a8a; }
.psi-go { display: block; width: 100%; margin-top: 18px; font: inherit; font-weight: 700; padding: 10px 14px; border: 0; border-radius: 8px; background: #1e3a8a; color: #fff; cursor: pointer; }
.psi-go:hover, .psi-go:focus { background: #1d4ed8; box-shadow: none; }
.psi-go:disabled { opacity: .6; cursor: default; }
.psi-link { display: inline-block; margin-top: 12px; padding: 0; font: inherit; font-size: 13px; border: 0; background: none; color: #1d4ed8; cursor: pointer; text-decoration: underline; }
.psi-link:hover, .psi-link:focus { background: none; box-shadow: none; color: #1e3a8a; }
.psi-msg { margin-top: 12px; padding: 8px 10px; border-radius: 8px; font-size: 13px; }
.psi-msg[hidden] { display: none; }
.psi-msg.psi-bad { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
.psi-msg.psi-ok { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; }
.psi-hint { margin-top: 4px; color: #64748b; font-size: 12px; }
.psi-who { position: fixed; left: 8px; bottom: 6px; z-index: 99980; font: 11px/1.3 'Segoe UI', Arial, sans-serif; color: #475569; background: rgba(255, 255, 255, .92); border: 1px solid #cbd5e1; border-radius: 999px; padding: 2px 9px; opacity: .6; }
.psi-who:hover, .psi-who:focus-within { opacity: 1; }
.psi-who button { font: inherit; border: 0; background: none; padding: 0 0 0 6px; margin: 0; color: #1d4ed8; cursor: pointer; text-decoration: underline; }
.psi-who button:hover, .psi-who button:focus { background: none; box-shadow: none; color: #1e3a8a; }
@media print { .psi-veil, .psi-who { display: none !important; } }
`;
function ensureStyle() {
    if (document.getElementById('psi-style')) return;
    const st = document.createElement('style');
    st.id = 'psi-style';
    st.textContent = STYLE;
    document.head.appendChild(st);
}

/** Plain words for what the sign-in service answers. */
function plainError(err) {
    const msg = String(err?.message || err || '');
    if (/invalid login credentials/i.test(msg)) return 'That email and password do not match. Try again, or use “Forgot password”.';
    if (/email not confirmed/i.test(msg)) return 'This account has not been confirmed yet. Open the link in the email you were sent, or ask for a new one.';
    if (/rate limit|too many|only request this after/i.test(msg)) return 'Too many tries in a short time. Wait a minute and try again.';
    if (/same.*password|different from the old/i.test(msg)) return 'The new password has to be different from the old one.';
    if (/password/i.test(msg) && /(least|short|weak|characters)/i.test(msg)) return `That password is too weak. Use at least ${MIN_PASSWORD} characters.`;
    if (/failed to fetch|network|load failed/i.test(msg)) return 'Could not reach the sign-in service. Check the internet connection and try again.';
    if (/banned|disabled/i.test(msg)) return 'This account has been switched off. Ask the office to switch it back on.';
    return 'Could not sign in: ' + (msg || 'unknown error') + '.';
}

function cleanAddressBar() {
    try { if (location.hash && /access_token=|type=(recovery|invite)|error=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search); } catch (err) { /* cosmetic */ }
}

/** The small line that says who is signed in, with Sign out. Not inside a framed page (the outer page shows it). */
function showWho(client, email) {
    currentEmail = email || '';
    let framed = false;
    try { framed = window.top !== window.self; } catch (err) { framed = true; }
    if (framed) return;
    ensureStyle();
    let el = document.getElementById('psi-who');
    if (!el) {
        el = document.createElement('div');
        el.id = 'psi-who';
        el.className = 'psi-who';
        (document.body || document.documentElement).appendChild(el);
    }
    el.innerHTML = `<span title="Signed in on this computer">${esc(email || 'Signed in')}</span><button type="button" id="psi-out" title="Sign out of the portal on this computer">Sign out</button>`;
    el.querySelector('#psi-out').addEventListener('click', async () => {
        if (!window.confirm('Sign out of the portal on this computer?')) return;
        try { await client.auth.signOut(); } catch (err) { logger.warn('[sign-in] sign out failed:', err); }
        location.reload();
    });
}

/**
 * Wait until somebody is signed in on this computer; show the sign-in screen if nobody is.
 * @param {Object} client - the Supabase client (supabase-js v2)
 * @returns {Promise<Object>} the session
 */
export async function requireSignIn(client) {
    if (typeof document === 'undefined' || !client?.auth) return null;
    let session = null;
    try { session = (await client.auth.getSession())?.data?.session || null; }
    catch (err) { logger.warn('[sign-in] could not read the saved session:', err); }

    let wasIn = !!session;
    let settle = null;                                   // set while the screen is up
    // Other tabs and framed pages share the session: signing in there lets this page in, signing out sends it back.
    client.auth.onAuthStateChange((event, s) => {
        if (event === 'SIGNED_OUT' && wasIn) { wasIn = false; setTimeout(() => location.reload(), 0); return; }
        if (s && (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED')) {
            if (settle && !settle.choosing) settle.done(s);
        }
    });

    const mustChoose = !!session && !!LINK_KIND;       // opened from "forgot password" or an invitation
    if (session && !mustChoose) { cleanAddressBar(); showWho(client, session.user?.email); return session; }

    session = await new Promise((resolve) => {
        ensureStyle();
        const veil = document.createElement('div');
        veil.className = 'psi-veil';
        veil.setAttribute('role', 'dialog');
        veil.setAttribute('aria-modal', 'true');
        veil.setAttribute('aria-label', 'Sign in');
        (document.body || document.documentElement).appendChild(veil);
        const state = { choosing: mustChoose, done: null };
        settle = state;
        const finish = (s) => { if (!settle) return; settle = null; veil.remove(); cleanAddressBar(); resolve(s); };
        state.done = finish;
        const head = `<h1>${esc(SIGN_IN_TITLE)}</h1><div class="psi-sub">${esc(SIGN_IN_SUBTITLE)}</div>`;

        const drawSignIn = (note = '', noteKind = 'psi-bad', email = '') => {
            state.choosing = false;
            veil.innerHTML = `<form class="psi-card" id="psi-form" novalidate>
                ${head}
                <h2>Sign in</h2>
                <label for="psi-email">Work email</label>
                <input type="email" id="psi-email" name="email" autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(email)}" required>
                <label for="psi-pass">Password</label>
                <input type="password" id="psi-pass" name="password" autocomplete="current-password" required>
                <div class="psi-msg ${noteKind}" id="psi-msg" role="alert"${note ? '' : ' hidden'}>${esc(note)}</div>
                <button type="submit" class="psi-go" id="psi-go">Sign in</button>
                <button type="button" class="psi-link" id="psi-forgot">Forgot password?</button>
            </form>`;
            const $ = sel => veil.querySelector(sel);
            const say = (text, kind = 'psi-bad') => { const m = $('#psi-msg'); m.className = 'psi-msg ' + kind; m.textContent = text; m.hidden = !text; };
            const busy = (on, label) => { $('#psi-go').disabled = on; $('#psi-forgot').disabled = on; $('#psi-go').textContent = on ? label : 'Sign in'; };
            $('#psi-form').addEventListener('submit', async (e) => {
                e.preventDefault();
                const mail = String($('#psi-email').value || '').trim();
                const pass = String($('#psi-pass').value || '');
                if (!mail || !pass) return say('Type your work email and your password.');
                say(''); busy(true, 'Signing in…');
                try {
                    const { data, error } = await client.auth.signInWithPassword({ email: mail, password: pass });
                    if (error) throw error;
                    finish(data.session);
                } catch (err) {
                    logger.warn('[sign-in] sign in refused:', err?.message || err);
                    busy(false); say(plainError(err));
                    try { $('#psi-pass').focus(); $('#psi-pass').select(); } catch (e2) { /* focus is a convenience */ }
                }
            });
            $('#psi-forgot').addEventListener('click', async () => {
                const mail = String($('#psi-email').value || '').trim();
                if (!mail) { say('Type your work email first, then click “Forgot password?”.'); try { $('#psi-email').focus(); } catch (e2) { /* convenience */ } return; }
                say(''); busy(true, 'Sending…');
                try {
                    const { error } = await client.auth.resetPasswordForEmail(mail, { redirectTo: location.origin + location.pathname });
                    if (error) throw error;
                    busy(false);
                    say('If that address has an account, an email with a link to choose a new password is on its way. Open the link on this computer.', 'psi-ok');
                } catch (err) {
                    logger.warn('[sign-in] password email refused:', err?.message || err);
                    busy(false); say(plainError(err).replace('Could not sign in', 'Could not send the email'));
                }
            });
            try { (email ? $('#psi-pass') : $('#psi-email')).focus(); } catch (e2) { /* convenience */ }
        };

        const drawChoose = (s) => {
            state.choosing = true;
            const invited = LINK_KIND === 'invite';
            veil.innerHTML = `<form class="psi-card" id="psi-form" novalidate>
                ${head}
                <h2>${invited ? 'Welcome — choose your password' : 'Choose a new password'}</h2>
                <div class="psi-hint" style="margin:0 0 4px">For ${esc(s.user?.email || 'your account')}.</div>
                <input type="email" name="email" autocomplete="username" value="${esc(s.user?.email || '')}" hidden>
                <label for="psi-new">New password</label>
                <input type="password" id="psi-new" name="new-password" autocomplete="new-password" required>
                <div class="psi-hint">At least ${MIN_PASSWORD} characters.</div>
                <label for="psi-new2">The same password again</label>
                <input type="password" id="psi-new2" name="new-password-again" autocomplete="new-password" required>
                <div class="psi-msg psi-bad" id="psi-msg" role="alert" hidden></div>
                <button type="submit" class="psi-go" id="psi-go">Save password and continue</button>
            </form>`;
            const $ = sel => veil.querySelector(sel);
            const say = (text) => { const m = $('#psi-msg'); m.textContent = text; m.hidden = !text; };
            $('#psi-form').addEventListener('submit', async (e) => {
                e.preventDefault();
                const a = String($('#psi-new').value || ''), b = String($('#psi-new2').value || '');
                if (a.length < MIN_PASSWORD) return say(`Use at least ${MIN_PASSWORD} characters.`);
                if (a !== b) return say('The two passwords are not the same. Type them again.');
                say(''); $('#psi-go').disabled = true; $('#psi-go').textContent = 'Saving…';
                try {
                    const { error } = await client.auth.updateUser({ password: a });
                    if (error) throw error;
                    state.choosing = false;
                    finish(s);
                } catch (err) {
                    logger.warn('[sign-in] new password refused:', err?.message || err);
                    $('#psi-go').disabled = false; $('#psi-go').textContent = 'Save password and continue';
                    say(plainError(err).replace('Could not sign in', 'Could not save the password'));
                }
            });
            try { $('#psi-new').focus(); } catch (e2) { /* convenience */ }
        };

        if (mustChoose) drawChoose(session);
        else drawSignIn(LINK_ERROR ? 'That link is no longer good (it was used already, or it is too old). Ask for a new one with “Forgot password?”.' : '');
    });

    wasIn = true;
    showWho(client, session?.user?.email);
    return session;
}
