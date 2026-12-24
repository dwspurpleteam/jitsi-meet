import { describe, expect, it } from 'vitest';

import { fit, resize } from './geometry';

describe('meeting window geometry', () => {
    const bounds = { width: 700, height: 500 };
    const rect = { x: 80, y: 70, width: 320, height: 220 };

    it('clamps a restored window to a smaller viewport', () => {
        expect(fit(rect, { width: 120, height: 90 })).toEqual({ x: 0, y: 0, width: 120, height: 90 });
    });

    it('keeps the opposite corner anchored during a northwest resize', () => {
        expect(resize(rect, bounds, 300, 180, 'nw')).toEqual({ x: 240, y: 190, width: 160, height: 100 });
    });

    it('keeps a moved window inside the workspace', () => {
        expect(resize(rect, bounds, 500, -120)).toEqual({ x: 380, y: 0, width: 320, height: 220 });
    });
});
