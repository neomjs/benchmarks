import zlib from 'node:zlib';

/**
 * Pure PNG, pixel-crop readability, monotonic-clock calibration, verdict discipline,
 * and serializable browser-side probe helpers for `tests/narrow-screen-first-readable-row.spec.mjs`.
 *
 * No product app source is modified; all browser helpers are self-contained functions
 * serialised via `.toString()` and cleaned up explicitly after each attempt.
 */

export const REPORT_SCHEMA = 'neo-first-readable-narrow/1';

export const DEFAULT_VIEWPORTS = Object.freeze([
    Object.freeze({label: '360x800',  width: 360,  height: 800}),
    Object.freeze({label: '390x844',  width: 390,  height: 844}),
    Object.freeze({label: '1280x720', width: 1280, height: 720})
]);

export const METHODOLOGY_CAVEATS = Object.freeze({
    viewportEmulation: 'Desktop headless Chromium viewport emulation; not real mobile hardware, mobile GPU scheduling, or physical touch hardware.',
    sampledFrame     : 'CDP Page.startScreencast lossless PNG frames capture compositor copies on sampled intervals, not physical display scanout or photodiode presentation.',
    exactCropWitness : 'Exact pixel matching against a settled text crop is a conservative witness; a fallback font may have been readable earlier.',
    randomDataBinding: 'Big Data generates random records per run; each capture binds to its own run record verified independently of the candidate image (App Worker Store for Neo; passive data.worker output for React).',
    signalSeparation : 'Visual readability and input actionability are strictly separate observations; a readable crop never implies a working tap or selection.'
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

/**
 * @summary Computes standard IEEE 802.3 CRC-32 for PNG chunk encoding.
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @summary Paeth predictor for PNG scanline filter type 4.
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @returns {number}
 */
function paethPredictor(a, b, c) {
    const p  = a + b - c,
          pa = Math.abs(p - a),
          pb = Math.abs(p - b),
          pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
}

/**
 * @summary Decodes an 8-bit non-interlaced PNG buffer (Grayscale, RGB, Grayscale+Alpha, RGBA) into packed RGBA pixels.
 * @param {Buffer} buffer
 * @returns {{width: number, height: number, bitDepth: number, colorType: number, rgba: Buffer}}
 */
export function decodePng(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error('Invalid PNG buffer: missing PNG signature.');
    }

    let offset    = 8,
        width     = 0,
        height    = 0,
        bitDepth  = 0,
        colorType = 0,
        interlace = 0;
    const idatChunks = [];

    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset),
              type   = buffer.toString('ascii', offset + 4, offset + 8),
              data   = buffer.subarray(offset + 8, offset + 8 + length);

        if (type === 'IHDR') {
            width     = data.readUInt32BE(0);
            height    = data.readUInt32BE(4);
            bitDepth  = data[8];
            colorType = data[9];
            interlace = data[12];
        } else if (type === 'IDAT') {
            idatChunks.push(data);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }

    if (width <= 0 || height <= 0) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
    }
    if (bitDepth !== 8 || interlace !== 0) {
        throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, interlace=${interlace}`);
    }

    const bppByColorType = {0: 1, 2: 3, 4: 2, 6: 4},
          bpp            = bppByColorType[colorType];

    if (!bpp) {
        throw new Error(`Unsupported PNG colorType=${colorType}`);
    }

    const inflated = zlib.inflateSync(Buffer.concat(idatChunks)),
          stride   = width * bpp,
          expected = height * (stride + 1);

    if (inflated.length < expected) {
        throw new Error(`Truncated PNG image data: expected ${expected} bytes, got ${inflated.length}`);
    }

    const rgba = Buffer.alloc(width * height * 4),
          prev = Buffer.alloc(stride),
          curr = Buffer.alloc(stride);

    let inPos = 0;

    for (let y = 0; y < height; y++) {
        const filter = inflated[inPos++];
        for (let i = 0; i < stride; i++) {
            const x = inflated[inPos++],
                  a = i >= bpp ? curr[i - bpp] : 0,
                  b = prev[i],
                  c = i >= bpp ? prev[i - bpp] : 0;
            let val;
            if (filter === 0) {
                val = x;
            } else if (filter === 1) {
                val = (x + a) & 0xff;
            } else if (filter === 2) {
                val = (x + b) & 0xff;
            } else if (filter === 3) {
                val = (x + ((a + b) >> 1)) & 0xff;
            } else if (filter === 4) {
                val = (x + paethPredictor(a, b, c)) & 0xff;
            } else {
                throw new Error(`Unsupported PNG scanline filter ${filter}`);
            }
            curr[i] = val;
        }

        const rowDstBase = y * width * 4;
        if (colorType === 6) {
            curr.copy(rgba, rowDstBase, 0, stride);
        } else if (colorType === 2) {
            for (let x = 0; x < width; x++) {
                const s = x * 3, d = rowDstBase + x * 4;
                rgba[d]     = curr[s];
                rgba[d + 1] = curr[s + 1];
                rgba[d + 2] = curr[s + 2];
                rgba[d + 3] = 255;
            }
        } else if (colorType === 4) {
            for (let x = 0; x < width; x++) {
                const s = x * 2, d = rowDstBase + x * 4, g = curr[s];
                rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = curr[s + 1];
            }
        } else {
            for (let x = 0; x < width; x++) {
                const d = rowDstBase + x * 4, g = curr[x];
                rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = 255;
            }
        }

        curr.copy(prev);
    }

    return {width, height, bitDepth, colorType, rgba};
}

/**
 * @summary Encodes an RGBA image `{width, height, rgba}` as a lossless 8-bit RGBA PNG buffer.
 * @param {{width: number, height: number, rgba: Buffer}} image
 * @returns {Buffer}
 */
export function encodePng({width, height, rgba}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error(`Cannot encode PNG with invalid dimensions ${width}x${height}`);
    }
    if (rgba.length !== width * height * 4) {
        throw new Error(`RGBA buffer size mismatch: expected ${width * height * 4}, got ${rgba.length}`);
    }

    const makeChunk = (type, payload) => {
        const typeBuf = Buffer.from(type, 'ascii'),
              lenBuf  = Buffer.alloc(4),
              crcBuf  = Buffer.alloc(4);
        lenBuf.writeUInt32BE(payload.length, 0);
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, payload])), 0);
        return Buffer.concat([lenBuf, typeBuf, payload, crcBuf]);
    };

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8]  = 8; // bit depth
    ihdr[9]  = 6; // RGBA
    ihdr[10] = 0; // deflate
    ihdr[11] = 0; // adaptive filter
    ihdr[12] = 0; // non-interlaced

    const stride = width * 4,
          raw    = Buffer.alloc(height * (stride + 1));

    for (let y = 0; y < height; y++) {
        const dst = y * (stride + 1);
        raw[dst] = 0; // filter None
        rgba.copy(raw, dst + 1, y * stride, (y + 1) * stride);
    }

    const compressed = zlib.deflateSync(raw, {level: 6});
    return Buffer.concat([
        PNG_SIGNATURE,
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', compressed),
        makeChunk('IEND', Buffer.alloc(0))
    ]);
}

/**
 * @summary Scales an RGBA image by an integer factor (nearest-neighbor) so tiny text crops remain crisp and legible for human inspection.
 * @param {{width: number, height: number, rgba: Buffer}} image
 * @param {number} [factor=2]
 * @returns {{width: number, height: number, rgba: Buffer}}
 */
export function upscaleNearestRgba(image, factor = 2) {
    if (!Number.isInteger(factor) || factor < 1) {
        throw new Error(`Invalid upscale factor: ${factor}`);
    }
    if (factor === 1 || image.width <= 0 || image.height <= 0) {
        return image;
    }

    const outW = image.width * factor,
          outH = image.height * factor,
          out  = Buffer.alloc(outW * outH * 4);

    for (let y = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++) {
            const src = (y * image.width + x) * 4;
            const r = image.rgba[src], g = image.rgba[src + 1], b = image.rgba[src + 2], a = image.rgba[src + 3];
            for (let dy = 0; dy < factor; dy++) {
                const rowOff = ((y * factor + dy) * outW + x * factor) * 4;
                for (let dx = 0; dx < factor; dx++) {
                    const dst = rowOff + dx * 4;
                    out[dst] = r; out[dst + 1] = g; out[dst + 2] = b; out[dst + 3] = a;
                }
            }
        }
    }

    return {width: outW, height: outH, rgba: out};
}

/**
 * @summary Insets a rectangle by `insetPx` on every side without collapsing positive dimensions below 1 px.
 * @param {{left: number, top: number, right: number, bottom: number}} rect
 * @param {number} [insetPx=1]
 * @returns {{left: number, top: number, right: number, bottom: number, width: number, height: number}}
 */
export function insetRect(rect, insetPx = 1) {
    const width  = Math.max(0, rect.right - rect.left),
          height = Math.max(0, rect.bottom - rect.top),
          dx     = Math.min(insetPx, Math.max(0, Math.floor((width - 1) / 2))),
          dy     = Math.min(insetPx, Math.max(0, Math.floor((height - 1) / 2))),
          left   = rect.left + dx,
          top    = rect.top + dy,
          right  = rect.right - dx,
          bottom = rect.bottom - dy;
    return {left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top)};
}

/**
 * @summary Expands a rectangle by padding on all sides, clamped to `[0, maxWidth] × [0, maxHeight]`.
 * @param {{left: number, top: number, right: number, bottom: number}} rect
 * @param {number} padX
 * @param {number} padY
 * @param {number} maxWidth
 * @param {number} maxHeight
 * @returns {{left: number, top: number, right: number, bottom: number, width: number, height: number}}
 */
export function padRect(rect, padX, padY, maxWidth, maxHeight) {
    const left   = Math.max(0, Math.floor(rect.left - padX)),
          top    = Math.max(0, Math.floor(rect.top - padY)),
          right  = Math.min(maxWidth, Math.ceil(rect.right + padX)),
          bottom = Math.min(maxHeight, Math.ceil(rect.bottom + padY));
    return {left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top)};
}

/**
 * @summary Computes intersection geometry between two rectangles.
 * @param {{left: number, top: number, right: number, bottom: number}} a
 * @param {{left: number, top: number, right: number, bottom: number}} b
 * @returns {{left: number, top: number, right: number, bottom: number, width: number, height: number, area: number}}
 */
export function rectOverlap(a, b) {
    const left   = Math.max(a.left, b.left),
          top    = Math.max(a.top, b.top),
          right  = Math.min(a.right, b.right),
          bottom = Math.min(a.bottom, b.bottom),
          width  = Math.max(0, right - left),
          height = Math.max(0, bottom - top);
    return {left, top, right, bottom, width, height, area: width * height};
}

/**
 * @summary Crops a CSS-pixel rectangle from an RGBA image using explicit image-to-CSS scale factors.
 * @param {{width: number, height: number, rgba: Buffer}} image
 * @param {{left: number, top: number, right: number, bottom: number}} rect
 * @param {number} [scaleX=1]
 * @param {number} [scaleY=1]
 * @returns {{width: number, height: number, x0: number, y0: number, rgba: Buffer}}
 */
export function cropRgba(image, rect, scaleX = 1, scaleY = 1) {
    const x0 = Math.max(0, Math.floor(rect.left * scaleX)),
          y0 = Math.max(0, Math.floor(rect.top * scaleY)),
          x1 = Math.min(image.width, Math.ceil(rect.right * scaleX)),
          y1 = Math.min(image.height, Math.ceil(rect.bottom * scaleY)),
          w  = Math.max(0, x1 - x0),
          h  = Math.max(0, y1 - y0),
          out = Buffer.alloc(w * h * 4);

    for (let y = 0; y < h; y++) {
        const srcOff = ((y0 + y) * image.width + x0) * 4;
        image.rgba.copy(out, y * w * 4, srcOff, srcOff + w * 4);
    }

    return {width: w, height: h, x0, y0, rgba: out};
}

/**
 * @summary Quantifies visible foreground ink pixels against the crop's dominant background color so blank/empty cells never pass.
 * @param {{width: number, height: number, rgba: Buffer}} crop
 * @param {Object} [options]
 * @param {number} [options.contrastThreshold=28]
 * @returns {{backgroundRgb: number[], totalPixels: number, inkPixelCount: number, inkRatio: number, maxContrastDelta: number, inkSpanX: number, inkSpanY: number}}
 */
export function analyzeCropContrast(crop, {contrastThreshold = 28} = {}) {
    const totalPixels = crop.width * crop.height;
    if (totalPixels === 0) {
        return {backgroundRgb: [0, 0, 0], totalPixels: 0, inkPixelCount: 0, inkRatio: 0, maxContrastDelta: 0, inkSpanX: 0, inkSpanY: 0};
    }

    // Dominant RGB color across all pixels (quantized to exact 24-bit RGB) represents the cell background
    const histogram = new Map();
    let bestKey   = 0,
        bestCount = -1;

    for (let i = 0; i < crop.rgba.length; i += 4) {
        const key   = (crop.rgba[i] << 16) | (crop.rgba[i + 1] << 8) | crop.rgba[i + 2],
              count = (histogram.get(key) ?? 0) + 1;
        histogram.set(key, count);
        if (count > bestCount) {
            bestCount = count;
            bestKey   = key;
        }
    }

    const bgR = (bestKey >>> 16) & 0xff,
          bgG = (bestKey >>> 8) & 0xff,
          bgB = bestKey & 0xff;

    let inkPixelCount    = 0,
        maxContrastDelta = 0,
        minX             = crop.width,
        maxX             = -1,
        minY             = crop.height,
        maxY             = -1;

    for (let y = 0; y < crop.height; y++) {
        for (let x = 0; x < crop.width; x++) {
            const idx   = (y * crop.width + x) * 4,
                  delta = Math.max(
                      Math.abs(crop.rgba[idx] - bgR),
                      Math.abs(crop.rgba[idx + 1] - bgG),
                      Math.abs(crop.rgba[idx + 2] - bgB)
                  );
            if (delta > maxContrastDelta) {
                maxContrastDelta = delta;
            }
            if (delta >= contrastThreshold) {
                inkPixelCount++;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }

    return {
        backgroundRgb   : [bgR, bgG, bgB],
        totalPixels,
        inkPixelCount,
        inkRatio        : round4(inkPixelCount / totalPixels),
        maxContrastDelta,
        inkSpanX        : maxX >= minX ? (maxX - minX + 1) : 0,
        inkSpanY        : maxY >= minY ? (maxY - minY + 1) : 0
    };
}

/**
 * @summary Compares two equal-sized RGBA crops pixel-by-pixel and by horizontal sub-tiles to catch both full and partial covers.
 * @param {{width: number, height: number, rgba: Buffer}} candidateCrop
 * @param {{width: number, height: number, rgba: Buffer}} referenceCrop
 * @param {Object} [options]
 * @param {number} [options.maxChannelTolerance=0]
 * @param {number} [options.tileCols=3]
 * @returns {{dimensionsMatch: boolean, totalPixels: number, mismatchedPixels: number, mismatchRatio: number, maxChannelDelta: number, exactMatch: boolean, tileMismatchRatios: number[]}}
 */
export function compareCrops(candidateCrop, referenceCrop, {maxChannelTolerance = 0, tileCols = 3} = {}) {
    if (!candidateCrop || !referenceCrop ||
        candidateCrop.width !== referenceCrop.width ||
        candidateCrop.height !== referenceCrop.height ||
        candidateCrop.width <= 0 || candidateCrop.height <= 0) {
        return {
            dimensionsMatch   : false,
            totalPixels       : 0,
            mismatchedPixels  : 0,
            mismatchRatio     : 1,
            maxChannelDelta   : 255,
            exactMatch        : false,
            tileMismatchRatios: []
        };
    }

    const {width, height} = candidateCrop,
          totalPixels     = width * height,
          tiles           = Math.max(1, Math.min(tileCols, width)),
          tileTotal       = new Array(tiles).fill(0),
          tileMismatch    = new Array(tiles).fill(0);

    let mismatchedPixels = 0,
        maxChannelDelta  = 0;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx   = (y * width + x) * 4,
                  delta = Math.max(
                      Math.abs(candidateCrop.rgba[idx] - referenceCrop.rgba[idx]),
                      Math.abs(candidateCrop.rgba[idx + 1] - referenceCrop.rgba[idx + 1]),
                      Math.abs(candidateCrop.rgba[idx + 2] - referenceCrop.rgba[idx + 2])
                  ),
                  tile  = Math.min(tiles - 1, Math.floor((x * tiles) / width));

            tileTotal[tile]++;
            if (delta > maxChannelDelta) {
                maxChannelDelta = delta;
            }
            if (delta > maxChannelTolerance) {
                mismatchedPixels++;
                tileMismatch[tile]++;
            }
        }
    }

    const mismatchRatio      = totalPixels > 0 ? round6(mismatchedPixels / totalPixels) : 1,
          tileMismatchRatios = tileTotal.map((n, i) => n > 0 ? round6(tileMismatch[i] / n) : 0);

    return {
        dimensionsMatch: true,
        totalPixels,
        mismatchedPixels,
        mismatchRatio,
        maxChannelDelta,
        exactMatch     : mismatchedPixels === 0,
        tileMismatchRatios
    };
}

/**
 * @summary Validates production build provenance for either the Neo or React Big Data arm and returns explicit rejection reasons.
 * @param {'neo'|'react'} arm
 * @param {Object} provenance
 * @returns {{valid: boolean, reasons: string[]}}
 */
export function validateProductionBuild(arm, provenance) {
    const reasons = [];
    if (!provenance || typeof provenance !== 'object') {
        return {valid: false, reasons: ['wrong-build:missing-provenance']};
    }

    if (arm === 'neo') {
        if (!String(provenance.pathname || '').includes('/dist/production/')) {
            reasons.push(`wrong-build:neo-non-production-path(${provenance.pathname ?? 'none'})`);
        }
        if (provenance.neoEnvironment !== 'dist/production') {
            reasons.push(`wrong-build:neo-environment(${provenance.neoEnvironment ?? 'none'})`);
        }
        if (!String(provenance.appWorkerUrl || '').includes('/dist/production/appworker.js')) {
            reasons.push(`wrong-build:neo-non-production-worker(${provenance.appWorkerUrl ?? 'none'})`);
        }
        if (!provenance.engineProvenance) {
            reasons.push('wrong-build:missing-engine-provenance');
        }
    } else if (arm === 'react') {
        const scripts = Array.isArray(provenance.scripts) ? provenance.scripts : [];
        const hasViteDev = scripts.some(src => src.includes('/@vite/client') || src.includes('/src/main.jsx'));
        const hasProdBundle = scripts.some(src => /\/assets\/index-[^/]+\.js/.test(src));
        if (hasViteDev) {
            reasons.push('wrong-build:react-vite-dev-server');
        }
        if (!hasProdBundle) {
            reasons.push(`wrong-build:react-missing-production-bundle(${scripts.join(',') || 'none'})`);
        }
        if (provenance.workerUrl && !/\/assets\/data\.worker-[^/]+\.js/.test(provenance.workerUrl)) {
            reasons.push(`wrong-build:react-non-production-worker(${provenance.workerUrl})`);
        }
    } else {
        reasons.push(`wrong-build:unknown-arm(${arm})`);
    }

    return {valid: reasons.length === 0, reasons};
}

/**
 * @summary Evaluates whether a candidate frame crop satisfies ALL readability gates (build, visibility, record/name match, bounds, visual ink, and exact full-cell + full-text pixel match).
 * @param {Object} input
 * @returns {Object}
 */
export function evaluateReadabilityCandidate({
    buildValid,
    buildReasons = [],
    visibilityValid,
    visibilityReasons = [],
    expectedRecord,
    domObservation,
    targetBounds,
    viewportBounds,
    candidateCellCrop,
    referenceCellCrop,
    candidateTextCrop = null,
    referenceTextCrop = null,
    minInkPixels = 16,
    maxChannelTolerance = 0
}) {
    const reasons = [];

    if (!buildValid) {
        reasons.push(...(buildReasons.length ? buildReasons : ['wrong-build']));
    }
    if (!visibilityValid) {
        reasons.push(...(visibilityReasons.length ? visibilityReasons : ['hidden-tab']));
    }

    const expectedName = typeof expectedRecord?.firstname === 'string' ? expectedRecord.firstname.trim() : '',
          expectedKey  = expectedRecord?.key !== undefined && expectedRecord?.key !== null ? String(expectedRecord.key).trim() : '',
          domText      = typeof domObservation?.text === 'string' ? domObservation.text.trim() : '';

    if (!expectedName || !expectedKey) {
        reasons.push('empty-content:missing-expected-record');
    }
    if (!domText) {
        reasons.push('empty-content:empty-dom-text');
    } else if (expectedName && domText !== expectedName) {
        reasons.push(`wrong-name:expected(${expectedName})!=observed(${domText})`);
    }

    if (!targetBounds || targetBounds.width <= 0 || targetBounds.height <= 0) {
        reasons.push('invalid-bounds:empty-target-rect');
    } else if (viewportBounds) {
        const overlap = rectOverlap(targetBounds, viewportBounds);
        if (overlap.width < targetBounds.width - 1 || overlap.height < targetBounds.height - 1) {
            reasons.push('clipped-target:outside-viewport');
        }
    }

    const referenceInk   = referenceCellCrop ? analyzeCropContrast(referenceCellCrop) : null,
          candidateInk   = candidateCellCrop ? analyzeCropContrast(candidateCellCrop) : null,
          cellComparison = compareCrops(candidateCellCrop, referenceCellCrop, {maxChannelTolerance, tileCols: 3}),
          textComparison = (candidateTextCrop && referenceTextCrop)
              ? compareCrops(candidateTextCrop, referenceTextCrop, {maxChannelTolerance, tileCols: 3})
              : null;

    if (!referenceInk || referenceInk.inkPixelCount < minInkPixels) {
        reasons.push(`empty-visual-content:reference-ink(${referenceInk?.inkPixelCount ?? 0}<${minInkPixels})`);
    }
    if (!candidateInk || candidateInk.inkPixelCount < minInkPixels) {
        reasons.push(`empty-visual-content:candidate-ink(${candidateInk?.inkPixelCount ?? 0}<${minInkPixels})`);
    }
    if (!cellComparison.dimensionsMatch) {
        reasons.push('crop-dimension-mismatch:cell');
    } else if (!cellComparison.exactMatch) {
        reasons.push(`visual-mismatch-or-occluded:cell(mismatched=${cellComparison.mismatchedPixels}/${cellComparison.totalPixels},ratio=${cellComparison.mismatchRatio})`);
    }

    if (textComparison) {
        if (!textComparison.dimensionsMatch) {
            reasons.push('crop-dimension-mismatch:text');
        } else if (!textComparison.exactMatch) {
            reasons.push(`visual-mismatch-or-occluded:text(mismatched=${textComparison.mismatchedPixels}/${textComparison.totalPixels},ratio=${textComparison.mismatchRatio})`);
        }
    }

    return {
        readable      : reasons.length === 0,
        reasons,
        cellComparison,
        textComparison,
        candidateInk,
        referenceInk
    };
}

/**
 * @summary Estimates the monotonic clock anchor between browser `performance.now()` and CDP `TimeTicks` (`monotonicTimestamp`), bounding calibration uncertainty.
 * @param {Array<{cdpBeforeMs: number, cdpAfterMs: number, pageNowMs: number, timeOriginMs?: number}>} samples
 * @returns {{clockSource: string, monotonicOriginMs: number|null, clockUncertaintyMs: number, minRttMs: number|null, driftMs: number|null, sampleCount: number}}
 */
export function calibrateMonotonicOrigin(samples) {
    const valid = (samples || []).filter(s =>
        Number.isFinite(s?.cdpBeforeMs) &&
        Number.isFinite(s?.cdpAfterMs) &&
        Number.isFinite(s?.pageNowMs) &&
        s.cdpAfterMs >= s.cdpBeforeMs
    );

    if (!valid.length) {
        return {
            clockSource       : 'cdp-epoch-fallback',
            monotonicOriginMs : null,
            clockUncertaintyMs: 1.0,
            minRttMs          : null,
            driftMs           : null,
            sampleCount       : 0
        };
    }

    const mapped = valid.map(s => {
        const rttMs    = s.cdpAfterMs - s.cdpBeforeMs,
              midCdpMs = (s.cdpBeforeMs + s.cdpAfterMs) / 2;
        return {
            rttMs,
            originMs: midCdpMs - s.pageNowMs
        };
    });

    const best = mapped.reduce((a, b) => (b.rttMs < a.rttMs ? b : a));
    const origins = mapped.map(m => m.originMs);
    const driftMs = mapped.length > 1 ? Math.max(...origins) - Math.min(...origins) : 0;
    // Include 0.1ms performance.now() coarsening + half minimum RTT + observed spread
    const clockUncertaintyMs = round3(Math.max(0.1, best.rttMs / 2) + 0.1 + driftMs / 2);

    return {
        clockSource       : 'cdp-monotonic-timeticks',
        monotonicOriginMs : round3(best.originMs),
        clockUncertaintyMs,
        minRttMs          : round3(best.rttMs),
        driftMs           : round3(driftMs),
        sampleCount       : valid.length
    };
}

/**
 * @summary Converts a screencast frame timestamp into milliseconds since page navigationStart on the common monotonic clock.
 * @param {{cdpTimestampSec?: number, monotonicTimestampSec?: number}} frame
 * @param {{timeOriginMs: number, monotonicOriginMs: number|null}} clockAnchor
 * @returns {number|null}
 */
export function resolveFrameTimeMs(frame, clockAnchor) {
    if (Number.isFinite(frame?.monotonicTimestampSec) && Number.isFinite(clockAnchor?.monotonicOriginMs)) {
        return round3(frame.monotonicTimestampSec * 1000 - clockAnchor.monotonicOriginMs);
    }
    if (Number.isFinite(frame?.cdpTimestampSec) && Number.isFinite(clockAnchor?.timeOriginMs)) {
        return round3(frame.cdpTimestampSec * 1000 - clockAnchor.timeOriginMs);
    }
    return null;
}

/**
 * @summary Scans pre-navigation screencast frames in chronological order to identify the first readable frame, preceding nonmatching frame, sampling bracket, and skipped-frame flags.
 * @param {Object} params
 * @returns {Object}
 */
export function findFirstReadableFrame({
    frames,
    settledImage,
    cellRect,
    textRect = null,
    viewportBounds,
    clockAnchor,
    clockUncertaintyMs = 0.5,
    rafIntervalMs = null,
    buildValid,
    buildReasons = [],
    visibilityValid,
    visibilityReasons = [],
    expectedRecord,
    domObservation,
    captureDroppedFrames = 0,
    minInkPixels = 16
}) {
    const cropCellRect = insetRect(cellRect, 1),
          cropTextRect = textRect ? padRect(textRect, 1, 1, viewportBounds.right, viewportBounds.bottom) : null;

    const settledScaleX     = settledImage.width / viewportBounds.width,
          settledScaleY     = settledImage.height / viewportBounds.height,
          referenceCellCrop = cropRgba(settledImage, cropCellRect, settledScaleX, settledScaleY),
          referenceTextCrop = cropTextRect ? cropRgba(settledImage, cropTextRect, settledScaleX, settledScaleY) : null;

    const settledSelfCheck = evaluateReadabilityCandidate({
        buildValid,
        buildReasons,
        visibilityValid,
        visibilityReasons,
        expectedRecord,
        domObservation,
        targetBounds     : cropTextRect || cropCellRect,
        viewportBounds,
        candidateCellCrop: referenceCellCrop,
        referenceCellCrop,
        candidateTextCrop: referenceTextCrop,
        referenceTextCrop,
        minInkPixels
    });

    const timeline = [];
    let firstMatchIndex       = -1,
        precedingNonmatchIdx  = -1,
        decodeErrors          = 0;

    for (let i = 0; i < frames.length; i++) {
        const frame = frames[i];
        const relMs = resolveFrameTimeMs(frame, clockAnchor);
        let decoded;
        try {
            decoded = frame.decoded || decodePng(frame.buffer);
        } catch {
            decodeErrors++;
            timeline.push({index: i, relMs, readable: false, decodeError: true});
            continue;
        }

        const scaleX            = decoded.width / viewportBounds.width,
              scaleY            = decoded.height / viewportBounds.height,
              candidateCellCrop = cropRgba(decoded, cropCellRect, scaleX, scaleY),
              candidateTextCrop = cropTextRect ? cropRgba(decoded, cropTextRect, scaleX, scaleY) : null;

        const evaluation = evaluateReadabilityCandidate({
            buildValid,
            buildReasons,
            visibilityValid,
            visibilityReasons,
            expectedRecord,
            domObservation,
            targetBounds     : cropTextRect || cropCellRect,
            viewportBounds,
            candidateCellCrop,
            referenceCellCrop,
            candidateTextCrop,
            referenceTextCrop,
            minInkPixels
        });

        timeline.push({
            index             : i,
            relMs,
            readable          : evaluation.readable,
            mismatchRatio     : evaluation.cellComparison.mismatchRatio,
            mismatchedPixels  : evaluation.cellComparison.mismatchedPixels,
            textMismatchRatio : evaluation.textComparison?.mismatchRatio ?? null,
            candidateInkPixels: evaluation.candidateInk?.inkPixelCount ?? 0,
            reasons           : evaluation.reasons
        });

        if (firstMatchIndex === -1) {
            if (evaluation.readable) {
                firstMatchIndex = i;
            } else {
                precedingNonmatchIdx = i;
            }
        }
    }

    const validRelTimes = timeline.map(t => t.relMs).filter(Number.isFinite);
    const intervals     = [];
    for (let i = 1; i < validRelTimes.length; i++) {
        const dt = round3(validRelTimes[i] - validRelTimes[i - 1]);
        if (dt >= 0) intervals.push(dt);
    }

    const firstMatchEntry = firstMatchIndex >= 0 ? timeline[firstMatchIndex] : null,
          prevEntry       = precedingNonmatchIdx >= 0 ? timeline[precedingNonmatchIdx] : null,
          firstMatchMs    = firstMatchEntry?.relMs ?? null,
          prevMs          = prevEntry?.relMs ?? null,
          matchBracketMs  = (Number.isFinite(firstMatchMs) && Number.isFinite(prevMs))
              ? round3(firstMatchMs - prevMs)
              : null;

    const skippedReasons = [];
    if (frames.length === 0) {
        skippedReasons.push('no-frames-captured');
    }
    if (captureDroppedFrames > 0) {
        skippedReasons.push(`capture-dropped-frames(${captureDroppedFrames})`);
    }
    if (decodeErrors > 0) {
        skippedReasons.push(`frame-decode-errors(${decodeErrors})`);
    }
    if (firstMatchIndex === 0) {
        skippedReasons.push('missing-preceding-nonmatching-frame');
    }
    if (firstMatchIndex === -1) {
        skippedReasons.push('no-matching-frame-observed');
    }

    const skippedFrame = skippedReasons.length > 0;

    // Conservative uncertainty interval: [precedingNonmatching - clockUncertainty, firstMatching + clockUncertainty]
    const uncertaintyIntervalMs = (!skippedFrame && Number.isFinite(prevMs) && Number.isFinite(firstMatchMs))
        ? {
            lowerMs: round3(Math.max(0, prevMs - clockUncertaintyMs)),
            upperMs: round3(firstMatchMs + clockUncertaintyMs),
            widthMs: round3((firstMatchMs + clockUncertaintyMs) - Math.max(0, prevMs - clockUncertaintyMs))
        }
        : null;

    return {
        supported               : frames.length > 0,
        readable                : settledSelfCheck.readable && firstMatchIndex >= 0 && !skippedFrame,
        settledSelfCheck,
        frameCount              : frames.length,
        firstMatchIndex,
        precedingNonmatchIndex  : precedingNonmatchIdx,
        firstReadableFrameMs    : firstMatchMs,
        precedingNonmatchingMs  : prevMs,
        matchBracketMs,
        uncertaintyIntervalMs,
        skippedFrame,
        skippedReasons,
        observedFrameIntervalsMs: summarizeNumbers(intervals),
        rafIntervalMs           : Number.isFinite(rafIntervalMs) ? round3(rafIntervalMs) : null,
        cropCellRect,
        cropTextRect,
        timeline
    };
}

/**
 * @summary Compares two arms (`neo` vs `react`) at a viewport width with strict non-overlap, no-skip, complete-set, and metric-support winner discipline.
 * @param {Object[]} armAAttempts
 * @param {Object[]} armBAttempts
 * @param {string} [armAName='neo']
 * @param {string} [armBName='react']
 * @param {Object} [options]
 * @param {number|null} [options.plannedAttemptsPerArm=null]
 * @returns {Object}
 */
export function evaluateArmComparisonVerdict(armAAttempts, armBAttempts, armAName = 'neo', armBName = 'react', options = {}) {
    const rawPlanned = options?.plannedAttemptsPerArm;
    if (rawPlanned !== undefined && rawPlanned !== null && (!Number.isSafeInteger(rawPlanned) || rawPlanned < 1)) {
        throw new Error(`plannedAttemptsPerArm must be a positive integer, got ${rawPlanned}`);
    }

    const listA           = Array.isArray(armAAttempts) ? armAAttempts : [],
          listB           = Array.isArray(armBAttempts) ? armBAttempts : [],
          plannedAttempts = rawPlanned ?? Math.max(listA.length, listB.length, 1),
          reasons         = [];

    const summarizeArm = (list, name) => {
        if (list.length < plannedAttempts) {
            reasons.push(`missing-attempts:${name}`);
        }
        if (list.length === 0) {
            return {
                name,
                plannedCount          : plannedAttempts,
                count                 : 0,
                validCount            : 0,
                medianFirstReadableMs : null,
                conservativeIntervalMs: null,
                fcpMedianMs           : null,
                domRowMedianMs        : null
            };
        }

        const invalid = list.filter(a =>
            !a?.supported ||
            !a?.readable ||
            a?.skippedFrame ||
            !a?.uncertaintyIntervalMs ||
            !Number.isFinite(a.uncertaintyIntervalMs.lowerMs) ||
            !Number.isFinite(a.uncertaintyIntervalMs.upperMs)
        );

        for (const bad of invalid) {
            if (!bad?.supported) reasons.push(`unsupported-metric:${name}`);
            if (bad?.skippedFrame) reasons.push(`skipped-frame:${name}`);
            if (!bad?.readable) reasons.push(`unreadable-attempt:${name}`);
            if (!bad?.uncertaintyIntervalMs) reasons.push(`missing-uncertainty-interval:${name}`);
        }

        const firstReadableValues = list.map(a => a?.firstReadableFrameMs).filter(Number.isFinite),
              fcpValues           = list.map(a => a?.fcpMs).filter(Number.isFinite),
              domValues           = list.map(a => a?.firstDomRowMs).filter(Number.isFinite),
              lowers              = list.map(a => a?.uncertaintyIntervalMs?.lowerMs).filter(Number.isFinite),
              uppers              = list.map(a => a?.uncertaintyIntervalMs?.upperMs).filter(Number.isFinite);

        return {
            name,
            plannedCount          : plannedAttempts,
            count                 : list.length,
            validCount            : list.length - invalid.length,
            medianFirstReadableMs : median(firstReadableValues),
            fcpMedianMs           : median(fcpValues),
            domRowMedianMs        : median(domValues),
            conservativeIntervalMs: (lowers.length === list.length && uppers.length === list.length)
                ? {lowerMs: round3(Math.min(...lowers)), upperMs: round3(Math.max(...uppers))}
                : null
        };
    };

    const summaryA = summarizeArm(listA, armAName),
          summaryB = summarizeArm(listB, armBName),
          uniqueReasons = [...new Set(reasons)];

    if (uniqueReasons.length > 0 || !summaryA.conservativeIntervalMs || !summaryB.conservativeIntervalMs) {
        return {
            verdict    : 'inconclusive',
            winner     : null,
            reasons    : uniqueReasons.length ? uniqueReasons : ['incomplete-uncertainty-bounds'],
            arms       : {[armAName]: summaryA, [armBName]: summaryB},
            caveats    : METHODOLOGY_CAVEATS
        };
    }

    const a = summaryA.conservativeIntervalMs,
          b = summaryB.conservativeIntervalMs;

    // Overlap check: any shared point between conservative uncertainty intervals forbids awarding a winner
    const overlaps = a.lowerMs <= b.upperMs && b.lowerMs <= a.upperMs;
    if (overlaps) {
        return {
            verdict    : 'inconclusive',
            winner     : null,
            reasons    : [`overlapping-uncertainty-intervals:${armAName}[${a.lowerMs},${a.upperMs}]~${armBName}[${b.lowerMs},${b.upperMs}]`],
            arms       : {[armAName]: summaryA, [armBName]: summaryB},
            caveats    : METHODOLOGY_CAVEATS
        };
    }

    const winner      = a.upperMs < b.lowerMs ? armAName : armBName,
          loser       = winner === armAName ? armBName : armAName,
          gapLowerMs  = winner === armAName ? round3(b.lowerMs - a.upperMs) : round3(a.lowerMs - b.upperMs);

    return {
        verdict   : 'separated',
        winner,
        loser,
        minGapMs  : gapLowerMs,
        reasons   : ['disjoint-conservative-uncertainty-intervals-on-emulated-sampled-frames'],
        arms      : {[armAName]: summaryA, [armBName]: summaryB},
        caveats   : METHODOLOGY_CAVEATS
    };
}

/**
 * @summary Builds a structured failed attempt record when a cold-navigation attempt throws before completing so no attempt is silently dropped from the arm report.
 * @param {Object} params
 * @returns {Object}
 */
export function buildFailedAttemptRecord({
    attemptTag,
    arm,
    pair,
    armOrder,
    widthOrderIndex,
    captureMode,
    viewport,
    deviceScaleFactor,
    error,
    startedAt = new Date().toISOString()
}) {
    const message = error instanceof Error ? error.message : String(error ?? 'unknown-attempt-error');
    return {
        attemptTag,
        arm,
        pair,
        armOrder,
        widthOrderIndex,
        startedAt,
        finishedAt   : new Date().toISOString(),
        captureMode,
        viewport,
        deviceScaleFactor,
        error        : message,
        provenance   : {buildValid: false, buildReasons: [`attempt-error:${message}`]},
        visibility   : {valid: false, reasons: [`attempt-error:${message}`]},
        sourceRecord : {found: false, key: null, firstname: null},
        domObservation: {text: ''},
        observations : {
            fcpMs                      : null,
            fpMs                       : null,
            firstDomRowMs              : null,
            firstDomRowText            : null,
            firstDomRowSourceKey       : null,
            precedingNonmatchingFrameMs: null,
            firstReadableFrameMs       : null,
            matchBracketMs             : null,
            uncertaintyIntervalMs      : null,
            settledConfirmationMs      : null,
            fcpToFirstReadableMs       : null,
            domToFirstReadableMs       : null
        },
        readability  : captureMode === 'screencast-png' ? {
            supported     : false,
            readable      : false,
            skippedFrame  : true,
            skippedReasons: [`attempt-error:${message}`],
            frameCount    : 0,
            firstMatchIndex       : -1,
            precedingNonmatchIndex: -1
        } : {
            supported: false,
            readable : null,
            note     : `Capture-disabled control failed: ${message}`
        },
        evidencePaths: null,
        pageErrors   : [message.slice(0, 300)]
    };
}

/**
 * @summary Computes summary statistics (`count`, `minMs`, `medianMs`, `maxMs`) for a numeric array.
 * @param {number[]} values
 * @returns {{count: number, minMs: number|null, medianMs: number|null, maxMs: number|null}}
 */
export function summarizeNumbers(values) {
    const nums = (values || []).filter(Number.isFinite).sort((a, b) => a - b);
    if (!nums.length) {
        return {count: 0, minMs: null, medianMs: null, maxMs: null};
    }
    return {
        count   : nums.length,
        minMs   : round3(nums[0]),
        medianMs: median(nums),
        maxMs   : round3(nums[nums.length - 1])
    };
}

/**
 * @summary Computes the median of a finite numeric array, rounded to 3 decimal places.
 * @param {number[]} values
 * @returns {number|null}
 */
export function median(values) {
    const nums = (values || []).filter(Number.isFinite).sort((a, b) => a - b);
    if (!nums.length) return null;
    const mid = Math.floor(nums.length / 2);
    return round3(nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
}

/**
 * @summary Parses a `WxH` viewport specification string into `{label, width, height}`.
 * @param {string} spec
 * @returns {{label: string, width: number, height: number}}
 */
export function parseViewportSpec(spec) {
    const match = /^(\d+)x(\d+)$/i.exec(String(spec || '').trim());
    if (!match) {
        throw new Error(`Invalid viewport spec "${spec}". Expected "<width>x<height>" (e.g. "360x800").`);
    }
    const width  = Number(match[1]),
          height = Number(match[2]);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 100 || height < 100) {
        throw new Error(`Viewport dimensions out of range in "${spec}".`);
    }
    return {label: `${width}x${height}`, width, height};
}

function round3(n) {
    return Math.round(n * 1000) / 1000;
}

function round4(n) {
    return Math.round(n * 10000) / 10000;
}

function round6(n) {
    return Math.round(n * 1000000) / 1000000;
}

/* ------------------------------------------------------------ browser-side serializable probes ------------------------------------------------------------ */

/**
 * @summary Init script installed BEFORE navigation: records visibility transitions, browser FCP, first observed DOM row 0 firstname, and (for React) passive data.worker first record without modifying app behavior or sending messages.
 * @param {'neo'|'react'} arm
 */
export const installFirstReadableProbesInBrowser = (arm) => {
    if (window.top !== window) return;

    const state = window.__firstReadableProbe = {
        arm,
        timeOrigin            : performance.timeOrigin,
        initialVisibilityState: document.visibilityState,
        visibilityChanges     : [],
        fcpMs                 : null,
        fpMs                  : null,
        firstDomRowMs         : null,
        firstDomRowText       : null,
        firstDomRowSourceKey  : null,
        workerRecord0         : null,
        workerUrl             : null,
        _cleanups             : []
    };

    const onVisibilityChange = () => {
        state.visibilityChanges.push({
            state : document.visibilityState,
            hidden: document.hidden,
            tMs   : Math.round(performance.now() * 1000) / 1000
        });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    state._cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));

    // 1. Browser paint observer (FCP + FP)
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('paint')) {
        try {
            const paintObserver = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    if (entry.name === 'first-paint' && state.fpMs === null) {
                        state.fpMs = Math.round(entry.startTime * 1000) / 1000;
                    }
                    if (entry.name === 'first-contentful-paint' && state.fcpMs === null) {
                        state.fcpMs = Math.round(entry.startTime * 1000) / 1000;
                    }
                }
            });
            paintObserver.observe({type: 'paint', buffered: true});
            state._cleanups.push(() => paintObserver.disconnect());
        } catch {
            // Paint observer unsupported
        }
    }

    // 2. Passive React data.worker observation (zero extra messages, zero render blocking)
    if (arm === 'react' && typeof window.Worker === 'function') {
        const OrigWorker = window.Worker;
        window.Worker = class ObservedWorker extends OrigWorker {
            constructor(url, options) {
                super(url, options);
                const urlStr = String(url);
                if (!state.workerUrl && /data\.worker/.test(urlStr)) {
                    state.workerUrl = urlStr;
                }
                const onWorkerMsg = (event) => {
                    if (!state.workerRecord0 && Array.isArray(event.data) && event.data.length > 0 && event.data[0]?.firstname) {
                        const r = event.data[0];
                        state.workerRecord0 = {
                            key      : String(r.id),
                            id       : r.id,
                            firstname: String(r.firstname),
                            lastname : String(r.lastname ?? ''),
                            counter  : r.counter ?? null,
                            count    : event.data.length
                        };
                        this.removeEventListener('message', onWorkerMsg);
                    }
                };
                this.addEventListener('message', onWorkerMsg);
                state._cleanups.push(() => this.removeEventListener('message', onWorkerMsg));
            }
        };
    }

    // 3. First observed DOM row 0 firstname cell observer
    const checkDomRow = () => {
        if (state.firstDomRowMs !== null) return true;
        const rowSelector  = arm === 'neo' ? '.neo-grid-row[data-row-id="0"]' : '.ag-row[row-index="0"]',
              cellSelector = arm === 'neo' ? '.neo-grid-cell[data-field="firstname"]' : '.ag-cell[col-id="firstname"]',
              row          = document.querySelector(rowSelector),
              cell         = row?.querySelector(cellSelector),
              text         = cell?.textContent?.trim() || '';

        if (!text) return false;

        let key = null;
        if (arm === 'neo') {
            const idCell = row.querySelector('.neo-grid-cell[data-field="id"]');
            key = idCell?.textContent?.trim() || row.getAttribute('data-record-id') || null;
        } else {
            const idCell = row.querySelector('.ag-cell[col-id="id"]');
            key = idCell?.textContent?.trim() || row.getAttribute('row-id') || null;
        }

        state.firstDomRowMs        = Math.round(performance.now() * 1000) / 1000;
        state.firstDomRowText      = text;
        state.firstDomRowSourceKey = key;
        return true;
    };

    const startDomWatch = () => {
        if (checkDomRow()) return;
        const root = document.documentElement || document.body;
        if (!root) return;
        const observer = new MutationObserver(() => {
            if (checkDomRow()) {
                observer.disconnect();
            }
        });
        observer.observe(root, {childList: true, subtree: true, characterData: true, attributes: true});
        state._cleanups.push(() => observer.disconnect());
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startDomWatch, {once: true});
    } else {
        startDomWatch();
    }

    state.cleanup = () => {
        while (state._cleanups.length) {
            const fn = state._cleanups.pop();
            try { fn(); } catch {}
        }
    };
};

/**
 * @summary Reads settled row 0 DOM content, bounding rects, existing DOM-check status, paint timings, visibility, and browser-side build metadata.
 * @param {'neo'|'react'} arm
 * @returns {Object}
 */
export const collectSettledDomObservationInBrowser = (arm) => {
    const probe        = window.__firstReadableProbe || null,
          rowSelector  = arm === 'neo' ? '.neo-grid-row[data-row-id="0"]' : '.ag-row[row-index="0"]',
          cellSelector = arm === 'neo' ? '.neo-grid-cell[data-field="firstname"]' : '.ag-cell[col-id="firstname"]',
          idSelector   = arm === 'neo' ? '.neo-grid-cell[data-field="id"]' : '.ag-cell[col-id="id"]',
          grid         = document.querySelector('[role="grid"]'),
          row          = document.querySelector(rowSelector),
          cell         = row?.querySelector(cellSelector) ?? null,
          idCell       = row?.querySelector(idSelector) ?? null;

    const toRectObj = (r) => r ? {
        left  : r.left,
        top   : r.top,
        right : r.right,
        bottom: r.bottom,
        width : r.width,
        height: r.height
    } : null;

    let textRect = null;
    if (cell) {
        const range = document.createRange();
        if (cell.firstChild) {
            range.selectNodeContents(cell);
            const r = range.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
                textRect = toRectObj(r);
            }
        }
    }

    const cellRect     = toRectObj(cell?.getBoundingClientRect()),
          gridViewEl   = arm === 'neo'
              ? document.querySelector('.neo-grid-view')
              : (document.querySelector('.ag-body-viewport') || grid),
          gridViewRect = toRectObj(gridViewEl?.getBoundingClientRect()),
          viewportRect = {left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight};

    // Existing DOM check mirroring the existing scroll/big-data specs (text + computed visibility + viewport overlap)
    const computedStyle     = cell ? getComputedStyle(cell) : null,
          domText           = cell?.textContent?.trim() || '',
          domSourceKey      = idCell?.textContent?.trim() || null,
          domRecordId       = row?.getAttribute('data-record-id') || row?.getAttribute('row-id') || null;

    let existingDomCheckPassed = false;
    if (cell && domText.length > 0 && computedStyle && computedStyle.visibility === 'visible' && computedStyle.display !== 'none' && parseFloat(computedStyle.opacity) > 0 && cellRect && gridViewRect) {
        const visW = Math.min(cellRect.right, gridViewRect.right, viewportRect.right) - Math.max(cellRect.left, gridViewRect.left, viewportRect.left),
              visH = Math.min(cellRect.bottom, gridViewRect.bottom, viewportRect.bottom) - Math.max(cellRect.top, gridViewRect.top, viewportRect.top);
        existingDomCheckPassed = visW >= Math.min(8, cellRect.width * 0.25) && visH >= Math.min(8, cellRect.height * 0.25);
    }

    // Fallback read of FCP/FP from performance timeline if PaintObserver missed early entry
    const paintEntries = performance.getEntriesByType('paint'),
          fcpEntry     = paintEntries.find(e => e.name === 'first-contentful-paint'),
          fpEntry      = paintEntries.find(e => e.name === 'first-paint'),
          scripts      = Array.from(document.querySelectorAll('script[src]')).map(s => s.getAttribute('src'));

    return {
        timeOrigin            : performance.timeOrigin,
        viewport              : viewportRect,
        ariaRowCount          : grid?.getAttribute('aria-rowcount') ?? null,
        ariaColCount          : grid?.getAttribute('aria-colcount') ?? null,
        fcpMs                 : probe?.fcpMs ?? (fcpEntry ? Math.round(fcpEntry.startTime * 1000) / 1000 : null),
        fpMs                  : probe?.fpMs ?? (fpEntry ? Math.round(fpEntry.startTime * 1000) / 1000 : null),
        firstDomRowMs         : probe?.firstDomRowMs ?? null,
        firstDomRowText       : probe?.firstDomRowText ?? null,
        firstDomRowSourceKey  : probe?.firstDomRowSourceKey ?? null,
        visibility            : {
            initialState: probe?.initialVisibilityState ?? document.visibilityState,
            currentState: document.visibilityState,
            hidden      : document.hidden,
            changes     : probe?.visibilityChanges ?? []
        },
        domObservation        : {
            text                  : domText,
            sourceKey             : domSourceKey,
            recordId              : domRecordId,
            ariaSelected          : row?.getAttribute('aria-selected') ?? null,
            rowClassName          : row?.className ?? null,
            computedVisibility    : computedStyle?.visibility ?? null,
            computedOpacity       : computedStyle?.opacity ?? null,
            existingDomCheckPassed
        },
        bounds                : {
            cellRect,
            textRect
        },
        provenance            : arm === 'neo' ? {
            pathname      : location.pathname,
            neoEnvironment: window.Neo?.config?.environment ?? null,
            buildId       : window.Neo?.config?.buildId ?? null,
            mainPath      : window.Neo?.config?.mainPath ?? null,
            workerBasePath: window.Neo?.config?.workerBasePath ?? null,
            scripts
        } : {
            pathname : location.pathname,
            origin   : location.origin,
            scripts,
            workerUrl: probe?.workerUrl ?? null
        },
        workerRecord0         : probe?.workerRecord0 ?? null
    };
};

/**
 * @summary Measures median post-settle `requestAnimationFrame` interval in the browser.
 * @param {number} [sampleFrames=10]
 * @returns {Promise<{medianMs: number|null, deltasMs: number[]}>}
 */
export const measureRafIntervalInBrowser = (sampleFrames = 10) => new Promise(resolve => {
    const stamps = [];
    const step   = (ts) => {
        stamps.push(ts);
        if (stamps.length >= sampleFrames + 1) {
            const deltas = [];
            for (let i = 1; i < stamps.length; i++) {
                deltas.push(Math.round((stamps[i] - stamps[i - 1]) * 1000) / 1000);
            }
            const sorted = [...deltas].sort((a, b) => a - b),
                  mid    = Math.floor(sorted.length / 2),
                  med    = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
            resolve({medianMs: Math.round(med * 1000) / 1000, deltasMs: deltas});
            return;
        }
        requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
});

/**
 * @summary Cleans up all test-harness observers and listeners installed by `installFirstReadableProbesInBrowser`.
 */
export const cleanupFirstReadableProbesInBrowser = () => {
    window.__firstReadableProbe?.cleanup?.();
};
