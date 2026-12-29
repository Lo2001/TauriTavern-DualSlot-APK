import {
    characters,
    getCurrentChatId,
    getThumbnailUrl,
    isGenerating,
    main_api,
    stopGeneration,
    this_chid,
} from '../../../script.js';
import { eventSource, event_types } from '../../events.js';
import { groups, selected_group } from '../../group-chats.js';
import { getChatCompletionModel } from '../../openai.js';
import { textgenerationwebui_settings } from '../../textgen-settings.js';
import {
    getCurrentDualSlotId,
    publishDualSlotTelemetry,
} from '../../../tauri/main/kernel/dual-slot/dual-slot-identity.js';

export const CHILD_HOOK_KEY = '__TAURITAVERN_DUAL_SLOT_CHILD__';

export function truncateLabel(value, maxChars = 14) {
    const text = String(value || '').trim();
    if (text.length <= maxChars) {
        return text;
    }
    return `${text.slice(0, maxChars - 1)}…`;
}

function resolveCurrentModelLabel() {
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

    const bodyGenerating = document.body?.dataset?.generating === 'true';
    const generating = Boolean(isGenerating() || bodyGenerating);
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
        isGenerating: generating,
        ready: true,
    };
}

export function attachSlotTelemetryEvents(emit) {
    const events = [
        event_types.APP_READY,
        event_types.CHAT_CHANGED,
        event_types.GENERATION_STARTED,
        event_types.GENERATION_ENDED,
        event_types.GENERATION_STOPPED,
        event_types.CHARACTER_MESSAGE_RENDERED,
        event_types.USER_MESSAGE_RENDERED,
        event_types.SETTINGS_UPDATED,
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

    window[CHILD_HOOK_KEY] = Object.freeze({
        stopGenerationIfActive() {
            try {
                if (isGenerating() || document.body?.dataset?.generating === 'true') {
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
        refreshSnapshot: emit,
    });

    attachSlotTelemetryEvents(emit);
    emit();
}
