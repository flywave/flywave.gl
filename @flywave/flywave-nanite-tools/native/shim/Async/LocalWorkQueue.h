/* LocalWorkQueue.h —— shim：单线程串行工作队列（存元素指针，UE 同款用法）。
 * 语义等价：UE 并行队列在单线程下退化为任务排空；PartitionStrict 尾部的
 * Ranges.Sort() 保证与并行版相同的确定性顺序。MakeYCombinator 同款自调用。 */
#pragma once

#include "CoreTypes.h"
#include <vector>
#include <utility>

template< typename Fn >
struct TYCombinator
{
    Fn F;
    template< typename... Args >
    void operator()(Args&&... ArgsList) { F(*this, std::forward<Args>(ArgsList)...); }
};

template< typename Fn >
TYCombinator<Fn> MakeYCombinator(Fn&& F) { return TYCombinator<Fn>{ std::forward<Fn>(F) }; }

template< typename T >
struct TLocalWorkQueue
{
    std::vector<T*> Pending;

    explicit TLocalWorkQueue(T* Initial) { Pending.push_back(Initial); }

    template< typename BodyType >
    void Run(BodyType&& Body)
    {
        // 串行排空：Body 同步执行并可能经 AddTask 追加子任务（UE 并行队列在
        // 单线程下的等价语义；结果顺序由 PartitionStrict 尾部 Ranges.Sort() 保证）
        while (!Pending.empty())
        {
            T* Item = Pending.back();
            Pending.pop_back();
            Body(Item);
        }
    }

    void AddTask(T* Item) { Pending.push_back(Item); }
    void AddWorkers(int32 Count) { (void)Count; }
};
