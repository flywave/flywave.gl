/* Copyright (C) 2026 flywave.gl contributors */

/**
 * PC6 - page-boundary pixel equivalence probe (pure CPU; never touches a GPU).
 *
 * UE 5.8.4 clips shadow-depth geometry with SV_ClipDistance to "the bounding rect of all
 * uncached pages of the target mip level" (Engine/Shaders/Private/ShadowDepthVertexShader.usf,
 * "Clip to uncached page rect"; axis-aligned in page space). Phase 3 replaces that clip with
 * a rectangle mechanism of its own, which requires measuring the equivalence proposition:
 *
 *   For a depth plane (an orthographic light projection whose depth depends only on x, y),
 *   rasterizing the triangle CLIPPED to an axis-aligned rect keeps exactly the same pixels
 *   with exactly the same depths as rasterizing the whole triangle and DISCARDING every
 *   pixel center outside the rect.
 *
 * Why it should hold (and what the probe therefore watches for):
 *   - Clipping a triangle to half-spaces and linearly interpolating an affine depth yields
 *     the same affine depth function; both rasterizers evaluate the same plane.
 *   - Original vertices survive Sutherland-Hodgman unchanged (only cut points are new), so
 *     uncut edges keep their exact coordinates and decide borderline pixel centers
 *     identically in both rasterizers.
 *   - Rect containment is half-open ([minX, maxX) x [minY, maxY)), and the top-left rule
 *     keeps exactly the border pixels the half-open interval keeps on all four rect border
 *     lines (a positively wound polygon's minX border segment is always a left edge, its
 *     maxX segment always a right edge, minY always top, maxY always bottom), so rect
 *     border pixels agree by construction.
 *   - The only possible divergence is float64 rounding: a clipped vertex (and the depth
 *     interpolated along the cut) is a NEW number, so a pixel center lying exactly on an
 *     original triangle edge can flip when the clipped copy of that edge no longer passes
 *     through it bit-exactly. Depth is compared after fround (float32) because the page
 *     pool stores float32 depth.
 *
 * Modelled GPU rules (y-down raster, pixel centers at integer coordinates):
 *   - edge value e = orient2d(a, b, p); inside requires e > 0 for all edges, or e === 0
 *     on a top-left edge (WebGPU/D3D top-left rule);
 *   - top-left in this positive-inside convention: dy < 0 (left edge), or dy === 0 with
 *     dx > 0 (top edge);
 *   - zero-area triangles rasterize nothing; zero-length edges produced by clipping carry
 *     no half-plane constraint and are skipped (shared rule helper, same in both paths).
 *
 * Both rasterizers use float64 arithmetic over this one shared rule set, so the measured
 * difference is about the CLIP-then-RASTER vs RASTER-then-DISCARD decomposition, not
 * about any particular GPU's fixed-point snapping. The probe file is dependency-free and
 * erasable-syntax-only so `node --experimental-strip-types` can execute it directly.
 */

export interface IPc6Rect {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

/** Screen-space triangle on a depth plane: z is affine in (x, y). */
export interface IPc6Triangle {
    ax: number;
    ay: number;
    az: number;
    bx: number;
    by: number;
    bz: number;
    cx: number;
    cy: number;
    cz: number;
}

export interface IPc6Config {
    seed: number;
    triangleCount: number;
    pageSize: number;
    /** Triangles live in [-margin, pageSize + margin) so they cross page boundaries. */
    margin: number;
}

export interface IPc6DiffSample {
    triangle: number;
    category: string;
    x: number;
    y: number;
    keptBy: "clip-only" | "discard-only" | "both";
    depthClip: number | null;
    depthDiscard: number | null;
    onRectBorderLine: boolean;
    onTriangleEdgeLine: boolean;
}

export interface IPc6Report {
    config: IPc6Config;
    triangleCategories: Record<string, number>;
    degenerateTriangles: number;
    clippedEmptyPolygons: number;
    pixelsClip: number;
    pixelsDiscard: number;
    pixelsShared: number;
    pixelSetDiffs: number;
    depthDiffsF32: number;
    /** Shared pixels whose float64 depths differ but fround to the same float32. */
    depthDiffsBelowF32: number;
    maxUlpDiffF32: number;
    boundaryPixelDiffs: number;
    depthDiffUlpBuckets: { ulp0: number; ulp1To4: number; ulp5To100: number; ulpOver100: number };
    /** f32-depth-diff pixel count by triangle category. */
    depthDiffCategories: Record<string, number>;
    diffClassification: {
        rectBorderLine: number;
        triangleEdgeLine: number;
        degenerateTriangle: number;
        interiorFloatingPoint: number;
    };
    samples: IPc6DiffSample[];
    craftedChecks: Array<{
        name: string;
        pixelsClip: number;
        pixelsDiscard: number;
        equal: boolean;
    }>;
    craftedCaseDiffs: number;
    durationMs: number;
    verdict: {
        pixelSetEqual: boolean;
        depthEqualF32: boolean;
        boundaryEqual: boolean;
        craftedChecksEqual: boolean;
    };
}

interface IPc6Vertex {
    x: number;
    y: number;
    z: number;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** Deterministic mulberry32 PRNG so runs are reproducible from the seed. */
function createRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Signed edge value (twice the signed area analogue); positive on the inside. */
function orient2d(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
    return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

/** Top-left rule in the positive-inside y-down convention (WebGPU/D3D semantics). */
function isTopLeftEdge(dx: number, dy: number): boolean {
    return dy < 0 || (dy === 0 && dx > 0);
}

/** Shared borderline decision: strictly inside, or exactly on a top-left edge. */
function edgeKeepsCenter(e: number, dx: number, dy: number): boolean {
    return e > 0 || (e === 0 && isTopLeftEdge(dx, dy));
}

function f32Bits(value: number): number {
    f32Scratch[0] = value;
    return u32Scratch[0];
}

/** Distance between two depths in float32 ulps (ordered sign-magnitude mapping). */
function f32UlpDistance(a: number, b: number): number {
    const ab = f32Bits(a);
    const bb = f32Bits(b);
    const ao = ab >>> 31 === 1 ? -(ab & 0x7fffffff) : ab;
    const bo = bb >>> 31 === 1 ? -(bb & 0x7fffffff) : bb;
    return Math.abs(ao - bo);
}

/** One Sutherland-Hodgman half-plane pass over a convex polygon. */
function clipHalfPlane(
    poly: IPc6Vertex[],
    inside: (v: IPc6Vertex) => boolean,
    blend: (s: IPc6Vertex, e: IPc6Vertex) => IPc6Vertex
): IPc6Vertex[] {
    const out: IPc6Vertex[] = [];
    for (let i = 0; i < poly.length; i++) {
        const s = poly[i];
        const e = poly[(i + 1) % poly.length];
        const sIn = inside(s);
        const eIn = inside(e);
        if (eIn) {
            if (!sIn) out.push(blend(s, e));
            out.push(e);
        } else if (sIn) {
            out.push(blend(s, e));
        }
    }
    return out;
}

/**
 * Interpolates the cut point of edge s->e against the plane `axis = planeValue`. Only
 * called when s and e are on opposite sides, so the denominator cannot vanish. The plane
 * coordinate is snapped to the exact plane value so both paths compare border positions
 * bit-exactly.
 */
function blendCut(s: IPc6Vertex, e: IPc6Vertex, planeValue: number, axis: 0 | 1): IPc6Vertex {
    const sd = axis === 0 ? s.x - planeValue : s.y - planeValue;
    const ed = axis === 0 ? e.x - planeValue : e.y - planeValue;
    const t = sd / (sd - ed);
    const x = axis === 0 ? planeValue : s.x + (e.x - s.x) * t;
    const y = axis === 1 ? planeValue : s.y + (e.y - s.y) * t;
    const z = s.z + (e.z - s.z) * t;
    return { x, y, z };
}

function clipToRect(triangle: IPc6Triangle, rect: IPc6Rect): IPc6Vertex[] {
    let poly: IPc6Vertex[] = [
        { x: triangle.ax, y: triangle.ay, z: triangle.az },
        { x: triangle.bx, y: triangle.by, z: triangle.bz },
        { x: triangle.cx, y: triangle.cy, z: triangle.cz }
    ];
    poly = clipHalfPlane(
        poly,
        v => v.x >= rect.minX,
        (s, e) => blendCut(s, e, rect.minX, 0)
    );
    poly = clipHalfPlane(
        poly,
        v => v.x <= rect.maxX,
        (s, e) => blendCut(s, e, rect.maxX, 0)
    );
    poly = clipHalfPlane(
        poly,
        v => v.y >= rect.minY,
        (s, e) => blendCut(s, e, rect.minY, 1)
    );
    poly = clipHalfPlane(
        poly,
        v => v.y <= rect.maxY,
        (s, e) => blendCut(s, e, rect.maxY, 1)
    );
    return poly;
}

function signedArea2(poly: IPc6Vertex[]): number {
    let area2 = 0;
    for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        area2 += a.x * b.y - b.x * a.y;
    }
    return area2;
}

/**
 * Rasterizer A (clip path): rasterizes the clipped convex polygon with the shared
 * top-left rule. Zero-length edges (duplicate vertices after a cut) carry no constraint
 * and are skipped. The half-open rect test is re-applied per pixel so both paths use the
 * same containment predicate (it also absorbs float overshoot at the borders).
 */
function rasterizeClippedPolygon(
    poly: IPc6Vertex[],
    area2: number,
    rect: IPc6Rect,
    sink: (x: number, y: number, depth: number) => void
): number {
    const n = poly.length;
    if (n < 3) return 0;
    if (area2 === 0) return 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const v of poly) {
        if (v.x < minX) minX = v.x;
        if (v.x > maxX) maxX = v.x;
        if (v.y < minY) minY = v.y;
        if (v.y > maxY) maxY = v.y;
    }
    const xStart = Math.max(Math.ceil(minX), Math.ceil(rect.minX));
    const xEnd = Math.min(Math.floor(maxX), Math.ceil(rect.maxX) - 1);
    const yStart = Math.max(Math.ceil(minY), Math.ceil(rect.minY));
    const yEnd = Math.min(Math.floor(maxY), Math.ceil(rect.maxY) - 1);
    const dxs: number[] = new Array(n);
    const dys: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % n];
        dxs[i] = b.x - a.x;
        dys[i] = b.y - a.y;
    }
    let kept = 0;
    for (let y = yStart; y <= yEnd; y++) {
        for (let x = xStart; x <= xEnd; x++) {
            if (x < rect.minX || x >= rect.maxX || y < rect.minY || y >= rect.maxY) continue;
            let inside = true;
            for (let i = 0; i < n && inside; i++) {
                if (dxs[i] === 0 && dys[i] === 0) continue;
                const a = poly[i];
                const e = dxs[i] * (y - a.y) - dys[i] * (x - a.x);
                if (edgeKeepsCenter(e, dxs[i], dys[i])) continue;
                inside = false;
            }
            if (!inside) continue;
            let depth = Number.NaN;
            let bestArea = -1;
            // The GPU draws a clipped polygon as a fan of triangles from v0 and each
            // pixel is interpolated from the fan slice that CONTAINS it. Every vertex
            // depth lies on the same affine depth plane, so any containing slice
            // evaluates the same plane value; picking the containing slice keeps the
            // float64 evaluation well conditioned even when an early fan slice
            // degenerates to a sliver.
            for (let i = 1; i < n - 1; i++) {
                const a = poly[0];
                const b = poly[i];
                const c = poly[i + 1];
                const wA = orient2d(b.x, b.y, c.x, c.y, x, y);
                const wB = orient2d(c.x, c.y, a.x, a.y, x, y);
                const wC = orient2d(a.x, a.y, b.x, b.y, x, y);
                const sliceArea = wA + wB + wC;
                if (wA >= 0 && wB >= 0 && wC >= 0) {
                    depth = (wA * a.z + wB * b.z + wC * c.z) / sliceArea;
                    break;
                }
                if (sliceArea > bestArea) {
                    bestArea = sliceArea;
                    depth = (wA * a.z + wB * b.z + wC * c.z) / sliceArea;
                }
            }
            sink(x, y, depth);
            kept++;
        }
    }
    return kept;
}

/**
 * Rasterizer B (discard path): bounding-box rasterization of the whole triangle with the
 * shared top-left rule, keeping only pixel centers inside the half-open rect. The
 * triangle must be positively wound (runPc6 normalizes once, before both paths).
 */
function rasterizeTriangleDepthPlane(
    triangle: IPc6Triangle,
    rect: IPc6Rect,
    sink: (x: number, y: number, depth: number) => void
): number {
    const area = orient2d(
        triangle.ax,
        triangle.ay,
        triangle.bx,
        triangle.by,
        triangle.cx,
        triangle.cy
    );
    if (area <= 0) return -1; // -1: degenerate, nothing rasterized (GPU semantics)
    const minX = Math.ceil(Math.min(triangle.ax, triangle.bx, triangle.cx));
    const maxX = Math.floor(Math.max(triangle.ax, triangle.bx, triangle.cx));
    const minY = Math.ceil(Math.min(triangle.ay, triangle.by, triangle.cy));
    const maxY = Math.floor(Math.max(triangle.ay, triangle.by, triangle.cy));
    const xStart = Math.max(minX, Math.ceil(rect.minX));
    const xEnd = Math.min(maxX, Math.ceil(rect.maxX) - 1);
    const yStart = Math.max(minY, Math.ceil(rect.minY));
    const yEnd = Math.min(maxY, Math.ceil(rect.maxY) - 1);
    const dABx = triangle.bx - triangle.ax;
    const dABy = triangle.by - triangle.ay;
    const dBCx = triangle.cx - triangle.bx;
    const dBCy = triangle.cy - triangle.by;
    const dCAx = triangle.ax - triangle.cx;
    const dCAy = triangle.ay - triangle.cy;
    let kept = 0;
    for (let y = yStart; y <= yEnd; y++) {
        for (let x = xStart; x <= xEnd; x++) {
            const e1 = orient2d(triangle.ax, triangle.ay, triangle.bx, triangle.by, x, y);
            if (!edgeKeepsCenter(e1, dABx, dABy)) continue;
            const e2 = orient2d(triangle.bx, triangle.by, triangle.cx, triangle.cy, x, y);
            if (!edgeKeepsCenter(e2, dBCx, dBCy)) continue;
            const e3 = orient2d(triangle.cx, triangle.cy, triangle.ax, triangle.ay, x, y);
            if (!edgeKeepsCenter(e3, dCAx, dCAy)) continue;
            if (x < rect.minX || x >= rect.maxX || y < rect.minY || y >= rect.maxY) continue;
            // w(c) = e1, w(a) = e2, w(b) = e3; the weights sum to area.
            const depth = (e2 * triangle.az + e3 * triangle.bz + e1 * triangle.cz) / area;
            sink(x, y, depth);
            kept++;
        }
    }
    return kept;
}

function nextRect(random: () => number, config: IPc6Config): IPc6Rect {
    const size = config.pageSize;
    let minX = random() * 96;
    let maxX = size - random() * 96;
    let minY = random() * 96;
    let maxY = size - random() * 96;
    if (random() < 0.4) {
        // Integer-aligned rect: its borders fall exactly on pixel centers, the hard case.
        minX = Math.round(minX);
        maxX = Math.round(maxX);
        minY = Math.round(minY);
        maxY = Math.round(maxY);
    }
    if (maxX - minX < 8) maxX = minX + 8;
    if (maxY - minY < 8) maxY = minY + 8;
    return { minX, minY, maxX, maxY };
}

/**
 * Random triangle + rect generator. Depth is an affine plane z = A*x + B*y + C (the
 * "depth depends only on x, y" premise of an orthographic light projection); vertex
 * depths are evaluated from that one plane so both rasterizers interpolate the same
 * attribute. Winding is normalized to positive exactly once, before both paths see it.
 */
function nextTriangleAndRect(
    random: () => number,
    config: IPc6Config
): { triangle: IPc6Triangle; rect: IPc6Rect; category: string } {
    const size = config.pageSize;
    const lo = -config.margin;
    const hi = size + config.margin;
    const planeA = random() * 4 - 2;
    const planeB = random() * 4 - 2;
    const planeC = random() * 200 - 100;
    const rect = nextRect(random, config);
    const points: Array<[number, number]> = [];
    let category: string;
    const roll = random();
    if (roll < 0.1) {
        category = "degenerate";
        const baseX = lo + random() * (hi - lo);
        const baseY = lo + random() * (hi - lo);
        const kindRoll = random();
        if (kindRoll < 0.34) {
            points.push([baseX, baseY], [baseX, baseY], [baseX, baseY]);
        } else if (kindRoll < 0.67) {
            points.push(
                [baseX, baseY],
                [baseX, baseY],
                [baseX + random() * 20, baseY + random() * 20]
            );
        } else {
            const dirX = random() * 40 - 20;
            const dirY = random() * 40 - 20;
            const t1 = random();
            const t2 = random();
            points.push(
                [baseX, baseY],
                [baseX + dirX * t1, baseY + dirY * t1],
                [baseX + dirX * t2, baseY + dirY * t2]
            );
        }
    } else if (roll < 0.2) {
        category = "tiny";
        for (let i = 0; i < 3; i++) {
            points.push([lo + random() * (hi - lo), lo + random() * (hi - lo)]);
        }
        const centerX = points[0][0];
        const centerY = points[0][1];
        const scale = 0.0005 + random() * 1.5;
        for (let i = 1; i < 3; i++) {
            points[i] = [
                centerX + (points[i][0] - centerX) * scale,
                centerY + (points[i][1] - centerY) * scale
            ];
        }
    } else if (roll < 0.3) {
        category = "pixel-exact";
        // Integer coordinates: edges pass exactly through pixel centers, the measure-zero
        // cases where the top-left rule actually decides.
        for (let i = 0; i < 3; i++) {
            points.push([
                Math.round(lo + random() * (hi - lo)),
                Math.round(lo + random() * (hi - lo))
            ]);
        }
    } else if (roll < 0.45) {
        category = "edge-hugging";
        // Vertices snapped exactly onto rect border lines or page boundary lines so edges
        // lie on the borders where clip-rule and containment-rule must agree.
        const snapPool = [rect.minX, rect.maxX, rect.minY, rect.maxY, 0, size, size / 2];
        for (let i = 0; i < 3; i++) {
            const pick = snapPool[Math.floor(random() * snapPool.length)];
            const jitter = random() * (hi - lo);
            if (random() < 0.5) points.push([pick, lo + jitter]);
            else points.push([lo + jitter, pick]);
        }
    } else if (roll < 0.55) {
        category = "page-spanning";
        // Three consecutive corners of an expanded page square: the triangle crosses full
        // page boundary lines.
        const corners = [
            [-16, -16],
            [size + 16, -16],
            [size + 16, size + 16],
            [-16, size + 16]
        ];
        const start = Math.floor(random() * 4);
        for (let i = 0; i < 3; i++) {
            const corner = corners[(start + i) % 4];
            points.push([corner[0] + random() * 12 - 6, corner[1] + random() * 12 - 6]);
        }
    } else {
        category = "generic";
        for (let i = 0; i < 3; i++) {
            points.push([lo + random() * (hi - lo), lo + random() * (hi - lo)]);
        }
    }
    const depthAt = (p: [number, number]): number => planeA * p[0] + planeB * p[1] + planeC;
    const triangle: IPc6Triangle = {
        ax: points[0][0],
        ay: points[0][1],
        az: depthAt(points[0]),
        bx: points[1][0],
        by: points[1][1],
        bz: depthAt(points[1]),
        cx: points[2][0],
        cy: points[2][1],
        cz: depthAt(points[2])
    };
    const area = orient2d(
        triangle.ax,
        triangle.ay,
        triangle.bx,
        triangle.by,
        triangle.cx,
        triangle.cy
    );
    if (area < 0) {
        const bx = triangle.bx;
        const by = triangle.by;
        const bz = triangle.bz;
        triangle.bx = triangle.cx;
        triangle.by = triangle.cy;
        triangle.bz = triangle.cz;
        triangle.cx = bx;
        triangle.cy = by;
        triangle.cz = bz;
    }
    return { triangle, rect, category };
}

/** Deterministic handcrafted edge cases with known outcomes (rule-level self-check). */
function runCraftedChecks(): IPc6Report["craftedChecks"] {
    const cases: Array<{ name: string; triangle: IPc6Triangle; rect: IPc6Rect }> = [
        {
            name: "triangle exactly equal to the rect",
            triangle: { ax: 10, ay: 10, az: 1, bx: 20, by: 10, bz: 1, cx: 10, cy: 20, cz: 1 },
            rect: { minX: 10, minY: 10, maxX: 20, maxY: 20 }
        },
        {
            name: "pixel center on the bottom-right hypotenuse is excluded by both",
            triangle: { ax: 0, ay: 0, az: 0, bx: 8, by: 0, bz: 0, cx: 0, cy: 8, cz: 0 },
            rect: { minX: 0, minY: 0, maxX: 16, maxY: 16 }
        },
        {
            name: "pixel center on the left border line is kept by both",
            triangle: { ax: -4, ay: 0, az: 1, bx: 4, by: 0, bz: 1, cx: -4, cy: 8, cz: 1 },
            rect: { minX: -4, minY: 0, maxX: 8, maxY: 8 }
        },
        {
            name: "degenerate triangle keeps nothing in both",
            triangle: { ax: 2, ay: 2, az: 0, bx: 6, by: 6, bz: 0, cx: 10, cy: 10, cz: 0 },
            rect: { minX: 0, minY: 0, maxX: 16, maxY: 16 }
        },
        {
            name: "sub-pixel triangle without a covered center keeps nothing",
            triangle: { ax: 5.1, ay: 5.1, az: 0, bx: 5.6, by: 5.2, bz: 0, cx: 5.2, cy: 5.6, cz: 0 },
            rect: { minX: 0, minY: 0, maxX: 16, maxY: 16 }
        },
        {
            name: "single-pixel triangle keeps exactly that pixel in both",
            triangle: { ax: 3, ay: 3, az: 2, bx: 5, by: 3, bz: 2, cx: 3, cy: 5, cz: 2 },
            rect: { minX: 0, minY: 0, maxX: 16, maxY: 16 }
        }
    ];
    const out: IPc6Report["craftedChecks"] = [];
    for (const testCase of cases) {
        const clipPixels = new Map<number, number>();
        const discardPixels = new Map<number, number>();
        const key = (x: number, y: number): number => (y + 64) * 4096 + (x + 64);
        const poly = clipToRect(testCase.triangle, testCase.rect);
        if (poly.length >= 3) {
            const area2 = signedArea2(poly);
            if (area2 > 0) {
                rasterizeClippedPolygon(poly, area2, testCase.rect, (x, y, d) => {
                    clipPixels.set(key(x, y), d);
                });
            }
        }
        rasterizeTriangleDepthPlane(testCase.triangle, testCase.rect, (x, y, d) => {
            discardPixels.set(key(x, y), d);
        });
        let equal = clipPixels.size === discardPixels.size;
        if (equal) {
            for (const [k, dClip] of clipPixels) {
                const dDiscard = discardPixels.get(k);
                if (dDiscard === undefined || Math.fround(dClip) !== Math.fround(dDiscard)) {
                    equal = false;
                    break;
                }
            }
        }
        out.push({
            name: testCase.name,
            pixelsClip: clipPixels.size,
            pixelsDiscard: discardPixels.size,
            equal
        });
    }
    return out;
}

/** Runs the whole probe and returns the machine-readable report. */
export function runPc6(config: IPc6Config): IPc6Report {
    const start = performance.now();
    const random = createRandom(config.seed);
    const keyOffset = config.margin;
    const key = (x: number, y: number): number => (y + keyOffset) * 1024 + (x + keyOffset);
    const categories: Record<string, number> = {};
    const depthDiffCategories: Record<string, number> = {};
    let degenerateTriangles = 0;
    let clippedEmptyPolygons = 0;
    let pixelsClipTotal = 0;
    let pixelsDiscardTotal = 0;
    let pixelsShared = 0;
    let pixelSetDiffs = 0;
    let depthDiffsF32 = 0;
    let depthDiffsBelowF32 = 0;
    let maxUlpDiffF32 = 0;
    let ulp0 = 0;
    let ulp1To4 = 0;
    let ulp5To100 = 0;
    let ulpOver100 = 0;
    let boundaryPixelDiffs = 0;
    const classification = {
        rectBorderLine: 0,
        triangleEdgeLine: 0,
        degenerateTriangle: 0,
        interiorFloatingPoint: 0
    };
    const samples: IPc6DiffSample[] = [];
    for (let index = 0; index < config.triangleCount; index++) {
        const { triangle, rect, category } = nextTriangleAndRect(random, config);
        categories[category] = (categories[category] ?? 0) + 1;
        const clipPixels = new Map<number, number>();
        const discardPixels = new Map<number, number>();
        const poly = clipToRect(triangle, rect);
        let clipKept = 0;
        if (poly.length >= 3) {
            const area2 = signedArea2(poly);
            if (area2 > 0) {
                clipKept = rasterizeClippedPolygon(poly, area2, rect, (x, y, d) => {
                    clipPixels.set(key(x, y), d);
                });
            } else {
                clippedEmptyPolygons++;
            }
        }
        pixelsClipTotal += clipKept;
        const discardKept = rasterizeTriangleDepthPlane(triangle, rect, (x, y, d) => {
            discardPixels.set(key(x, y), d);
        });
        if (discardKept < 0) degenerateTriangles++;
        else pixelsDiscardTotal += discardKept;
        const isDegenerate = discardKept < 0;
        const onRectBorder = (x: number, y: number): boolean =>
            x === rect.minX || x === rect.maxX || y === rect.minY || y === rect.maxY;
        const onTriangleEdge = (x: number, y: number): boolean => {
            const e1 = orient2d(triangle.ax, triangle.ay, triangle.bx, triangle.by, x, y);
            const e2 = orient2d(triangle.bx, triangle.by, triangle.cx, triangle.cy, x, y);
            const e3 = orient2d(triangle.cx, triangle.cy, triangle.ax, triangle.ay, x, y);
            return e1 === 0 || e2 === 0 || e3 === 0;
        };
        const classify = (x: number, y: number, keptBy: IPc6DiffSample["keptBy"]): void => {
            const border = onRectBorder(x, y);
            const edge = onTriangleEdge(x, y);
            if (border) classification.rectBorderLine++;
            if (edge) classification.triangleEdgeLine++;
            if (isDegenerate) classification.degenerateTriangle++;
            if (!border && !edge && !isDegenerate) classification.interiorFloatingPoint++;
            boundaryPixelDiffs += border ? 1 : 0;
            if (samples.length < 20) {
                samples.push({
                    triangle: index,
                    category,
                    x,
                    y,
                    keptBy,
                    depthClip: clipPixels.get(key(x, y)) ?? null,
                    depthDiscard: discardPixels.get(key(x, y)) ?? null,
                    onRectBorderLine: border,
                    onTriangleEdgeLine: edge
                });
            }
        };
        for (const [k, dClip] of clipPixels) {
            const dDiscard = discardPixels.get(k);
            if (dDiscard !== undefined) {
                pixelsShared++;
                const fClip = Math.fround(dClip);
                const fDiscard = Math.fround(dDiscard);
                if (fClip !== fDiscard) {
                    depthDiffsF32++;
                    depthDiffCategories[category] = (depthDiffCategories[category] ?? 0) + 1;
                } else if (dClip !== dDiscard) {
                    depthDiffsBelowF32++;
                }
                const ulp = f32UlpDistance(fClip, fDiscard);
                if (ulp === 0) ulp0++;
                else if (ulp <= 4) ulp1To4++;
                else if (ulp <= 100) ulp5To100++;
                else ulpOver100++;
                if (ulp > maxUlpDiffF32) maxUlpDiffF32 = ulp;
            } else {
                pixelSetDiffs++;
                classify((k % 1024) - keyOffset, Math.floor(k / 1024) - keyOffset, "clip-only");
            }
        }
        for (const k of discardPixels.keys()) {
            if (!clipPixels.has(k)) {
                pixelSetDiffs++;
                classify((k % 1024) - keyOffset, Math.floor(k / 1024) - keyOffset, "discard-only");
            }
        }
    }
    const craftedChecks = runCraftedChecks();
    const craftedCaseDiffs = craftedChecks.filter(check => !check.equal).length;
    const durationMs = performance.now() - start;
    return {
        config,
        triangleCategories: categories,
        degenerateTriangles,
        clippedEmptyPolygons,
        pixelsClip: pixelsClipTotal,
        pixelsDiscard: pixelsDiscardTotal,
        pixelsShared,
        pixelSetDiffs,
        depthDiffsF32,
        depthDiffsBelowF32,
        maxUlpDiffF32,
        depthDiffUlpBuckets: { ulp0, ulp1To4, ulp5To100, ulpOver100 },
        depthDiffCategories,
        boundaryPixelDiffs,
        diffClassification: classification,
        samples,
        craftedChecks,
        craftedCaseDiffs,
        durationMs,
        verdict: {
            pixelSetEqual: pixelSetDiffs === 0,
            depthEqualF32: depthDiffsF32 === 0,
            boundaryEqual: boundaryPixelDiffs === 0,
            craftedChecksEqual: craftedCaseDiffs === 0
        }
    };
}
