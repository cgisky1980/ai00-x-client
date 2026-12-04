import type { AppSpirit } from './AppSpineLayer';
import type { AppSpiritAgent } from './AppSpiritAgent';

import { bindDragGrip } from '../dragGrip';

export function createSpiritGrip(parent: HTMLElement, spirit: AppSpirit, agent: AppSpiritAgent) {
    const grip = document.createElement('div');
    grip.className = 'app-spirit-grip';
    parent.appendChild(grip);
    const head = spirit.root.getChildByLabel('app-spirit-head')!;
    let offsetX = 0, offsetY = 0;
    const unbind = bindDragGrip(grip, e => {
        offsetX = spirit.root.x - e.clientX;
        offsetY = spirit.root.y - e.clientY;
        agent.grab();
    }, e => agent.dragTo(e.clientX + offsetX, e.clientY + offsetY), () => agent.release());
    return {
        update() {
            // Use the animated head and the feet, excluding the rank badge and umbrella.
            const half = head.pivot.y * head.scale.y;
            const cx = head.x + Math.sin(head.rotation) * half;
            const cy = head.y - Math.cos(head.rotation) * half;
            const left = Math.min(-10, cx - half);
            const right = Math.max(10, cx + half);
            const top = Math.min(-12, cy - half);
            const bottom = Math.max(0, cy + half);
            grip.style.transform = `translate(${Math.round(spirit.root.x + left)}px, ${Math.round(spirit.root.y + top)}px)`;
            grip.style.width = `${Math.ceil(right - left)}px`;
            grip.style.height = `${Math.ceil(bottom - top)}px`;
        },
        destroy() {
            unbind();
            grip.remove();
        },
    };
}
