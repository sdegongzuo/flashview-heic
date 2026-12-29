/**
 * Draws a subtle watermark pill in the bottom-right corner of an export canvas.
 * Runs inside the already-existing canvas re-encode path, so exports stay
 * metadata-free (no EXIF/GPS) and no extra library is needed. The pill and
 * text are clamped to the canvas: long text is squeezed to the available width
 * and the font size scales down on small images.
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
    const pad = Math.max(4, Math.min(Math.round(minEdge * 0.02), Math.floor(width / 6), Math.floor(height / 6)));
    const maxBoxW = Math.max(1, width - pad * 2);
    const maxBoxH = Math.max(1, height - pad * 2);

    let fontSize = Math.max(10, Math.round(minEdge * 0.028));
    fontSize = Math.min(fontSize, Math.floor(maxBoxH / 1.7), Math.floor(maxBoxW / 3));
    fontSize = Math.max(8, fontSize);
    const boxH = Math.min(maxBoxH, Math.max(fontSize * 1.4, fontSize * 1.7));

    ctx.save();
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`;
    const textWidth = ctx.measureText(clean).width;
    const boxW = Math.max(1, Math.min(maxBoxW, textWidth + fontSize * 0.9));
    const x = Math.max(0, width - pad - boxW);
    const y = Math.max(0, height - pad - boxH);
    const inset = Math.min(fontSize * 0.45, boxW / 4);
    const maxTextW = Math.max(1, boxW - inset * 2);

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
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(clean, x + inset, y + boxH / 2, maxTextW);
    ctx.restore();
}
