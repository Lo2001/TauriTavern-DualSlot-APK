import {
    applySecondarySlotCharacterListOverlay,
    isSecondaryDualSlotActive,
} from '../services/dual-slot/slot-settings-overlay-service.js';

export function registerBootstrapRoutes(router, context, { jsonResponse }) {
    router.post('/api/bootstrap', async () => {
        const snapshot = await context.safeInvoke('get_bootstrap_metadata');
        const normalized = snapshot.characters.map(character => context.normalizeCharacter(character));
        return jsonResponse({
            ...snapshot,
            characters: isSecondaryDualSlotActive()
                ? applySecondarySlotCharacterListOverlay(normalized)
                : normalized,
        });
    });
}
