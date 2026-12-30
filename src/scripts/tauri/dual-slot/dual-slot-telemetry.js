import {
    characters,
    getCharacters,
    getCurrentChatId,
    getThumbnailUrl,
    isGenerating,
    main_api,
    online_status,
    processDroppedFiles,
    stopGeneration,
    this_chid,
} from '../../../script.js';
import { setTopLevelDrawerOpen } from '../../drawers.js';
import { eventSource, event_types } from '../../events.js';
import { groups, selected_group } from '../../group-chats.js';
import { getChatCompletionModel } from '../../openai.js';
import { readSecretState } from '../../secrets.js';
import { connectCurrentApi } from '../../slash-commands.js';
import { textgenerationwebui_settings } from '../../textgen-settings.js';
import { accountStorage } from '../../util/AccountStorage.js';
import { commandErrorStatus } from '../../util/command-error-utils.js';
import { isMobileHost } from '../../util/host-identity.js';
import {
    getCurrentDualSlotId,
    isSecondaryDualSlot,
    publishDualSlotTelemetry,
    subscribeDualSlotCharactersChanged,
} from '../../../tauri/main/kernel/dual-slot/dual-slot-identity.js';

export const CHILD_HOOK_KEY = '__TAURITAVERN_DUAL_SLOT_CHILD__';

let slotAppReady = false;
let connectInFlight = false;
let importInFlight = false;
let sharedUxHooksInstalled = false;
let pendingRightNavAutoCloseUntil = 0;
let pendingCharacterCatalogRefresh = false;
let characterRefreshTimer = null;

function isStartupComplete() {
    return slotAppReady || Boolean(
        globalThis.__TAURITAVERN_STARTUP_STAGE__ === 'full' && !document.getElementById('preloader'),
    );
}

export function truncateLabel(value, maxChars = 14) {
    const text = String(value || '').trim();
    if (text.length <= maxChars) {
        return text;
    }
    return `${text.slice(0, maxChars - 1)}…`;
}

export function resolveCurrentModelLabel() {
    try {
        if (main_api === 'openai') {
            return String(getChatCompletionModel() || 'Chat Completion');
        }
        if (main_api === 'textgenerationwebui') {
            return String(textgenerationwebui_settings?.model || 'Text Completion');
        }
        return String(main_api || '');
    } catch {
        return String(main_api || '');
    }
}

function isSlotCurrentlyGenerating() {
    const bodyGenerating = document.body?.dataset?.generating === 'true';
    return Boolean(isGenerating() || bodyGenerating);
}

export function readLocalSlotSnapshot(slotId) {
    let characterName = '未选角色卡';
    let avatarSrc = '';

    if (selected_group) {
        const group = Array.isArray(groups) ? groups.find(item => String(item.id) === String(selected_group)) : null;
        characterName = group?.name ? `[群] ${group.name}` : '群聊';
        avatarSrc = group?.avatar_url || '';
    } else if (this_chid !== undefined && characters?.[this_chid]) {
        const character = characters[this_chid];
        characterName = character.name || '未命名角色';
        if (character.avatar) {
            try {
                avatarSrc = getThumbnailUrl('avatar', character.avatar);
            } catch {
                avatarSrc = '';
            }
        }
    }

    let chatId = '';
    try {
        chatId = String(getCurrentChatId() || '');
    } catch {
        chatId = '';
    }

    return {
        slotId,
        characterName,
        avatarSrc,
        modelLabel: resolveCurrentModelLabel(),
        chatId,
        isGenerating: isSlotCurrentlyGenerating(),
        ready: isStartupComplete(),
    };
}

export async function ensureSlotApiConnected() {
    if (connectInFlight || online_status !== 'no_connection') {
        return online_status !== 'no_connection';
    }
    connectInFlight = true;
    try {
        await readSecretState();
        if (online_status === 'no_connection') {
            return Boolean(connectCurrentApi());
        }
        return true;
    } catch (error) {
        console.warn('[TauriTavern] Dual-slot automatic API connect failed:', error);
        return false;
    } finally {
        connectInFlight = false;
    }
}

function shouldAutoCloseRightNavPanel() {
    return isMobileHost()
        || isSecondaryDualSlot()
        || document.documentElement.dataset.ttDualOpen === 'true'
        || window.innerWidth <= 1000;
}

function closeRightNavDrawerIfUnpinned() {
    if (!shouldAutoCloseRightNavPanel()) {
        return;
    }
    const panel = document.getElementById('right-nav-panel');
    if (!(panel instanceof HTMLElement) || !panel.classList.contains('openDrawer')) {
        return;
    }
    const pin = document.getElementById('rm_button_panel_pin');
    if (pin instanceof HTMLInputElement && pin.checked) {
        return;
    }
    setTopLevelDrawerOpen(panel, false);
    try {
        accountStorage.setItem('NavOpened', 'false');
    } catch {
        // Ignore storage write errors.
    }
}

function scheduleLocalCharacterCatalogRefresh(emit) {
    window.__TAURITAVERN__?.invoke?.invalidateAll?.('get_all_characters');
    window.__TAURITAVERN__?.invoke?.invalidateAll?.('get_bootstrap_metadata');

    if (!isStartupComplete()) {
        return;
    }
    if (isSlotCurrentlyGenerating()) {
        pendingCharacterCatalogRefresh = true;
        return;
    }
    if (characterRefreshTimer !== null) {
        clearTimeout(characterRefreshTimer);
    }
    characterRefreshTimer = window.setTimeout(async () => {
        characterRefreshTimer = null;
        if (isSlotCurrentlyGenerating()) {
            pendingCharacterCatalogRefresh = true;
            return;
        }
        pendingCharacterCatalogRefresh = false;
        try {
            await getCharacters();
            emit();
        } catch (error) {
            console.warn('[TauriTavern] Failed to refresh characters across dual slots:', error);
        }
    }, 100);
}

export function installDualSlotSharedUxHooks(emit) {
    if (sharedUxHooksInstalled) {
        return;
    }
    sharedUxHooksInstalled = true;
    const mySlotId = getCurrentDualSlotId();

    // 1. Auto-close #right-nav-panel when selecting a character/group card on mobile or dual-slot
    document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;

        // 2. Intercept #character_import_button on mobile / secondary slot to use native Tauri picker
        const importBtn = target.closest('#character_import_button');
        if (importBtn && (isSecondaryDualSlot() || isMobileHost())) {
            const pickFiles = window.__TAURITAVERN__?.api?.characterCards?.pickFiles;
            if (typeof pickFiles === 'function') {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (importInFlight) return;
                importInFlight = true;
                void (async () => {
                    try {
                        const files = await pickFiles({ multiple: true });
                        if (Array.isArray(files) && files.length > 0) {
                            const infoAvatar = document.getElementById('rm_info_avatar');
                            if (infoAvatar) infoAvatar.innerHTML = '';
                            await processDroppedFiles(files);
                            emit();
                        }
                    } catch (error) {
                        if (commandErrorStatus(error) === 501) {
                            document.getElementById('character_import_file')?.click();
                        } else {
                            console.error('[TauriTavern] Native character card picker failed:', error);
                        }
                    } finally {
                        importInFlight = false;
                    }
                })();
                return;
            }
        }

        const rightNav = document.getElementById('right-nav-panel');
        if (!rightNav || !rightNav.contains(target) || !rightNav.classList.contains('openDrawer')) {
            return;
        }
        if (document.getElementById('rm_print_characters_block')?.classList.contains('bulk_select')) {
            return;
        }

        const charRow = target.closest('.character_select');
        const groupRow = target.closest('.group_select');
        if (!charRow && !groupRow) {
            return;
        }

        if (charRow) {
            const chid = charRow.getAttribute('data-chid') ?? charRow.getAttribute('chid');
            const alreadyActive = !selected_group && this_chid !== undefined && chid !== null && String(this_chid) === String(chid);
            if (!alreadyActive) {
                pendingRightNavAutoCloseUntil = Date.now() + 8000;
            }
            return;
        }

        if (groupRow) {
            const grid = groupRow.getAttribute('data-id') ?? groupRow.getAttribute('grid');
            const alreadyActive = Boolean(selected_group) && grid !== null && String(selected_group) === String(grid);
            if (!alreadyActive) {
                pendingRightNavAutoCloseUntil = Date.now() + 8000;
            }
        }
    }, true);

    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (Date.now() <= pendingRightNavAutoCloseUntil && (this_chid !== undefined || Boolean(selected_group))) {
            pendingRightNavAutoCloseUntil = 0;
            closeRightNavDrawerIfUnpinned();
        }
    });

    // 3. Live cross-slot character catalog synchronization
    subscribeDualSlotCharactersChanged((sourceSlotId) => {
        if (sourceSlotId === mySlotId) {
            return;
        }
        scheduleLocalCharacterCatalogRefresh(emit);
    });

    for (const endEvent of [event_types.GENERATION_ENDED, event_types.GENERATION_STOPPED].filter(Boolean)) {
        eventSource.on(endEvent, () => {
            if (pendingCharacterCatalogRefresh) {
                scheduleLocalCharacterCatalogRefresh(emit);
            }
        });
    }
}

export function attachSlotTelemetryEvents(emit) {
    if (event_types.APP_READY) {
        eventSource.on(event_types.APP_READY, () => {
            slotAppReady = true;
            emit();
        });
    }

    const events = [
        event_types.CHAT_CHANGED,
        event_types.GENERATION_STARTED,
        event_types.GENERATION_ENDED,
        event_types.GENERATION_STOPPED,
        event_types.CHARACTER_MESSAGE_RENDERED,
        event_types.USER_MESSAGE_RENDERED,
        event_types.SETTINGS_UPDATED,
        event_types.ONLINE_STATUS_CHANGED,
    ].filter(Boolean);

    for (const eventName of events) {
        eventSource.on(eventName, () => emit());
    }

    const bodyObserver = new MutationObserver(() => emit());
    if (document.body) {
        bodyObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['data-generating'],
        });
    }
}

export function installSecondaryChildSlotRuntime() {
    const slotId = getCurrentDualSlotId();
    const emit = () => {
        publishDualSlotTelemetry(readLocalSlotSnapshot(slotId));
    };

    installDualSlotSharedUxHooks(emit);

    const triggerAutoConnectOnceReady = () => {
        slotAppReady = true;
        emit();
        void ensureSlotApiConnected();
    };

    if (isStartupComplete()) {
        triggerAutoConnectOnceReady();
    } else if (event_types.APP_READY) {
        eventSource.on(event_types.APP_READY, triggerAutoConnectOnceReady);
    }

    window[CHILD_HOOK_KEY] = Object.freeze({
        stopGenerationIfActive() {
            try {
                if (isSlotCurrentlyGenerating()) {
                    stopGeneration();
                    return true;
                }
            } catch (error) {
                console.warn('[TauriTavern] Failed to stop child slot generation:', error);
            }
            return false;
        },
        focusInput() {
            const textarea = document.getElementById('send_textarea');
            if (textarea instanceof HTMLElement) {
                textarea.focus();
            }
        },
        reconnectFromPrimarySync(primaryModelLabel = '') {
            if (!isStartupComplete() || isSlotCurrentlyGenerating() || online_status !== 'no_connection') {
                return;
            }
            if (primaryModelLabel && resolveCurrentModelLabel() !== primaryModelLabel) {
                try {
                    const reloadUrl = new URL(window.top?.location?.href || window.location.href);
                    reloadUrl.searchParams.set('tt_slot', String(slotId));
                    window.location.replace(reloadUrl.toString());
                } catch {
                    window.location.reload();
                }
                return;
            }
            void ensureSlotApiConnected();
        },
        refreshSnapshot: emit,
    });

    attachSlotTelemetryEvents(emit);
    emit();
}
