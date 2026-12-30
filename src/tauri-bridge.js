// Core Tauri bridge for frontend modules.

import { isTrustedChildDualSlot } from './tauri/main/kernel/dual-slot/dual-slot-identity.js';

// Normalize the child slot URL immediately before jQuery UI tabs() initializes:
// <base href="/"> resolves "#hash" anchors to "/", so leaving "?tt_slot=2" on
// location.href causes jQuery UI tabs() to treat local "#bg_menu_content" tabs as
// remote AJAX URLs and inject a duplicate copy of index.html into #bg_tabs!
if (typeof window !== 'undefined' && isTrustedChildDualSlot() && window.location.search.includes('tt_slot=')) {
    try {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('tt_slot');
        window.history.replaceState(
            window.history.state,
            '',
            `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`,
        );
    } catch {
        // Ignore history normalization errors in non-standard test environments.
    }
}

const childSlotUnlisteners = new Set();
let childCleanupInstalled = false;

function ensureChildSlotUnloadCleanup() {
    if (childCleanupInstalled || typeof window === 'undefined') {
        return;
    }
    childCleanupInstalled = true;
    window.addEventListener('pagehide', () => {
        for (const unlisten of childSlotUnlisteners) {
            try {
                unlisten();
            } catch {
                // Ignore teardown errors when parent or frame is unloading.
            }
        }
        childSlotUnlisteners.clear();
    }, { once: true });
}

function getTauri() {
    if (typeof window === 'undefined') {
        return null;
    }

    // Trusted child dual-slot frames MUST route through window.top.__TAURI__ FIRST:
    // on Android WebView, Wry injects a window.__TAURI__ stub into child frames too,
    // but native evaluateJavascript IPC callbacks only execute in window.top.
    if (isTrustedChildDualSlot()) {
        try {
            return window.top?.__TAURI__ || null;
        } catch {
            return null;
        }
    }

    return window.__TAURI__ || null;
}

function adoptFromTopRealm(value) {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (value instanceof ArrayBuffer || value instanceof Uint8Array) {
        return value;
    }
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall through for objects carrying non-cloneable members.
        }
    }
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
        const src = new Uint8Array(value);
        const copy = new Uint8Array(src.byteLength);
        copy.set(src);
        return copy.buffer;
    }
    if (ArrayBuffer.isView(value)) {
        const src = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        const copy = new Uint8Array(src.byteLength);
        copy.set(src);
        return copy;
    }
    return value;
}

function adoptErrorFromTopRealm(error) {
    if (error === null || error === undefined || typeof error !== 'object' || error instanceof Error) {
        return error;
    }
    const tag = Object.prototype.toString.call(error);
    if (tag === '[object Error]' || tag === '[object DOMException]') {
        const message = typeof error.message === 'string' ? error.message : String(error);
        const localError = new Error(message);
        for (const key of ['name', 'code', 'details', 'cause']) {
            if (key in error) {
                try {
                    localError[key] = adoptFromTopRealm(error[key]);
                } catch {
                    // Ignore non-transferable error fields.
                }
            }
        }
        return localError;
    }
    // Preserve structured Rust CommandError variant objects (e.g. { NotFound: "..." }).
    return adoptFromTopRealm(error);
}

function adaptArgForTopRealm(arg) {
    if (!arg || typeof arg !== 'object') {
        return arg;
    }
    try {
        const topWin = window.top;
        const TopChannel = topWin?.__TAURI__?.core?.Channel;
        if ('__TAURI_CHANNEL_MARKER__' in arg || (typeof TopChannel === 'function' && arg instanceof TopChannel)) {
            return arg;
        }
        const TopUint8Array = topWin?.Uint8Array;
        if (typeof TopUint8Array === 'function') {
            if (arg instanceof ArrayBuffer || Object.prototype.toString.call(arg) === '[object ArrayBuffer]') {
                const src = new Uint8Array(arg);
                const out = new TopUint8Array(src.byteLength);
                out.set(src);
                return out;
            }
            if (ArrayBuffer.isView(arg)) {
                if (arg instanceof TopUint8Array) {
                    return arg;
                }
                const src = new Uint8Array(arg.buffer, arg.byteOffset, arg.byteLength);
                const out = new TopUint8Array(src.byteLength);
                out.set(src);
                return out;
            }
        }
        if (typeof Headers === 'function' && arg instanceof Headers) {
            return adaptArgForTopRealm(Object.fromEntries(arg.entries()));
        }
        if (Array.isArray(arg) && typeof topWin?.Array === 'function') {
            const out = new topWin.Array(arg.length);
            for (let i = 0; i < arg.length; i += 1) {
                out[i] = adaptArgForTopRealm(arg[i]);
            }
            return out;
        }
        if (isPlainObject(arg) && typeof topWin?.Object === 'function') {
            const out = new topWin.Object();
            for (const [key, value] of Object.entries(arg)) {
                out[key] = adaptArgForTopRealm(value);
            }
            return out;
        }
    } catch {
        // Ignore cross-frame constructor lookup failures.
    }
    if (typeof Headers === 'function' && arg instanceof Headers) {
        return Object.fromEntries(arg.entries());
    }
    if (isPlainObject(arg) && typeof Headers === 'function' && arg.headers instanceof Headers) {
        return { ...arg, headers: Object.fromEntries(arg.headers.entries()) };
    }
    return arg;
}

function isPlainObject(value) {
    if (Object.prototype.toString.call(value) !== '[object Object]') {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === null || prototype === Object.prototype;
}

function withTauriArgumentAliases(args) {
    if (!isPlainObject(args)) {
        return args;
    }

    const aliased = { ...args };
    for (const [key, value] of Object.entries(args)) {
        if (!key.includes('_')) {
            continue;
        }

        const camelCaseKey = key.replace(/_+([a-zA-Z0-9])/g, (_, char) => char.toUpperCase());
        if (!Object.prototype.hasOwnProperty.call(aliased, camelCaseKey)) {
            aliased[camelCaseKey] = value;
        }
    }

    return aliased;
}

export const invoke = (...args) => {
    const fn = getTauri()?.core?.invoke;
    if (typeof fn !== 'function') {
        throw new Error('Tauri invoke is unavailable');
    }

    const childSlot = isTrustedChildDualSlot();
    let callArgs = args;
    if (args.length >= 2 && isPlainObject(args[1])) {
        callArgs = [args[0], withTauriArgumentAliases(args[1]), ...args.slice(2)];
    }

    if (!childSlot) {
        return fn(...callArgs);
    }

    const adaptedArgs = callArgs.map((arg, index) => (index === 0 ? arg : adaptArgForTopRealm(arg)));
    return Promise.resolve(fn(...adaptedArgs)).then(
        result => adoptFromTopRealm(result),
        (error) => {
            throw adoptErrorFromTopRealm(error);
        },
    );
};

function getHostSafeInvoke() {
    if (typeof window === 'undefined') {
        return null;
    }

    const fn = window.__TAURITAVERN__?.invoke?.safeInvoke;
    return typeof fn === 'function' ? fn : null;
}

async function invokeWithHostNormalization(command, args) {
    const safeInvoke = getHostSafeInvoke();
    if (safeInvoke) {
        return safeInvoke(command, args);
    }

    return args === undefined ? invoke(command) : invoke(command, args);
}

export const listen = (...args) => {
    const fn = getTauri()?.event?.listen;
    if (typeof fn !== 'function') {
        throw new Error('Tauri listen is unavailable');
    }
    if (!isTrustedChildDualSlot()) {
        return fn(...args);
    }

    ensureChildSlotUnloadCleanup();
    const [eventName, handler, options] = args;
    const wrappedHandler = typeof handler === 'function'
        ? (event) => handler(adoptFromTopRealm(event))
        : handler;
    return Promise.resolve(fn(eventName, wrappedHandler, options)).then((unlisten) => {
        if (typeof unlisten !== 'function') {
            return unlisten;
        }
        childSlotUnlisteners.add(unlisten);
        return () => {
            childSlotUnlisteners.delete(unlisten);
            return unlisten();
        };
    });
};

export function createChannel(onmessage) {
    const Channel = getTauri()?.core?.Channel;
    if (typeof Channel !== 'function') {
        throw new Error('Tauri Channel is unavailable');
    }

    if (isTrustedChildDualSlot() && typeof onmessage === 'function') {
        return new Channel(message => onmessage(adoptFromTopRealm(message)));
    }

    return new Channel(onmessage);
}

export function getCurrentWindow() {
    const getCurrentWindow = getTauri()?.window?.getCurrentWindow;
    if (typeof getCurrentWindow !== 'function') {
        throw new Error('Tauri window API is unavailable');
    }
    return getCurrentWindow();
}

// Optional plugin: absence is a valid state, not an error.
export function getBarcodeScanner() {
    return getTauri()?.barcodeScanner;
}

export const convertFileSrc = (path, protocol) => {
    const fn = getTauri()?.core?.convertFileSrc;
    if (typeof fn !== 'function') {
        throw new Error('Tauri convertFileSrc is unavailable');
    }
    return fn(path, protocol);
};

export async function getClientVersion() {
    return invoke('get_client_version');
}

export async function checkForUpdate(channel) {
    return invokeWithHostNormalization('check_for_update', { channel });
}

export async function getTauriTavernSettings() {
    return invoke('get_tauritavern_settings');
}

export async function getGenerationNotificationState() {
    return invoke('get_generation_notification_state');
}

export async function getChatBackupStorageStats() {
    return invoke('get_chat_backup_storage_stats');
}

export async function updateTauriTavernSettings(dto) {
    if (!isPlainObject(dto)) {
        throw new Error('Invalid TauriTavern settings DTO');
    }

    return invokeWithHostNormalization('update_tauritavern_settings', { dto });
}

export async function exchangeOpenRouterCode(code, codeVerifier) {
    return invokeWithHostNormalization('exchange_openrouter_code', {
        dto: { code, code_verifier: codeVerifier },
    });
}

export async function getOpenRouterProviders() {
    return invokeWithHostNormalization('get_openrouter_providers');
}

export async function getOpenRouterModelProviders(model) {
    return invokeWithHostNormalization('get_openrouter_model_providers', { dto: { model } });
}

export async function getNanoGptModelProviders(model) {
    return invokeWithHostNormalization('get_nanogpt_model_providers', { dto: { model } });
}

export async function getRuntimePaths() {
    return invoke('get_runtime_paths');
}

/** Saves the folder the user picks as the next data root; `null` when they cancel. */
export async function pickDataRoot() {
    return invokeWithHostNormalization('pick_data_root');
}

export function writeClipboardText(text) {
    return invoke('plugin:clipboard-manager|write_text', { text });
}

function normalizeExternalUrl(url) {
    const value = String(url instanceof URL ? url.href : url ?? '').trim();
    if (!value) {
        throw new Error('External URL is required');
    }

    try {
        return new URL(value, window.location.href).toString();
    } catch {
        throw new Error(`Invalid external URL: ${value}`);
    }
}

export async function openExternalUrl(url, openWith) {
    const href = normalizeExternalUrl(url);
    return invoke('plugin:opener|open_url', {
        url: href,
        with: openWith,
    });
}
