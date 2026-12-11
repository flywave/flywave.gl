# @flywave/flywave-nanite-tools

Offline **Nanite virtual-geometry asset pipeline** for flywave.gl: converts a GLB
mesh into a cluster-LOD DAG asset packaged as **one v4 `.nanite` container**
(manifest + structure + vertex pages + textures) consumed by the runtime in
`@flywave/flywave-mapview/src/composing/nanite/`.

The legacy v3 loose layout (`.nanite.json` + `.nanite.bin` + `.p{i}.bin` pages +
sibling textures) is **no longer supported by the runtime**; it is only accepted
by `flywave-nanite pack` as a one-time migration source.

The simplification core is a **verbatim C++ port of UE 5.8.4's FMeshSimplifier**
(`Engine/Source/Developer/MeshSimplifier`, tag `5.8.4-release`) wrapped by a
line-for-line port of `NaniteBuilder`'s `FCluster::SimplifyTriangles` shell
(UV-mirror material bits, float-exponent position scaling, attribute weights,
external-edge position locks, `EdgeWeight = 2.0`). The grouping/reduction
orchestration in `src/build/dag.ts` mirrors `FClusterDAG::ReduceGroup`
(position-hash vertex weld, external-edge locks, `ParentLODError =
max(childError, simplifyError)`). Cluster partitioning uses meshoptimizer
(pre-existing Phase-A decision, filling `SplitCluster`'s role).

## Layout

- `src/build/` — offline pipeline: GLB parsing, leaf clustering, DAG reduction
  (UE orchestrator), quantized paged encoding, texture dilation and the v4
  container writer.
- `src/runtime/` — CPU-side cut / watertightness (crack) validators used by the
  CLI acceptance gates. The authoritative browser runtime lives in
  `flywave-mapview/src/composing/nanite/`; this copy is offline-only.
- `native/` — the UE C++ port:
  - `ue/` — verbatim UE sources (MeshSimplifier, Quadric, Core HashTable /
    BinaryHeap, MeshUtilitiesCommon DisjointSet, NaniteUtilities MatrixUtil)
    extracted at tag `5.8.4-release`.
  - `shim/` — minimal UE Core shim headers (same include names, algorithm files
    unchanged) so the verbatim sources compile standalone.
  - `simplify_cli.cpp` — the `FCluster::SimplifyTriangles` shell + batched
    per-level binary I/O (one process call per DAG level).
  - `bin/uesimplify` — built binary (gitignored; see below).

## Build

```sh
# 1. UE simplifier binary (clang++ / C++17)
pnpm --filter @flywave/flywave-nanite-tools run build:simplifier

# 2. TypeScript
pnpm --filter @flywave/flywave-nanite-tools run build
```

## Usage

```sh
# Build an asset: writes exactly one <outDir>/<name>.nanite (textures embedded)
flywave-nanite-tools build tree.glb outDir --name tree --up-axis y

# Acceptance gates (container only)
flywave-nanite-tools verify outDir/tree.nanite
flywave-nanite-tools crack  outDir/tree.nanite tree.glb --up-axis y
flywave-nanite-tools stats  outDir/tree.nanite
```

## Single-file container (v4, `.nanite`)

One GLB produces one `.nanite` file with a header + table of contents; the
runtime reads only the blocks it needs through HTTP Range requests. Loose files
(manifest JSON, structure bin, pages, sibling textures) are no longer accepted by
the runtime.

```sh
# Migrate an existing v3 asset without rebuilding the GLB (textures embedded)
flywave-nanite-tools pack outDir/tree.nanite.json outDir/tree.nanite
```

`pack` is the only command that reads the old v3 loose layout; it exists solely
for migration. `build`/`pack` always embed textures — there is no external-texture
mode.

Layout (little-endian, 4096-byte payload alignment): 64-byte header
(magic `FWNANITE`, version, flags, TOC offset/size), 40-byte TOC entries
(`kind` = manifest/structure/page/texture, `index`, `codec`, absolute
`offset`/`bytes`), then manifest JSON, structure bin, vertex pages and textures.
The manifest keeps the v3 section offsets (relative to the structure block), so
the runtime's `NaniteResource` is unchanged.

Runtime behavior (`NaniteContainer.ts`):

- `bytes=0-65535` fetches header + TOC + manifest; structure is fetched once;
  pages are fetched on demand (coarse→fine / `streamingOrder`); embedded
  textures are fetched lazily and decoded through a Blob URL + `Image`.
- Raw page bytes are dropped after decode.
- Any URL that is not a `.nanite` container is rejected by the runtime; use
  `pack` to migrate old assets.
- Servers that ignore `Range` (HTTP 200) fall back to one full download and warn
  once. Production hosts must return `206` + `Content-Range`; serve the file
  with `Content-Encoding: identity` (compression changes the byte offsets).


`verify` checks DAG invariants (reachability, error monotonicity, cluster shape,
material topology, LOD data, sphere containment, page routing). `crack`
validates the UE invariant — every cross-cluster edge inside a set of camera
cuts must carry a face on both sides (single-cluster interior openings are
legal foliage-card coarsening, matching UE semantics).

Runtime consumption: point the example/app at the single-file container URL
(e.g. `flywave-examples/resources/nanite/tree.nanite` for the `nanite-test`
example).

## Offline containment audit

`nanite-dag` self-audits after Build: every group LOD sphere must contain all
its children's LOD spheres (UE invariant behind the cut's per-cluster decision).
Failures print as `[nanite-dag] containment ...` lines; `total fails=0` is the
expected steady state.
