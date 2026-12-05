#!/bin/sh
# Build the UE builder-chain CLI (bin/nanite-dag).
# Sources:
#   ue/          verbatim UE 5.8.4 (MeshSimplifier, GraphPartitioner, Core
#                HashTable/BinaryHeap, NaniteUtilities TriangleUtil/MatrixUtil)
#   metis/       verbatim UE-packaged METIS 5.2.1 (+ upstream GKlib, UE build
#                config: asserts off via -DNDEBUG)
#   shim/        minimal UE Core shim (same include names, no algorithm edits)
#   nanite_build.{h,cpp}, nanite_dag.cpp, nanite_encode.{h,cpp}
#                FCluster/FClusterDAG triangle-path subset (line-referenced
#                excerpts, curves/voxels/assembly branches removed);
#                Encode-stage cluster constraints (RemoveDegenerateTriangles,
#                BuildMaterialRanges, ConstrainClusters, Verify)
#   nanite_dag_cli.cpp  binary IO + main
# Requires clang (C++17 + C99).
set -e
cd "$(dirname "$0")"

# METIS + GKlib objects (C99, UE config: asserts off)
for d in metis/GKlib/src metis/libmetis; do
  (cd $d && rm -f *.o && clang -std=c99 -O2 -w -DNDEBUG -I ../GKlib/include -I ../include -c *.c)
done

# Full link (C++17)
clang++ -std=c++17 -O2 -Wno-c++11-narrowing -w \
    -I shim -I ue -I metis/include \
    ue/MeshSimplify.cpp ue/Quadric.cpp ue/Containers/HashTable.cpp \
    ue/GraphPartitioner.cpp \
    nanite_build.cpp nanite_dag.cpp nanite_encode.cpp nanite_dag_cli.cpp \
    metis/libmetis/*.o metis/GKlib/src/*.o \
    -o bin/nanite-dag

# SimplifyTriangles standalone wrapper (level-only batch simplification)
clang++ -std=c++17 -O2 -Wno-c++11-narrowing -w \
    -I shim -I ue \
    ue/MeshSimplify.cpp ue/Quadric.cpp ue/Containers/HashTable.cpp \
    simplify_cli.cpp \
    -o bin/uesimplify

echo "built bin/nanite-dag + bin/uesimplify"
