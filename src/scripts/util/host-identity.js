// @ts-check

import { isTrustedChildDualSlot } from '../../tauri/main/kernel/dual-slot/dual-slot-identity.js';

/** @typedef {'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'ohos'} HostPlatform */
/** @typedef {{ platform: HostPlatform, kind: 'desktop' | 'mobile' }} HostIdentity */

/** @returns {Readonly<HostIdentity>} */
function identity() {
    let value = globalThis.__TAURITAVERN_HOST__;
    if (!value && isTrustedChildDualSlot()) {
        try {
            value = globalThis.window?.top?.__TAURITAVERN_HOST__;
        } catch {
            value = undefined;
        }
    }
    if (!value) {
        throw new Error('TauriTavern host identity is missing');
    }
    return value;
}

export function hostPlatform() { return identity().platform; }
export function isMobileHost() { return identity().kind === 'mobile'; }
export function isDesktopHost() { return identity().kind === 'desktop'; }
