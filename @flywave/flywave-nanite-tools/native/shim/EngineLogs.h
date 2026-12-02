/* EngineLogs.h —— shim：日志静默 */
#pragma once
#include "CoreTypes.h"

#define UE_LOGF(Category, Verbosity, Format, ...) ((void)0)
#define LOG_CRC(...) ((void)0)
