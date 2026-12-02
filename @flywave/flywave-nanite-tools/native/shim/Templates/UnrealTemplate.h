/* UnrealTemplate.h —— shim：仅需 MoveTemp 语义 */
#pragma once
#include "CoreTypes.h"
#include <utility>

template< typename T >
constexpr T&& MoveTemp(T&& V)
{
    return static_cast<T&&>(V);
}
