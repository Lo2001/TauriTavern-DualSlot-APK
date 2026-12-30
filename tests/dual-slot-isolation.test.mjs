import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { invoke, listen } from '../src/tauri-bridge.js';
import { commandErrorStatus, extractErrorText } from '../src/scripts/util/command-error-utils.js';
import { readByteResponse } from '../src/tauri/main/kernel/byte-protocol.js';
import {
    getCurrentDualSlotId,
    isSecondaryDualSlot,
    isTrustedChildDualSlot,
    isTrustedDualSlotFrame,
    notifyDualSlotCharactersChanged,
    publishDualSlotTelemetry,
    registerTrustedDualSlotFrame,
    subscribeDualSlotCharactersChanged,
    subscribeDualSlotTelemetry,
    unregisterTrustedDualSlotFrame,
} from '../src/tauri/main/kernel/dual-slot/dual-slot-identity.js';
import {
    applySecondarySlotCharacterListOverlay,
    applySecondarySlotCharacterOverlay,
    applySecondarySlotSettingsGet,
    extractPureCharacterChatPointerUpdate,
    hasSecondarySlotDivergedModel,
    saveSecondarySlotCharacterChatPointer,
    saveSecondarySlotSettings,
    syncSecondarySlotModelFromPrimary,
} from '../src/tauri/main/services/dual-slot/slot-settings-overlay-service.js';

function createMemoryStorage() {
    const store = new Map();
    return {
        getItem(key) {
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            store.set(key, String(value));
        },
        removeItem(key) {
            store.delete(key);
        },
        clear() {
            store.clear();
        },
    };
}

function withMockBrowserGlobals({ isChildFrame = false, frameElement = null, topWindow = null, storage }, fn) {
    const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

    const top = topWindow ?? {};
    if (!topWindow) {
        top.top = top;
    }
    const currentWindow = isChildFrame
        ? { top, parent: top, frameElement }
        : top;

    Object.defineProperty(globalThis, 'window', {
        value: currentWindow,
        configurable: true,
        writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
        value: storage,
        configurable: true,
        writable: true,
    });

    const restore = () => {
        if (!prevWindowDesc) {
            delete globalThis.window;
        } else {
            Object.defineProperty(globalThis, 'window', prevWindowDesc);
        }
        if (!prevStorageDesc) {
            delete globalThis.localStorage;
        } else {
            Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
        }
    };

    try {
        const result = fn({ top, currentWindow });
        if (result && typeof result.then === 'function') {
            return result.finally(restore);
        }
        restore();
        return result;
    } catch (error) {
        restore();
        throw error;
    }
}

test('dual-slot identity grants child slot access only to WeakMap-registered frames and blocks forged iframes', () => {
    const storage = createMemoryStorage();
    const topWindow = {};
    topWindow.top = topWindow;

    const trustedIframe = { id: 'tt-dual-slot-frame-2', dataset: { ttDualSlot: '2' } };
    const forgedCardIframe = { id: 'malicious-card-frame', dataset: { ttDualSlot: '2' } };

    // 1. Register trusted iframe from primary window (Slot 1)
    withMockBrowserGlobals({ isChildFrame: false, topWindow, storage }, () => {
        assert.equal(getCurrentDualSlotId(), 1);
        assert.equal(isSecondaryDualSlot(), false);
        registerTrustedDualSlotFrame(trustedIframe, 2);
        assert.equal(isTrustedDualSlotFrame(trustedIframe), true);
        assert.equal(isTrustedDualSlotFrame(forgedCardIframe), false);
    });

    // 2. Inside registered child iframe -> recognized as Slot 2
    withMockBrowserGlobals({ isChildFrame: true, frameElement: trustedIframe, topWindow, storage }, () => {
        assert.equal(getCurrentDualSlotId(), 2);
        assert.equal(isTrustedChildDualSlot(), true);
        assert.equal(isSecondaryDualSlot(), true);
    });

    // 3. Inside forged third-party card iframe with identical dataset -> rejected (Slot 0)
    withMockBrowserGlobals({ isChildFrame: true, frameElement: forgedCardIframe, topWindow, storage }, () => {
        assert.equal(getCurrentDualSlotId(), 0);
        assert.equal(isTrustedChildDualSlot(), false);
        assert.equal(isSecondaryDualSlot(), false);
    });

    // 4. Unregistering revokes child slot identity immediately
    withMockBrowserGlobals({ isChildFrame: false, topWindow, storage }, () => {
        unregisterTrustedDualSlotFrame(trustedIframe);
        assert.equal(isTrustedDualSlotFrame(trustedIframe), false);
    });
    withMockBrowserGlobals({ isChildFrame: true, frameElement: trustedIframe, topWindow, storage }, () => {
        assert.equal(getCurrentDualSlotId(), 0);
        assert.equal(isTrustedChildDualSlot(), false);
    });
});

test('dual-slot telemetry publishes live thread snapshots across frames cleanly', () => {
    const storage = createMemoryStorage();
    const topWindow = {};
    topWindow.top = topWindow;
    const received = [];

    withMockBrowserGlobals({ isChildFrame: false, topWindow, storage }, () => {
        const unsubscribe = subscribeDualSlotTelemetry((snap) => {
            received.push(snap);
        });
        publishDualSlotTelemetry({
            slotId: 2,
            characterName: '爱丽丝',
            avatarSrc: '/thumbnail?type=avatar&file=alice.png',
            modelLabel: 'claude-3-7-sonnet',
            chatId: '2026-12-29',
            isGenerating: true,
            ready: true,
        });
        unsubscribe();
        publishDualSlotTelemetry({
            slotId: 2,
            characterName: '不应收到',
            avatarSrc: '',
            modelLabel: '',
            chatId: '',
            isGenerating: false,
            ready: true,
        });
    });

    assert.equal(received.length, 1);
    assert.equal(received[0].slotId, 2);
    assert.equal(received[0].characterName, '爱丽丝');
    assert.equal(received[0].isGenerating, true);
});

test('secondary slot isolates active character, model, preset, and chat branch pointers without 409 conflicts', async () => {
    const storage = createMemoryStorage();
    const topWindow = {};
    topWindow.top = topWindow;
    const trustedIframe = { id: 'tt-dual-slot-frame-2' };

    withMockBrowserGlobals({ isChildFrame: false, topWindow, storage }, () => {
        registerTrustedDualSlotFrame(trustedIframe, 2);
    });

    const primaryDiskEnvelope = {
        tauritavern_settings_revision: 'disk-rev-10',
        openai_setting_names: ['Default', 'StoryWriter'],
        settings: JSON.stringify({
            username: 'Player',
            active_character: 'CardA.png',
            active_group: null,
            main_api: 'openai',
            amount_gen: 512,
            max_context: 32768,
            oai_settings: {
                chat_completion_source: 'openai',
                openai_model: 'gpt-4.1',
                preset_settings_openai: 'Default',
            },
        }),
    };

    await withMockBrowserGlobals({ isChildFrame: true, frameElement: trustedIframe, topWindow, storage }, async () => {
        // 1. First load in Slot 2 inherits API/model config from Slot 1, but clears active_character
        const firstLoadJson = await applySecondarySlotSettingsGet(JSON.stringify(primaryDiskEnvelope));
        const firstEnvelope = JSON.parse(firstLoadJson);
        const firstSettings = JSON.parse(firstEnvelope.settings);

        assert.equal(firstSettings.active_character, null);
        assert.equal(firstSettings.main_api, 'openai');
        assert.equal(firstSettings.oai_settings.openai_model, 'gpt-4.1');
        assert.equal(firstEnvelope.tauritavern_settings_revision, 'dual-slot-2-rev-1');

        // 2. Slot 2 selects CardB.png and switches to a separate Claude model & StoryWriter preset
        const saveOutcome = saveSecondarySlotSettings(JSON.stringify({
            ...firstSettings,
            active_character: 'CardB.png',
            oai_settings: {
                chat_completion_source: 'claude',
                claude_model: 'claude-sonnet-4-5',
                preset_settings_openai: 'StoryWriter',
            },
        }));
        assert.equal(saveOutcome.result, 'ok');
        assert.equal(saveOutcome.tauritavern_settings_revision, 'dual-slot-2-rev-2');

        // 3. Subsequent load in Slot 2 preserves CardB + Claude even though disk still has CardA + GPT-4.1
        const secondLoadJson = await applySecondarySlotSettingsGet(JSON.stringify(primaryDiskEnvelope));
        const secondSettings = JSON.parse(JSON.parse(secondLoadJson).settings);
        assert.equal(secondSettings.active_character, 'CardB.png');
        assert.equal(secondSettings.oai_settings.chat_completion_source, 'claude');
        assert.equal(secondSettings.oai_settings.claude_model, 'claude-sonnet-4-5');

        // 4. Syncing model from primary updates model/API in Slot 2 while preserving CardB.png!
        syncSecondarySlotModelFromPrimary(2, {
            main_api: 'openai',
            oai_settings: {
                chat_completion_source: 'deepseek',
                deepseek_model: 'deepseek-reasoner',
            },
        });
        const thirdSettings = JSON.parse(JSON.parse(
            await applySecondarySlotSettingsGet(JSON.stringify(primaryDiskEnvelope)),
        ).settings);
        assert.equal(thirdSettings.active_character, 'CardB.png');
        assert.equal(thirdSettings.oai_settings.deepseek_model, 'deepseek-reasoner');

        // 5. Same-card parallel chat branch pointer isolation
        const pointer = extractPureCharacterChatPointerUpdate({
            avatar_url: 'CardA.png',
            chat: 'CardA - Branch 2',
        });
        assert.deepEqual(pointer, { avatar: 'CardA.png', chat: 'CardA - Branch 2' });
        assert.equal(
            extractPureCharacterChatPointerUpdate({ avatar: 'CardA.png', chat: 'x', description: 'edit' }),
            null,
        );

        saveSecondarySlotCharacterChatPointer(pointer);
        const overlaidChar = applySecondarySlotCharacterOverlay({
            avatar: 'CardA.png',
            name: 'CardA',
            chat: 'CardA - Branch 1',
        });
        assert.equal(overlaidChar.chat, 'CardA - Branch 2');

        const overlaidList = applySecondarySlotCharacterListOverlay([
            { avatar: 'CardA.png', chat: 'CardA - Branch 1' },
            { avatar: 'CardB.png', chat: 'CardB - Main' },
        ]);
        assert.equal(overlaidList[0].chat, 'CardA - Branch 2');
        assert.equal(overlaidList[1].chat, 'CardB - Main');
    });
});

test('tauri-bridge prefers window.top.__TAURI__ over hanging child stub and adopts cross-realm ArrayBuffers', async () => {
    const storage = createMemoryStorage();
    const topRealm = vm.createContext({});
    const topArrayBuffer = vm.runInContext('new Uint8Array([65, 66, 67, 10]).buffer', topRealm);
    assert.equal(topArrayBuffer instanceof ArrayBuffer, false);

    let topInvokeCalls = 0;
    let unlistenCalled = 0;
    const topWindow = {
        Uint8Array: vm.runInContext('Uint8Array', topRealm),
        __TAURI__: {
            core: {
                invoke: async (cmd, args) => {
                    topInvokeCalls += 1;
                    if (cmd === 'get_safe_mode_prompt') {
                        return null;
                    }
                    if (cmd === 'read_bytes') {
                        assert.equal(args.rid, 7);
                        return topArrayBuffer;
                    }
                    throw new Error(`Unexpected command: ${cmd}`);
                },
            },
            event: {
                listen: async () => () => {
                    unlistenCalled += 1;
                },
            },
        },
    };
    topWindow.top = topWindow;

    const trustedIframe = { id: 'tt-dual-slot-frame-2' };
    withMockBrowserGlobals({ isChildFrame: false, topWindow, storage }, () => {
        registerTrustedDualSlotFrame(trustedIframe, 2);
    });

    await withMockBrowserGlobals({ isChildFrame: true, frameElement: trustedIframe, topWindow, storage }, async ({ currentWindow }) => {
        const pagehideListeners = [];
        currentWindow.addEventListener = (type, fn) => {
            if (type === 'pagehide') pagehideListeners.push(fn);
        };
        // Simulate Wry injecting a child-frame __TAURI__ whose callbacks never fire on Android!
        currentWindow.__TAURI__ = {
            core: {
                invoke: () => new Promise(() => {}),
            },
            event: {
                listen: () => new Promise(() => {}),
            },
        };

        const safeModePrompt = await invoke('get_safe_mode_prompt');
        assert.equal(safeModePrompt, null);

        const rawBytes = await invoke('read_bytes', { rid: 7 });
        assert.equal(rawBytes instanceof ArrayBuffer, true);
        const parsedBytes = readByteResponse(rawBytes);
        assert.equal(parsedBytes instanceof Uint8Array, true);
        assert.deepEqual(Array.from(parsedBytes), [65, 66, 67, 10]);

        await listen('tauritavern-backend-error', () => {});
        assert.equal(topInvokeCalls, 2);

        for (const fn of pagehideListeners) fn();
        assert.equal(unlistenCalled, 1);
    });
});

test('tauri-bridge preserves structured Rust CommandError variants across realms and tracks model divergence + character sync', async () => {
    const storage = createMemoryStorage();
    const topRealm = vm.createContext({});
    const topNotFoundError = vm.runInContext('({ NotFound: "Character CardX not found" })', topRealm);
    const topJsError = vm.runInContext('Object.assign(new Error("Transport failed"), { code: "E_IPC" })', topRealm);

    let capturedUploadPayload = null;
    let capturedUploadOptions = null;
    const topWindow = {
        Object: vm.runInContext('Object', topRealm),
        Array: vm.runInContext('Array', topRealm),
        Uint8Array: vm.runInContext('Uint8Array', topRealm),
        __TAURI__: {
            core: {
                invoke: async (cmd, args, options) => {
                    if (cmd === 'replace_character') {
                        throw topNotFoundError;
                    }
                    if (cmd === 'broken_transport') {
                        throw topJsError;
                    }
                    if (cmd === 'stage_file_chunk') {
                        capturedUploadPayload = args;
                        capturedUploadOptions = options;
                        return 4;
                    }
                    throw new Error(`Unexpected command: ${cmd}`);
                },
            },
        },
    };
    topWindow.top = topWindow;

    const trustedIframe = { id: 'tt-dual-slot-frame-2' };
    const charSyncEvents = [];
    withMockBrowserGlobals({ isChildFrame: false, topWindow, storage }, () => {
        registerTrustedDualSlotFrame(trustedIframe, 2);
        subscribeDualSlotCharactersChanged(slotId => charSyncEvents.push(slotId));
    });

    await withMockBrowserGlobals({ isChildFrame: true, frameElement: trustedIframe, topWindow, storage }, async () => {
        // 1. Structured Rust CommandError { NotFound: "..." } must NOT become Error("[object Object]")
        await assert.rejects(
            () => invoke('replace_character', { dto: { name: 'CardX' } }),
            (err) => {
                assert.equal(commandErrorStatus(err), 404);
                assert.match(extractErrorText(err), /Character CardX not found/);
                return true;
            },
        );

        // 2. Cross-realm JS Error instance becomes a local Error instance with message & code intact
        await assert.rejects(
            () => invoke('broken_transport'),
            (err) => {
                assert.equal(err instanceof Error, true);
                assert.equal(err.message, 'Transport failed');
                assert.equal(err.code, 'E_IPC');
                return true;
            },
        );

        // 3. Cross-realm plain object args & options are adopted into window.top's Object/Uint8Array constructors
        const offset = await invoke('stage_file_chunk', { data: 'QUJDRA==' }, {
            headers: { 'file-path': '%2Fstaging%2Fcard.png', offset: '0' },
        });
        assert.equal(offset, 4);
        assert.equal(capturedUploadPayload instanceof topWindow.Object, true);
        assert.equal(capturedUploadOptions instanceof topWindow.Object, true);
        assert.equal(capturedUploadOptions.headers instanceof topWindow.Object, true);

        // 4. Model divergence tracking: character switch keeps modelDiverged=false; model change sets true; sync resets false
        assert.equal(hasSecondarySlotDivergedModel(2), false);
        syncSecondarySlotModelFromPrimary(2, {
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'custom', custom_model: 'claude-sonnet-4-5' },
        });
        assert.equal(hasSecondarySlotDivergedModel(2), false);

        saveSecondarySlotSettings(JSON.stringify({
            active_character: 'CardB.png',
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'custom', custom_model: 'claude-sonnet-4-5' },
        }));
        assert.equal(hasSecondarySlotDivergedModel(2), false);

        saveSecondarySlotSettings(JSON.stringify({
            active_character: 'CardB.png',
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'custom', custom_model: 'deepseek-reasoner' },
        }));
        assert.equal(hasSecondarySlotDivergedModel(2), true);

        syncSecondarySlotModelFromPrimary(2, {
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'custom', custom_model: 'claude-sonnet-4-5' },
        });
        assert.equal(hasSecondarySlotDivergedModel(2), false);

        // 5. Character catalog change broadcast
        notifyDualSlotCharactersChanged();
    });

    assert.deepEqual(charSyncEvents, [2]);
});

