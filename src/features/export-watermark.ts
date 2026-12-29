/**
 * Draws a subtle watermark pill in the bottom-right corner of an export canvas.
 * Runs inside the already-existing canvas re-encode path, so exports stay
 * metadata-free (no EXIF/GPS) and no extra library is needed.
 */
export function drawWatermark(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    text: string
): void {
    const clean = (text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!clean || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    const minEdge = Math.min(width, height);
    const fontSize = Math.max(12, Math.round(minEdge * 0.028));
    const pad = Math.max(10, Math.round(minEdge * 0.02));

    ctx.save();
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    const textWidth = ctx.measureText(clean).width;
    const boxW = Math.min(width - pad * 2, textWidth + fontSize * 0.9);
    const boxH = fontSize * 1.7;
    const x = Math.max(pad, width - pad - boxW);
    const y = Math.max(pad, height - pad - boxH);

    ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.beginPath();
    const radius = Math.min(boxH / 2, 14);
    if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(x, y, boxW, boxH, radius);
    } else {
        ctx.rect(x, y, boxW, boxH);
    }
    ctx.fill();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fillText(clean, width - pad - fontSize * 0.45, height - pad - fontSize * 0.42);
    ctx.restore();
}
