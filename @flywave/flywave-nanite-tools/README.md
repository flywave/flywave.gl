# @flywave/flywave-nanite-tools

Offline **Nanite virtual-geometry asset pipeline** for flywave.gl: converts a GLB
mesh into a cluster-LOD DAG asset (`.nanite.json` + `.nanite.bin` + `.p{i}.bin`
pages + textures) consumed by the runtime in
`@flywave/flywave-mapview/src/composing/nanite/`.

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
  (UE orchestrator), quantized paged encoding (v3), texture dilation.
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
# Build an asset (writes <outDir>/<name>.nanite.{json,bin}, pages, textures)
flywave-nanite-tools build tree.glb outDir --name tree --up-axis y

# Acceptance gates
flywave-nanite-tools verify outDir/tree.nanite.json
flywave-nanite-tools crack  outDir/tree.nanite.json tree.glb --up-axis y
flywave-nanite-tools stats  outDir/tree.nanite.json
```

`verify` checks DAG invariants (reachability, error monotonicity, cluster shape,
material topology, LOD data, sphere containment, page routing). `crack`
validates the UE invariant — every cross-cluster edge inside a set of camera
cuts must carry a face on both sides (single-cluster interior openings are
legal foliage-card coarsening, matching UE semantics).

Runtime consumption: point the example/app at the asset URL
(e.g. `flywave-examples/resources/nanite/tree.nanite.json` for the
`nanite-test` example).

## Offline containment audit

`nanite-dag` self-audits after Build: every group LOD sphere must contain all
its children's LOD spheres (UE invariant behind the cut's per-cluster decision).
Failures print as `[nanite-dag] containment ...` lines; `total fails=0` is the
expected steady state.
