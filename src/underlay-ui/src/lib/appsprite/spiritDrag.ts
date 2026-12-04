import type { AppSpirit } from './AppSpineLayer';
import type { AppSpiritAgent } from './AppSpiritAgent';

// WorkerW relays physical client pixels and left-up as button 2. Keep the raw
// gesture on its original handle even when crossing a widget or wallpaper iframe.
let rawHandle: HTMLElement | null = null;
export function routeSpiritMouse(type: string, px: number, py: number, button: number): boolean {
    if (type !== 'mousedown' && type !== 'mousemove' && type !== 'mouseup') return false;
    const x = px / window.devicePixelRatio;
    const y = py / window.devicePixelRatio;
    if (type === 'mousedown') {
        const hit = document.elementFromPoint(x, y);
        rawHandle = button === 0 && hit instanceof HTMLElement && hit.classList.contains('app-spirit-grip') ? hit : null;
    }
    if (!rawHandle) return false;
    rawHandle.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0 }));
    if (type === 'mouseup') rawHandle = null;
    return true;
}

export function createSpiritGrip(parent: HTMLElement, spirit: AppSpirit, agent: AppSpiritAgent) {
    const grip = document.createElement('div');
    grip.className = 'app-spirit-grip';
    parent.appendChild(grip);
    const head = spirit.root.getChildByLabel('app-spirit-head')!;
    let owner: number | 'raw' | null = null;
    let offsetX = 0, offsetY = 0;
    const begin = (e: MouseEvent, source: number | 'raw') => {
        if (owner !== null || e.button !== 0) return;
        owner = source;
        offsetX = spirit.root.x - e.clientX;
        offsetY = spirit.root.y - e.clientY;
        agent.grab();
        grip.classList.add('is-held');
    };
    const move = (e: MouseEvent, source: number | 'raw') => {
        if (owner === source) agent.dragTo(e.clientX + offsetX, e.clientY + offsetY);
    };
    const release = () => {
        if (rawHandle === grip) rawHandle = null;
        if (owner === null) return;
        owner = null;
        grip.classList.remove('is-held');
        agent.release();
    };
    grip.onpointerdown = e => {
        if (!e.isTrusted || e.button !== 0 || !e.isPrimary) return;
        // If WM_INPUT arrived first, hand the gesture over to native capture.
        if (owner === 'raw') owner = e.pointerId;
        else begin(e, e.pointerId);
        if (owner === e.pointerId) {
            grip.setPointerCapture(e.pointerId);
            e.preventDefault();
        }
    };
    grip.onpointermove = e => move(e, e.pointerId);
    grip.onpointerup = e => {
        if (owner === e.pointerId) { move(e, e.pointerId); release(); }
    };
    grip.onpointercancel = grip.onlostpointercapture = e => { if (owner === e.pointerId) release(); };
    grip.onmousedown = e => { if (!e.isTrusted) begin(e, 'raw'); };
    grip.onmousemove = e => { if (!e.isTrusted) move(e, 'raw'); };
    grip.onmouseup = e => {
        if (!e.isTrusted && owner === 'raw') { move(e, 'raw'); release(); }
    };
    window.addEventListener('blur', release);
    const visibility = () => { if (document.hidden) release(); };
    document.addEventListener('visibilitychange', visibility);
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
            release();
            window.removeEventListener('blur', release);
            document.removeEventListener('visibilitychange', visibility);
            grip.remove();
        },
    };
}
