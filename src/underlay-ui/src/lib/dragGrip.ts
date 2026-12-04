// WorkerW relays physical client pixels and left-up as button 2. Keep the raw
// gesture on its original handle even when crossing a widget or wallpaper iframe.
let rawHandle: HTMLElement | null = null;
export function routeDragMouse(type: string, px: number, py: number, button: number): boolean {
    if (type !== 'mousedown' && type !== 'mousemove' && type !== 'mouseup') return false;
    const x = px / window.devicePixelRatio;
    const y = py / window.devicePixelRatio;
    if (type === 'mousedown') {
        const hit = document.elementFromPoint(x, y);
        rawHandle = button === 0 && hit instanceof HTMLElement && hit.hasAttribute('data-drag-grip') ? hit : null;
    }
    if (!rawHandle) return false;
    rawHandle.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0 }));
    if (type === 'mouseup') rawHandle = null;
    return true;
}

export function bindDragGrip(grip: HTMLElement, onStart: (e: MouseEvent) => void,
    onMove: (e: MouseEvent) => void, onRelease: () => void): () => void {
    grip.dataset.dragGrip = '';
    let owner: number | 'raw' | null = null;
    const begin = (e: MouseEvent, source: number | 'raw') => {
        if (owner !== null || e.button !== 0) return;
        owner = source;
        onStart(e);
        grip.classList.add('is-held');
    };
    const move = (e: MouseEvent, source: number | 'raw') => {
        if (owner === source) onMove(e);
    };
    const release = () => {
        if (rawHandle === grip) rawHandle = null;
        if (owner === null) return;
        const previous = owner;
        owner = null;
        if (typeof previous === 'number' && grip.hasPointerCapture(previous)) grip.releasePointerCapture(previous);
        grip.classList.remove('is-held');
        onRelease();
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
        if (owner === e.pointerId) {
            move(e, e.pointerId);
            release();
        }
    };
    grip.onpointercancel = grip.onlostpointercapture = e => { if (owner === e.pointerId) release(); };
    grip.onmousedown = e => { if (!e.isTrusted) begin(e, 'raw'); };
    grip.onmousemove = e => { if (!e.isTrusted) move(e, 'raw'); };
    grip.onmouseup = e => {
        if (!e.isTrusted && owner === 'raw') {
            move(e, 'raw');
            release();
        }
    };
    window.addEventListener('blur', release);
    const visibility = () => { if (document.hidden) release(); };
    document.addEventListener('visibilitychange', visibility);
    return () => {
        release();
        delete grip.dataset.dragGrip;
        grip.onpointerdown = grip.onpointermove = grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = null;
        grip.onmousedown = grip.onmousemove = grip.onmouseup = null;
        window.removeEventListener('blur', release);
        document.removeEventListener('visibilitychange', visibility);
    };
}
