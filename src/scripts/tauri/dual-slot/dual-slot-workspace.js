import { online_status, settings } from '../../../script.js';
import { eventSource, event_types } from '../../events.js';
import { isWindowPortrait } from '../../util/window-layout.js';
import {
    isSecondaryDualSlot,
    registerTrustedDualSlotFrame,
    subscribeDualSlotTelemetry,
    unregisterTrustedDualSlotFrame,
} from '../../../tauri/main/kernel/dual-slot/dual-slot-identity.js';
import { pushBackNavigationHandler } from '../../../tauri/main/services/back-navigation/back-handler-stack.js';
import {
    hasSecondarySlotDivergedModel,
    syncSecondarySlotModelFromPrimary,
} from '../../../tauri/main/services/dual-slot/slot-settings-overlay-service.js';
import {
    attachSlotTelemetryEvents,
    CHILD_HOOK_KEY,
    installDualSlotSharedUxHooks,
    installSecondaryChildSlotRuntime,
    readLocalSlotSnapshot,
    resolveCurrentModelLabel,
    truncateLabel,
} from './dual-slot-telemetry.js';

const STYLE_ID = 'tauritavern-dual-slot-style';
const UI_STATE_STORAGE_KEY = 'tauritavern:dual_slot:ui_state:v1';

let installed = false;

function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const link = document.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = new URL('./dual-slot.css', import.meta.url).href;
    document.head.appendChild(link);
}

function loadPersistedUiState() {
    try {
        const parsed = JSON.parse(localStorage.getItem(UI_STATE_STORAGE_KEY) || '{}');
        const ratio = Number(parsed?.splitRatio);
        return { splitRatio: Number.isFinite(ratio) ? Math.min(0.75, Math.max(0.25, ratio)) : 0.5 };
    } catch {
        return { splitRatio: 0.5 };
    }
}

function savePersistedUiState(state) {
    try {
        localStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify({ splitRatio: state.splitRatio }));
    } catch { /* ignore */ }
}

function createEmptyChildSnapshot() {
    return { slotId: 2, characterName: '启动中…', avatarSrc: '', modelLabel: '', chatId: '', isGenerating: false, ready: false };
}

function installPrimaryWorkspaceRuntime() {
    ensureStyle();

    const persisted = loadPersistedUiState();
    const state = {
        open: false,
        collapsed: false,
        layout: 'tab',
        activeSlot: 1,
        lastFocusedSlot: 1,
        splitRatio: persisted.splitRatio,
        pulseAlt: false,
        unreadBySlot: { 1: false, 2: false },
        wasGeneratingBySlot: { 1: false, 2: false },
        snapshots: { 1: readLocalSlotSnapshot(1), 2: createEmptyChildSnapshot() },
        frame: null,
        disposeBackHandler: null,
        pulseTimer: null,
    };

    const root = document.documentElement;
    root.style.setProperty('--tt-dual-split-ratio', String(state.splitRatio));

    const topHolder = document.getElementById('top-settings-holder');
    const launcher = document.createElement('div');
    launcher.id = 'tt-dual-slot-launcher';
    launcher.className = 'drawer';
    launcher.innerHTML = `
        <div class="drawer-toggle drawer-header">
            <div id="tt-dual-slot-launcher-icon" class="drawer-icon fa-solid fa-table-columns fa-fw closedIcon" title="双角色卡双线程 (Dual Threads)"></div>
        </div>
    `;
    topHolder?.appendChild(launcher);

    const bar = document.createElement('div');
    bar.id = 'tt-dual-slot-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '双角色卡双线程工作台');
    bar.innerHTML = `
        <div class="tt-dual-tabs">
            <button type="button" class="tt-dual-tab" data-slot="1" data-active="true">
                <span class="tt-dual-tab-index">1</span>
                <img class="tt-dual-tab-avatar" alt="" />
                <span class="tt-dual-tab-text"><span class="tt-dual-tab-title">线程 1</span><span class="tt-dual-tab-sub"></span></span>
                <span class="tt-dual-tab-badge"></span>
            </button>
            <button type="button" class="tt-dual-tab" data-slot="2" data-active="false">
                <span class="tt-dual-tab-index">2</span>
                <img class="tt-dual-tab-avatar" alt="" />
                <span class="tt-dual-tab-text"><span class="tt-dual-tab-title">线程 2</span><span class="tt-dual-tab-sub"></span></span>
                <span class="tt-dual-tab-badge"></span>
            </button>
        </div>
        <div class="tt-dual-actions">
            <button type="button" class="tt-dual-btn" data-action="layout" title="切换 秒切标签 / 上下分屏 / 左右分屏">
                <i class="fa-solid fa-layer-group"></i><span class="tt-dual-btn-label" data-role="layout-label">秒切</span>
            </button>
            <button type="button" class="tt-dual-btn" data-action="sync-model" title="将线程 1 当前的 API/模型/预设同步到线程 2（保留线程 2 角色卡）">
                <i class="fa-solid fa-rotate"></i>
            </button>
            <button type="button" class="tt-dual-btn" data-action="collapse" title="收起为悬浮小胶囊（全屏沉浸）">
                <i class="fa-solid fa-chevron-up"></i>
            </button>
            <button type="button" class="tt-dual-btn tt-dual-btn-danger" data-action="close" title="关闭线程 2 并释放内存">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>
    `;
    document.body.appendChild(bar);

    const pill = document.createElement('div');
    pill.id = 'tt-dual-slot-pill';
    pill.innerHTML = `
        <button type="button" class="tt-dual-pill-chip" data-pill-slot="1" data-active="true"><span data-role="pill-text-1">①</span></button>
        <button type="button" class="tt-dual-pill-chip" data-pill-slot="2" data-active="false"><span data-role="pill-text-2">②</span></button>
        <button type="button" class="tt-dual-pill-chip" data-pill-action="expand" title="展开双线程栏"><i class="fa-solid fa-chevron-down"></i></button>
    `;
    document.body.appendChild(pill);

    const divider = document.createElement('div');
    divider.id = 'tt-dual-slot-divider';
    divider.innerHTML = '<div class="tt-dual-divider-grip"></div>';
    document.body.appendChild(divider);

    const pane2 = document.createElement('div');
    pane2.id = 'tt-dual-slot-pane-2';
    document.body.appendChild(pane2);

    const tabButtons = {
        1: bar.querySelector('.tt-dual-tab[data-slot="1"]'),
        2: bar.querySelector('.tt-dual-tab[data-slot="2"]'),
    };
    const pillButtons = {
        1: pill.querySelector('[data-pill-slot="1"]'),
        2: pill.querySelector('[data-pill-slot="2"]'),
    };
    const layoutBtn = bar.querySelector('[data-action="layout"]');
    const layoutLabel = bar.querySelector('[data-role="layout-label"]');
    const launcherIcon = document.getElementById('tt-dual-slot-launcher-icon');

    function isSlotVisibleToUser(slotId) {
        if (!state.open) return slotId === 1;
        return state.layout !== 'tab' || state.activeSlot === slotId;
    }

    function updatePulseTimer() {
        const anyGenerating = state.open && (state.snapshots[1].isGenerating || state.snapshots[2].isGenerating);
        if (anyGenerating && !state.pulseTimer) {
            state.pulseTimer = window.setInterval(() => {
                state.pulseAlt = !state.pulseAlt;
                renderUi();
            }, 900);
        } else if (!anyGenerating && state.pulseTimer) {
            clearInterval(state.pulseTimer);
            state.pulseTimer = null;
            state.pulseAlt = false;
        }
    }

    function renderSlotTab(slotId) {
        const button = tabButtons[slotId];
        const snap = state.snapshots[slotId];
        if (!button || !snap) return;

        const isActive = state.layout === 'tab' ? state.activeSlot === slotId : state.lastFocusedSlot === slotId;
        button.dataset.active = isActive ? 'true' : 'false';

        const avatar = button.querySelector('.tt-dual-tab-avatar');
        if (avatar instanceof HTMLImageElement) {
            if (snap.avatarSrc) {
                if (avatar.getAttribute('src') !== snap.avatarSrc) avatar.src = snap.avatarSrc;
                avatar.dataset.loaded = 'true';
            } else {
                avatar.removeAttribute('src');
                avatar.dataset.loaded = 'false';
            }
        }

        const titleEl = button.querySelector('.tt-dual-tab-title');
        if (titleEl) {
            titleEl.textContent = `${snap.isGenerating ? '⏳ ' : ''}${truncateLabel(snap.characterName, 14)}`;
        }
        const subEl = button.querySelector('.tt-dual-tab-sub');
        if (subEl) {
            subEl.textContent = snap.ready ? truncateLabel(snap.modelLabel || '就绪', 20) : '正在初始化沙箱…';
        }

        const badge = button.querySelector('.tt-dual-tab-badge');
        if (badge instanceof HTMLElement) {
            if (snap.isGenerating) {
                badge.dataset.state = 'generating';
                badge.dataset.pulse = state.pulseAlt ? 'alt' : 'base';
            } else if (state.unreadBySlot[slotId]) {
                badge.dataset.state = 'unread';
                badge.dataset.pulse = 'base';
            } else {
                delete badge.dataset.state;
                delete badge.dataset.pulse;
            }
        }

        const pillChip = pillButtons[slotId];
        const pillText = pill.querySelector(`[data-role="pill-text-${slotId}"]`);
        if (pillChip instanceof HTMLElement && pillText) {
            pillChip.dataset.active = isActive ? 'true' : 'false';
            const suffix = snap.isGenerating ? '⏳' : (state.unreadBySlot[slotId] ? '●' : '');
            pillText.textContent = `${slotId === 1 ? '①' : '②'}${truncateLabel(snap.characterName, 5)}${suffix}`;
        }
    }

    function renderUi() {
        if (state.open) {
            root.dataset.ttDualOpen = 'true';
            root.dataset.ttDualLayout = state.layout;
            root.dataset.ttDualActive = String(state.activeSlot);
            if (state.collapsed) root.dataset.ttDualCollapsed = 'true';
            else delete root.dataset.ttDualCollapsed;
            launcherIcon?.classList.remove('closedIcon');
            launcherIcon?.classList.add('openIcon');
        } else {
            delete root.dataset.ttDualOpen;
            delete root.dataset.ttDualLayout;
            delete root.dataset.ttDualActive;
            delete root.dataset.ttDualCollapsed;
            launcherIcon?.classList.add('closedIcon');
            launcherIcon?.classList.remove('openIcon');
        }

        if (layoutLabel && layoutBtn) {
            const icon = layoutBtn.querySelector('i');
            if (state.layout === 'tab') {
                layoutLabel.textContent = '秒切';
                if (icon) icon.className = 'fa-solid fa-layer-group';
            } else if (state.layout === 'split-vertical') {
                layoutLabel.textContent = '上下';
                if (icon) icon.className = 'fa-solid fa-arrows-up-down';
            } else {
                layoutLabel.textContent = '左右';
                if (icon) icon.className = 'fa-solid fa-arrows-left-right';
            }
        }

        renderSlotTab(1);
        renderSlotTab(2);
    }

    function applyIncomingSnapshot(snapshot) {
        const slotId = snapshot.slotId;
        if (slotId !== 1 && slotId !== 2) return;
        const wasGenerating = state.wasGeneratingBySlot[slotId];
        state.wasGeneratingBySlot[slotId] = snapshot.isGenerating;
        state.snapshots[slotId] = snapshot;

        if (wasGenerating && !snapshot.isGenerating && !isSlotVisibleToUser(slotId)) {
            state.unreadBySlot[slotId] = true;
        }
        if (isSlotVisibleToUser(slotId)) {
            state.unreadBySlot[slotId] = false;
        }
        updatePulseTimer();
        renderUi();
    }

    function activateSlot(slotId) {
        state.activeSlot = slotId;
        state.lastFocusedSlot = slotId;
        state.unreadBySlot[slotId] = false;
        renderUi();
    }

    function handleAndroidBack() {
        if (!state.open) return false;
        const targetSlot = state.layout === 'tab' ? state.activeSlot : state.lastFocusedSlot;
        if (targetSlot === 2 && state.frame?.contentWindow) {
            try {
                if (state.frame.contentWindow.__TAURITAVERN_HANDLE_BACK__?.()) return true;
            } catch {
                // Ignore child back errors.
            }
            if (state.layout === 'tab') {
                activateSlot(1);
                return true;
            }
        }
        return false;
    }

    function openDualWorkspace() {
        if (state.open) {
            state.collapsed = false;
            renderUi();
            return;
        }
        if (settings && typeof settings === 'object' && !hasSecondarySlotDivergedModel(2)) {
            syncSecondarySlotModelFromPrimary(2, settings);
        }
        const frame = document.createElement('iframe');
        frame.id = 'tt-dual-slot-frame-2';
        frame.dataset.ttDualSlot = '2';
        frame.setAttribute('allow', 'fullscreen; clipboard-write');
        registerTrustedDualSlotFrame(frame, 2);

        const childUrl = new URL(window.location.href);
        childUrl.searchParams.set('tt_slot', '2');
        frame.src = childUrl.toString();
        frame.addEventListener('pointerdown', () => {
            if (state.lastFocusedSlot !== 2) {
                state.lastFocusedSlot = 2;
                state.unreadBySlot[2] = false;
                renderUi();
            }
        });

        pane2.replaceChildren(frame);
        state.frame = frame;
        state.open = true;
        state.collapsed = false;
        state.unreadBySlot = { 1: false, 2: false };
        state.activeSlot = 2;
        state.lastFocusedSlot = 2;
        state.disposeBackHandler = pushBackNavigationHandler(handleAndroidBack);
        renderUi();
    }

    function closeDualWorkspace() {
        if (!state.open) return;
        if (state.snapshots[2].isGenerating) {
            if (!window.confirm('线程 2 正在后台生成回复，确定要停止生成并关闭线程 2 吗？')) return;
            try {
                state.frame?.contentWindow?.[CHILD_HOOK_KEY]?.stopGenerationIfActive?.();
            } catch {
                // Ignore stop errors on teardown.
            }
        }
        state.disposeBackHandler?.();
        state.disposeBackHandler = null;
        if (state.frame) {
            unregisterTrustedDualSlotFrame(state.frame);
            state.frame.src = 'about:blank';
            state.frame.remove();
            state.frame = null;
        }
        pane2.replaceChildren();
        state.open = false;
        state.collapsed = false;
        state.activeSlot = 1;
        state.lastFocusedSlot = 1;
        state.unreadBySlot[2] = false;
        state.wasGeneratingBySlot[2] = false;
        state.snapshots[2] = createEmptyChildSnapshot();
        updatePulseTimer();
        renderUi();
    }

    function cycleLayoutMode() {
        const order = isWindowPortrait()
            ? ['tab', 'split-vertical', 'split-horizontal']
            : ['tab', 'split-horizontal', 'split-vertical'];
        state.layout = order[(order.indexOf(state.layout) + 1) % order.length];
        if (state.layout !== 'tab') {
            state.unreadBySlot = { 1: false, 2: false };
        }
        renderUi();
    }

    function syncModelToThread2() {
        if (!state.open) return;
        if (state.snapshots[2].isGenerating) {
            window.alert('请等待线程 2 当前回复生成完成后再同步模型配置。');
            return;
        }
        syncSecondarySlotModelFromPrimary(2, settings || {});
        if (state.frame) {
            const reloadUrl = new URL(window.location.href);
            reloadUrl.searchParams.set('tt_slot', '2');
            state.frame.src = reloadUrl.toString();
        }
    }

    launcher.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!state.open) openDualWorkspace();
        else if (state.collapsed) { state.collapsed = false; renderUi(); }
        else activateSlot(state.activeSlot === 1 ? 2 : 1);
    });

    bar.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        const tab = target.closest('.tt-dual-tab');
        if (tab instanceof HTMLElement) {
            const slotId = Number(tab.dataset.slot);
            if (slotId === 1 || slotId === 2) activateSlot(slotId);
            return;
        }
        const btn = target.closest('[data-action]');
        if (!(btn instanceof HTMLElement)) return;
        if (btn.dataset.action === 'layout') cycleLayoutMode();
        else if (btn.dataset.action === 'sync-model') syncModelToThread2();
        else if (btn.dataset.action === 'collapse') { state.collapsed = true; renderUi(); }
        else if (btn.dataset.action === 'close') closeDualWorkspace();
    });

    pill.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        if (target.closest('[data-pill-action="expand"]')) {
            state.collapsed = false;
            renderUi();
            return;
        }
        const chip = target.closest('[data-pill-slot]');
        if (chip instanceof HTMLElement) {
            const slotId = Number(chip.dataset.pillSlot);
            if (slotId === 1 || slotId === 2) activateSlot(slotId);
        }
    });

    document.addEventListener('pointerdown', (event) => {
        if (!state.open) return;
        const node = event.target instanceof Node ? event.target : null;
        if (node && (bar.contains(node) || pill.contains(node) || divider.contains(node) || pane2.contains(node))) {
            return;
        }
        if (state.lastFocusedSlot !== 1) {
            state.lastFocusedSlot = 1;
            state.unreadBySlot[1] = false;
            renderUi();
        }
    }, true);

    divider.addEventListener('pointerdown', (downEvent) => {
        if (!state.open || state.layout === 'tab') return;
        downEvent.preventDefault();
        divider.setPointerCapture(downEvent.pointerId);
        if (state.frame) state.frame.style.pointerEvents = 'none';

        const onMove = (moveEvent) => {
            const barOffset = state.collapsed ? 0 : 38;
            const ratio = state.layout === 'split-vertical'
                ? (moveEvent.clientY - barOffset) / Math.max(200, window.innerHeight - barOffset - 8)
                : moveEvent.clientX / Math.max(200, window.innerWidth - 8);
            state.splitRatio = Math.min(0.75, Math.max(0.25, ratio));
            root.style.setProperty('--tt-dual-split-ratio', String(state.splitRatio));
        };

        const onUp = (upEvent) => {
            divider.releasePointerCapture(upEvent.pointerId);
            divider.removeEventListener('pointermove', onMove);
            divider.removeEventListener('pointerup', onUp);
            divider.removeEventListener('pointercancel', onUp);
            if (state.frame) state.frame.style.pointerEvents = '';
            savePersistedUiState(state);
        };

        divider.addEventListener('pointermove', onMove);
        divider.addEventListener('pointerup', onUp);
        divider.addEventListener('pointercancel', onUp);
    });

    subscribeDualSlotTelemetry(applyIncomingSnapshot);
    const emitSlot1 = () => applyIncomingSnapshot(readLocalSlotSnapshot(1));
    installDualSlotSharedUxHooks(emitSlot1);
    attachSlotTelemetryEvents(emitSlot1);
    if (event_types.ONLINE_STATUS_CHANGED) {
        eventSource.on(event_types.ONLINE_STATUS_CHANGED, () => {
            if (!state.open || online_status === 'no_connection' || hasSecondarySlotDivergedModel(2)) {
                return;
            }
            if (settings && typeof settings === 'object') {
                syncSecondarySlotModelFromPrimary(2, settings);
            }
            try {
                state.frame?.contentWindow?.[CHILD_HOOK_KEY]?.reconnectFromPrimarySync?.(resolveCurrentModelLabel());
            } catch {
                // Ignore child reconnect errors while frame is still booting.
            }
        });
    }
    emitSlot1();
}

export function installDualSlotWorkspace() {
    if (installed) return;
    installed = true;
    if (isSecondaryDualSlot()) {
        installSecondaryChildSlotRuntime();
        return;
    }
    installPrimaryWorkspaceRuntime();
}
