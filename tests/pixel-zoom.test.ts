import { describe, expect, it } from 'vitest';
import {
    calculateOneToOneScale,
    computeOneToOneForElement,
    isAtOneToOneScale,
} from '../src/features/pixel-zoom';

describe('calculateOneToOneScale', () => {
    it('computes exact 1:1 scale for landscape image at 1x DPR', () => {
        // 2000x1000 inside 1000x800 -> containScale = 0.5 -> 1:1 needs scale = 2.0
        const scale = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 0,
            devicePixelRatio: 1,
        });
        expect(scale).toBeCloseTo(2, 6);
    });

    it('computes exact 1:1 scale for 2x HiDPI Retina displays', () => {
        // 2000x1000 inside 1000x800 at 2x DPR -> drawn CSS width 1000 = 2000 device px -> scale = 1.0
        const scale = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 0,
            devicePixelRatio: 2,
        });
        expect(scale).toBeCloseTo(1, 6);
    });

    it('computes exact 1:1 scale for portrait image', () => {
        // 1500x3000 inside 1200x1000 -> containScale = 1/3 -> 1:1 at 1x DPR = 3.0
        const scale1x = calculateOneToOneScale({
            naturalWidth: 1500,
            naturalHeight: 3000,
            boxWidth: 1200,
            boxHeight: 1000,
            rotationDeg: 0,
            devicePixelRatio: 1,
        });
        expect(scale1x).toBeCloseTo(3, 6);

        // At 1.5x DPR -> 3.0 / 1.5 = 2.0
        const scale15x = calculateOneToOneScale({
            naturalWidth: 1500,
            naturalHeight: 3000,
            boxWidth: 1200,
            boxHeight: 1000,
            rotationDeg: 0,
            devicePixelRatio: 1.5,
        });
        expect(scale15x).toBeCloseTo(2, 6);
    });

    it('accounts for 90° and 270° rotation fit scaling', () => {
        // 2000x1000 inside 1000x800:
        // containScale = 0.5 -> rw = 1000, rh = 500
        // rotated 90° -> rotFit = min(1000 / 500, 800 / 1000) = 0.8
        // base effScale = 0.5 * 0.8 = 0.4 -> 1:1 at 1x DPR = 2.5
        const scale90 = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 90,
            devicePixelRatio: 1,
        });
        expect(scale90).toBeCloseTo(2.5, 6);

        const scale270 = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 270,
            devicePixelRatio: 1,
        });
        expect(scale270).toBeCloseTo(2.5, 6);

        const scaleNeg90 = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: -90,
            devicePixelRatio: 1,
        });
        expect(scaleNeg90).toBeCloseTo(2.5, 6);
    });

    it('ignores rotation fit scaling for 180° and 360°', () => {
        const scale0 = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 0,
            devicePixelRatio: 1,
        });
        const scale180 = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 180,
            devicePixelRatio: 1,
        });
        const scale360 = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 360,
            devicePixelRatio: 1,
        });
        expect(scale180).toBeCloseTo(scale0, 6);
        expect(scale360).toBeCloseTo(scale0, 6);
    });

    it('scales down small images to true 1:1 physical pixels', () => {
        // 400x300 inside 1000x800 -> containScale = 2.5 -> 1:1 at 1x DPR = 0.4
        const scale = calculateOneToOneScale({
            naturalWidth: 400,
            naturalHeight: 300,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 0,
            devicePixelRatio: 1,
        });
        expect(scale).toBeCloseTo(0.4, 6);
    });

    it('clamps output to [minScale, maxScale]', () => {
        // Huge image needs > 8x
        const clampedMax = calculateOneToOneScale({
            naturalWidth: 16000,
            naturalHeight: 12000,
            boxWidth: 800,
            boxHeight: 600,
            rotationDeg: 0,
            devicePixelRatio: 1,
        });
        expect(clampedMax).toBe(8);

        // Tiny image on 3x DPR needs < 0.2
        const clampedMin = calculateOneToOneScale({
            naturalWidth: 100,
            naturalHeight: 100,
            boxWidth: 1000,
            boxHeight: 1000,
            rotationDeg: 0,
            devicePixelRatio: 3,
        });
        expect(clampedMin).toBe(0.2);

        // Custom bounds
        const custom = calculateOneToOneScale({
            naturalWidth: 16000,
            naturalHeight: 12000,
            boxWidth: 800,
            boxHeight: 600,
            rotationDeg: 0,
            devicePixelRatio: 1,
            minScale: 0.5,
            maxScale: 4,
        });
        expect(custom).toBe(4);
    });

    it('falls back gracefully for invalid dimensions or DPR', () => {
        expect(
            calculateOneToOneScale({
                naturalWidth: 0,
                naturalHeight: 1000,
                boxWidth: 1000,
                boxHeight: 800,
                rotationDeg: 0,
                devicePixelRatio: 1,
            }),
        ).toBe(1);

        const zeroDpr = calculateOneToOneScale({
            naturalWidth: 2000,
            naturalHeight: 1000,
            boxWidth: 1000,
            boxHeight: 800,
            rotationDeg: 0,
            devicePixelRatio: 0,
        });
        expect(zeroDpr).toBeCloseTo(2, 6);
    });
});

describe('isAtOneToOneScale', () => {
    it('matches within default and custom tolerance', () => {
        expect(isAtOneToOneScale(1.0, 1.0)).toBe(true);
        expect(isAtOneToOneScale(1.03, 1.0)).toBe(true);
        expect(isAtOneToOneScale(0.96, 1.0)).toBe(true);
        expect(isAtOneToOneScale(1.05, 1.0)).toBe(false);
        expect(isAtOneToOneScale(1.08, 1.0, 0.1)).toBe(true);
        expect(isAtOneToOneScale(NaN, 1.0)).toBe(false);
    });
});

describe('computeOneToOneForElement', () => {
    it('returns null when image natural dimensions are missing', () => {
        const fakeImg = { naturalWidth: 0, naturalHeight: 0, clientWidth: 800, clientHeight: 600 } as HTMLImageElement;
        const fakeStage = { clientWidth: 800, clientHeight: 600 } as HTMLElement;
        expect(computeOneToOneForElement(fakeImg, fakeStage, 0)).toBeNull();
    });

    it('uses activeWindow devicePixelRatio and element dimensions', () => {
        const prevWindow = (globalThis as { window?: unknown }).window;
        (globalThis as { window?: unknown }).window = {
            devicePixelRatio: 2,
            innerWidth: 1000,
            innerHeight: 800,
        };
        try {
            const fakeImg = {
                naturalWidth: 4000,
                naturalHeight: 2000,
                clientWidth: 1000,
                clientHeight: 800,
            } as HTMLImageElement;
            const fakeStage = { clientWidth: 1000, clientHeight: 800 } as HTMLElement;
            // containScale = 0.25, dpr = 2 -> 1 / (2 * 0.25) = 2.0
            expect(computeOneToOneForElement(fakeImg, fakeStage, 0)).toBeCloseTo(2, 6);
        } finally {
            (globalThis as { window?: unknown }).window = prevWindow;
        }
    });
});
