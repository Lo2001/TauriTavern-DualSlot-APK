// @ts-check

/**
 * @typedef {{
 *   slotId: number;
 *   characterName: string;
 *   avatarSrc: string;
 *   modelLabel: string;
 *   chatId: string;
 *   isGenerating: boolean;
 *   ready: boolean;
 * }} DualSlotTelemetrySnapshot
 */

/**
 * @typedef {{
 *   getSlotId: (frame: Element | null) => number;
 *   registerFrame: (frame: Element, slotId: number) => void;
 *   unregisterFrame: (frame: Element) => void;
 *   publishTelemetry: (snapshot: DualSlotTelemetrySnapshot) => void;
 *   subscribeTelemetry: (listener: (snapshot: DualSlotTelemetrySnapshot) => void) => () => void;
 *   notifyCharactersChanged: (sourceSlotId: number) => void;
 *   subscribeCharactersChanged: (listener: (sourceSlotId: number) => void) => () => void;
 * }} DualSlotTopRegistry
 */

const REGISTRY_SYMBOL = Symbol.for('tauritavern.dualSlotRegistry.v1');

/**
 * @returns {DualSlotTopRegistry}
 */
function createTopRegistry() {
    /** @type {WeakMap<Element, number>} */
    const trustedFrames = new WeakMap();
    /** @type {Set<(snapshot: DualSlotTelemetrySnapshot) => void>} */
    const telemetryListeners = new Set();
    /** @type {Set<(sourceSlotId: number) => void>} */
    const characterChangeListeners = new Set();
    /** @type {Map<number, DualSlotTelemetrySnapshot>} */
    const latestSnapshots = new Map();

    return Object.freeze({
        getSlotId(frame) {
            if (!frame) {
                return 0;
            }
            return trustedFrames.get(frame) ?? 0;
        },
        registerFrame(frame, slotId) {
            if (!frame || typeof slotId !== 'number' || slotId < 2) {
                throw new Error('Invalid dual-slot frame registration');
            }
            trustedFrames.set(frame, slotId);
        },
        unregisterFrame(frame) {
            if (frame) {
                trustedFrames.delete(frame);
            }
        },
        publishTelemetry(snapshot) {
            const frozen = Object.freeze({ ...snapshot });
            latestSnapshots.set(frozen.slotId, frozen);
            for (const listener of telemetryListeners) {
                try {
                    listener(frozen);
                } catch (error) {
                    console.warn('[TauriTavern] Dual-slot telemetry listener failed:', error);
                }
            }
        },
        subscribeTelemetry(listener) {
            telemetryListeners.add(listener);
            for (const snapshot of latestSnapshots.values()) {
                try {
                    listener(snapshot);
                } catch (error) {
                    console.warn('[TauriTavern] Dual-slot initial telemetry failed:', error);
                }
            }
            return () => {
                telemetryListeners.delete(listener);
            };
        },
        notifyCharactersChanged(sourceSlotId) {
            const normalizedSlotId = typeof sourceSlotId === 'number' && Number.isFinite(sourceSlotId)
                ? Math.trunc(sourceSlotId)
                : 0;
            for (const listener of characterChangeListeners) {
                try {
                    listener(normalizedSlotId);
                } catch (error) {
                    console.warn('[TauriTavern] Dual-slot character sync listener failed:', error);
                }
            }
        },
        subscribeCharactersChanged(listener) {
            characterChangeListeners.add(listener);
            return () => {
                characterChangeListeners.delete(listener);
            };
        },
    });
}

/**
 * @returns {DualSlotTopRegistry | null}
 */
function getTopRegistry() {
    if (typeof globalThis.window === 'undefined') {
        return null;
    }

    try {
        const topWin = /** @type {any} */ (globalThis.window.top);
        if (!topWin) {
            return null;
        }
        if (globalThis.window === topWin && !topWin[REGISTRY_SYMBOL]) {
            Object.defineProperty(topWin, REGISTRY_SYMBOL, {
                value: createTopRegistry(),
                configurable: false,
                enumerable: false,
                writable: false,
            });
        }
        return /** @type {DualSlotTopRegistry | null} */ (topWin[REGISTRY_SYMBOL] ?? null);
    } catch {
        return null;
    }
}

/**
 * @param {Element} frameElement
 * @param {number} slotId
 */
export function registerTrustedDualSlotFrame(frameElement, slotId) {
    const registry = getTopRegistry();
    if (!registry) {
        throw new Error('Dual-slot top registry is unavailable');
    }
    registry.registerFrame(frameElement, slotId);
}

/**
 * @param {Element} frameElement
 */
export function unregisterTrustedDualSlotFrame(frameElement) {
    getTopRegistry()?.unregisterFrame(frameElement);
}

/**
 * @param {Element | null | undefined} frameElement
 * @returns {boolean}
 */
export function isTrustedDualSlotFrame(frameElement) {
    if (!frameElement) {
        return false;
    }
    return (getTopRegistry()?.getSlotId(frameElement) ?? 0) > 1;
}

/**
 * Returns `1` for the primary top-level window, `2+` for a registered secondary
 * dual-slot iframe, or `0` for untrusted embedded iframes (e.g. card status bars).
 * @returns {number}
 */
export function getCurrentDualSlotId() {
    if (typeof globalThis.window === 'undefined') {
        return 1;
    }

    try {
        if (globalThis.window === globalThis.window.top) {
            return 1;
        }
        const frame = globalThis.window.frameElement;
        if (!frame) {
            return 0;
        }
        return getTopRegistry()?.getSlotId(frame) ?? 0;
    } catch {
        return 0;
    }
}

/** @returns {boolean} */
export function isTrustedChildDualSlot() {
    return getCurrentDualSlotId() > 1;
}

/** @returns {boolean} */
export function isSecondaryDualSlot() {
    return getCurrentDualSlotId() > 1;
}

/**
 * @param {DualSlotTelemetrySnapshot} snapshot
 */
export function publishDualSlotTelemetry(snapshot) {
    getTopRegistry()?.publishTelemetry(snapshot);
}

/**
 * @param {(snapshot: DualSlotTelemetrySnapshot) => void} listener
 * @returns {() => void}
 */
export function subscribeDualSlotTelemetry(listener) {
    const registry = getTopRegistry();
    if (!registry) {
        return () => {};
    }
    return registry.subscribeTelemetry(listener);
}

/**
 * Broadcasts across all active dual-slot sandboxes that the shared character catalog changed.
 * @param {number} [sourceSlotId]
 */
export function notifyDualSlotCharactersChanged(sourceSlotId = getCurrentDualSlotId()) {
    getTopRegistry()?.notifyCharactersChanged(sourceSlotId);
}

/**
 * @param {(sourceSlotId: number) => void} listener
 * @returns {() => void}
 */
export function subscribeDualSlotCharactersChanged(listener) {
    const registry = getTopRegistry();
    if (!registry) {
        return () => {};
    }
    return registry.subscribeCharactersChanged(listener);
}
