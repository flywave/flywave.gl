// @ts-nocheck
/* Copyright (C) 2025 flywave.gl contributors */

/**
 * TSR ClearPrevTextures / DilateVelocity / DecimateHistory — UE 5.8.4 port.
 *
 *   - `TSRClearPrevTextures.usf`  (ClearPrevTexturesCS)
 *   - `TSRDilateVelocity.usf`     (DilateVelocityCS)
 *   - `TSRDepthVelocityAnalysis.ush` (FindClosestDepthOffset /
 *     ComputeReprojectionJacobian / FetchAndComputeScreenVelocity /
 *     ComputeReprojectionEdge)
 *   - `TSRClosestOccluder.ush`    (ScatterClosestOccluder /
 *     ProcessPrevAtomicTexturesSamples)
 *   - `TSRDecimateHistory.usf`    (DecimateHistoryCS)
 *
 * Platform mapping (see `tsr.ts` for the whole-port notes):
 *   - one thread per pixel (WebGPU workgroup limit 256; no fp16 VALU);
 *     the butterfly-kernel permutation collapses to UE's
 *     `CONFIG_BUTTERFLY_KERNEL=0` path;
 *   - no orthographic branch (the engine's VRM camera is perspective);
 *   - the closest-occluder scatter targets a u32 storage buffer instead of an
 *     R32_UINT texture array, keeping UE's
 *     `(f16(deviceZ) << 18) | encodedHoleFillingVelocity` pack;
 *   - this engine's velocity MRT stores the NDC delta (x, y, deviceZ) in half
 *     floats already, so `DecodeVelocityFromTexture` is the identity and
 *     "pixel has drawing velocity" is `deviceZ > 0` (a real surface, as
 *     opposed to the sky far plane where the static path applies).
 */

import {
    abs,
    and,
    atomicAnd,
    atomicLoad,
    atomicMax,
    bitcast,
    cos,
    float,
    floor,
    Fn,
    fract,
    If,
    ivec2,
    localId,
    max,
    min,
    mix,
    or,
    packHalf2x16,
    select,
    sin,
    sqrt,
    texture,
    textureStore,
    uint,
    unpackHalf2x16,
    vec2,
    vec3,
    vec4,
    workgroupId
} from "three/tsl";

import { encodeBytes, loadTex,
    CATMULL_ROM_SAMPLES,
    catmullRomSamples,
    computePixelDeviceZError,
    computeReprojectionEdgeFromVelocity,
    computeStaticVelocity,
    convertFromDeviceZ,
    decodeDeviceZError,
    decodeHoleFillingVelocity,
    encodeDeviceZError,
    HOLE_FILLING_ANGLE_BITS,
    encodeHoleFillingVelocity,
    encodeReprojectionBoundary,
    encodeReprojectionJacobian,
    encodeReprojectionVector,
    maxEncodableHoleFillingLength,
    preExposureCorrectGCS3,
    quantizeForUNorm,
    rand16ToFloat,
    rand3DPCG16,
    rand3DPCG16X,
    safeRcp
} from "./common";
import type { TSRCtx } from "./types";

// ---------------------------------------------------------------------------
// Local node helpers
// ---------------------------------------------------------------------------

const n2 = (v: any): any => sqrt(v.x.mul(v.x).add(v.y.mul(v.y)));
const n3 = (v: any): any => sqrt(v.x.mul(v.x).add(v.y.mul(v.y)).add(v.z.mul(v.z)));
const d2 = (a: any, b: any): any => a.x.mul(b.x).add(a.y.mul(b.y));
const sgn = (x: any): any =>
    select(x.greaterThan(0), float(1), select(x.lessThan(0), float(-1), float(0)));
const rnd = (x: any): any => floor(x.add(0.5));

/** `f32tof16` — packHalf2x16 keeps the half in the low 16 bits. */
const f16bits = (v: any): any => packHalf2x16(vec2(v, float(0))).bitAnd(0xffff);

/** `f16tof32` of a 16-bit half stored in the low bits. */
const f16tof32 = (bits: any): any => unpackHalf2x16(bits).x;

/** `PackDepthAndOffset` (TSRDepthVelocityAnalysis.ush:264-267). */
const packDepthAndOffset = (ox: number, oy: number, deviceZ: any): any =>
    // Bitwise constants must be typed with uint(): a negative JS number such
    // as ~0xf is emitted as a float constant and its u32() conversion is
    // implementation-defined — on Metal it produced 0, so the mask erased the
    // whole depth and ClosestDeviceZ was always 0.
    bitcast(deviceZ, "uint")
        .shiftLeft(2)
        .bitAnd(uint(0xfffffff0))
        .bitOr(uint(ox + 1).bitOr(uint(oy + 1).shiftLeft(2)));

/** Depth sample at an integer texel (nearest depth texture). */
const loadDeviceZ = (ctx: TSRCtx, depthNode: any, x: any, y: any): any =>
    depthNode
        .sample(
            vec2(x, y)
                .add(0.5)
                .mul(ctx.u.uInputInvExtent)
        )
        .r;

/** Velocity sample at an integer texel (half-float MRT: NDC delta xyz). */
const loadVelocity = (velocityNode: any, x: any, y: any): any =>
    velocityNode.load(ivec2(x, y));

/** kOffsets3x3 (TSRKernels.ush:29-40). */
const OFFSETS_3X3 = [
    [-1, -1],
    [0, -1],
    [1, -1],
    [-1, 0],
    [0, 0],
    [1, 0],
    [-1, 1],
    [0, 1],
    [1, 1]
];

const OFF_INDEX = (dx: number, dy: number): number =>
    OFFSETS_3X3.findIndex(o => o[0] === dx && o[1] === dy);

// ---------------------------------------------------------------------------
// ClearPrevTexturesCS (TSRClearPrevTextures.usf:23-45)
// ---------------------------------------------------------------------------

export function buildClearPrevTextures(ctx: TSRCtx, atomicBuffer: any): any {
    // TSREclearPrevTextures.usf: TILE_SIZE 8, TILE_ROWS 2 — a group of 8x8
    // threads clears a 16x16 pixel block, so every thread writes four pixels
    // (the (x,y) sub-tile loop).  UE writes the UAV with a plain store, not an
    // interlocked op; the buffer is bound non-atomically here for the same
    // reason (atomically clearing 3.7M u32 was measured at ~2.9 ms).
    const TILE = 8;
    const ROWS = 2;
    return Fn(() => {
        const originX = workgroupId.x.mul(TILE * ROWS).add(localId.x).toVar();
        const originY = workgroupId.y.mul(TILE * ROWS).add(localId.y).toVar();
        for (let y = 0; y < ROWS; y++) {
            for (let x = 0; x < ROWS; x++) {
                const gx = originX.add(x * TILE);
                const gy = originY.add(y * TILE);
                If(
                    and(gx.lessThan(ctx.u.uInputSize.x), gy.lessThan(ctx.u.uInputSize.y)),
                    () => {
                        atomicBuffer.element(
                            gy.toUint().mul(ctx.u.uInputSize.x.toUint()).add(gx.toUint())
                        ).assign(uint(0));
                    }
                );
            }
        }
    })().computeKernel([8, 8, 1]);
}

/**
 * Zeroes temporal textures whose contents are sampled before they are written
 * on the first frame (and for ring slices that have not been written yet).
 *
 * UE gets defined history buffer contents from freshly allocated render
 * targets.  WebGPU storage textures start with undefined memory, and the
 * undefined half floats decode as NaN: the moire accumulators read
 * `PrevMoireHistory` before any pass has written it and NaN propagates through
 * `GCSToSMCS`/`SMCSToGCS` forever.  Clearing the temporal set whenever the
 * history is invalidated restores the UE invariant.
 *
 * The extent of every target comes from a uniform: a texture may not be
 * sampled (`textureSize`) in the same pass that writes it, and the width
 * differences between the input-sized textures and the vertically stacked
 * atlases require a per-target bound.
 */
export function buildZeroTextures(
    entries: Array<{ tex: any; width: any; height: any }>
): any {
    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x);
        const gy = workgroupId.y.mul(8).add(localId.y);
        for (const entry of entries) {
            If(gx.lessThan(entry.width).and(gy.lessThan(entry.height)), () => {
                textureStore(entry.tex, ivec2(gx.toInt(), gy.toInt()), vec4(0, 0, 0, 0));
            });
        }
    })().computeKernel([8, 8, 1]);
}

export interface DilateTextures {
    /** rgba16f: r = dilateMask/255, g = depthError/255, b = movingMask/255,
     *  a = thinGeometryOffset/255. */
    dilateAux: any;
    closestDepth: any;
    /** Dilated reprojection vector halves live in closestDepth .b/.c. */
    reprojBoundary: any;
    reprojJacobian: any;
    atomicBuffer: any;
}

// ---------------------------------------------------------------------------
// DilateVelocityCS (TSRDilateVelocity.usf:148-432)
// ---------------------------------------------------------------------------

export function buildDilateVelocity(
    ctx: TSRCtx,
    depthNode: any,
    velocityNode: any,
    t: DilateTextures
): any {
    const u = ctx.u;
    const inMin = u.uInputViewportMin;
    const inMax = u.uInputViewportMax;
    const inSize = u.uInputSize;

    const clampPos = (x: any, y: any): any =>
        vec2(min(max(x, inMin.x), inMax.x.sub(1)), min(max(y, inMin.y), inMax.y.sub(1)));

    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(inSize.x), gy.greaterThanEqual(inSize.y)), () => {
            return;
        });
        const inputPixelPos = vec2(gx, gy).toVar();

        // ---- FetchDepthVelocity3x3 --------------------------------------
        const devZ = [] as any[];
        const vel = [] as any[];
        for (let i = 0; i < 9; i++) {
            const p = clampPos(inputPixelPos.x.add(OFFSETS_3X3[i][0]), inputPixelPos.y.add(OFFSETS_3X3[i][1]));
            devZ.push(loadDeviceZ(ctx, depthNode, p.x, p.y));
            vel.push(loadVelocity(velocityNode, p.x, p.y));
        }

        // ---- ComputePixelVelocityNeighborhood ----------------------------
        // (perspective, CONFIG_USE_SCENE_VELOCITY; the wave-vote split of UE
        // is the reference "any static && any dynamic" permutation)
        const pixelVel = [] as any[];
        for (let i = 0; i < 9; i++) {
            const p = clampPos(inputPixelPos.x.add(OFFSETS_3X3[i][0]), inputPixelPos.y.add(OFFSETS_3X3[i][1]));
            const screenPos = p.mul(u.uInputPixelPosToScreenPos.scale).add(u.uInputPixelPosToScreenPos.bias);
            const staticVel = computeStaticVelocity(screenPos, devZ[i], u.uClipToPrevClip);
            const decoded = select(devZ[i].greaterThan(0), vel[i].xyz, staticVel);
            pixelVel.push(decoded.xy.mul(u.uInputPixelVelocityToScreenVelocity));
        }

        // ---- FindClosestDepthOffset --------------------------------------
        const centerDevZ = devZ[4];
        const deviceZError = computePixelDeviceZError(centerDevZ, u.uDepthToW, u.uDepthPixelRadiusK);
        let packedDepthOffset = packDepthAndOffset(0, 0, centerDevZ).toVar();
        const pairOffsets = [
            [1, 0],
            [1, 1],
            [0, 1],
            [-1, 1]
        ];
        for (const pi of [0, 2]) {
            const po = pairOffsets[pi];
            const idxP = OFF_INDEX(po[0], po[1]);
            const idxN = OFF_INDEX(-po[0], -po[1]);
            const sample0 = devZ[idxP];
            const sample1 = devZ[idxN];
            const depthDiff = abs(sample1.sub(sample0));
            const depthVariation = sample0.add(sample1).mul(0.5).sub(centerDevZ);
            If(depthVariation.greaterThan(max(depthDiff.mul(0.25), deviceZError)), () => {
                packedDepthOffset.assign(
                    max(packedDepthOffset, packDepthAndOffset(po[0], po[1], sample0))
                );
                packedDepthOffset.assign(
                    max(packedDepthOffset, packDepthAndOffset(-po[0], -po[1], sample1))
                );
            });
        }
        const closestDeviceZ = bitcast(
            packedDepthOffset.bitAnd(uint(0xfffffff0)).shiftRight(2),
            "float"
        ).toVar();
        const reprojectionOffset = vec2(
            float(packedDepthOffset.bitAnd(0x3)).sub(1),
            float(packedDepthOffset.shiftRight(2).bitAnd(0x3)).sub(1)
        ).toVar();

        // ---- ComputeReprojectionJacobian ---------------------------------
        const jacobianC0 = vec2(0, 0).toVar();
        const jacobianC1 = vec2(0, 0).toVar();
        let parallaxDepthError = float(0).toVar();
        {
            const bilateral = (dirEX: number, dirEY: number, dirSX: number, dirSY: number, compute: any): any => {
                const iC = 4;
                const iE = OFF_INDEX(dirEX, dirEY);
                const iW = OFF_INDEX(-dirEX, -dirEY);
                const iS = OFF_INDEX(dirSX, dirSY);
                const iN = OFF_INDEX(-dirSX, -dirSY);
                const devE = devZ[iE], devW = devZ[iW], devS = devZ[iS], devN = devZ[iN];
                const diffE = abs(devE.sub(devZ[iC]));
                const diffW = abs(devW.sub(devZ[iC]));
                const diffS = abs(devS.sub(devZ[iC]));
                const diffN = abs(devN.sub(devZ[iC]));
                const diffEW = abs(devE.sub(devW));
                const diffSN = abs(devS.sub(devN));
                const varEW = abs(devZ[iC].sub(devE.add(devW).mul(0.5)));
                const varSN = abs(devZ[iC].sub(devS.add(devN).mul(0.5)));
                const minDerivE = min(diffEW, diffE, diffW);
                const minDerivS = min(diffSN, diffS, diffN);
                const pixelErr = computePixelDeviceZError(devZ[iC], u.uDepthToW, u.uDepthPixelRadiusK)
                    .mul(n2(vec2(dirEX, dirEY)));
                const finalE = min(max(minDerivE, pixelErr), max(minDerivS, pixelErr.mul(8)));
                const finalS = min(max(minDerivS, pixelErr), max(minDerivE, pixelErr.mul(8)));
                const wE = min(max(float(1.5).sub(min(diffE, varEW).div(finalE)), 0), 1);
                const wW = min(max(float(1.5).sub(min(diffW, varEW).div(finalE)), 0), 1);
                const wS = min(max(float(1.5).sub(min(diffS, varSN).div(finalS)), 0), 1);
                const wN = min(max(float(1.5).sub(min(diffN, varSN).div(finalS)), 0), 1);
                const totalEW = wE.add(wW);
                const totalSN = wS.add(wN);
                const successEW = totalEW.greaterThan(0);
                const successSN = totalSN.greaterThan(0);
                const invEW = select(successEW, safeRcp(totalEW), float(0));
                const invSN = select(successSN, safeRcp(totalSN), float(0));
                const weightE = wE.mul(invEW);
                const weightW = wW.mul(invEW);
                const weightS = wS.mul(invSN);
                const weightN = wN.mul(invSN);
                const success = or(successEW, successSN);
                const depthError = max(
                    diffE.mul(weightE).add(diffW.mul(weightW)),
                    diffS.mul(weightS).add(diffN.mul(weightN))
                );
                const c0 = pixelVel[iE].sub(pixelVel[iC]).mul(weightE)
                    .add(pixelVel[iC].sub(pixelVel[iW]).mul(weightW));
                const c1 = pixelVel[iS].sub(pixelVel[iC]).mul(weightS)
                    .add(pixelVel[iC].sub(pixelVel[iN]).mul(weightN));
                If(compute, () => {
                    jacobianC0.assign(c0);
                    jacobianC1.assign(c1);
                });
                return { success, depthError };
            };

            const r = bilateral(1, 0, 0, 1, float(1));
            parallaxDepthError.assign(r.depthError);
            If(r.success.not(), () => {
                const rd = bilateral(1, 1, -1, 1, float(1));
                // UE's ComputeDepthBilaterals assigns DepthError when bCompute,
                // so the diagonal pass overwrites the failed cardinal value.
                parallaxDepthError.assign(rd.depthError);
                // Rotate the diagonal jacobian back to horizontal/vertical.
                const dSE = jacobianC0.toVar();
                const dSW = jacobianC1.toVar();
                jacobianC0.assign(dSE.mul(0.5).add(dSW.mul(-0.5)));
                jacobianC1.assign(dSE.mul(0.5).add(dSW.mul(0.5)));
            });
        }
        const encodedJacobian = encodeReprojectionJacobian({ c0: jacobianC0, c1: jacobianC1 });

        // ---- center / dilated screen velocity ----------------------------
        const screenVelocity = pixelVel[4].mul(u.uInputPixelVelocityToScreenVelocity);
        const dilatedPos = clampPos(
            inputPixelPos.x.add(reprojectionOffset.x),
            inputPixelPos.y.add(reprojectionOffset.y)
        );
        const dilDevZ = loadDeviceZ(ctx, depthNode, dilatedPos.x, dilatedPos.y);
        const dilVel = loadVelocity(velocityNode, dilatedPos.x, dilatedPos.y);
        const dilScreenPos = dilatedPos.mul(u.uInputPixelPosToScreenPos.scale).add(u.uInputPixelPosToScreenPos.bias);
        const dilStatic = computeStaticVelocity(dilScreenPos, closestDeviceZ, u.uClipToPrevClip);
        const dilatedScreenVelocity = select(dilDevZ.greaterThan(0), dilVel.xyz, dilStatic);

        const reprojectionEdge = computeReprojectionEdgeFromVelocity(
            screenVelocity,
            dilatedScreenVelocity.xy,
            u.uScreenVelocityToInputPixelVelocity
        );

        // ---- ComputeReprojectionBoundary (TSRDilateVelocity.usf:57-143) --
        const reprojectionBoundary = vec2(0, 1).toVar();
        {
            const pixelVelDiff = u.uInputSize.mul(screenVelocity.sub(dilatedScreenVelocity.xy));
            const pixelVelocity = n2(pixelVelDiff);
            // ScreenPos = ApplyScreenTransform(InputPixelPos, InputPixelPosToScreenPos);
            // PrevScreenPos = ScreenPos - DilatedScreenVelocity.xy (TSRDilateVelocity.usf:82-85).
            const boundaryScreenPos = inputPixelPos
                .mul(u.uInputPixelPosToScreenPos.scale)
                .add(u.uInputPixelPosToScreenPos.bias);
            const prevScreenPos = boundaryScreenPos.sub(dilatedScreenVelocity.xy);
            const offscreen = or(
                or(prevScreenPos.x.lessThan(-1), prevScreenPos.x.greaterThan(1)),
                or(prevScreenPos.y.lessThan(-1), prevScreenPos.y.greaterThan(1))
            );
            If(
                and(
                    and(
                        u.uSupportsReprojectionField.greaterThan(0),
                        pixelVelocity.greaterThan(u.uReprojectionFieldAntiAliasVelocityThreshold)
                    ),
                    offscreen.not()
                ),
                () => {
                    const inputC = devZ[4];
                    const inputN = devZ[OFF_INDEX(0, -1)];
                    const inputS = devZ[OFF_INDEX(0, 1)];
                    const inputE = devZ[OFF_INDEX(1, 0)];
                    const inputW = devZ[OFF_INDEX(-1, 0)];
                    const inputNE = devZ[OFF_INDEX(1, -1)];
                    const inputNW = devZ[OFF_INDEX(-1, -1)];
                    const inputSE = devZ[OFF_INDEX(1, 1)];
                    const inputSW = devZ[OFF_INDEX(-1, 1)];

                    // FindBrowsingDirection (TSRSpatialAntiAliasing.ush:60-110)
                    const varHN = abs(inputNE.add(inputNW).mul(0.5).sub(inputN));
                    const varH = abs(inputE.add(inputW).mul(0.5).sub(inputC));
                    const varHS = abs(inputSE.add(inputSW).mul(0.5).sub(inputS));
                    const varVE = abs(inputNE.add(inputSE).mul(0.5).sub(inputE));
                    const varV = abs(inputN.add(inputS).mul(0.5).sub(inputC));
                    const varVW = abs(inputNW.add(inputSW).mul(0.5).sub(inputW));
                    const diffN = abs(inputN.sub(inputC));
                    const diffS = abs(inputS.sub(inputC));
                    const diffE = abs(inputE.sub(inputC));
                    const diffW = abs(inputW.sub(inputC));
                    const browseVertical = varHN.add(varH).add(varHS)
                        .greaterThan(varVE.add(varV).add(varVW));
                    const browseDirection = select(browseVertical, vec2(0, 1), vec2(1, 0));
                    const edgeSide = vec2(0, 0).toVar();
                    const edgeInput = float(0).toVar();
                    If(browseVertical, () => {
                        edgeSide.assign(vec2(select(diffW.greaterThan(diffE), float(-1), float(1)), float(0)));
                        edgeInput.assign(select(diffW.greaterThan(diffE), inputW, inputE));
                    }).Else(() => {
                        edgeSide.assign(vec2(float(0), select(diffN.greaterThan(diffS), float(-1), float(1))));
                        edgeInput.assign(select(diffN.greaterThan(diffS), inputN, inputS));
                    });

                    // BrowseNeighborhoodBilinearOptimized
                    // (TSRSpatialAntiAliasing.ush:360-446), 3 iterations.
                    const iterations = 3;
                    const bilinearInterp = 0.5;
                    // Materialised: TSL re-emits these expressions at every use
                    // (measured 12 copies of the kernelUV chain per pixel).
                    const fBrowse = browseDirection.mul(u.uInputInvExtent).toVar();
                    const kernelUV = inputPixelPos
                        .add(0.5)
                        .add(edgeSide.mul(bilinearInterp))
                        .mul(u.uInputInvExtent)
                        .toVar();
                    const mergedEdge = edgeInput.add(inputC).mul(bilinearInterp).toVar();
                    const lumaDiff = abs(edgeInput.sub(inputC)).mul(bilinearInterp * 0.5).toVar();
                    const minLuma = mergedEdge.sub(lumaDiff);
                    const maxLuma = mergedEdge.add(lumaDiff);
                    const edgeMoreLuminous = edgeInput.greaterThan(inputC);

                    // GlobalBilinearClampedSampler on SceneDepthTexture: the
                    // depth32float pass texture is non-filterable, so
                    // depthNode.sample() silently degrades to nearest (verified
                    // on texel boundaries).  Do the bilinear filter by hand.
                    const sampleDepthBilinear = (uv: any): any => {
                        const p = uv.mul(inSize).sub(0.5).toVar();
                        const tl = floor(p).toVar();
                        const f = p.sub(tl).toVar();
                        const fx = f.x.oneMinus();
                        const fy = f.y.oneMinus();
                        const top = loadDeviceZ(ctx, depthNode, tl.x, tl.y)
                            .mul(fx)
                            .add(loadDeviceZ(ctx, depthNode, tl.x.add(1), tl.y).mul(f.x));
                        const bottom = loadDeviceZ(ctx, depthNode, tl.x, tl.y.add(1))
                            .mul(fx)
                            .add(loadDeviceZ(ctx, depthNode, tl.x.add(1), tl.y.add(1)).mul(f.x));
                        return top.mul(fy).add(bottom.mul(f.y));
                    };
                    const sampleBilinear = (offset: any, negative: any): any => {
                        const raw = kernelUV.add(offset);
                        const uv = select(
                            negative,
                            max(raw, u.uInputBilinearMin),
                            min(raw, u.uInputBilinearMax)
                        );
                        return sampleDepthBilinear(uv);
                    };

                    let lenP = float(iterations).toVar();
                    let lenN = float(iterations).toVar();
                    let stoppedMinP = uint(0).toVar();
                    let stoppedMaxP = uint(0).toVar();
                    let stoppedMinN = uint(0).toVar();
                    let stoppedMaxN = uint(0).toVar();
                    for (let i = 0; i < iterations; i++) {
                        const neighborOffset = fBrowse.mul(i + 1);
                        const sampleP = sampleBilinear(neighborOffset, float(0));
                        const sampleN = sampleBilinear(neighborOffset.negate(), float(1));
                        // asuint(sample - min) & ~stoppedMax  (bitwise, like UE)
                        const stopMinP = bitcast(sampleP.sub(minLuma), "uint").bitAnd(stoppedMaxP.bitNot());
                        const stopMaxP = bitcast(maxLuma.sub(sampleP), "uint").bitAnd(stoppedMinP.bitNot());
                        const stopMinN = bitcast(sampleN.sub(minLuma), "uint").bitAnd(stoppedMaxN.bitNot());
                        const stopMaxN = bitcast(maxLuma.sub(sampleN), "uint").bitAnd(stoppedMinN.bitNot());
                        stoppedMinP.assign(stoppedMinP.bitOr(stopMinP));
                        stoppedMaxP.assign(stoppedMaxP.bitOr(stopMaxP));
                        stoppedMinN.assign(stoppedMinN.bitOr(stopMinN));
                        stoppedMaxN.assign(stoppedMaxN.bitOr(stopMaxN));
                        // EdgeLengthP -= (Max|Min) >> 31
                        lenP.assign(lenP.sub(float(stoppedMaxP.bitOr(stoppedMinP).shiftRight(31))));
                        lenN.assign(lenN.sub(float(stoppedMaxN.bitOr(stoppedMinN).shiftRight(31))));
                    }
                    const stopIncP = or(and(edgeMoreLuminous, stoppedMaxP.bitAnd(0x80000000).notEqual(0)),
                        and(edgeMoreLuminous.not(), stoppedMinP.bitAnd(0x80000000).notEqual(0)));
                    const stopIncN = or(and(edgeMoreLuminous, stoppedMaxN.bitAnd(0x80000000).notEqual(0)),
                        and(edgeMoreLuminous.not(), stoppedMinN.bitAnd(0x80000000).notEqual(0)));
                    const stopDecP = or(and(edgeMoreLuminous, stoppedMinP.bitAnd(0x80000000).notEqual(0)),
                        and(edgeMoreLuminous.not(), stoppedMaxP.bitAnd(0x80000000).notEqual(0)));
                    const stopDecN = or(and(edgeMoreLuminous, stoppedMinN.bitAnd(0x80000000).notEqual(0)),
                        and(edgeMoreLuminous.not(), stoppedMaxN.bitAnd(0x80000000).notEqual(0)));

                    // ComputeReprojectionBoundary (TSRSpatialAntiAliasing.ush:496-631)
                    const maxEdgeLen = float(iterations + 1);
                    const maxEdgeInv = float(1).div(maxEdgeLen);
                    const fLen = float(1).add(lenN).add(lenP);
                    const fEdgeInv = safeRcp(fLen);
                    let maxDist = float(0).toVar();
                    let maxIncl = float(0).toVar();
                    If(and(stopDecP, stopDecN), () => {
                        maxDist.assign(min(lenP, lenN).add(0.5).mul(maxEdgeInv));
                        maxIncl.assign(select(lenP.lessThan(lenN), maxEdgeInv.negate(), float(0)));
                        maxIncl.assign(select(lenN.lessThan(lenP), maxEdgeInv, maxIncl));
                    }).ElseIf(stopDecP, () => {
                        maxDist.assign(lenP.add(0.5).mul(max(fEdgeInv, maxEdgeInv)));
                        maxIncl.assign(max(fEdgeInv, maxEdgeInv).negate());
                    }).ElseIf(stopDecN, () => {
                        maxDist.assign(lenN.add(0.5).mul(max(fEdgeInv, maxEdgeInv)));
                        maxIncl.assign(max(fEdgeInv, maxEdgeInv));
                    }).Else(() => {
                        maxDist.assign(float(1));
                        maxIncl.assign(float(0));
                    });
                    let minDist = float(0).toVar();
                    let minIncl = float(0).toVar();
                    If(and(stopIncP, stopIncN), () => {
                        minDist.assign(float(1).sub(min(lenP, lenN).add(0.5).mul(maxEdgeInv)));
                        minIncl.assign(select(lenP.lessThan(lenN), maxEdgeInv, float(0)));
                        minIncl.assign(select(lenN.lessThan(lenP), maxEdgeInv.negate(), minIncl));
                    }).ElseIf(stopIncP, () => {
                        minDist.assign(float(1).sub(lenP.add(0.5).mul(max(maxEdgeInv, fEdgeInv))));
                        minIncl.assign(max(fEdgeInv, maxEdgeInv));
                    }).ElseIf(stopIncN, () => {
                        minDist.assign(float(1).sub(lenN.add(0.5).mul(max(maxEdgeInv, fEdgeInv))));
                        minIncl.assign(max(fEdgeInv, maxEdgeInv).negate());
                    }).Else(() => {
                        minDist.assign(float(0));
                        minIncl.assign(float(0));
                    });
                    minDist.assign(max(minDist, float(1 / 1023)));

                    const dilateAmount = float(0.5);
                    const distanceToEdge = max(minDist, min(maxDist, dilateAmount));
                    let edgeInclination = float(0).toVar();
                    edgeInclination.assign(select(maxDist.lessThanEqual(dilateAmount), maxIncl, edgeInclination));
                    edgeInclination.assign(select(minDist.greaterThan(dilateAmount), minIncl, edgeInclination));

                    const fDirectionP = vec2(abs(edgeSide.y), abs(edgeSide.x));
                    const edgeDirRaw = edgeSide.add(fDirectionP.mul(edgeInclination));
                    const edgeDir = edgeDirRaw.div(sqrt(d2(edgeDirRaw, edgeDirRaw)));
                    const K = vec2(
                        min(max(sgn(edgeDir.x), float(0)), float(1)),
                        min(max(sgn(edgeDir.y), float(0)), float(1))
                    );
                    const E = vec2(0.5, 0.5).add(edgeSide.mul(float(0.5).sub(distanceToEdge)));
                    const EK = K.sub(E);
                    const KFromEdge = d2(EK, edgeDir);
                    const L = K.sub(edgeDir.mul(KFromEdge));
                    reprojectionBoundary.assign(K.sub(L));
                }
            );
        }

        const encodedBoundary = encodeReprojectionBoundary(reprojectionOffset, reprojectionBoundary);
        const prevClosestDevZ = closestDeviceZ.sub(dilatedScreenVelocity.z).toVar();
        const encodedZError = encodeDeviceZError(
            prevClosestDevZ,
            parallaxDepthError,
            u.uDepthToW,
            u.uDepthPixelRadiusK
        );

        // ---- IsMovingMask (TSRDilateVelocity.usf:333-366) -----------------
        const isMovingMask = float(0).toVar();
        If(u.uSupportsFlickering.greaterThan(0), () => {
            const screenPos = inputPixelPos
                .mul(u.uInputPixelPosToScreenPos.scale)
                .add(u.uInputPixelPosToScreenPos.bias);
            // UE derives Depth/PrevDepth from ClosestDeviceZ (TSRDilateVelocity.usf:337-340);
            // the clip-space reprojection uses the pixel's own DeviceZ.
            const centerZ = devZ[4];
            const depth = convertFromDeviceZ(closestDeviceZ, u.uDepthToW);
            const prevDepth = convertFromDeviceZ(closestDeviceZ.sub(dilatedScreenVelocity.z), u.uDepthToW);
            const prevScreen = screenPos.sub(dilatedScreenVelocity.xy);
            const thisClip = vec4(screenPos, centerZ, 1);
            const prevClip = u.uClipToPrevClip.mul(thisClip);
            const prevScreenClip = prevClip.xy.div(prevClip.w);
            const rotClip = u.uRotationalClipToPrevClip.mul(thisClip);
            const rotScreenClip = rotClip.xy.div(rotClip.w);
            const pixelParallaxVelocity = n2(rotScreenClip.sub(prevScreenClip).mul(u.uInputSize)).mul(0.5);
            const clipPos = vec4(screenPos.mul(depth), depth, 1);
            const prevClipPos = vec4(prevScreen.mul(prevDepth), prevDepth, 1);
            const translatedWorld = u.uScreenToTranslatedWorld.mul(clipPos).xyz;
            const prevTranslatedWorld = u.uPrevScreenToTranslatedWorld
                .mul(prevClipPos)
                .xyz.add(u.uPreViewTranslationOffset);
            const staticWorldRadius = depth.mul(u.uDepthPixelRadiusK).mul(2);
            const moved = n3(translatedWorld.sub(prevTranslatedWorld)).div(staticWorldRadius).sub(1);
            isMovingMask.assign(
                max(
                    min(max(moved, 0), 1),
                    min(
                        max(
                            pixelParallaxVelocity
                                .mul(u.uInvFlickeringMaxParallaxVelocity)
                                .sub(0.5),
                            0
                        ),
                        1
                    )
                )
            );
        });

        // ---- outputs ------------------------------------------------------
        const outPos = ivec2(gx, gy);
        const encodedVector = encodeReprojectionVector(dilatedScreenVelocity.xy);
        // .b/.c carry the 16-bit halves of the dilated reprojection vector
        // (UE stores it in a separate R32_UINT slice; packing halves keeps the
        // storage-texture budget and avoids integer texture loads).
        textureStore(
            t.closestDepth,
            outPos,
            vec4(
                prevClosestDevZ,
                closestDeviceZ,
                float(encodedVector.bitAnd(0xffff)),
                float(encodedVector.shiftRight(16).bitAnd(0xffff))
            )
        );
        // Packed R8 outputs (UE writes four R8_UINT slices; the engine packs
        // the same bytes into one rgba16f to stay under the WebGPU storage
        // texture limit).
        const dilateMaskByte = rnd(min(max(reprojectionEdge, 0), 1).mul(127))
            .toUint()
            .bitOr(
                select(
                    or(reprojectionOffset.x.notEqual(0), reprojectionOffset.y.notEqual(0)),
                    uint(0x80),
                    uint(0)
                )
            );
        const movingByte = select(
            u.uSupportsFlickering.greaterThan(0),
            rnd(isMovingMask.mul(255)).toUint(),
            uint(0)
        );
        const thinByte = select(
            u.uSupportsThinGeometry.greaterThan(0),
            encodedBoundary.bitAnd(0x0f),
            uint(0)
        );
        textureStore(
            t.dilateAux,
            outPos,
            vec4(
                float(dilateMaskByte).mul(1 / 255),
                float(encodedZError).mul(1 / 255),
                float(movingByte).mul(1 / 255),
                float(thinByte).mul(1 / 255)
            )
        );
        textureStore(t.reprojBoundary, outPos, encodeBytes(encodedBoundary));
        textureStore(t.reprojJacobian, outPos, encodeBytes(encodedJacobian));

        // ---- ScatterClosestOccluder (TSRClosestOccluder.ush:101-158) ------
        {
            const screenPos = vec2(gx, gy)
                .mul(u.uInputPixelPosToScreenPos.scale)
                .add(u.uInputPixelPosToScreenPos.bias);
            const useCountQuantization = float(63);
            const prevScreen = screenPos.sub(dilatedScreenVelocity.xy);
            const prevUV = u.uInputScreenPosToViewportScale
                .mul(prevScreen)
                .add(u.uInputScreenPosToViewportBias)
                .mul(u.uInputInvExtent);
            const validCoord = and(
                prevUV.greaterThan(u.uPrevOutputBufferUVMin),
                prevUV.lessThan(u.uPrevOutputBufferUVMax)
            );
            const shifted = prevUV.mul(u.uInputSize).sub(0.5).toVar();
            const topLeft = floor(shifted).toVar();
            const interp = fract(shifted).toVar();
            const encHoleVel = encodeHoleFillingVelocity(
                dilatedScreenVelocity.xy.mul(u.uScreenVelocityToInputPixelVelocity)
            );
            const packedDepth = f16bits(prevClosestDevZ).shiftLeft(18).bitOr(encHoleVel);
            const rowStride = inSize.x.toUint();
            for (let i = 0; i < 4; i++) {
                const wx = [interp.x.oneMinus(), interp.x, interp.x.oneMinus(), interp.x][i];
                const wy = [interp.y.oneMinus(), interp.y.oneMinus(), interp.y, interp.y][i];
                const weight = wx.mul(wy);
                const coord = topLeft.add(vec2([0, 1, 0, 1][i], [0, 0, 1, 1][i]));
                const finalAdd = rnd(weight.mul(useCountQuantization));
                If(
                    and(
                        and(finalAdd.greaterThan(0), validCoord),
                        and(
                            and(coord.x.greaterThanEqual(0), coord.y.greaterThanEqual(0)),
                            and(coord.x.lessThan(inSize.x), coord.y.lessThan(inSize.y))
                        )
                    ),
                    () => {
                        atomicMax(
                            t.atomicBuffer.element(
                                coord.y.toUint().mul(rowStride).add(coord.x.toUint())
                            ),
                            packedDepth
                        );
                    }
                );
            }
        }
    })().computeKernel([8, 8, 1]);
}

// ---------------------------------------------------------------------------
// DecimateHistoryCS (TSRDecimateHistory.usf:256-543)
// ---------------------------------------------------------------------------

export interface DecimateTextures {
    dilateAux: any;
    closestDepth: any;
    atomicBuffer: any;
    /** Moire history atlas (read). */
    moireHistory: any;
    /** Previous-frame guide atlas (FrameStorageCount slices), sampled here. */
    prevGuide: any;
    /** Reprojected guide atlas: slice 0 = prev, slice 1 = resurrection. */
    reprojGuide: any;
    reprojMoire: any;
    /** Hole-filled vector output (UE slice 0). */
    reprojHoleFilledVector: any;
    reprojJacobian: any;
    decimateMask: any;
}

export function buildDecimateHistory(
    ctx: TSRCtx,
    t: DecimateTextures
): any {
    const u = ctx.u;
    const inMin = u.uInputViewportMin;
    const inMax = u.uInputViewportMax;
    const inSize = u.uInputSize;

    // Guide atlas sampling: image UV -> atlas UV with a per-frame slice.
    // (UE uses Texture2DArray.SampleLevel; the atlas is the platform
    // equivalent, see tsr.ts.)
    const clampAbs = (v: any): any => min(max(v, 0), 1);

    return Fn(() => {
        const gx = workgroupId.x.mul(8).add(localId.x).toVar();
        const gy = workgroupId.y.mul(8).add(localId.y).toVar();
        If(or(gx.greaterThanEqual(inSize.x), gy.greaterThanEqual(inSize.y)), () => {
            return;
        });
        const inputPixelPos = vec2(gx, gy).toVar();
        const inputPosI = ivec2(gx, gy);

        // ---- current-frame signals ---------------------------------------
        const aux = loadTex(t.dilateAux, inputPosI).toVar();
        const encodedDilateMask = rnd(aux.r.mul(255)).toUint().toVar();
        const encodedDeviceZError = rnd(aux.g.mul(255)).toUint().toVar();
        const closestDepth = loadTex(t.closestDepth, inputPosI).toVar();
        const prevDeviceZ = abs(closestDepth.x).toVar();
        const deviceZ = closestDepth.y.toVar();
        const hasPixelAnimation = closestDepth.x.lessThan(0).toVar();
        const deviceZError = decodeDeviceZError(
            prevDeviceZ,
            encodedDeviceZError,
            u.uDepthToW,
            u.uDepthPixelRadiusK
        ).toVar();
        const hasReprojectionOffset = encodedDilateMask.bitAnd(0x80).notEqual(0).toVar();
        const prelimEdge = float(encodedDilateMask.bitAnd(0x7f)).mul(1 / 127).toVar();

        // Dilated encoded vector at this pixel (rg32uint .r).
        const closestVec = loadTex(t.closestDepth, inputPosI);
        let dilatedEncodedVector = uint(closestVec.z)
            .bitOr(uint(closestVec.w).shiftLeft(16))
            .toVar();

        // ---- ReprojectionEdge from the dilated-vector neighbourhood ------
        const edgeFromNeighborhood = (() => {
            const vecs = [] as any[];
            for (let i = 0; i < 9; i++) {
                const p = vec2(
                    min(max(inputPixelPos.x.add(OFFSETS_3X3[i][0]), inMin.x), inMax.x.sub(1)),
                    min(max(inputPixelPos.y.add(OFFSETS_3X3[i][1]), inMin.y), inMax.y.sub(1))
                );
                const pv = loadTex(t.closestDepth, ivec2(p.x, p.y));
                vecs.push(uint(pv.z).bitOr(uint(pv.w).shiftLeft(16)));
            }
            const pixVel = [] as any[];
            for (let i = 0; i < 9; i++) {
                pixVel.push(decodeReprojectionVector2(vecs[i]).mul(u.uScreenVelocityToInputPixelVelocity));
            }
            // ComputeReprojectionEdge(PixelVelocityNeighborhood)
            // (TSRDepthVelocityAnalysis.ush:560-607)
            let edge = float(0).toVar();
            const centerV = pixVel[4];
            const squareOrder = [4, 0, 1, 2, 3, 8, 7, 6, 5]; // kSquareIndexes3x3
            for (let i = 0; i < 4; i++) {
                const id0 = i + 1;
                const id1 = i + 1 + 4; // (9-1)/2
                const off0 = OFFSETS_3X3[squareOrder[id0]];
                const off1 = OFFSETS_3X3[squareOrder[id1]];
                const n0 = pixVel[squareOrder[id0]];
                const n1 = pixVel[squareOrder[id1]];
                const delta0 = centerV.sub(n0);
                const delta1 = centerV.sub(n1);
                const isOverlap0 = float(1).sub(
                    d2(
                        vec2(
                            min(max(abs(delta0.x.mul(off0[0])), 0), 1),
                            min(max(abs(delta0.y.mul(off0[1])), 0), 1)
                        ),
                        vec2(1, 1)
                    )
                );
                const isOverlap1 = float(1).sub(
                    d2(
                        vec2(
                            min(max(abs(delta1.x.mul(off1[0])), 0), 1),
                            min(max(abs(delta1.y.mul(off1[1])), 0), 1)
                        ),
                        vec2(1, 1)
                    )
                );
                const overlap = min(isOverlap0, isOverlap1);
                edge.assign(i === 0 ? overlap : min(edge, overlap));
            }
            return min(max(edge.mul(1.1), 0), 1);
        })();
        const reprojectionEdge = select(prelimEdge.greaterThan(0.9), prelimEdge, edgeFromNeighborhood);
        const finalEdge = select(hasReprojectionOffset, reprojectionEdge, float(1)).toVar();

        // ---- ReprojectAllPrevTextures ------------------------------------
        const screenPos = inputPixelPos
            .mul(u.uInputPixelPosToScreenPos.scale)
            .add(u.uInputPixelPosToScreenPos.bias);
        const prevScreenPos = screenPos.sub(decodeReprojectionVector2(dilatedEncodedVector));
        const prevUV = u.uInputScreenPosToViewportScale
            .mul(prevScreenPos)
            .add(u.uInputScreenPosToViewportBias)
            .mul(u.uInputInvExtent);

        // LoadPrevAtomicTexturesSamples (bilinear 4 taps of the packed buffer)
        const shifted = prevUV.mul(u.uInputSize).sub(0.5).toVar();
        const topLeft = floor(shifted).toVar();
        const interp = fract(shifted).toVar();
        const atomicW = inSize.x.toUint();
        const atomicSamples = [] as any[];
        for (let i = 0; i < 4; i++) {
            const coord = topLeft.add(vec2([0, 1, 0, 1][i], [0, 0, 1, 1][i]));
            const cx = min(max(coord.x, 0), inSize.x.sub(1));
            const cy = min(max(coord.y, 0), inSize.y.sub(1));
            atomicSamples.push(
                atomicLoad(
                    t.atomicBuffer.element(cy.toUint().mul(atomicW).add(cx.toUint()))
                )
            );
        }
        const atomicWeights = [] as any[];
        for (let i = 0; i < 4; i++) {
            const wx = [interp.x.oneMinus(), interp.x, interp.x.oneMinus(), interp.x][i];
            const wy = [interp.y.oneMinus(), interp.y.oneMinus(), interp.y, interp.y][i];
            atomicWeights.push(wx.mul(wy));
        }

        // bIsOffScreen: output screen position reprojection test.
        const outputScreenPos = inputPixelPos
            .mul(u.uInputPixelPosToReprojectScreenPos.scale)
            .add(u.uInputPixelPosToReprojectScreenPos.bias);
        const prevOutputScreenPos = outputScreenPos.sub(
            decodeReprojectionVector2(dilatedEncodedVector)
        );
        const offScreen = or(
            or(prevOutputScreenPos.x.lessThan(-1), prevOutputScreenPos.y.lessThan(-1)),
            or(prevOutputScreenPos.x.greaterThan(1), prevOutputScreenPos.y.greaterThan(1))
        ).toVar();
        const offScreenWithCut = or(offScreen, u.uCameraCut.greaterThan(0)).toVar();

        // Catmull-Rom taps of the previous guide (slice PrevFrameIndex).
        const guideKernelUV = prevOutputScreenPos
            .mul(u.uScreenPosToPrevHistoryBufferUV.scale)
            .add(u.uScreenPosToPrevHistoryBufferUV.bias);
        const cat = catmullRomSamples(guideKernelUV, inSize, u.uInputInvExtent);
        let accColor = vec3(0, 0, 0).toVar();
        let accUncertainty = float(0).toVar();
        for (let i = 0; i < CATMULL_ROM_SAMPLES; i++) {
            // Clamp the tap inside the previous guide slice (UE clamps to
            // PrevHistoryInfo_UVViewportBilinearMin/Max before sampling).
            const atlasUV = vec2(
                cat.uv[i].x,
                cat.uv[i].y.mul(u.uGuideSliceScaleV).add(u.uPrevGuideSliceOffsetV)
            );
            const s = texture(
                t.prevGuide,
                min(max(atlasUV, u.uPrevGuideBilinearMin), u.uPrevGuideBilinearMax)
            );
            accColor.assign(accColor.add(s.rgb.mul(cat.weight[i])));
            accUncertainty.assign(accUncertainty.add(s.a.mul(cat.weight[i])));
        }
        // HistoryPreExposureCorrection (1 in this engine) + NaN removal.
        accColor.assign(preExposureCorrectGCS3(accColor, u.uHistoryPreExposureCorrection));
        accColor.assign(min(max(accColor, vec3(0, 0, 0)), vec3(1e9, 1e9, 1e9)));
        // (CorrectGuideColorExposure drops negatives: -min(-x, 0) clamps at 0)
        let reprojectedHistory = accColor.toVar();
        let historyUncertainty = accUncertainty.toVar();

        // Resurrection guide sample.
        const res = (() => {
            const thisClip = vec4(outputScreenPos, deviceZ, 1);
            const resClip = u.uClipToResurrectionClip.mul(thisClip);
            const resScreen = resClip.xy.div(resClip.w);
            const resOffScreen = or(
                or(resScreen.x.lessThan(-1), resScreen.y.lessThan(-1)),
                or(resScreen.x.greaterThan(1), resScreen.y.greaterThan(1))
            );
            const resUV = resScreen
                .mul(u.uScreenPosToResurrectionGuideBufferUV.scale)
                .add(u.uScreenPosToResurrectionGuideBufferUV.bias);
            const atlasUV = vec2(
                resUV.x,
                resUV.y.mul(u.uGuideSliceScaleV).add(u.uResGuideSliceOffsetV)
            );
            const s = texture(
                t.prevGuide,
                min(max(atlasUV, u.uResGuideBilinearMin), u.uResGuideBilinearMax)
            );
            const color = preExposureCorrectGCS3(s.rgb, u.uResurrectionPreExposureCorrection);
            return { color, uncertainty: s.a, offScreen: resOffScreen };
        })();

        // Moire reprojection (point sample with a random offset).
        // ReprojectPrevHistoryMoire (TSRDecimateHistory.usf:100-107): a
        // point-clamped sample offset by Rand3DPCG16().xy — two independent
        // random values, not one shared by both axes.
        const moireRand = rand3DPCG16(
            inputPixelPos.x.sub(inMin.x).toInt(),
            inputPixelPos.y.sub(inMin.y).toInt(),
            u.uFrameIndexMod8.toInt()
        );
        const moireE = rand16ToFloat(moireRand.xy);
        const moireUV = guideKernelUV.add(moireE.sub(0.5).mul(u.uInputInvExtent));
        const moireColor = texture(
            t.moireHistory,
            min(max(moireUV, vec2(0, 0)), vec2(1, 1))
        ).toVar();
        const moireCorrected = vec4(
            preExposureCorrectGCS3(moireColor.rgb, u.uHistoryPreExposureCorrection),
            moireColor.a
        );

        // Thin geometry coverage reprojection is compiled out (DIM_THIN_GEOMETRY_DETECTION=0).

        // ---- ProcessPrevAtomicTexturesSamples ----------------------------
        const worldDepth = convertFromDeviceZ(prevDeviceZ, u.uDepthToW);
        const worldDepthError = abs(
            worldDepth.sub(convertFromDeviceZ(prevDeviceZ.add(deviceZError), u.uDepthToW))
        );
        let parallaxMask = float(0).toVar();
        let validHoleVelocity = float(0).toVar();
        let encodedHoleVelocity = uint(0).toVar();
        for (let i = 0; i < 4; i++) {
            const coordRaw = topLeft.add(vec2([0, 1, 0, 1][i], [0, 0, 1, 1][i]));
            const validPixel = and(
                and(coordRaw.x.greaterThanEqual(inMin.x), coordRaw.y.greaterThanEqual(inMin.y)),
                and(coordRaw.x.lessThan(inMax.x), coordRaw.y.lessThan(inMax.y))
            );
            const sample = atomicSamples[i];
            const histClosestZ = f16tof32(sample.shiftRight(18)).toVar();
            const histWorldDepth = convertFromDeviceZ(histClosestZ, u.uDepthToW);
            const depthPixelError = 3;
            const radiusToDiameter = 2;
            const epsilon = depthPixelRadiusWorld(histWorldDepth, u.uDepthPixelRadiusK)
                .mul(depthPixelError * radiusToDiameter)
                .add(worldDepthError);
            const delta = abs(histWorldDepth.sub(worldDepth));
            const depthRejection = min(max(float(2).sub(delta.div(epsilon)), 0), 1);
            validHoleVelocity.assign(
                select(validPixel, float(1), validHoleVelocity)
            );
            encodedHoleVelocity.assign(
                select(validPixel, max(sample, encodedHoleVelocity), encodedHoleVelocity)
            );
            parallaxMask.assign(
                select(
                    validPixel,
                    parallaxMask.add(atomicWeights[i].mul(depthRejection)),
                    parallaxMask
                )
            );
        }
        const holeDecoded = decodeHoleFillingVelocity(
            encodedHoleVelocity.bitAnd(0x3ffff)
        );
        const encodable = holeDecoded.length.lessThan(maxEncodableHoleFillingLength());
        const holePixelVelocity = vec2(
            cos(holeDecoded.angle),
            sin(holeDecoded.angle)
        ).mul(holeDecoded.length);
        const canHoleFill = and(validHoleVelocity.greaterThan(0), encodable);

        If(encodable, () => {
            // UE: 2π·pow(0.5, VELOCITY_HOLE_FILLING_ANGLE_BITS) = 2π/32
            // (TSRClosestOccluder.ush:304).
            const anglePrecision = (2 * Math.PI) / Math.pow(2, HOLE_FILLING_ANGLE_BITS);
            const pixelVelocity = screenVelocityPixels(dilatedEncodedVector, u);
            const pixelAngle = atan2Fast2(pixelVelocity.y, pixelVelocity.x);
            const pixelLength = n2(pixelVelocity);
            const cartesianPrecision = float(anglePrecision).mul(pixelLength);
            const lengthDiff = abs(holeDecoded.length.sub(pixelLength)).sub(2);
            let angleDiff = abs(pixelAngle.sub(holeDecoded.angle));
            angleDiff = min(angleDiff, float(2 * Math.PI).sub(angleDiff));
            const velDiff = n2(holePixelVelocity.sub(pixelVelocity));
            const angleCompare = min(max(float(2).sub(angleDiff.div(anglePrecision)), 0), 1);
            const lengthCompare = min(max(float(1).add(1 / 32).sub(lengthDiff), 0), 1);
            const polarMin = min(lengthCompare, angleCompare);
            const cartesianMin = min(max(float(1).add(cartesianPrecision).sub(velDiff), 0), 1);
            const minMask = mix(
                cartesianMin,
                polarMin,
                min(max(min(holeDecoded.length, pixelLength).sub(2), 0), 1)
            );
            parallaxMask.assign(max(parallaxMask, minMask));
        });
        const parallaxDisocclusion = and(offScreenWithCut.not(), parallaxMask.lessThan(0.5));

        // ---- hole-filling vector selection & bit mask ---------------------
        const holeFill = and(canHoleFill, parallaxDisocclusion).toVar();
        If(holeFill, () => {
            const holeScreenVelocity = holePixelVelocity.mul(u.uInputPixelVelocityToScreenVelocity);
            dilatedEncodedVector.assign(encodeReprojectionVector(holeScreenVelocity));
        });

        const bitMask = select(offScreenWithCut, float(0x01), float(0))
            .add(select(parallaxDisocclusion, float(0x02), float(0)))
            .add(select(hasPixelAnimation, float(0x04), float(0)))
            .add(select(holeFill, float(0x08), float(0)))
            .add(select(res.offScreen, float(0x10), float(0)))
            .toVar();

        // ---- outputs ------------------------------------------------------
        // Stochastic quantization of the guide colour (UNORM-style dither).
        const qRand = rand3DPCG16X(
            inputPixelPos.x.sub(inMin.x).toInt(),
            inputPixelPos.y.sub(inMin.y).toInt(),
            u.uFrameIndexMod8.toInt()
        );
        const qE = rand16ToFloat(qRand);
        const quantized = quantizeForUNorm(reprojectedHistory, qE, u.uHistoryGuideQuantizationError);

        // Reprojected guide atlas layout: slice 0 = previous frame,
        // slice 1 = resurrection frame (fixed rows; the history guide atlas
        // uses ring slice offsets instead).
        const prevSliceY = gy.toInt();
        const resSliceY = gy.add(u.uInputSize.y).toInt();
        textureStore(
            t.reprojGuide,
            ivec2(gx, prevSliceY),
            vec4(quantized, historyUncertainty)
        );
        textureStore(
            t.reprojGuide,
            ivec2(gx, resSliceY),
            vec4(res.color, res.uncertainty)
        );
        textureStore(t.reprojMoire, ivec2(gx, gy), moireCorrected);
        textureStore(t.decimateMask, ivec2(gx, gy), vec2(bitMask.mul(1 / 255), finalEdge));
        // The hole-filled vector replaces the reprojection vector (UE writes
        // slice 0).  The zeroed jacobian for hole-filled pixels is applied in
        // UpdateHistory instead of a second storage write here (storage
        // texture budget), which is numerically identical: the jacobian
        // correction is only valid for the dilate vector.
        textureStore(t.reprojHoleFilledVector, ivec2(gx, gy), encodeBytes(dilatedEncodedVector));
    })().computeKernel([8, 8, 1]);
}

// ---------------------------------------------------------------------------
// Local numeric helpers
// ---------------------------------------------------------------------------

const depthPixelRadiusWorld = (depth: any, k: any): any => k.mul(depth);

/** `atan2Fast` (FastMathThirdParty.ush) — same as common.ts, local copy. */
const atan2Fast2 = (y: any, x: any): any => {
    const t0 = max(abs(x), abs(y)).toVar();
    const t1 = min(abs(x), abs(y)).toVar();
    const t3 = t1.div(t0).toVar();
    const t4 = t3.mul(t3).toVar();
    let poly = float(0.0872929);
    poly = poly.mul(t4).sub(0.301895);
    poly = poly.mul(t4).add(1.0);
    const r = poly.mul(t3).toVar();
    const byY = select(abs(y).greaterThan(abs(x)), float(0.5 * Math.PI).sub(r), r);
    const byX = select(x.lessThan(0), float(Math.PI).sub(byY), byY);
    return select(y.lessThan(0), byX.negate(), byX);
};

/** Decode a reprojection vector from a packed uint (TSRReprojectionField.ush:96). */
const decodeReprojectionVector2 = (encoded: any): any => {
    const invDiv = 1.0 / (0.499 * 0.5);
    const x = float(encoded.bitAnd(0xffff)).mul(1 / 65535).mul(invDiv).sub((32767 / 65535) * invDiv);
    const y = float(encoded.shiftRight(16).bitAnd(0xffff)).mul(1 / 65535).mul(invDiv).sub((32767 / 65535) * invDiv);
    return vec2(x, y);
};

/** Screen velocity (NDC) -> pixel velocity. */
const screenVelocityPixels = (encoded: any, u: any): any =>
    decodeReprojectionVector2(encoded).mul(u.uScreenVelocityToInputPixelVelocity);

/** `GetBicubic2DCatmullRomSamples_Stubbe` — local alias to keep the call site
 *  readable (implementation in common.ts). */