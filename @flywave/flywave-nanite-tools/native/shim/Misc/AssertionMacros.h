/* AssertionMacros.h —— check/ensure 落地为 assert */
#pragma once

#include <cassert>
#include <cstdio>
#include <cstdlib>

#define check(expr)         assert(expr)
#define checkSlow(expr)     assert(expr)
#define checkf(expr, fmt, ...) assert(expr)
#define ensure(expr)        (!!(expr) || (fprintf(stderr, "ensure failed: %s\n", #expr), false))
#define ensureMsgf(expr, fmt, ...) (!!(expr) || (fprintf(stderr, "ensureMsgf failed: %s\n", #expr), false))
