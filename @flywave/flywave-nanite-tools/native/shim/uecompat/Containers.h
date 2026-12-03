/* Containers.h —— TArray / TInlineAllocator / TArray64 / TBitArray / MoveTemp shim。
 * 语义与 UE 对齐：Add/AddZeroed/AddUninitialized/Emplace/Reset/SetNum/Num/Find/Last。
 * AddUninitialized/AddZeroed 以 resize 实现（多归零一次，语义安全、量级一致）。 */
#pragma once

#include "CoreTypes.h"
#include <vector>
#include <cstdio>
#include <map>
#include <algorithm>
#include <utility>

template< uint32 N >
struct TInlineAllocator {};

struct FDefaultAllocator {};

/* UE EAllowShrinking（Pop/SetNumUninitialized 第二参） */
enum class EAllowShrinking
{
    Yes,
    No
};

template< typename T, typename Allocator = FDefaultAllocator >
class TArray
{
public:
    std::vector<T> Inner;

    TArray() = default;
    TArray(std::initializer_list<T> Init) : Inner(Init) {}

    int32 Num() const { return (int32)Inner.size(); }
    bool IsEmpty() const { return Inner.empty(); }
    T* GetData() { return Inner.data(); }
    const T* GetData() const { return Inner.data(); }
    T* data() { return Inner.data(); }
    const T* data() const { return Inner.data(); }

#ifdef NANITE_BOUNDS_DEBUG
    T& operator[](int32 I)
    {
        if (I < 0 || (size_t)I >= Inner.size())
        {
            fprintf(stderr, "[bounds] TArray OOB write idx=%d size=%zu\n", I, Inner.size());
            abort();
        }
        return Inner[(size_t)I];
    }
    const T& operator[](int32 I) const
    {
        if (I < 0 || (size_t)I >= Inner.size())
        {
            fprintf(stderr, "[bounds] TArray OOB read idx=%d size=%zu\n", I, Inner.size());
            abort();
        }
        return Inner[(size_t)I];
    }
#else
    T& operator[](int32 I) { return Inner[(size_t)I]; }
    const T& operator[](int32 I) const { return Inner[(size_t)I]; }
#endif

    auto begin() { return Inner.begin(); }
    auto end() { return Inner.end(); }
    auto begin() const { return Inner.begin(); }
    auto end() const { return Inner.end(); }

    int32 Add(const T& V) { Inner.push_back(V); return (int32)Inner.size() - 1; }
    int32 Add(T&& V) { Inner.push_back(std::move(V)); return (int32)Inner.size() - 1; }
    template< typename... Args >
    int32 Emplace(Args&&... ArgsList) { Inner.emplace_back(std::forward<Args>(ArgsList)...); return (int32)Inner.size() - 1; }
    int32 AddZeroed(int32 Count = 1) { Inner.resize(Inner.size() + (size_t)Count); return (int32)Inner.size() - Count; }
    int32 AddDefaulted(int32 Count = 1) { Inner.resize(Inner.size() + (size_t)Count); return (int32)Inner.size() - Count; }
    T& AddDefaulted_GetRef() { Inner.emplace_back(); return Inner.back(); }
    T& Add_GetRef(const T& V) { Inner.push_back(V); return Inner.back(); }
    int32 AddUninitialized(int32 Count = 1) { Inner.resize(Inner.size() + (size_t)Count); return (int32)Inner.size() - Count; }

    void Append(const TArray& Other) { Inner.insert(Inner.end(), Other.Inner.begin(), Other.Inner.end()); }
    void Append(const T* Data, int32 Count) { Inner.insert(Inner.end(), Data, Data + Count); }

    void Reset(int32 /*NewMax*/ = 0) { Inner.clear(); }
    void Empty(int32 /*NewMax*/ = 0) { Inner.clear(); }
    // UE TArray::Init(值, N)：填充重置（Cluster.cpp SimplifyTriangles 后的
    // ExternalEdges 必须零填充——SetNum 缩容保留旧字节，非 Locked 边残留
    // 旧旗标被当外边：堆外溢 + 邻接污染，Dracaena 装配模型 delta=40 实锤）
    void Init(T Value, int32 Count) { Inner.assign((size_t)Count, Value); }
    void SetNum(int32 N) { Inner.resize((size_t)N); }
    void SetNum(int32 N, EAllowShrinking) { Inner.resize((size_t)N); }
    void SetNumUninitialized(int32 N) { Inner.resize((size_t)N); }
    void SetNumUninitialized(int32 N, EAllowShrinking) { Inner.resize((size_t)N); }

    T& Last(int32 FromEnd = 0) { return Inner[Inner.size() - 1 - (size_t)FromEnd]; }
    const T& Last(int32 FromEnd = 0) const { return Inner[Inner.size() - 1 - (size_t)FromEnd]; }

    int32 Find(const T& V) const
    {
        for (size_t i = 0; i < Inner.size(); i++)
            if (Inner[i] == V) return (int32)i;
        return INDEX_NONE;
    }
    bool Contains(const T& V) const { return Find(V) != INDEX_NONE; }
    bool IsValidIndex(int32 I) const { return I >= 0 && I < (int32)Inner.size(); }
    void Reserve(int32 N) { Inner.reserve((size_t)N); }

    template< typename T2 >
    int32 AddUnique(T2&& V)
    {
        for (size_t i = 0; i < Inner.size(); i++)
            if (Inner[i] == V) return (int32)i;
        return Add(std::forward<T2>(V));
    }
    void SetNumZeroed(int32 N) { Inner.resize((size_t)N); }
    void Push(const T& V) { Inner.push_back(V); }
    T Pop(EAllowShrinking = EAllowShrinking::Yes) { T V = std::move(Inner.back()); Inner.pop_back(); return V; }
    T Pop() { T V = std::move(Inner.back()); Inner.pop_back(); return V; }

    void RemoveAt(int32 I, int32 Count = 1)
    {
        Inner.erase(Inner.begin() + I, Inner.begin() + I + Count);
    }
    bool RemoveSingle(const T& V)
    {
        for (size_t i = 0; i < Inner.size(); i++)
        {
            if (Inner[i] == V) { Inner.erase(Inner.begin() + i); return true; }
        }
        return false;
    }
    void SwapValues(int32 A, int32 B) { std::swap(Inner[(size_t)A], Inner[(size_t)B]); }
    void Sort() { std::sort(Inner.begin(), Inner.end()); }

    /* std naming compatibility aliases (ported statements may keep UE or std spelling) */
    void push_back(const T& V) { Inner.push_back(V); }
    void push_back(T&& V) { Inner.push_back(std::move(V)); }
    template< typename... Args >
    void emplace_back(Args&&... ArgsList) { Inner.emplace_back(std::forward<Args>(ArgsList)...); }
    void reserve(size_t N) { Inner.reserve(N); }
    void resize(size_t N) { Inner.resize(N); }
    void clear() { Inner.clear(); }
    size_t size() const { return Inner.size(); }
    T& back() { return Inner.back(); }
    const T& back() const { return Inner.back(); }
};

template< typename T >
using TArray64 = TArray<T>;

/* TBitArray：简化器只用 Init/下标读写（TriRemoved / EdgeQuadricsValid / TriVisited） */
class TBitArrayAllocatorDummy {};

template< typename Allocator = FDefaultAllocator >
class TBitArray
{
public:
    std::vector<uint32> Words;
    int32 NumBitsValue = 0;

    TBitArray() = default;
    explicit TBitArray(bool Value, int32 InNumBits) { Init(Value, InNumBits); }

    void Init(bool Value, int32 InNumBits)
    {
        NumBitsValue = InNumBits;
        Words.assign(((size_t)InNumBits + 31) / 32, Value ? 0xffffffffu : 0u);
    }
    int32 Num() const { return NumBitsValue; }
    bool operator[](int32 I) const { return (Words[(size_t)I >> 5] >> (I & 31)) & 1u; }
    void Set(int32 I, bool Value)
    {
        if (Value) Words[(size_t)I >> 5] |= 1u << (I & 31);
        else Words[(size_t)I >> 5] &= ~(1u << (I & 31));
    }
    struct BitProxy
    {
        TBitArray& Arr; int32 I;
        BitProxy& operator=(bool V) { Arr.Set(I, V); return *this; }
        operator bool() const { return (Arr.Words[(size_t)I >> 5] >> (I & 31)) & 1u; }
    };
    BitProxy operator[](int32 I) { return BitProxy{ *this, I }; }
};

/* UE TConstSetBitIterator：正序遍历置位下标（ShrinkVoxelTriangles 用） */
template< typename Allocator = FDefaultAllocator >
class TConstSetBitIterator
{
public:
    explicit TConstSetBitIterator(const TBitArray<Allocator>& InArray, int32 StartIndex = 0)
        : Array(InArray), Index(StartIndex)
    {
        SeekNext();
    }

    explicit operator bool() const { return Index < Array.Num(); }
    TConstSetBitIterator& operator++() { ++Index; SeekNext(); return *this; }
    int32 GetIndex() const { return Index; }

private:
    void SeekNext()
    {
        while (Index < Array.Num() && !Array[Index]) ++Index;
    }

    const TBitArray<Allocator>& Array;
    int32 Index;
};

/* ---------- UE Core 容器/工具 shim（GraphPartitioner / DAG 移植面） ---------- */

#include <atomic>
#include <functional>
#include <cmath>

/* TAtomic */
template< typename T >
struct TAtomic
{
    std::atomic<T> Value;
    TAtomic(T Initial = T(0)) : Value(Initial) {}
    TAtomic(const TAtomic&) = delete;
    TAtomic& operator=(const TAtomic& Other)
    {
        Value.store(Other.Value.load());
        return *this;
    }
    TAtomic& operator=(T V)
    {
        Value.store(V);
        return *this;
    }
    T Add(T V) { return Value.fetch_add(V) + V; }
    TAtomic& operator++() { Value.fetch_add(T(1)); return *this; }
    T operator++(int) { return Value.fetch_add(T(1)); }
    operator T() const { return Value.load(); }
};

/* TConstArrayView：只读数组视图 */
template< typename T >
class TConstArrayView
{
public:
    TConstArrayView() : Data(nullptr), N(0) {}
    TConstArrayView(const T* InData, int32 InNum) : Data(InData), N(InNum) {}
    template< typename U, typename AllocT >
    TConstArrayView(const TArray<U, AllocT>& Arr) : Data(Arr.GetData()), N(Arr.Num()) {}
    int32 Num() const { return N; }
    bool IsEmpty() const { return N == 0; }
    const T& operator[](int32 I) const { return Data[I]; }
private:
    const T* Data;
    int32 N;
};

/* RadixSort32(Destination, Source, Num, GetKey)：LSD 8 位×4 趟稳定基数排序。
 * 语义与 UE Core 的 RadixSort32 一致（按 32 位 key 稳定排序，写回 Destination）。 */
template< typename T, typename FGetKey >
inline void RadixSort32(T* Destination, T* Source, int32 Num, FGetKey GetKey)
{
    if (Num <= 1) { for (int32 i = 0; i < Num; i++) Destination[i] = Source[i]; return; }
    uint32 Keys[4][256];
    memset(Keys, 0, sizeof(Keys));
    for (int32 i = 0; i < Num; i++)
    {
        uint32 K = (uint32)GetKey(Source[i]);
        ++Keys[0][(K >> 0) & 0xff];
        ++Keys[1][(K >> 8) & 0xff];
        ++Keys[2][(K >> 16) & 0xff];
        ++Keys[3][(K >> 24) & 0xff];
    }
    bool UseSrc[4];
    for (int32 P = 0; P < 4; P++)
    {
        uint32 Total = 0;
        for (int32 B = 0; B < 256; B++) { uint32 C = Keys[P][B]; Keys[P][B] = Total; Total += C; }
        UseSrc[P] = (P & 1) == 0;
    }
    T* Src = Source;
    T* Dst = Destination;
    for (int32 P = 0; P < 4; P++)
    {
        for (int32 i = 0; i < Num; i++)
        {
            uint32 K = (uint32)GetKey(Src[i]);
            Dst[Keys[P][(K >> (P * 8)) & 0xff]++] = Src[i];
        }
        std::swap(Src, Dst);
    }
    // 4 趟后落在 Src（=初始 Destination）——若奇数趟翻转了缓冲，结果已在 Destination
    if (Src != Destination)
    {
        for (int32 i = 0; i < Num; i++) Destination[i] = Src[i];
    }
}

/* TSparseMultiMap 最小面：AddUnique（去重加对）+ CreateKeyIterator（按键遍历值）。
 * 只承载 GraphPartitioner 的 LocalityLinks 用法（Num/AddUnique/CreateKeyIterator）。 */
template< typename KeyT, typename ValueT >
class TSparseMultiMap
{
public:
    using PairT = std::pair<KeyT, ValueT>;
    using PairList = std::vector<PairT>;
    using KeyIndex = std::map<KeyT, std::vector<size_t>>;

    int32 Num() const { return (int32)Pairs.size(); }
    void AddUnique(uint32 Key, uint32 Value)
    {
        auto It = Index.find(Key);
        if (It != Index.end())
        {
            for (size_t Slot : It->second)
            {
                if (Pairs[Slot].second == Value) return;
            }
            It->second.push_back(Pairs.size());
        }
        else
        {
            Index[Key] = { Pairs.size() };
        }
        Pairs.emplace_back(Key, Value);
    }
    struct FKeyIterator
    {
        const TSparseMultiMap* Map = nullptr;
        KeyT Key = KeyT(0);
        size_t SlotPos = 0;
        explicit operator bool() const
        {
            return Map && SlotPos < Map->SlotCount(Key);
        }
        FKeyIterator& operator++()
        {
            ++SlotPos;
            return *this;
        }
        ValueT Value() const { return Map->Pairs[Map->SlotsForKey(Key)[SlotPos]].second; }
    private:
        friend class TSparseMultiMap;
        explicit FKeyIterator(const TSparseMultiMap* InMap, KeyT InKey)
            : Map(InMap), Key(InKey), SlotPos(0) {}
    };
    FKeyIterator CreateKeyIterator(KeyT Key) const
    {
        return FKeyIterator(this, Key);
    }
    TSparseMultiMap() = default;
    TSparseMultiMap(const TSparseMultiMap&) = delete;
    TSparseMultiMap& operator=(const TSparseMultiMap&) = delete;

private:
    friend struct FKeyIterator;
    size_t SlotCount(KeyT Key) const
    {
        auto It = Index.find(Key);
        return It == Index.end() ? 0 : It->second.size();
    }
    const std::vector<size_t>& SlotsForKey(KeyT Key) const
    {
        static const std::vector<size_t> Empty;
        auto It = Index.find(Key);
        return It == Index.end() ? Empty : It->second;
    }
    PairList Pairs;
    KeyIndex Index;
};

/* TMap 最小面（FindAdjacentClusters 的邻接表） */
template< typename KeyT, typename ValueT >
class TMap
{
public:
    ValueT& FindOrAdd(const KeyT& K)
    {
        auto It = Inner.find(K);
        if (It == Inner.end()) It = Inner.emplace(K, ValueT{}).first;
        return It->second;
    }
    ValueT* Find(const KeyT& K)
    {
        auto It = Inner.find(K);
        return It == Inner.end() ? nullptr : &It->second;
    }
    auto begin() { return Inner.begin(); }
    auto end() { return Inner.end(); }
    auto begin() const { return Inner.begin(); }
    auto end() const { return Inner.end(); }
    int32 Num() const { return (int32)Inner.size(); }

    ValueT& FindOrAdd(const KeyT& K, const ValueT& DefaultValue)
    {
        auto It = Inner.find(K);
        if (It == Inner.end()) It = Inner.emplace(K, DefaultValue).first;
        return It->second;
    }
    const ValueT* FindChecked(const KeyT& K) const
    {
        auto It = Inner.find(K);
        return It == Inner.end() ? nullptr : &It->second;
    }
    template< typename LessFunc >
    void KeySort(LessFunc&& Less)
    {
        std::vector<std::pair<KeyT, ValueT>> Sorted(Inner.begin(), Inner.end());
        std::sort(Sorted.begin(), Sorted.end(),
            [&Less](const std::pair<KeyT, ValueT>& A, const std::pair<KeyT, ValueT>& B)
            {
                return Less(A.first, B.first);
            });
        Inner.clear();
        for (auto& KV : Sorted) Inner.emplace(KV.first, KV.second);
    }
private:
    std::map<KeyT, ValueT> Inner;
};

/* TMultiMap 最小面（TriangleUtil FAdjacency::Extended：AddUnique + CreateConstKeyIterator） */
template< typename KeyT, typename ValueT >
class TMultiMap
{
public:
    int32 Num() const { return (int32)Pairs.size(); }
    void AddUnique(KeyT Key, ValueT Value)
    {
        auto It = Index.find(Key);
        if (It != Index.end())
        {
            for (size_t Slot : It->second)
            {
                if (Pairs[Slot].second == Value) return;
            }
            It->second.push_back(Pairs.size());
        }
        else
        {
            Index[Key] = { Pairs.size() };
        }
        Pairs.emplace_back(Key, Value);
    }
    struct FConstKeyIterator
    {
        const TMultiMap* Map = nullptr;
        KeyT Key = KeyT(0);
        size_t SlotPos = 0;
        explicit operator bool() const { return Map && SlotPos < Map->SlotCount(Key); }
        FConstKeyIterator& operator++() { ++SlotPos; return *this; }
        ValueT Value() const { return Map->Pairs[Map->SlotsForKey(Key)[SlotPos]].second; }
    private:
        friend class TMultiMap;
        FConstKeyIterator(const TMultiMap* InMap, KeyT InKey) : Map(InMap), Key(InKey), SlotPos(0) {}
    };
    FConstKeyIterator CreateConstKeyIterator(KeyT Key) const { return FConstKeyIterator(this, Key); }

private:
    size_t SlotCount(KeyT Key) const
    {
        auto It = Index.find(Key);
        return It == Index.end() ? 0 : It->second.size();
    }
    const std::vector<size_t>& SlotsForKey(KeyT Key) const
    {
        static const std::vector<size_t> Empty;
        auto It = Index.find(Key);
        return It == Index.end() ? Empty : It->second;
    }
    std::vector<std::pair<KeyT, ValueT>> Pairs;
    std::map<KeyT, std::vector<size_t>> Index;
};

/* TPair 最小面（非流形边排序用） */
template< typename KeyT, typename ValueT >
struct TPair
{
    KeyT Key;
    ValueT Value;
    TPair() = default;
    TPair(const KeyT& InKey, const ValueT& InValue) : Key(InKey), Value(InValue) {}
    bool operator<(const TPair& Other) const
    {
        if (!(Key < Other.Key) && !(Other.Key < Key)) return Value < Other.Value;
        return Key < Other.Key;
    }
};
