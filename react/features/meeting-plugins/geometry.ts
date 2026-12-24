export type Corner = 'nw' | 'ne' | 'sw' | 'se';
export type Rect = { height: number; width: number; x: number; y: number; };
export type Size = Pick<Rect, 'height' | 'width'>;
export function clamp(value: number, min: number, max: number) {
    return Math.max(min, Math.min(value, max));
}

export function fit(rect: Rect, bounds: Size): Rect {
    const width = clamp(rect.width, Math.min(160, bounds.width), bounds.width);
    const height = clamp(rect.height, Math.min(100, bounds.height), bounds.height);

    return {
        width,
        height,
        x: clamp(rect.x, 0, bounds.width - width),
        y: clamp(rect.y, 0, bounds.height - height)
    };
}

export function resize(rect: Rect, bounds: Size, dx: number, dy: number, corner?: Corner): Rect {
    if (!corner) {
        return fit({ ...rect, x: rect.x + dx, y: rect.y + dy }, bounds);
    }
    const west = corner.endsWith('w');
    const north = corner.startsWith('n');
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    const x = west ? clamp(rect.x + dx, 0, right - Math.min(160, bounds.width)) : rect.x;
    const y = north ? clamp(rect.y + dy, 0, bottom - Math.min(100, bounds.height)) : rect.y;

    return {
        x,
        y,
        width: west ? right - x : clamp(rect.width + dx, Math.min(160, bounds.width), bounds.width - x),
        height: north ? bottom - y : clamp(rect.height + dy, Math.min(100, bounds.height), bounds.height - y)
    };
}

