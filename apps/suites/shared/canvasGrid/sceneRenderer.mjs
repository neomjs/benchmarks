/**
 * @summary Shared deterministic Canvas2D animated scene renderer executed identically by Neo.mjs (Canvas Worker OffscreenCanvas) and React (Main Thread Canvas).
 */

const TAU = Math.PI * 2;

export const SCENE_CONTRACT = Object.freeze({
    version      : '1.0.0',
    width        : 560,
    height       : 560,
    particleCount: 16000,
    waveSeries   : 6,
    waveSamples  : 360,
    phaseStep    : 0.045,
    background   : '#0b1020',
    gridColor    : '#182442',
    palette      : Object.freeze(['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#60a5fa']),
    sweepColor   : '#f43f5e',
    hudPlate     : 'rgba(11, 16, 32, 0.86)',
    hudBorder    : '#334155',
    hudText      : '#f8fafc'
});

/**
 * @summary Deterministic integer mixer for particle initial orbits.
 * @param {Number} idx
 * @returns {Number} Float in `[0, 1)`
 */
function deterministicUnit(idx) {
    let h = (idx ^ 0x9e3779b9) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * @summary Allocates reusable typed-array particle buffers and initial deterministic phase state.
 * @returns {Object}
 */
export function createSceneState() {
    const count   = SCENE_CONTRACT.particleCount;
    const angles  = new Float32Array(count);
    const radii   = new Float32Array(count);
    const speeds  = new Float32Array(count);
    const phases  = new Float32Array(count);
    const buckets = new Uint8Array(count);

    for (let i = 0; i < count; i++) {
        angles[i]  = deterministicUnit(i * 4 + 1) * TAU;
        radii[i]   = 0.12 + 0.84 * Math.sqrt(deterministicUnit(i * 4 + 2));
        speeds[i]  = 0.35 + 1.45 * deterministicUnit(i * 4 + 3);
        phases[i]  = deterministicUnit(i * 4 + 4) * TAU;
        buckets[i] = i & 3;
    }

    return {
        angles,
        radii,
        speeds,
        phases,
        buckets,
        phase     : 0,
        frameIndex: 0
    };
}

/**
 * @summary Renders one deterministic frame of particles, multi-series waveforms, and high-contrast phase sweep markers onto any 2D context (`OffscreenCanvasRenderingContext2D` or `CanvasRenderingContext2D`).
 * @param {CanvasRenderingContext2D|OffscreenCanvasRenderingContext2D} ctx
 * @param {Object} state State created by {@link createSceneState}
 * @param {Object} [options]
 * @param {Number} [options.width=SCENE_CONTRACT.width]
 * @param {Number} [options.height=SCENE_CONTRACT.height]
 * @param {Boolean} [options.advancePhase=true]
 * @param {String} [options.label='']
 * @returns {{frameIndex: Number, phase: Number, phaseAdvanced: Boolean, drawOps: Number}}
 */
export function drawDeterministicScene(ctx, state, {
    width        = SCENE_CONTRACT.width,
    height       = SCENE_CONTRACT.height,
    advancePhase = true,
    label        = ''
} = {}) {
    if (advancePhase) {
        state.phase      = Number((state.phase + SCENE_CONTRACT.phaseStep).toFixed(6));
        state.frameIndex += 1;
    }

    const {phase, frameIndex, angles, radii, speeds, phases} = state;
    const {palette, particleCount, waveSeries, waveSamples}  = SCENE_CONTRACT;

    // 1. Clear background
    ctx.fillStyle = SCENE_CONTRACT.background;
    ctx.fillRect(0, 0, width, height);

    // 2. Deterministic telemetry coordinate grid (12 x 12)
    ctx.strokeStyle = SCENE_CONTRACT.gridColor;
    ctx.lineWidth   = 1;
    ctx.beginPath();
    const gridSteps = 12;
    for (let g = 1; g < gridSteps; g++) {
        const gx = (width / gridSteps) * g;
        const gy = (height / gridSteps) * g;
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, height);
        ctx.moveTo(0, gy);
        ctx.lineTo(width, gy);
    }
    ctx.stroke();

    // 3. Deterministic orbital flow-field particles across 6 palette buckets
    const cx          = width * 0.5;
    const cy          = height * 0.52;
    const maxR        = Math.min(width, height) * 0.42;
    const bucketCount = palette.length;

    for (let bucket = 0; bucket < bucketCount; bucket++) {
        ctx.fillStyle = palette[bucket];
        for (let i = bucket; i < particleCount; i += bucketCount) {
            const theta  = angles[i] + phase * speeds[i];
            const wobble = 1 + 0.14 * Math.sin(phase * 1.7 + phases[i]);
            const r      = radii[i] * maxR * wobble;
            const px     = cx + Math.cos(theta) * r;
            const py     = cy + Math.sin(theta * 1.05 + phases[i] * 0.15) * r;
            ctx.fillRect(px, py, 2, 2);
        }
    }

    // 4. Deterministic 6-channel telemetry waveforms (6 x 360 segments)
    ctx.lineWidth = 1.75;
    for (let s = 0; s < waveSeries; s++) {
        const bandY    = 88 + s * 78;
        const amp      = 22 + (s & 3) * 4;
        const freq     = 2.2 + s * 0.65;
        const phaseOff = s * 1.15;

        ctx.strokeStyle = palette[s];
        ctx.beginPath();
        for (let i = 0; i < waveSamples; i++) {
            const u = i / (waveSamples - 1);
            const x = 16 + u * (width - 32);
            const y = bandY
                + Math.sin(u * TAU * freq + phase * (1.2 + s * 0.25) + phaseOff) * amp
                + Math.cos(u * TAU * (freq * 0.5) - phase * 0.9 + s) * (amp * 0.35);
            if (i === 0) {
                ctx.moveTo(x, y);
            } else {
                ctx.lineTo(x, y);
            }
        }
        ctx.stroke();
    }

    // 5. High-contrast deterministic sweeping phase bar & rotating dial (visible presentation anchor)
    const sweepRatio = (phase % TAU) / TAU;
    const sweepX     = 24 + sweepRatio * (width - 48);

    ctx.fillStyle = SCENE_CONTRACT.sweepColor;
    ctx.fillRect(sweepX - 2, 56, 4, height - 76);

    const dialX = cx + Math.cos(phase * 1.5) * 90;
    const dialY = cy + Math.sin(phase * 1.5) * 90;
    ctx.strokeStyle = SCENE_CONTRACT.sweepColor;
    ctx.lineWidth   = 2.5;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(dialX, dialY);
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(dialX, dialY, 6, 0, TAU);
    ctx.fill();

    // 6. Top deterministic progress bar + HUD plate
    ctx.fillStyle = SCENE_CONTRACT.hudPlate;
    ctx.fillRect(12, 12, width - 24, 34);
    ctx.strokeStyle = SCENE_CONTRACT.hudBorder;
    ctx.lineWidth   = 1;
    ctx.strokeRect(12, 12, width - 24, 34);

    ctx.fillStyle = palette[frameIndex & 3];
    ctx.fillRect(14, 42, Math.max(4, (width - 28) * sweepRatio), 4);

    ctx.fillStyle    = SCENE_CONTRACT.hudText;
    ctx.font         = '600 12px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign    = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
        `${label ? label + ' | ' : ''}frame=${String(frameIndex).padStart(5, '0')} phase=${phase.toFixed(3)} pts=${particleCount}`,
        22,
        28
    );

    return {
        frameIndex,
        phase,
        phaseAdvanced: Boolean(advancePhase),
        drawOps      : particleCount + waveSeries * waveSamples
    };
}
