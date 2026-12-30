// @ts-check

import { getCurrentDualSlotId, isSecondaryDualSlot } from '../../kernel/dual-slot/dual-slot-identity.js';

const OVERLAY_STORAGE_PREFIX = 'tauritavern:dual_slot:overlay:v1:';

/**
 * Per-slot isolated SillyTavern setting keys so Thread 2 can freely switch
 * character cards, group chats, API providers, models, presets, sampling params,
 * and personas without causing `409 SettingsConflictError` or overwriting Thread 1.
 */
const SLOT_ISOLATED_KEYS = Object.freeze([
    'active_character',
    'active_group',
    'main_api',
    'amount_gen',
    'max_context',
    'swipes',
    'oai_settings',
    'textgenerationwebui_settings',
    'kai_settings',
    'nai_settings',
    'horde_settings',
    'selected_proxy',
    'user_avatar',
    'world_info_settings',
]);

const MODEL_ONLY_KEYS = Object.freeze([
    'main_api',
    'amount_gen',
    'max_context',
    'oai_settings',
    'textgenerationwebui_settings',
    'kai_settings',
    'nai_settings',
    'horde_settings',
    'selected_proxy',
]);

/**
 * @typedef {{
 *   initialized: boolean;
 *   revision: number;
 *   modelDiverged: boolean;
 *   syncedModelSignature: string;
 *   settings: Record<string, unknown>;
 *   chatByAvatar: Record<string, string>;
 * }} SlotOverlayRecord
 */

/**
 * @param {Record<string, unknown>} source
 * @returns {string}
 */
function computeModelSettingsSignature(source) {
    /** @type {Record<string, unknown>} */
    const picked = {};
    for (const key of MODEL_ONLY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
            picked[key] = source[key];
        }
    }
    try {
        return JSON.stringify(picked);
    } catch {
        return '';
    }
}

/**
 * @param {number} slotId
 * @returns {string}
 */
function storageKeyForSlot(slotId) {
    return `${OVERLAY_STORAGE_PREFIX}${slotId}`;
}

/**
 * @param {number} slotId
 * @returns {SlotOverlayRecord}
 */
function readSlotOverlay(slotId) {
    const fallback = {
        initialized: false,
        revision: 1,
        modelDiverged: false,
        syncedModelSignature: '',
        settings: {},
        chatByAvatar: {},
    };
    try {
        const raw = globalThis.localStorage?.getItem(storageKeyForSlot(slotId));
        if (!raw) {
            return fallback;
        }
        const parsed = /** @type { unknown } */ (JSON.parse(raw));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return fallback;
        }
        const record = /** @type {Record<string, unknown>} */ (parsed);
        return {
            initialized: Boolean(record.initialized),
            revision: typeof record.revision === 'number' && Number.isFinite(record.revision)
                ? Math.max(1, Math.trunc(record.revision))
                : 1,
            modelDiverged: Boolean(record.modelDiverged),
            syncedModelSignature: typeof record.syncedModelSignature === 'string'
                ? record.syncedModelSignature
                : '',
            settings: record.settings && typeof record.settings === 'object' && !Array.isArray(record.settings)
                ? { .../** @type {Record<string, unknown>} */ (record.settings) }
                : {},
            chatByAvatar: record.chatByAvatar && typeof record.chatByAvatar === 'object' && !Array.isArray(record.chatByAvatar)
                ? { .../** @type {Record<string, string>} */ (record.chatByAvatar) }
                : {},
        };
    } catch {
        return fallback;
    }
}

/**
 * @param {number} slotId
 * @param {SlotOverlayRecord} overlay
 */
function writeSlotOverlay(slotId, overlay) {
    try {
        globalThis.localStorage?.setItem(storageKeyForSlot(slotId), JSON.stringify(overlay));
    } catch (error) {
        console.warn('[TauriTavern] Failed to persist dual-slot settings overlay:', error);
    }
}

/** @returns {boolean} */
export function isSecondaryDualSlotActive() {
    return isSecondaryDualSlot();
}

/**
 * Applies the secondary slot's isolated settings overlay onto the raw bytes returned
 * by `get_sillytavern_settings`, keeping shared preset/theme/secret catalogs intact.
 *
 * @param {BodyInit | null | undefined} rawBytes
 * @returns {Promise<string>}
 */
export async function applySecondarySlotSettingsGet(rawBytes) {
    const slotId = getCurrentDualSlotId();
    const rawText = rawBytes == null ? '{}' : await new Response(rawBytes).text();
    if (slotId <= 1) {
        return rawText;
    }

    let envelope;
    try {
        envelope = /** @type {Record<string, unknown>} */ (JSON.parse(rawText));
    } catch {
        return rawText;
    }

    if (!envelope || typeof envelope !== 'object' || typeof envelope.settings !== 'string') {
        return rawText;
    }

    let baseSettings;
    try {
        baseSettings = /** @type {Record<string, unknown>} */ (JSON.parse(envelope.settings));
    } catch {
        return rawText;
    }

    const overlay = readSlotOverlay(slotId);
    if (!overlay.initialized) {
        /** @type {Record<string, unknown>} */
        const initialSettings = {};
        for (const key of MODEL_ONLY_KEYS) {
            if (Object.prototype.hasOwnProperty.call(baseSettings, key)) {
                initialSettings[key] = baseSettings[key];
            }
        }
        initialSettings.active_character = null;
        initialSettings.active_group = null;
        overlay.initialized = true;
        overlay.modelDiverged = false;
        overlay.syncedModelSignature = computeModelSettingsSignature(initialSettings);
        overlay.settings = initialSettings;
        writeSlotOverlay(slotId, overlay);
    }

    const mergedSettings = {
        ...baseSettings,
        ...overlay.settings,
    };
    envelope.settings = JSON.stringify(mergedSettings);
    envelope.tauritavern_settings_revision = `dual-slot-${slotId}-rev-${overlay.revision}`;
    return JSON.stringify(envelope);
}

/**
 * Persists a settings save originating from a secondary slot into its isolated
 * slot overlay, preventing disk revision conflicts with the primary slot.
 *
 * @param {string} rawBodyText
 * @returns {{ result: string; tauritavern_settings_revision: string; persona_errors: Record<string, string> }}
 */
export function saveSecondarySlotSettings(rawBodyText) {
    const slotId = Math.max(2, getCurrentDualSlotId());
    const incoming = /** @type {Record<string, unknown>} */ (JSON.parse(rawBodyText));
    const overlay = readSlotOverlay(slotId);

    /** @type {Record<string, unknown>} */
    const nextSettings = { ...overlay.settings };
    for (const key of SLOT_ISOLATED_KEYS) {
        if (Object.prototype.hasOwnProperty.call(incoming, key)) {
            nextSettings[key] = incoming[key];
        }
    }

    const nextModelSignature = computeModelSettingsSignature(nextSettings);
    if (overlay.syncedModelSignature && nextModelSignature !== overlay.syncedModelSignature) {
        overlay.modelDiverged = true;
    }

    overlay.initialized = true;
    overlay.revision += 1;
    overlay.settings = nextSettings;
    writeSlotOverlay(slotId, overlay);

    return {
        result: 'ok',
        tauritavern_settings_revision: `dual-slot-${slotId}-rev-${overlay.revision}`,
        persona_errors: {},
    };
}

/**
 * Returns whether the secondary slot has explicitly saved a model/API configuration
 * different from the last configuration synced from the primary thread.
 *
 * @param {number} slotId
 * @returns {boolean}
 */
export function hasSecondarySlotDivergedModel(slotId) {
    if (slotId <= 1) {
        return false;
    }
    const overlay = readSlotOverlay(slotId);
    return Boolean(overlay.initialized && overlay.modelDiverged);
}

/**
 * Copies the primary thread's current API/model/preset configuration into a
 * secondary slot's overlay while keeping the secondary slot's selected character/chat.
 *
 * @param {number} slotId
 * @param {Record<string, unknown>} primarySettings
 */
export function syncSecondarySlotModelFromPrimary(slotId, primarySettings) {
    if (slotId <= 1 || !primarySettings || typeof primarySettings !== 'object') {
        return;
    }
    const overlay = readSlotOverlay(slotId);
    if (!overlay.initialized) {
        overlay.settings.active_character = null;
        overlay.settings.active_group = null;
    }
    for (const key of MODEL_ONLY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(primarySettings, key)) {
            overlay.settings[key] = primarySettings[key];
        }
    }
    overlay.initialized = true;
    overlay.modelDiverged = false;
    overlay.syncedModelSignature = computeModelSettingsSignature(overlay.settings);
    overlay.revision += 1;
    writeSlotOverlay(slotId, overlay);
}

/**
 * Checks whether a `/api/characters/merge-attributes` body is a pure active-chat
 * pointer update (`{ avatar, chat }`), which in a secondary slot should be stored
 * per-slot so even the same character card can run two parallel chat branches.
 *
 * @param {unknown} body
 * @returns {{ avatar: string; chat: string } | null}
 */
export function extractPureCharacterChatPointerUpdate(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (body);
    const keys = Object.keys(record);
    if (keys.length !== 2) {
        return null;
    }
    const avatar = typeof record.avatar === 'string'
        ? record.avatar.trim()
        : typeof record.avatar_url === 'string'
            ? record.avatar_url.trim()
            : '';
    const hasOnlyAvatarAndChat = keys.every(key => key === 'avatar' || key === 'avatar_url' || key === 'chat');
    if (!hasOnlyAvatarAndChat || !avatar || typeof record.chat !== 'string' || !record.chat.trim()) {
        return null;
    }
    return { avatar, chat: record.chat.trim() };
}

/**
 * @param {{ avatar: string; chat: string }} pointer
 */
export function saveSecondarySlotCharacterChatPointer(pointer) {
    const slotId = getCurrentDualSlotId();
    if (slotId <= 1) {
        return;
    }
    const overlay = readSlotOverlay(slotId);
    overlay.chatByAvatar[pointer.avatar] = pointer.chat;
    writeSlotOverlay(slotId, overlay);
}

/**
 * @template {Record<string, any> | null | undefined} T
 * @param {T} character
 * @returns {T}
 */
export function applySecondarySlotCharacterOverlay(character) {
    const slotId = getCurrentDualSlotId();
    if (slotId <= 1 || !character || typeof character !== 'object') {
        return character;
    }
    const avatar = typeof character.avatar === 'string' ? character.avatar : '';
    if (!avatar) {
        return character;
    }
    const overlay = readSlotOverlay(slotId);
    const slotChat = overlay.chatByAvatar[avatar];
    if (!slotChat) {
        return character;
    }
    return {
        ...character,
        chat: slotChat,
    };
}

/**
 * @template {Record<string, any>} T
 * @param {T[]} characters
 * @returns {T[]}
 */
export function applySecondarySlotCharacterListOverlay(characters) {
    const slotId = getCurrentDualSlotId();
    if (slotId <= 1 || !Array.isArray(characters) || characters.length === 0) {
        return characters;
    }
    const overlay = readSlotOverlay(slotId);
    const overrides = overlay.chatByAvatar;
    if (!overrides || Object.keys(overrides).length === 0) {
        return characters;
    }
    return characters.map((character) => {
        const avatar = typeof character?.avatar === 'string' ? character.avatar : '';
        const slotChat = avatar ? overrides[avatar] : undefined;
        return slotChat ? { ...character, chat: slotChat } : character;
    });
}
