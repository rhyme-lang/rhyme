// Rhyme C value runtime.
//
// The JS backend (src/simple-runtime.js) is the reference semantics: what a
// query computes here must match what it computes there. The API need not
// mirror rt.* function by function -- an rt helper may become a C-natural
// primitive plus emitted code, e.g. rt.stateful.update is a store through
// rh_slot. Where results could differ -- numeric coercion, number to string
// conversion, null -- this file follows JavaScript, because the test corpus
// compares output against the JS backend.
//
// Deliberate divergences from JS:
// - array indices are integer keys (0, 1, ...), not the strings "0", "1", ...
//   that for-in and Object.entries produce -- for arrays, and for the
//   index-like names of objects (see map keys)
// - objects keep plain insertion order; JS moves integer-like keys first
// - a path slot whose key is undefined is not created (JS writes the key
//   "undefined")
// - the sum reducer adds numerically; JS concatenates a numeric string onto
//   the running sum
// - writing below a borrowed input object writes into a copy of it; JS
//   mutates the input in place. The same for a typed table reached from
//   boxed code (see typed tables)
// - doubles in the printed result use C's %.17g, not JS's shortest form:
//   0.1 prints as 0.10000000000000001, 1e20 as 1e+20. Same value when parsed
//   back (zero, -0 included, prints as 0, as in JS); different text.
//
// Values are a tagged union. Data read from an input document is BORROWED from
// the yyjson document (tag RH_JSON), read into memory once at load, so
// reading values out of it copies nothing;
// computed values are native. Everything allocated here comes from a bump
// arena that is never freed until the process exits.

#ifndef RHYME_RT_H
#define RHYME_RT_H

#include <float.h>
#include <math.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "yyjson.h"

// ----- inlining -----
//
// Generated code is one main() whose inner loops call the runtime per row:
// a loop step (rh_jit_next_*), field reads (rh_jget, rh_j_<type>), table
// lookups (rh_tab_put_*, rh_tab_find_*). The compiler inlines by size, and
// main() is large, so it leaves some of those as calls when their bodies
// carry rare paths -- an error report, an index build, a table's growth.
// So the per-row functions are RH_HOT, always inlined, and kept small: their
// rare paths are RH_OUT_OF_LINE functions, and a schema violation, which
// ends the program, RH_FAIL.
#if defined(__GNUC__) || defined(__clang__)
#define RH_HOT static inline __attribute__((always_inline))
#define RH_OUT_OF_LINE static inline __attribute__((noinline))
#define RH_FAIL static inline __attribute__((noinline, cold, noreturn))
#else
#define RH_HOT static inline
#define RH_OUT_OF_LINE static inline
#define RH_FAIL static inline
#endif

// ----- arena -----

typedef struct rh_chunk {
  struct rh_chunk *next;
  size_t used, cap;
  char data[];
} rh_chunk;

typedef struct { rh_chunk *head; } rh_arena;

static rh_arena rh_mem = {0};

#define RH_CHUNK_MIN (1 << 20)

static inline void *rh_alloc(size_t n) {
  // sizes round up to 16 bytes; blocks are 8-byte aligned (data sits at
  // offset 24 of its chunk), which is all rh_val needs
  n = (n + 15) & ~(size_t)15;
  rh_chunk *c = rh_mem.head;
  if (!c || c->cap - c->used < n) {
    size_t cap = n > RH_CHUNK_MIN ? n : RH_CHUNK_MIN;
    c = (rh_chunk *)malloc(sizeof(rh_chunk) + cap);
    if (!c) {
      fprintf(stderr, "rhyme: out of memory\n");
      exit(1);
    }
    c->next = rh_mem.head;
    c->used = 0;
    c->cap = cap;
    rh_mem.head = c;
  }
  void *p = c->data + c->used;
  c->used += n;
  return p;
}

// ----- values -----

enum {
  RH_UNDEF = 0,
  RH_NULL, // JSON null: a present value, unlike undefined
  RH_BOOL,
  RH_I64,
  RH_F64,
  RH_STR,
  RH_JSON, // borrowed from an input document
  RH_ARR,
  RH_MAP,
  RH_TAB, // a typed table (see typed tables), viewed as an object
  RH_ROW, // a record at a position of a typed table, viewed as an object:
          // u.tab the table, len the position (see typed tables)
};

typedef struct {
  const char *ptr;
  uint32_t len;
} rh_str;

struct rh_arr;
struct rh_map;
struct rh_tab;

// 16 bytes: a string's length sits in the padding after the tag, so the
// payload is a single word. Arrays and maps keep their count in the heap
// struct instead -- it changes as they grow, and every copy of the rh_val
// shares the pointer.
typedef struct {
  uint8_t tag;
  uint32_t len; // RH_STR: byte length
  union {
    bool b;
    int64_t i64;
    double f64;
    const char *str; // RH_STR
    yyjson_val *json;
    struct rh_arr *arr;
    struct rh_map *map;
    struct rh_tab *tab;
  } u;
} rh_val;

_Static_assert(sizeof(rh_val) == 16, "rh_val should be two words");

static inline rh_str rh_val_str(rh_val v) {
  rh_str s = {v.u.str, v.len};
  return s;
}

// the missing string: rh_str is missing as a NULL pointer
static const rh_str rh_no_str = {NULL, 0};

// the string of a JSON string node -- a value or a member name -- borrowed
// from its document
static inline rh_str rh_jstr(yyjson_val *j) {
  rh_str s = {yyjson_get_str(j), (uint32_t)yyjson_get_len(j)};
  return s;
}

// the largest integer a double holds exactly and contiguously, 2^53 - 1
#define RH_MAX_SAFE 9007199254740991.0
// array indices are below this, 2^32 - 1, as in JS
#define RH_INDEX_LIMIT 4294967295LL

static const rh_val rh_undef = {RH_UNDEF, 0, {0}};
static const rh_val rh_null = {RH_NULL, 0, {0}};

static inline bool rh_is_undef(rh_val v) { return v.tag == RH_UNDEF; }

static inline rh_val rh_bool(bool b) {
  rh_val v = {RH_BOOL, 0, {0}};
  v.u.b = b;
  return v;
}
static inline rh_val rh_i64(int64_t i) {
  rh_val v = {RH_I64, 0, {0}};
  v.u.i64 = i;
  return v;
}
static inline rh_val rh_f64(double d) {
  rh_val v = {RH_F64, 0, {0}};
  v.u.f64 = d;
  return v;
}
static inline rh_val rh_strv(const char *p, uint32_t n) {
  rh_val v = {RH_STR, n, {0}};
  v.u.str = p;
  return v;
}
static inline rh_val rh_jsonv(yyjson_val *j) {
  if (!j) return rh_undef;
  rh_val v = {RH_JSON, 0, {0}};
  v.u.json = j;
  return v;
}

// Boxing of typed values (the unboxed representations of src/cnew/value.js).
// A u64 above INT64_MAX does not fit the i64 tag and becomes a double, as in
// rh_pure_convert_u64.
static inline rh_val rh_u64v(uint64_t u) {
  return u > INT64_MAX ? rh_f64((double)u) : rh_i64((int64_t)u);
}
// an unboxed string; a NULL pointer is a missing one
static inline rh_val rh_box_str(rh_str s) {
  return s.ptr ? rh_strv(s.ptr, s.len) : rh_undef;
}

// Project a borrowed JSON scalar into a native tag. Containers stay RH_JSON so
// that reading them remains zero-copy; only leaves are unwrapped.
static inline rh_val rh_unwrap(rh_val v) {
  if (v.tag != RH_JSON) return v;
  yyjson_val *j = v.u.json;
  switch (yyjson_get_type(j)) {
    case YYJSON_TYPE_NULL: return rh_null;
    case YYJSON_TYPE_BOOL: return rh_bool(yyjson_get_bool(j));
    case YYJSON_TYPE_NUM:
      if (yyjson_get_subtype(j) == YYJSON_SUBTYPE_REAL) return rh_f64(yyjson_get_real(j));
      if (yyjson_get_subtype(j) == YYJSON_SUBTYPE_UINT) return rh_u64v(yyjson_get_uint(j));
      return rh_i64(yyjson_get_sint(j));
    case YYJSON_TYPE_STR:
      return rh_box_str(rh_jstr(j));
    default: return v; // arr / obj stay borrowed
  }
}

static inline bool rh_is_null(rh_val v) {
  return v.tag == RH_NULL || (v.tag == RH_JSON && yyjson_is_null(v.u.json));
}

// null or undefined: what JS's `??` and `??=` test for
static inline bool rh_is_nullish(rh_val v) {
  return rh_is_undef(v) || rh_is_null(v);
}

static inline bool rh_is_arr(rh_val v) {
  return v.tag == RH_ARR || (v.tag == RH_JSON && yyjson_is_arr(v.u.json));
}
static inline bool rh_is_obj(rh_val v) {
  return v.tag == RH_MAP || v.tag == RH_TAB || v.tag == RH_ROW || (v.tag == RH_JSON && yyjson_is_obj(v.u.json));
}

// ----- string helpers -----

static inline bool rh_str_eq(rh_str a, rh_str b) {
  return a.len == b.len && memcmp(a.ptr, b.ptr, a.len) == 0;
}

// Borrow a string that already lives long enough (a literal, the input
// document, or the arena). rh_str never owns its bytes.
static inline rh_str rh_str_lit(const char *p, uint32_t n) {
  rh_str s = {p, n};
  return s;
}

// concat on strings; missing if either is
static inline rh_str rh_str_concat(rh_str a, rh_str b) {
  if (!a.ptr || !b.ptr) return rh_no_str;
  char *d = (char *)rh_alloc(a.len + b.len + 1);
  memcpy(d, a.ptr, a.len);
  memcpy(d + a.len, b.ptr, b.len);
  d[a.len + b.len] = 0;
  return rh_str_lit(d, a.len + b.len);
}

// murmur3's 64-bit finalizer: mixes every input bit into the low bits a
// power-of-two table masks off -- for dense integer keys and pointers
static inline uint64_t rh_mix64(uint64_t x) {
  x ^= x >> 33; x *= 0xff51afd7ed558ccdULL;
  x ^= x >> 33; x *= 0xc4ceb9fe1a85ec53ULL;
  x ^= x >> 33;
  return x;
}

// djb2 over the bytes, then mixed: djb2 alone keeps structured keys --
// "user_1", "user_2", ... -- nearly consecutive in its low bits, which a
// power-of-two index masks off, so linear probing piles them into long runs
static inline unsigned long rh_hash_str(const char *s, uint32_t n) {
  unsigned long h = 5381;
  for (uint32_t i = 0; i < n; i++) h = ((h << 5) + h) + (unsigned char)s[i];
  return (unsigned long)rh_mix64(h);
}

// Decode the UTF-8 code point at s[i]; *len gets its byte length. Malformed
// bytes decode as themselves, one byte each.
static inline uint32_t rh_utf8_at(const char *s, uint32_t n, uint32_t i, uint32_t *len) {
  unsigned char c = (unsigned char)s[i];
  uint32_t l = c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 1;
  if (i + l > n) l = 1;
  if (l == 1) { *len = 1; return c; }
  uint32_t cp = c & (0x7f >> l);
  for (uint32_t k = 1; k < l; k++) cp = (cp << 6) | ((unsigned char)s[i + k] & 0x3f);
  *len = l;
  return cp;
}

// The first UTF-16 code unit of a code point
static inline uint32_t rh_utf16_lead(uint32_t cp) {
  return cp >= 0x10000 ? 0xD800 + ((cp - 0x10000) >> 10) : cp;
}

// JS string comparison: by UTF-16 code units. UTF-8 byte order is code point
// order, which agrees except when a supplementary character (a surrogate pair
// in UTF-16) meets one in U+E000..U+FFFF, so only that case is decoded.
static inline int rh_str_cmp(rh_str a, rh_str b) {
  uint32_t n = a.len < b.len ? a.len : b.len;
  uint32_t i = 0;
  while (i < n && a.ptr[i] == b.ptr[i]) i++;
  if (i == n) return a.len == b.len ? 0 : (a.len < b.len ? -1 : 1);
  while (i > 0 && ((unsigned char)a.ptr[i] & 0xC0) == 0x80) i--; // back to char start
  uint32_t la, lb;
  uint32_t ca = rh_utf8_at(a.ptr, a.len, i, &la), cb = rh_utf8_at(b.ptr, b.len, i, &lb);
  uint32_t ua = rh_utf16_lead(ca), ub = rh_utf16_lead(cb);
  if (ua != ub) return ua < ub ? -1 : 1;
  return ca < cb ? -1 : 1;
}

// ----- number to string: JavaScript's Number.prototype.toString -----
//
// The shortest digit string that reads back as the same double, laid out by
// the ECMAScript rules: plain digits for exponents up to 21, 0.000ddd down to
// 1e-7, exponent notation otherwise. `out` needs 32 bytes.
static inline int rh_num_to_str(char *out, size_t cap, double d) {
  if (isnan(d)) return snprintf(out, cap, "NaN");
  if (isinf(d)) return snprintf(out, cap, d > 0 ? "Infinity" : "-Infinity");
  if (d == 0) return snprintf(out, cap, "0"); // also -0
  if (d == trunc(d) && fabs(d) <= RH_MAX_SAFE)
    return snprintf(out, cap, "%lld", (long long)d);

  char tmp[40];
  for (int p = 1; p <= 17; p++) {
    snprintf(tmp, sizeof tmp, "%.*e", p - 1, d);
    if (strtod(tmp, NULL) == d) break;
  }
  // tmp is [-]d[.ddd]e[+-]xx
  const char *t = tmp;
  bool neg = *t == '-';
  if (neg) t++;
  char digits[24];
  int k = 0;
  for (; *t != 'e'; t++)
    if (*t != '.') digits[k++] = *t;
  while (k > 1 && digits[k - 1] == '0') k--;
  int n = atoi(t + 1) + 1; // value is 0.digits * 10^n

  char *o = out;
  if (neg) *o++ = '-';
  if (k <= n && n <= 21) {
    memcpy(o, digits, k); o += k;
    for (int i = k; i < n; i++) *o++ = '0';
  } else if (0 < n && n <= 21) {
    memcpy(o, digits, n); o += n;
    *o++ = '.';
    memcpy(o, digits + n, k - n); o += k - n;
  } else if (-6 < n && n <= 0) {
    *o++ = '0'; *o++ = '.';
    for (int i = 0; i < -n; i++) *o++ = '0';
    memcpy(o, digits, k); o += k;
  } else {
    *o++ = digits[0];
    if (k > 1) { *o++ = '.'; memcpy(o, digits + 1, k - 1); o += k - 1; }
    o += snprintf(o, cap - (size_t)(o - out), "e%c%d", n - 1 < 0 ? '-' : '+', abs(n - 1));
  }
  *o = 0;
  return (int)(o - out);
}

// A double in the printed result: C's %.17g, which reads back as the same
// double, though not always as the shortest such string (0.1 prints as
// 0.10000000000000001, 1e20 as 1e+20). NaN and infinity have no JSON syntax
// and come out as null, as JSON.stringify writes them. String conversion
// (rh_num_to_str) keeps the JavaScript rules: its result is a value -- a key,
// a concatenation -- not output.
static inline int rh_fmt_double(char *out, size_t cap, double d) {
  if (isnan(d) || isinf(d)) return snprintf(out, cap, "null");
  if (d == 0) return snprintf(out, cap, "0"); // also -0, as JSON.stringify
  return snprintf(out, cap, "%.17g", d);
}

// ----- string conversion: JavaScript's String(x) -----
//
// Arrays render as their join, objects as "[object Object]". Built in an
// arena-backed buffer, since an array's rendering has no length bound.

typedef struct {
  char *p;
  uint32_t len, cap;
} rh_sb;

static inline void rh_sb_put(rh_sb *b, const char *s, uint32_t n) {
  if (b->len + n + 1 > b->cap) {
    uint32_t cap = b->cap ? b->cap * 2 : 64;
    while (cap < b->len + n + 1) cap *= 2;
    char *p = (char *)rh_alloc(cap);
    if (b->len) memcpy(p, b->p, b->len);
    b->p = p;
    b->cap = cap;
  }
  memcpy(b->p + b->len, s, n);
  b->len += n;
  b->p[b->len] = 0;
}

static inline void rh_sb_join(rh_sb *b, rh_val arr);

static inline void rh_sb_string(rh_sb *b, rh_val v) {
  v = rh_unwrap(v);
  char buf[40];
  switch (v.tag) {
    case RH_UNDEF: rh_sb_put(b, "undefined", 9); break;
    case RH_NULL: rh_sb_put(b, "null", 4); break;
    case RH_BOOL: v.u.b ? rh_sb_put(b, "true", 4) : rh_sb_put(b, "false", 5); break;
    case RH_I64: rh_sb_put(b, buf, (uint32_t)snprintf(buf, sizeof buf, "%lld", (long long)v.u.i64)); break;
    case RH_F64: rh_sb_put(b, buf, (uint32_t)rh_num_to_str(buf, sizeof buf, v.u.f64)); break;
    case RH_STR: rh_sb_put(b, v.u.str, v.len); break;
    default:
      if (rh_is_arr(v)) rh_sb_join(b, v);
      else rh_sb_put(b, "[object Object]", 15);
  }
}

static inline rh_str rh_to_string(rh_val v) {
  v = rh_unwrap(v);
  switch (v.tag) {
    case RH_STR: return rh_val_str(v);
    case RH_UNDEF: return rh_str_lit("undefined", 9);
    case RH_NULL: return rh_str_lit("null", 4);
    case RH_BOOL: return rh_str_lit(v.u.b ? "true" : "false", v.u.b ? 4 : 5);
    default: {
      rh_sb b = {0};
      rh_sb_string(&b, v);
      if (!b.p) return rh_str_lit("", 0);
      return rh_str_lit(b.p, b.len);
    }
  }
}


// ----- numeric coercion: JavaScript's Number(x) -----

// Byte length of the JS whitespace or line terminator starting at s[i], or 0.
// Covers the full StrWhiteSpaceChar set, multibyte ones included.
static inline uint32_t rh_ws_at(const char *s, uint32_t n, uint32_t i) {
  unsigned char c = (unsigned char)s[i];
  if (c == ' ' || (c >= 0x09 && c <= 0x0d)) return 1;
  if (c < 0x80) return 0;
  uint32_t l, cp = rh_utf8_at(s, n, i, &l);
  if (cp == 0xA0 || cp == 0x1680 || (cp >= 0x2000 && cp <= 0x200A) || cp == 0x2028 ||
      cp == 0x2029 || cp == 0x202F || cp == 0x205F || cp == 0x3000 || cp == 0xFEFF)
    return l;
  return 0;
}

static inline double rh_parse_num(const char *s, uint32_t n) {
  uint32_t i = 0, l;
  while (i < n && (l = rh_ws_at(s, n, i))) i += l;
  // trailing whitespace: step back to each char start and test it
  while (n > i) {
    uint32_t j = n - 1;
    while (j > i && ((unsigned char)s[j] & 0xC0) == 0x80) j--;
    if (rh_ws_at(s, n, j) != n - j) break;
    n = j;
  }
  s += i;
  n -= i;
  if (n == 0) return 0.0;

  if (n == 8 && !memcmp(s, "Infinity", 8)) return INFINITY;
  if (n == 9 && !memcmp(s, "+Infinity", 9)) return INFINITY;
  if (n == 9 && !memcmp(s, "-Infinity", 9)) return -INFINITY;

  // 0x / 0o / 0b integers, unsigned only
  if (n > 2 && s[0] == '0') {
    int base = (s[1] | 0x20) == 'x' ? 16 : (s[1] | 0x20) == 'o' ? 8 : (s[1] | 0x20) == 'b' ? 2 : 0;
    if (base) {
      double d = 0;
      for (uint32_t k = 2; k < n; k++) {
        int c = (unsigned char)s[k], v;
        if (c >= '0' && c <= '9') v = c - '0';
        else if ((c | 0x20) >= 'a' && (c | 0x20) <= 'f') v = (c | 0x20) - 'a' + 10;
        else return NAN;
        if (v >= base) return NAN;
        d = d * base + v;
      }
      return d;
    }
  }

  // decimal: [+-] (ddd[.ddd] | .ddd) [e[+-]ddd], checked here so that strtod's
  // extras (hex floats, "inf", "nan") are not accepted
  uint32_t k = 0, digits = 0;
  if (s[k] == '+' || s[k] == '-') k++;
  while (k < n && s[k] >= '0' && s[k] <= '9') k++, digits++;
  if (k < n && s[k] == '.') {
    k++;
    while (k < n && s[k] >= '0' && s[k] <= '9') k++, digits++;
  }
  if (!digits) return NAN;
  if (k < n && (s[k] | 0x20) == 'e') {
    k++;
    if (k < n && (s[k] == '+' || s[k] == '-')) k++;
    uint32_t e = k;
    while (k < n && s[k] >= '0' && s[k] <= '9') k++;
    if (k == e) return NAN;
  }
  if (k != n) return NAN;

  char buf[64];
  char *z = n < sizeof buf ? buf : (char *)rh_alloc(n + 1);
  memcpy(z, s, n);
  z[n] = 0;
  return strtod(z, NULL);
}

static inline double rh_num(rh_val v) {
  v = rh_unwrap(v);
  switch (v.tag) {
    case RH_NULL: return 0.0;
    case RH_BOOL: return v.u.b ? 1.0 : 0.0;
    case RH_I64: return (double)v.u.i64;
    case RH_F64: return v.u.f64;
    case RH_STR: return rh_parse_num(v.u.str, v.len);
    case RH_UNDEF: return NAN;
    default: {
      // objects and arrays go through their string form: Number([5]) is 5
      rh_str s = rh_to_string(v);
      return rh_parse_num(s.ptr, s.len);
    }
  }
}

// ----- pure operations (src/simple-runtime.js:75-257) -----
//
// Comparisons return true or undefined -- never false. That is the filtering
// semantics the language relies on, not an oversight.

#define RH_UNDEF_IF_MISSING2(a, b) \
  if (rh_is_undef(a) || rh_is_undef(b)) return rh_undef;

// JS ===: type-strict, numbers by value, strings by content, objects and
// arrays by identity. A borrowed JSON container is the same object exactly
// when it is the same node.
static inline bool rh_strict_eq(rh_val a, rh_val b) {
  a = rh_unwrap(a);
  b = rh_unwrap(b);
  bool an = a.tag == RH_I64 || a.tag == RH_F64, bn = b.tag == RH_I64 || b.tag == RH_F64;
  if (an || bn) return an && bn && rh_num(a) == rh_num(b);
  if (a.tag != b.tag) return false;
  switch (a.tag) {
    case RH_UNDEF:
    case RH_NULL: return true;
    case RH_BOOL: return a.u.b == b.u.b;
    case RH_STR: return rh_str_eq(rh_val_str(a), rh_val_str(b));
    case RH_JSON: return a.u.json == b.u.json;
    case RH_ARR: return a.u.arr == b.u.arr;
    case RH_MAP: return a.u.map == b.u.map;
    case RH_TAB: return a.u.tab == b.u.tab;
    // a row is the object at its position: reading it twice gives the same
    case RH_ROW: return a.u.tab == b.u.tab && a.len == b.len;
    default: return false;
  }
}

static inline rh_val rh_pure_equal(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_strict_eq(a, b) ? rh_bool(true) : rh_undef;
}
static inline rh_val rh_pure_notEqual(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return !rh_strict_eq(a, b) ? rh_bool(true) : rh_undef;
}

// JS relational operators: objects and arrays first become their string form;
// then two strings compare lexicographically and anything else numerically.
static inline int rh_cmp(rh_val a, rh_val b) {
  a = rh_unwrap(a);
  b = rh_unwrap(b);
  if (rh_is_arr(a) || rh_is_obj(a)) { rh_str s = rh_to_string(a); a = rh_strv(s.ptr, s.len); }
  if (rh_is_arr(b) || rh_is_obj(b)) { rh_str s = rh_to_string(b); b = rh_strv(s.ptr, s.len); }
  if (a.tag == RH_STR && b.tag == RH_STR) return rh_str_cmp(rh_val_str(a), rh_val_str(b));
  double x = rh_num(a), y = rh_num(b);
  if (isnan(x) || isnan(y)) return 2; // "unordered": every comparison is false
  return x < y ? -1 : (x > y ? 1 : 0);
}

#define RH_CMP_OP(name, test)                       \
  static inline rh_val rh_pure_##name(rh_val a, rh_val b) { \
    RH_UNDEF_IF_MISSING2(a, b)                       \
    int c = rh_cmp(a, b);                            \
    if (c == 2) return rh_undef;                     \
    return (test) ? rh_bool(true) : rh_undef;        \
  }
RH_CMP_OP(lessThan, c < 0)
RH_CMP_OP(lessThanOrEqual, c <= 0)
RH_CMP_OP(greaterThan, c > 0)
RH_CMP_OP(greaterThanOrEqual, c >= 0)
#undef RH_CMP_OP

static inline rh_val rh_pure_plus(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_f64(rh_num(a) + rh_num(b));
}
static inline rh_val rh_pure_minus(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_f64(rh_num(a) - rh_num(b));
}
static inline rh_val rh_pure_times(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_f64(rh_num(a) * rh_num(b));
}
static inline rh_val rh_pure_fdiv(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_f64(rh_num(a) / rh_num(b));
}
static inline rh_val rh_pure_div(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_f64(trunc(rh_num(a) / rh_num(b)));
}
static inline rh_val rh_pure_mod(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_f64(fmod(rh_num(a), rh_num(b)));
}

// String(x1) + String(x2)
static inline rh_val rh_pure_concat(rh_val a, rh_val b) {
  RH_UNDEF_IF_MISSING2(a, b)
  return rh_box_str(rh_str_concat(rh_to_string(a), rh_to_string(b)));
}

// and/andAlso/orElse do NOT propagate undefined the usual way
static inline rh_val rh_pure_and(rh_val a, rh_val b) {
  return rh_is_undef(a) ? rh_undef : b;
}
#define rh_pure_andAlso rh_pure_and // the same function in rt.pure
static inline rh_val rh_pure_orElse(rh_val a, rh_val b) {
  return rh_is_undef(a) ? b : a;
}
static inline rh_val rh_pure_ifElse(rh_val c, rh_val t, rh_val e) {
  return !rh_is_undef(c) ? t : e;
}

// type tests: the argument itself if it has the type, otherwise undefined.
// asObj is typeof "object" minus null, so arrays pass too.
static inline rh_val rh_pure_asObj(rh_val x) {
  return rh_is_obj(x) || rh_is_arr(x) ? x : rh_undef;
}
static inline rh_val rh_pure_asNum(rh_val x) {
  rh_val u = rh_unwrap(x);
  return u.tag == RH_I64 || u.tag == RH_F64 ? x : rh_undef;
}

// ----- conversions -----

// JS ToUint32: truncate, then wrap modulo 2^32; NaN and infinity are 0. The
// bitwise operators the js converts are written with all start from this.
static inline uint32_t rh_to_uint32(double d) {
  if (!isfinite(d)) return 0;
  double m = fmod(trunc(d), 4294967296.0);
  if (m < 0) m += 4294967296.0;
  return (uint32_t)m;
}

// Number(x) & 0xff, & 0xffff, >>> 0, | 0
static inline rh_val rh_pure_convert_u8(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_i64(rh_to_uint32(rh_num(v)) & 0xff);
}
static inline rh_val rh_pure_convert_u16(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_i64(rh_to_uint32(rh_num(v)) & 0xffff);
}
static inline rh_val rh_pure_convert_u32(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_i64(rh_to_uint32(rh_num(v)));
}
static inline rh_val rh_pure_convert_i32(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_i64((int32_t)rh_to_uint32(rh_num(v)));
}
// ((Number(x) + 0x80) & 0xff) - 0x80: the offset is added before truncating,
// so -1.5 becomes -2, not -1
static inline rh_val rh_pure_convert_i8(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_i64((int64_t)(rh_to_uint32(rh_num(v) + 0x80) & 0xff) - 0x80);
}
static inline rh_val rh_pure_convert_i16(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_i64((int64_t)(rh_to_uint32(rh_num(v) + 0x8000) & 0xffff) - 0x8000);
}

// Is d an integer that int64_t holds, so that (int64_t)d is defined?
static inline bool rh_is_int64(double d) {
  return d == trunc(d) && d >= -9223372036854775808.0 && d < 9223372036854775808.0;
}

// BigInt(x), wrapped to 64 bits. BigInt throws on a non-integer, NaN, null or
// an object; those come out undefined here. Returns false for them.
static inline bool rh_to_uint64(rh_val v, uint64_t *out) {
  v = rh_unwrap(v);
  if (v.tag == RH_I64) { *out = (uint64_t)v.u.i64; return true; }
  if (v.tag != RH_F64 && v.tag != RH_BOOL && v.tag != RH_STR) return false;
  double d = rh_num(v);
  if (!isfinite(d) || d != trunc(d)) return false;
  if (rh_is_int64(d)) {
    *out = (uint64_t)(int64_t)d;
    return true;
  }
  // |d| >= 2^63, so d is a multiple of 2^11 and the wrap is exact
  double m = fmod(d, 18446744073709551616.0);
  if (m < 0) m += 18446744073709551616.0;
  *out = (uint64_t)m;
  return true;
}
static inline rh_val rh_pure_convert_i64(rh_val v) {
  uint64_t u;
  if (rh_is_undef(v) || !rh_to_uint64(v, &u)) return rh_undef;
  return rh_i64((int64_t)u);
}
// A result above INT64_MAX does not fit the i64 tag and falls back to a
// double, which rounds it.
static inline rh_val rh_pure_convert_u64(rh_val v) {
  uint64_t u;
  if (rh_is_undef(v) || !rh_to_uint64(v, &u)) return rh_undef;
  return rh_u64v(u);
}

static inline rh_val rh_pure_convert_f64(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_f64(rh_num(v));
}
// Math.fround. A double beyond float range is undefined behaviour to cast, so
// the overflow is handled first: from FLT_MAX plus half an ulp (2^128 - 2^103,
// where round-half-even goes up) it is infinity, below that FLT_MAX.
static inline double rh_fround(double d) {
  if (!isfinite(d)) return d;
  double a = fabs(d);
  if (a >= 340282356779733661637539395458142568448.0) return copysign(INFINITY, d);
  if (a > FLT_MAX) return copysign(FLT_MAX, d);
  return (float)d;
}
static inline rh_val rh_pure_convert_f32(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  return rh_f64(rh_fround(rh_num(v)));
}
static inline rh_val rh_pure_convert_string(rh_val v) {
  if (rh_is_undef(v)) return rh_undef;
  rh_str s = rh_to_string(v);
  return rh_strv(s.ptr, s.len);
}

// ----- stateful operations (src/simple-runtime.js:289-400) -----

static inline rh_val rh_stateful_sum_init(void) { return rh_i64(0); }
static inline rh_val rh_stateful_sum(rh_val s, rh_val x) {
  if (rh_is_undef(x) || isnan(rh_num(x))) return s;
  if (rh_is_undef(s) || isnan(rh_num(s))) return x;
  return rh_f64(rh_num(s) + rh_num(x));
}

static inline rh_val rh_stateful_product_init(void) { return rh_i64(1); }
static inline rh_val rh_stateful_product(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (rh_is_undef(s)) return x;
  return rh_f64(rh_num(s) * rh_num(x));
}

static inline rh_val rh_stateful_count_init(void) { return rh_i64(0); }
static inline rh_val rh_stateful_count(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (rh_is_undef(s)) return rh_i64(1);
  return rh_f64(rh_num(s) + 1);
}

static inline rh_val rh_stateful_min_init(void) { return rh_f64(INFINITY); }
static inline rh_val rh_stateful_min(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (rh_is_undef(s)) return x;
  return rh_cmp(s, x) <= 0 ? s : x;
}

static inline rh_val rh_stateful_max_init(void) { return rh_f64(-INFINITY); }
static inline rh_val rh_stateful_max(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (rh_is_undef(s)) return x;
  int c = rh_cmp(s, x);
  return (c >= 0 && c != 2) ? s : x;
}

// first keeps the first value present, last the last. In rt.stateful, any
// is first and single is last (minus a warning when two values differ).
static inline rh_val rh_stateful_first(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (rh_is_undef(s)) return x;
  return s;
}
static inline rh_val rh_stateful_last(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  return x;
}
#define rh_stateful_any rh_stateful_first
#define rh_stateful_single rh_stateful_last
static inline rh_val rh_stateful_all_init(void) { return rh_bool(true); }
static inline rh_val rh_stateful_all(rh_val s, rh_val x) {
  if (rh_is_undef(x) || rh_is_undef(s)) return rh_undef;
  return s;
}

// ----- map keys -----
//
// A key is the property name JS would use, String(x), with one change of
// representation: an array index -- "0" .. "4294967294", spelled canonically
// -- is stored as the integer itself, and only other names as strings. In JS
// 1 and "1" name the same property, so the conversion happens on the way in
// (rh_to_key) and equal names always have the same form: an index is never
// rendered, hashed as text or compared as text. V8 does the same with its
// elements.
//
// A key is an rh_val in canonical form: RH_I64 for an index, RH_STR for any
// other name. Iteration hands it back as is -- an index as an integer, the
// divergence arrays already had; printing renders it as the quoted name.
//
// Nothing in the type stops a non-canonical value (a borrowed JSON string,
// 1.0, the string "1") from reaching a map, so the map API canonicalizes every
// key it is given; only the _k variants, for keys taken from another map,
// skip that.

// A string spelling an array index canonically: digits only, no leading zero
// ("3", not "03", "3.0" or "+3"), below 2^32 - 1.
static inline bool rh_str_index_of(rh_str s, uint32_t *out) {
  // most names fail on the first byte; keep that the only test they pay for
  if (s.len == 0 || (unsigned char)(s.ptr[0] - '0') > 9) return false;
  if (s.len > 10 || (s.len > 1 && s.ptr[0] == '0')) return false;
  uint64_t d = 0;
  for (uint32_t i = 0; i < s.len; i++) {
    if (s.ptr[i] < '0' || s.ptr[i] > '9') return false;
    d = d * 10 + (uint64_t)(s.ptr[i] - '0');
  }
  if (d >= (uint64_t)RH_INDEX_LIMIT) return false;
  *out = (uint32_t)d;
  return true;
}

// A string spelling an integer as String(k) would, e.g. "-1", not "-01",
// "1.0" or "-0"; what rh_to_key leaves of an integer that is not an index.
static inline bool rh_str_int_of(rh_str s, int64_t *out) {
  uint32_t i = s.len > 0 && s.ptr[0] == '-' ? 1 : 0;
  if (s.len == i || s.len - i > 19) return false;
  if (s.ptr[i] == '0' && (s.len - i > 1 || i)) return false;
  uint64_t d = 0;
  for (uint32_t j = i; j < s.len; j++) {
    if (s.ptr[j] < '0' || s.ptr[j] > '9') return false;
    d = d * 10 + (uint64_t)(s.ptr[j] - '0');
  }
  if (d > (i ? (uint64_t)INT64_MAX + 1 : (uint64_t)INT64_MAX)) return false;
  *out = i ? (int64_t)(0 - d) : (int64_t)d;
  return true;
}

// An array index the way JS recognizes one: a non-negative integer (-0
// included), or a string spelling one canonically. Anything else names a
// property no array has.
static inline bool rh_index(rh_val key, uint32_t *out) {
  key = rh_unwrap(key);
  if (key.tag == RH_I64) {
    if (key.u.i64 < 0 || key.u.i64 >= RH_INDEX_LIMIT) return false;
    *out = (uint32_t)key.u.i64;
    return true;
  }
  if (key.tag == RH_F64) {
    double d = key.u.f64;
    if (!(d >= 0 && d < (double)RH_INDEX_LIMIT && d == trunc(d))) return false;
    *out = (uint32_t)d;
    return true;
  }
  if (key.tag == RH_STR) return rh_str_index_of(rh_val_str(key), out);
  return false;
}

// The key x names, as obj[x] reads it
static inline rh_val rh_to_key(rh_val v) {
  v = rh_unwrap(v);
  uint32_t i;
  switch (v.tag) {
    case RH_STR:
      return rh_str_index_of(rh_val_str(v), &i) ? rh_i64(i) : v;
    case RH_I64: case RH_F64:
      if (rh_index(v, &i)) return rh_i64(i);
      break;
    default: break;
  }
  // String(x) of anything else; it can still spell an index, e.g. [1] is "1"
  rh_str s = rh_to_string(v);
  return rh_str_index_of(s, &i) ? rh_i64(i) : rh_strv(s.ptr, s.len);
}

// on canonical keys
static inline bool rh_key_eq(rh_val a, rh_val b) {
  if (a.tag != b.tag) return false;
  if (a.tag == RH_I64) return a.u.i64 == b.u.i64;
  return a.len == b.len && memcmp(a.u.str, b.u.str, a.len) == 0;
}

static inline unsigned long rh_key_hash(rh_val k) {
  if (k.tag == RH_STR) return rh_hash_str(k.u.str, k.len);
  return (unsigned long)rh_mix64((uint64_t)k.u.i64);
}

// A canonical key's name as text, for a lookup in a borrowed JSON object. An
// index is rendered into buf, which must outlive the use of the result.
static inline rh_str rh_key_name(rh_val k, char buf[16]) {
  if (k.tag == RH_STR) return rh_val_str(k);
  return rh_str_lit(buf, (uint32_t)snprintf(buf, 16, "%u", (uint32_t)k.u.i64));
}

// A member name as the number a number-typed var binds it as (rt.keyNum):
// Number(name). A name that spells no number -- "" included -- can only come
// from input violating its schema.
static inline double rh_name_num(rh_str name) {
  double d = name.len > 0 ? rh_parse_num(name.ptr, name.len) : NAN;
  if (isnan(d)) {
    fprintf(stderr, "rhyme: input does not match schema: a key is not a number\n");
    exit(1);
  }
  return d;
}

// A key, canonical as rh_iter gives it, as a number: an index is one
// already, a name goes through rh_name_num.
static inline rh_val rh_key_num(rh_val k) {
  if (k.tag == RH_I64) return k;
  double d = rh_name_num(k.tag == RH_STR ? rh_val_str(k) : rh_no_str);
  return rh_is_int64(d) && fabs(d) <= RH_MAX_SAFE ? rh_i64((int64_t)d) : rh_f64(d);
}

// ----- maps -----
//
// Insertion-ordered, as JSON.stringify of a JS object mostly is. JS moves
// integer-like keys first, in ascending numeric order; rh_print_map does not
// (a divergence, see the top of this file).

typedef struct {
  rh_val key; // canonical (see map keys)
  rh_val val;
  unsigned long hash;
} rh_entry;

typedef struct rh_map {
  rh_entry *entries; // insertion order
  uint32_t count, cap;
  int32_t *index; // open-addressed, -1 empty, else entry slot
  uint32_t index_cap;
} rh_map;

static inline rh_map *rh_map_new(void) {
  rh_map *m = (rh_map *)rh_alloc(sizeof(rh_map));
  m->cap = 8;
  m->count = 0;
  m->entries = (rh_entry *)rh_alloc(sizeof(rh_entry) * m->cap);
  m->index_cap = 16;
  m->index = (int32_t *)rh_alloc(sizeof(int32_t) * m->index_cap);
  memset(m->index, 0xff, sizeof(int32_t) * m->index_cap);
  return m;
}

static inline rh_val rh_mapv(rh_map *m) {
  rh_val v = {RH_MAP, 0, {0}};
  v.u.map = m;
  return v;
}

static inline void rh_map_reindex(rh_map *m, uint32_t cap) {
  m->index_cap = cap;
  m->index = (int32_t *)rh_alloc(sizeof(int32_t) * cap);
  memset(m->index, 0xff, sizeof(int32_t) * cap);
  for (uint32_t i = 0; i < m->count; i++) {
    uint32_t p = (uint32_t)(m->entries[i].hash & (cap - 1));
    while (m->index[p] != -1) p = (p + 1) & (cap - 1);
    m->index[p] = (int32_t)i;
  }
}

// The index position of a canonical key with hash h: the one holding its
// entry, or the empty one where its entry would go.
static inline uint32_t rh_map_probe(rh_map *m, rh_val key, unsigned long h) {
  uint32_t p = (uint32_t)(h & (m->index_cap - 1));
  while (m->index[p] != -1) {
    rh_entry *e = &m->entries[m->index[p]];
    if (e->hash == h && rh_key_eq(e->key, key)) return p;
    p = (p + 1) & (m->index_cap - 1);
  }
  return p;
}

// Returns the entry slot for a canonical key, creating it if absent. *created
// reports which.
static inline rh_entry *rh_map_slot_k(rh_map *m, rh_val key, bool *created) {
  unsigned long h = rh_key_hash(key);
  uint32_t p = rh_map_probe(m, key, h);
  if (m->index[p] != -1) {
    if (created) *created = false;
    return &m->entries[m->index[p]];
  }
  if (m->count == m->cap) {
    rh_entry *old = m->entries;
    m->cap *= 2;
    m->entries = (rh_entry *)rh_alloc(sizeof(rh_entry) * m->cap);
    memcpy(m->entries, old, sizeof(rh_entry) * m->count);
  }
  rh_entry *e = &m->entries[m->count];
  // A string key is borrowed, not copied. Every rh_str in this runtime points
  // at storage that outlives the map -- the input document, a string literal,
  // or the arena, where rh_to_string renders numbers. A caller that builds an
  // rh_str over a local buffer and inserts it must copy first.
  e->key = key;
  e->val = rh_undef;
  e->hash = h;
  m->index[p] = (int32_t)m->count;
  m->count++;
  if (m->count * 2 >= m->index_cap) rh_map_reindex(m, m->index_cap * 2);
  if (created) *created = true;
  return e;
}

static inline rh_val rh_map_get_k(rh_map *m, rh_val key) {
  uint32_t p = rh_map_probe(m, key, rh_key_hash(key));
  return m->index[p] == -1 ? rh_undef : m->entries[m->index[p]].val;
}

static inline void rh_map_set_k(rh_map *m, rh_val key, rh_val v) {
  rh_map_slot_k(m, key, NULL)->val = v;
}

// the same, for any value as the key
static inline rh_entry *rh_map_slot(rh_map *m, rh_val key, bool *created) {
  return rh_map_slot_k(m, rh_to_key(key), created);
}
static inline rh_val rh_map_get(rh_map *m, rh_val key) { return rh_map_get_k(m, rh_to_key(key)); }
static inline void rh_map_set(rh_map *m, rh_val key, rh_val v) { rh_map_set_k(m, rh_to_key(key), v); }

// ----- typed tables -----
//
// The unboxed form of a keyed tmp (src/cnew/storage.js): one table per key
// level, holding keys of one C type -- int64_t or rh_str -- and values of one
// C type, or a child table for the next level; or, for a record, one value
// column per field, each of its own C type. Columns rather than entries:
// keys[pos] and col[k][pos], in insertion order, with an open-addressed
// index from hash to position, as rh_map has.
//
// Generated code works with positions. A position never changes once given --
// nothing is deleted, and growing copies the columns in order -- so code may
// keep one in a local across later inserts:
//
//   bool c; uint32_t p = rh_tab_put_s(t, key, &c);   // find or insert
//   if (c) RH_TAB_VAL(t, uint64_t, p) = 0;            // a new entry: init
//   RH_TAB_VAL(t, uint64_t, p) += x;                  // update
//
// A record's fields share the position: RH_TAB_COL(t, T, k, p) is field k.
// Boxed code sees the record at a position as a row (rh_rowv, tag RH_ROW):
// the table and the position, the fields read in place, as a table is --
// nothing is copied. The fields are all there: a record table holds only
// fields defined at every key (optimizer.elimCopies).
//
// A new entry's values are zeroed, and an entry is a key the query stored a
// value for: there is no separate presence flag.
//
// Keys are typed, so a table never holds two spellings of one property: an
// integer table holds 1, a string table "1". Boxed code sees a table through
// rh_tabv (tag RH_TAB): rh_get, rh_iter and rh_print_val read it in place,
// converting keys to the canonical form of map keys (an index as an integer,
// any other name as a string); anything that would modify it -- rh_slot,
// rh_update_init -- works on an rh_map copy, as for borrowed input objects.

// the value types a table can hold (src/cnew/types.js: cTypes)
enum {
  RH_TV_BOOL, RH_TV_U8, RH_TV_U16, RH_TV_U32, RH_TV_U64,
  RH_TV_I8, RH_TV_I16, RH_TV_I32, RH_TV_I64, RH_TV_F32, RH_TV_F64,
  RH_TV_STR, // rh_str
  RH_TV_TAB, // rh_tab *: the next key level
};
static const uint8_t rh_tv_size[] = {
  sizeof(bool), 1, 2, 4, 8, 1, 2, 4, 8, sizeof(float), sizeof(double),
  sizeof(rh_str), sizeof(struct rh_tab *),
};

// One level's type: static const in the generated code. A level holds one
// value column, of type val, or -- for a record (a group-by whose value is a
// record of aggregates, folded into its fields) -- ncols columns, one per
// field, of types cols[k] and named names[k], in the record's order. The
// column fields come last, so that { str_keys, RH_TV_*, child } is a
// one-column type: cols NULL.
typedef struct rh_ttype {
  bool str_keys;                  // rh_str keys, else int64_t
  uint8_t val;                    // RH_TV_*: the one column's type
  const struct rh_ttype *child;   // RH_TV_TAB: the next level's type
  uint8_t ncols;                  // with cols: the number of columns
  const uint8_t *cols;            // NULL: one column, val; else RH_TV_* each
  const char *const *names;       // with cols: each column's field name
} rh_ttype;

static inline uint32_t rh_tt_ncols(const rh_ttype *ty) { return ty->cols ? ty->ncols : 1; }
static inline uint8_t rh_tt_col_type(const rh_ttype *ty, uint32_t k) { return ty->cols ? ty->cols[k] : ty->val; }

typedef struct rh_tab {
  const rh_ttype *ty;
  uint32_t count, cap;
  union { int64_t *i; rh_str *s; } keys;
  uint32_t *hash;    // string keys: each key's hash, kept for reindexing
  int32_t *index;    // open-addressed, -1 empty, else a position
  uint32_t index_cap;
  // the value columns, cap values each of its C type (rh_tt_col_type): inline,
  // so that a column's base is at a fixed offset, one load from t
  void *col[];
} rh_tab;

// the value at a position, as an lvalue of its C type: of column k, or of
// the one column
#define RH_TAB_COL(t, T, k, pos) (((T *)(t)->col[k])[pos])
#define RH_TAB_VAL(t, T, pos) RH_TAB_COL(t, T, 0, pos)

static inline rh_tab *rh_tab_new(const rh_ttype *ty) {
  uint32_t ncols = rh_tt_ncols(ty);
  rh_tab *t = (rh_tab *)rh_alloc(sizeof(rh_tab) + sizeof(void *) * ncols);
  t->ty = ty;
  t->count = 0;
  t->cap = 8;
  if (ty->str_keys) {
    t->keys.s = (rh_str *)rh_alloc(sizeof(rh_str) * t->cap);
    t->hash = (uint32_t *)rh_alloc(sizeof(uint32_t) * t->cap);
  } else {
    t->keys.i = (int64_t *)rh_alloc(sizeof(int64_t) * t->cap);
    t->hash = NULL;
  }
  for (uint32_t k = 0; k < ncols; k++)
    t->col[k] = rh_alloc((size_t)rh_tv_size[rh_tt_col_type(ty, k)] * t->cap);
  t->index_cap = 16;
  t->index = (int32_t *)rh_alloc(sizeof(int32_t) * t->index_cap);
  memset(t->index, 0xff, sizeof(int32_t) * t->index_cap);
  return t;
}

RH_HOT uint32_t rh_tab_hash_i(int64_t k) { return (uint32_t)rh_mix64((uint64_t)k); }
RH_HOT uint32_t rh_tab_hash_s(rh_str k) { return (uint32_t)rh_hash_str(k.ptr, k.len); }

// arena memory: a column grows into a fresh block, the old one is abandoned
static inline void *rh_tab_regrow(void *old, size_t used, size_t size) {
  void *p = rh_alloc(size);
  memcpy(p, old, used);
  return p;
}

RH_OUT_OF_LINE void rh_tab_reindex(rh_tab *t, uint32_t cap) {
  int32_t *ix = (int32_t *)rh_alloc(sizeof(int32_t) * cap);
  memset(ix, 0xff, sizeof(int32_t) * cap);
  for (uint32_t i = 0; i < t->count; i++) {
    uint32_t p = (t->ty->str_keys ? t->hash[i] : rh_tab_hash_i(t->keys.i[i])) & (cap - 1);
    while (ix[p] != -1) p = (p + 1) & (cap - 1);
    ix[p] = (int32_t)i;
  }
  t->index = ix;
  t->index_cap = cap;
}

// A new entry at index slot p, each of its columns zeroed; the caller stores
// the key. The slow path of rh_tab_put_*.
RH_OUT_OF_LINE uint32_t rh_tab_add(rh_tab *t, uint32_t p) {
  uint32_t ncols = rh_tt_ncols(t->ty);
  if (t->count == t->cap) {
    size_t n = t->cap;
    if (t->ty->str_keys) {
      t->keys.s = (rh_str *)rh_tab_regrow(t->keys.s, n * sizeof(rh_str), 2 * n * sizeof(rh_str));
      t->hash = (uint32_t *)rh_tab_regrow(t->hash, n * sizeof(uint32_t), 2 * n * sizeof(uint32_t));
    } else {
      t->keys.i = (int64_t *)rh_tab_regrow(t->keys.i, n * sizeof(int64_t), 2 * n * sizeof(int64_t));
    }
    for (uint32_t k = 0; k < ncols; k++) {
      size_t vs = rh_tv_size[rh_tt_col_type(t->ty, k)];
      t->col[k] = rh_tab_regrow(t->col[k], n * vs, 2 * n * vs);
    }
    t->cap *= 2;
  }
  uint32_t pos = t->count++;
  t->index[p] = (int32_t)pos;
  for (uint32_t k = 0; k < ncols; k++) {
    size_t vs = rh_tv_size[rh_tt_col_type(t->ty, k)];
    memset((char *)t->col[k] + pos * vs, 0, vs);
  }
  return pos;
}

// The index slot of a key: the one holding its position, or the empty one
// where it would go.
RH_HOT uint32_t rh_tab_probe_i(const rh_tab *t, int64_t k) {
  uint32_t m = t->index_cap - 1, p = rh_tab_hash_i(k) & m;
  int32_t e;
  while ((e = t->index[p]) != -1 && t->keys.i[e] != k) p = (p + 1) & m;
  return p;
}
RH_HOT uint32_t rh_tab_probe_s(const rh_tab *t, rh_str k, uint32_t h) {
  uint32_t m = t->index_cap - 1, p = h & m;
  int32_t e;
  while ((e = t->index[p]) != -1 && !(t->hash[e] == h && rh_str_eq(t->keys.s[e], k))) p = (p + 1) & m;
  return p;
}

// The position of a key, or -1.
RH_HOT int32_t rh_tab_find_i(const rh_tab *t, int64_t k) {
  return t->index[rh_tab_probe_i(t, k)];
}
RH_HOT int32_t rh_tab_find_s(const rh_tab *t, rh_str k) {
  return t->index[rh_tab_probe_s(t, k, rh_tab_hash_s(k))];
}

// The position of a key, inserting it if absent; *created reports which. A
// string key is borrowed, as rh_map borrows it.
RH_HOT uint32_t rh_tab_put_i(rh_tab *t, int64_t k, bool *created) {
  uint32_t p = rh_tab_probe_i(t, k);
  *created = t->index[p] == -1;
  if (!*created) return (uint32_t)t->index[p];
  uint32_t pos = rh_tab_add(t, p);
  t->keys.i[pos] = k;
  if (t->count * 2 >= t->index_cap) rh_tab_reindex(t, t->index_cap * 2);
  return pos;
}
RH_HOT uint32_t rh_tab_put_s(rh_tab *t, rh_str k, bool *created) {
  uint32_t h = rh_tab_hash_s(k), p = rh_tab_probe_s(t, k, h);
  *created = t->index[p] == -1;
  if (!*created) return (uint32_t)t->index[p];
  uint32_t pos = rh_tab_add(t, p);
  t->keys.s[pos] = k;
  t->hash[pos] = h;
  if (t->count * 2 >= t->index_cap) rh_tab_reindex(t, t->index_cap * 2);
  return pos;
}

// The child table at a position of an RH_TV_TAB table (its one column),
// created on first use.
RH_HOT rh_tab *rh_tab_child(rh_tab *t, uint32_t pos) {
  rh_tab **c = &RH_TAB_VAL(t, rh_tab *, pos);
  if (!*c) *c = rh_tab_new(t->ty->child);
  return *c;
}

// --- the boxed view ---

// a table as an object; NULL (a child never created) is undefined
static inline rh_val rh_tabv(rh_tab *t) {
  if (!t) return rh_undef;
  rh_val v = {RH_TAB, 0, {0}};
  v.u.tab = t;
  return v;
}

// the record at a position of a record table, as an object
static inline rh_val rh_rowv(rh_tab *t, uint32_t pos) {
  rh_val v = {RH_ROW, pos, {0}};
  v.u.tab = t;
  return v;
}

// One cell, column k at a position, boxed: a scalar or string as its value,
// a child table as its view (rh_tabv). Always a single column's value.
static inline rh_val rh_tab_cell(const rh_tab *t, uint32_t k, uint32_t pos) {
  switch (rh_tt_col_type(t->ty, k)) {
    case RH_TV_BOOL: return rh_bool(RH_TAB_COL(t, bool, k, pos));
    case RH_TV_U8: return rh_i64(RH_TAB_COL(t, uint8_t, k, pos));
    case RH_TV_U16: return rh_i64(RH_TAB_COL(t, uint16_t, k, pos));
    case RH_TV_U32: return rh_i64(RH_TAB_COL(t, uint32_t, k, pos));
    case RH_TV_U64: return rh_u64v(RH_TAB_COL(t, uint64_t, k, pos));
    case RH_TV_I8: return rh_i64(RH_TAB_COL(t, int8_t, k, pos));
    case RH_TV_I16: return rh_i64(RH_TAB_COL(t, int16_t, k, pos));
    case RH_TV_I32: return rh_i64(RH_TAB_COL(t, int32_t, k, pos));
    case RH_TV_I64: return rh_i64(RH_TAB_COL(t, int64_t, k, pos));
    case RH_TV_F32: return rh_f64(RH_TAB_COL(t, float, k, pos));
    case RH_TV_F64: return rh_f64(RH_TAB_COL(t, double, k, pos));
    case RH_TV_STR: return rh_box_str(RH_TAB_COL(t, rh_str, k, pos));
    case RH_TV_TAB: return rh_tabv(RH_TAB_COL(t, rh_tab *, k, pos));
    default: return rh_undef;
  }
}

// The entry at a position -- the value its key holds -- boxed: a record's
// row, a view of its columns (rh_rowv), or else the one column's cell.
static inline rh_val rh_tab_entry(rh_tab *t, uint32_t pos) {
  return t->ty->cols ? rh_rowv(t, pos) : rh_tab_cell(t, 0, pos);
}

// a field name of a record table, as a canonical map key, as rh_tab_key
static inline rh_val rh_row_key(const rh_tab *t, uint32_t k) {
  const char *n = t->ty->names[k];
  return rh_to_key(rh_strv(n, (uint32_t)strlen(n)));
}

// the key at a position, as a canonical map key: an integer key that is an
// index stays an integer, any other is its name; a string key that spells
// an index becomes the integer
static inline rh_val rh_tab_key(const rh_tab *t, uint32_t pos) {
  if (t->ty->str_keys) return rh_to_key(rh_box_str(t->keys.s[pos]));
  return rh_to_key(rh_i64(t->keys.i[pos]));
}

// obj[key] for any key: the property name key stands for, looked up in the
// table's key type
static inline rh_val rh_tab_get(const rh_tab *t, rh_val key) {
  rh_val k = rh_to_key(key);
  int32_t pos;
  if (t->ty->str_keys) {
    char buf[16];
    pos = rh_tab_find_s(t, rh_key_name(k, buf));
  } else {
    int64_t i;
    if (k.tag == RH_I64) i = k.u.i64;
    else if (!rh_str_int_of(rh_val_str(k), &i)) return rh_undef;
    pos = rh_tab_find_i(t, i);
  }
  return pos < 0 ? rh_undef : rh_tab_entry((rh_tab *)t, (uint32_t)pos);
}

// row[key] for any key: the field it names, or undefined
static inline rh_val rh_row_get(rh_val row, rh_val key) {
  const rh_tab *t = row.u.tab;
  char buf[16];
  rh_str k = rh_key_name(rh_to_key(key), buf);
  for (uint32_t i = 0; i < t->ty->ncols; i++) {
    const char *n = t->ty->names[i];
    if (rh_str_eq(k, rh_str_lit(n, (uint32_t)strlen(n)))) return rh_tab_cell(t, i, row.len);
  }
  return rh_undef;
}

// ----- arrays -----
//
// Backs the `array` stateful op. Arena-allocated and grown by
// doubling; like everything else here it is never freed. Also here: their
// String(x), the join rh_sb_string uses.

typedef struct rh_arr {
  rh_val *items;
  uint32_t count, cap;
} rh_arr;

static inline rh_val rh_arrv(rh_arr *a) {
  rh_val v = {RH_ARR, 0, {0}};
  v.u.arr = a;
  return v;
}

static inline rh_arr *rh_arr_new(void) {
  rh_arr *a = (rh_arr *)rh_alloc(sizeof(rh_arr));
  a->cap = 8;
  a->count = 0;
  a->items = (rh_val *)rh_alloc(sizeof(rh_val) * a->cap);
  return a;
}

static inline void rh_arr_push(rh_arr *a, rh_val x) {
  if (a->count == a->cap) {
    rh_val *old = a->items;
    a->cap *= 2;
    a->items = (rh_val *)rh_alloc(sizeof(rh_val) * a->cap);
    memcpy(a->items, old, sizeof(rh_val) * a->count);
  }
  a->items[a->count++] = x;
}

// rt.stateful.array: append, skipping undefined
static inline rh_val rh_stateful_array_init(void) { return rh_arrv(rh_arr_new()); }
static inline rh_val rh_stateful_array(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (s.tag != RH_ARR) s = rh_stateful_array_init();
  rh_arr_push(s.u.arr, x);
  return s;
}

// Array.prototype.join with ",": null and undefined elements render empty,
// everything else as String(x) -- nested arrays recursively.
static inline void rh_sb_join(rh_sb *b, rh_val x) {
  if (x.tag == RH_ARR) {
    for (uint32_t i = 0; i < x.u.arr->count; i++) {
      if (i) rh_sb_put(b, ",", 1);
      if (!rh_is_nullish(x.u.arr->items[i])) rh_sb_string(b, x.u.arr->items[i]);
    }
    return;
  }
  size_t idx, max;
  yyjson_val *it;
  yyjson_arr_foreach(x.u.json, idx, max, it) {
    if (idx) rh_sb_put(b, ",", 1);
    if (!yyjson_is_null(it)) rh_sb_string(b, rh_jsonv(it));
  }
}

// rt.pure.join: x1.join(). A non-array has no join method -- js throws, here
// it is undefined.
static inline rh_val rh_pure_join(rh_val x) {
  if (!rh_is_arr(x)) return rh_undef;
  rh_sb b = {0};
  rh_sb_join(&b, x);
  if (!b.p) return rh_strv("", 0);
  return rh_strv(b.p, b.len);
}

// rt.pure.flatten: the js definition takes a rest parameter and flattens the
// resulting array one level, so an array argument is spliced in and anything
// else -- including undefined -- is appended as it stands. Being variadic, it
// takes the argument count up front.
static inline rh_val rh_pure_flatten(int n, ...) {
  rh_arr *out = rh_arr_new();
  va_list ap;
  va_start(ap, n);
  for (int i = 0; i < n; i++) {
    rh_val a = va_arg(ap, rh_val);
    if (a.tag == RH_ARR) {
      for (uint32_t j = 0; j < a.u.arr->count; j++) rh_arr_push(out, a.u.arr->items[j]);
    } else if (a.tag == RH_JSON && yyjson_is_arr(a.u.json)) {
      size_t idx, max;
      yyjson_val *it;
      yyjson_arr_foreach(a.u.json, idx, max, it) rh_arr_push(out, rh_jsonv(it));
    } else {
      rh_arr_push(out, a);
    }
  }
  va_end(ap);
  return rh_arrv(out);
}

// ----- object construction -----

// rt.uniqueMutableCopy: {...x0}, a shallow copy, used by rt.stateful.update_init.
//
// The copy is the point, not an optimization detail. One source can seed
// several slots -- `{*A.key: {*B.key: ...}}` initializes tmp[K4][K5] from the
// same tmp3[K4] for every K5 -- and without it they would all share one map,
// so a later update to one would be visible through all of them.
//
// update_init copies whatever has typeof "object": a map, a typed table or row, a
// borrowed JSON object (materialized, since the copy has to be mutable), an array (spread
// into index keys 0, 1, ...) and null (spread into {}). Anything else
// comes back unchanged, matching update_init's own `return x0`.
static inline rh_val rh_update_init(rh_val v) {
  if (v.tag == RH_MAP) {
    rh_map *src = v.u.map;
    rh_map *m = rh_map_new();
    for (uint32_t i = 0; i < src->count; i++)
      rh_map_set_k(m, src->entries[i].key, src->entries[i].val);
    return rh_mapv(m);
  }
  if (v.tag == RH_TAB) {
    rh_tab *t = v.u.tab;
    rh_map *m = rh_map_new();
    for (uint32_t i = 0; i < t->count; i++) {
      rh_val x = rh_tab_entry(t, i);
      if (!rh_is_undef(x)) rh_map_set_k(m, rh_tab_key(t, i), x);
    }
    return rh_mapv(m);
  }
  if (v.tag == RH_ROW) {
    rh_tab *t = v.u.tab;
    rh_map *m = rh_map_new();
    for (uint32_t k = 0; k < t->ty->ncols; k++)
      rh_map_set_k(m, rh_row_key(t, k), rh_tab_cell(t, k, v.len));
    return rh_mapv(m);
  }
  if (v.tag == RH_JSON && yyjson_is_obj(v.u.json)) {
    rh_map *m = rh_map_new();
    yyjson_obj_iter it;
    yyjson_obj_iter_init(v.u.json, &it);
    yyjson_val *k;
    while ((k = yyjson_obj_iter_next(&it)))
      rh_map_set(m, rh_box_str(rh_jstr(k)),
                 rh_jsonv(yyjson_obj_iter_get_val(k)));
    return rh_mapv(m);
  }
  if (v.tag == RH_ARR) {
    rh_map *m = rh_map_new();
    for (uint32_t i = 0; i < v.u.arr->count; i++)
      rh_map_set_k(m, rh_i64(i), v.u.arr->items[i]);
    return rh_mapv(m);
  }
  if (v.tag == RH_JSON && yyjson_is_arr(v.u.json)) {
    rh_map *m = rh_map_new();
    size_t idx, max;
    yyjson_val *it;
    yyjson_arr_foreach(v.u.json, idx, max, it)
      rh_map_set_k(m, rh_i64((int64_t)idx), rh_jsonv(it));
    return rh_mapv(m);
  }
  if (rh_is_null(v)) return rh_mapv(rh_map_new());
  return v;
}

// rt.singleton / rt.pure.singleton (mkset): {[x]: x}, a one-entry object
// mapping the value to itself; undefined for undefined
static inline rh_val rh_singleton(rh_val x) {
  if (rh_is_undef(x)) return rh_undef;
  rh_map *m = rh_map_new();
  rh_map_set(m, x, x);
  return rh_mapv(m);
}
static inline rh_val rh_pure_singleton(rh_val x) { return rh_singleton(x); }

// rt.stateful.mkset: add x to the set, as s[x] = x; skips undefined
static inline rh_val rh_stateful_mkset_init(void) { return rh_mapv(rh_map_new()); }
static inline rh_val rh_stateful_mkset(rh_val s, rh_val x) {
  if (rh_is_undef(x)) return s;
  if (s.tag != RH_MAP) s = rh_stateful_mkset_init();
  rh_map_set(s.u.map, x, x);
  return s;
}

// rt.record: a record from n arguments, alternating key and value. A field
// whose value is undefined is omitted; with none left it is the empty object,
// not undefined.
// A field whose key or value is undefined is omitted (rt.record).
static inline rh_map *rh_record_fields(int n, va_list ap) {
  rh_map *m = rh_map_new();
  for (int i = 0; i + 1 < n; i += 2) {
    rh_val k = va_arg(ap, rh_val);
    rh_val v = va_arg(ap, rh_val);
    if (!rh_is_undef(k) && !rh_is_undef(v)) rh_map_set(m, k, v);
  }
  return m;
}

static inline rh_val rh_record(int n, ...) {
  va_list ap;
  va_start(ap, n);
  rh_map *m = rh_record_fields(n, ap);
  va_end(ap);
  return rh_mapv(m);
}

// a maybe record {...}?: undefined if it stores no field (rt.recordMaybe)
static inline rh_val rh_record_maybe(int n, ...) {
  va_list ap;
  va_start(ap, n);
  rh_map *m = rh_record_fields(n, ap);
  va_end(ap);
  return m->count == 0 ? rh_undef : rh_mapv(m);
}

// ----- generic get: obj[key] over maps, arrays, strings and borrowed JSON -----

// The character at UTF-16 index i, as JS's s[i] reads it. Divergence: an index
// landing on half of a surrogate pair is undefined here, since a lone
// surrogate has no UTF-8 encoding.
static inline rh_val rh_str_char_at(rh_str s, uint32_t i) {
  uint32_t pos = 0, unit = 0, l;
  while (pos < s.len) {
    uint32_t cp = rh_utf8_at(s.ptr, s.len, pos, &l);
    uint32_t units = cp >= 0x10000 ? 2 : 1;
    if (unit == i) return units == 1 ? rh_strv(s.ptr + pos, l) : rh_undef;
    if (unit + units > i) return rh_undef;
    unit += units;
    pos += l;
  }
  return rh_undef;
}

// ----- random access into borrowed JSON: lazy side indexes -----
//
// yyjson finds an array element or an object member by walking from the
// start: yyjson_arr_get is linear unless the array is flat (scalars only),
// yyjson_obj_getn always is. A query that looks into the same input
// container once per row -- cats[row.cat], keys[row.key], a join on a
// shared index -- would be quadratic.
//
// So a large container gets an index the first time it pays off: an array a
// vector of element pointers, an object a hash table from name to value.
// Indexes live in a table keyed by the container's address (the document is
// immutable, so they never go stale) and are built at most once each, from
// the arena.
//
// When to build. An index costs time and memory -- 8 bytes per element, 64
// to 128 per object member -- that only repeated lookups into the same
// container repay, and most containers are looked into a few times each:
// the rows of the input. So a container is searched linearly until the
// steps spent on it reach RH_JIDX_WORK times its size, counting the
// position each search actually reached (i + 1 for element i of an array;
// for an object, how far the search went). A lookup table read once per row
// gets there quickly; a row read for a few fields never does. Containers of
// at most RH_JIDX_MIN entries, and flat arrays, are always searched
// directly and get no record either.
//
// Duplicate names in an object: the first counts, as yyjson_obj_getn finds
// it.

#define RH_JIDX_MIN 64
#define RH_JIDX_WORK 4

typedef struct { const char *name; uint32_t len; unsigned long hash; yyjson_val *val; } rh_jslot;

typedef struct {
  yyjson_val *c;      // the container
  size_t work;        // linear steps spent on it so far
  yyjson_val **elems; // array: element i, once indexed
  rh_jslot *slots;    // object: open-addressed by name hash, once indexed
  uint32_t mask;      // object: slot count - 1
} rh_jidx;

static struct { rh_jidx **tab; uint32_t cap, count; } rh_jidx_tab = {0};

static inline unsigned long rh_hash_ptr(const void *p) {
  return (unsigned long)rh_mix64((uint64_t)(uintptr_t)p);
}

// the index record of container c, created empty on first use
static inline rh_jidx *rh_jidx_of(yyjson_val *c) {
  if (2 * (rh_jidx_tab.count + 1) > rh_jidx_tab.cap) {
    uint32_t cap = rh_jidx_tab.cap ? 2 * rh_jidx_tab.cap : 64;
    rh_jidx **tab = (rh_jidx **)rh_alloc(cap * sizeof *tab);
    memset(tab, 0, cap * sizeof *tab);
    for (uint32_t i = 0; i < rh_jidx_tab.cap; i++) {
      rh_jidx *x = rh_jidx_tab.tab[i];
      if (!x) continue;
      uint32_t j = (uint32_t)rh_hash_ptr(x->c) & (cap - 1);
      while (tab[j]) j = (j + 1) & (cap - 1);
      tab[j] = x;
    }
    rh_jidx_tab.tab = tab;
    rh_jidx_tab.cap = cap;
  }
  uint32_t mask = rh_jidx_tab.cap - 1, j = (uint32_t)rh_hash_ptr(c) & mask;
  for (rh_jidx *x; (x = rh_jidx_tab.tab[j]); j = (j + 1) & mask)
    if (x->c == c) return x;
  rh_jidx *x = (rh_jidx *)rh_alloc(sizeof *x);
  memset(x, 0, sizeof *x);
  x->c = c;
  rh_jidx_tab.tab[j] = x;
  rh_jidx_tab.count++;
  return x;
}

// element i of a large, nested JSON array (rh_json_arr_at), through its index
RH_OUT_OF_LINE yyjson_val *rh_json_arr_at_large(yyjson_val *a, uint32_t i) {
  size_t n = yyjson_arr_size(a);
  rh_jidx *x = rh_jidx_of(a);
  if (!x->elems) {
    x->work += (size_t)i + 1;
    if (x->work < RH_JIDX_WORK * n) return yyjson_arr_get(a, i);
    x->elems = (yyjson_val **)rh_alloc(n * sizeof *x->elems);
    size_t idx, max;
    yyjson_val *e;
    yyjson_arr_foreach(a, idx, max, e) x->elems[idx] = e;
  }
  return x->elems[i];
}

// element i of a JSON array, or NULL
RH_HOT yyjson_val *rh_json_arr_at(yyjson_val *a, uint32_t i) {
  size_t n = yyjson_arr_size(a);
  if (i >= n) return NULL;
  if (n <= RH_JIDX_MIN || unsafe_yyjson_arr_is_flat(a)) return yyjson_arr_get(a, i);
  return rh_json_arr_at_large(a, i);
}

// yyjson_obj_getn's linear search -- the first member named `name`, or
// NULL -- that also adds to *steps how many members it looked at
static inline yyjson_val *rh_json_obj_scan(yyjson_val *o, const char *name, uint32_t len, size_t *steps) {
  yyjson_obj_iter it;
  yyjson_obj_iter_init(o, &it);
  for (yyjson_val *k; (k = yyjson_obj_iter_next(&it));) {
    (*steps)++;
    if (rh_str_eq(rh_jstr(k), rh_str_lit(name, len)))
      return yyjson_obj_iter_get_val(k);
  }
  return NULL;
}

// member `name` of a large JSON object (rh_json_obj_get), through its index
RH_OUT_OF_LINE yyjson_val *rh_json_obj_get_large(yyjson_val *o, const char *name, uint32_t len) {
  size_t n = yyjson_obj_size(o);
  rh_jidx *x = rh_jidx_of(o);
  if (!x->slots) {
    yyjson_val *v = rh_json_obj_scan(o, name, len, &x->work);
    if (x->work < RH_JIDX_WORK * n) return v;
    uint32_t cap = 1;
    while (cap < 2 * n) cap *= 2;
    x->slots = (rh_jslot *)rh_alloc(cap * sizeof *x->slots);
    memset(x->slots, 0, cap * sizeof *x->slots);
    x->mask = cap - 1;
    yyjson_obj_iter it;
    yyjson_obj_iter_init(o, &it);
    for (yyjson_val *k; (k = yyjson_obj_iter_next(&it));) {
      rh_str nm = rh_jstr(k);
      unsigned long h = rh_hash_str(nm.ptr, nm.len);
      uint32_t j = (uint32_t)h & x->mask;
      for (; x->slots[j].name; j = (j + 1) & x->mask)
        if (x->slots[j].hash == h && rh_str_eq(rh_str_lit(x->slots[j].name, x->slots[j].len), nm)) break;
      if (x->slots[j].name) continue; // a duplicate name: the first one stays
      x->slots[j] = (rh_jslot){nm.ptr, nm.len, h, yyjson_obj_iter_get_val(k)};
    }
  }
  unsigned long h = rh_hash_str(name, len);
  for (uint32_t j = (uint32_t)h & x->mask; x->slots[j].name; j = (j + 1) & x->mask)
    if (x->slots[j].hash == h && x->slots[j].len == len && !memcmp(x->slots[j].name, name, len))
      return x->slots[j].val;
  return NULL;
}

// member `name` of a JSON object, or NULL
RH_HOT yyjson_val *rh_json_obj_get(yyjson_val *o, const char *name, uint32_t len) {
  if (yyjson_obj_size(o) <= RH_JIDX_MIN) return yyjson_obj_getn(o, name, len);
  return rh_json_obj_get_large(o, name, len);
}

// j[key] on a borrowed JSON object or array, as obj[key] reads it: NULL when
// missing, or when j is not a container
static inline yyjson_val *rh_json_get(yyjson_val *j, rh_val key) {
  if (!j || rh_is_undef(key)) return NULL;
  if (yyjson_is_obj(j)) {
    // a string is already the name; anything else renders to one
    rh_val u = rh_unwrap(key);
    char buf[16];
    rh_str k = u.tag == RH_STR ? rh_val_str(u) : rh_key_name(rh_to_key(u), buf);
    return rh_json_obj_get(j, k.ptr, k.len);
  }
  uint32_t i;
  if (yyjson_is_arr(j)) return rh_index(key, &i) ? rh_json_arr_at(j, i) : NULL;
  return NULL;
}

static inline rh_val rh_get(rh_val obj, rh_val key) {
  if (rh_is_undef(obj) || rh_is_undef(key)) return rh_undef;
  uint32_t i;
  if (obj.tag == RH_MAP) return rh_map_get(obj.u.map, key);
  if (obj.tag == RH_TAB) return rh_tab_get(obj.u.tab, key);
  if (obj.tag == RH_ROW) return rh_row_get(obj, key);
  if (obj.tag == RH_ARR) {
    if (!rh_index(key, &i) || i >= obj.u.arr->count) return rh_undef;
    return obj.u.arr->items[i];
  }
  if (obj.tag == RH_JSON) {
    yyjson_val *j = obj.u.json;
    if (yyjson_is_obj(j) || yyjson_is_arr(j)) return rh_jsonv(rh_json_get(j, key));
    if (yyjson_is_str(j)) obj = rh_unwrap(obj);
  }
  if (obj.tag == RH_STR) {
    if (!rh_index(key, &i)) return rh_undef;
    return rh_str_char_at(rh_val_str(obj), i);
  }
  return rh_undef;
}

// ----- iteration -----
//
// Mirrors JS `for (let k in obj)`: object keys in insertion order, array and
// string indices in order. Indices are integer keys (rh_i64), a deliberate
// divergence from for-in's strings -- array indices and the index-like names
// of objects alike (see map keys); they print as "0", "1", ... wherever they
// become object keys. Both array representations
// iterate -- a borrowed JSON array and an rh_arr built by the `array`
// stateful op.

// A borrowed JSON container is walked with yyjson's own cursor, never by
// position: yyjson_arr_get is linear whenever the array is not flat -- and an
// array of objects, which is the usual input shape, is not flat -- so indexing
// each step in turn would make a single loop quadratic. rh_jit is that walk;
// rh_iter uses it for JSON, and typed loops (rh_jit_next_i / _s) directly.
typedef struct {
  yyjson_val *c; // the container, or NULL: no entries
  bool arr;
  size_t i;      // arrays: the next index
  union {
    yyjson_obj_iter obj;
    yyjson_arr_iter arr;
  } at;
} rh_jit;

// anything but an object or array, NULL included, has no entries
static inline rh_jit rh_jit_begin(yyjson_val *c) {
  rh_jit it;
  memset(&it, 0, sizeof it);
  if (c && yyjson_is_obj(c)) yyjson_obj_iter_init(c, &it.at.obj);
  else if (c && yyjson_is_arr(c)) { yyjson_arr_iter_init(c, &it.at.arr); it.arr = true; }
  else c = NULL;
  it.c = c;
  return it;
}

// the next entry: an array element and its index (*name NULL), or an object
// member and its name node
RH_HOT bool rh_jit_step(rh_jit *it, yyjson_val **name, size_t *i, yyjson_val **val) {
  if (!it->c) return false;
  if (it->arr) {
    yyjson_val *e = yyjson_arr_iter_next(&it->at.arr);
    if (!e) return false;
    *name = NULL;
    *i = it->i++;
    *val = e;
    return true;
  }
  yyjson_val *k = yyjson_obj_iter_next(&it->at.obj);
  if (!k) return false;
  *name = k;
  *val = yyjson_obj_iter_get_val(k);
  return true;
}

typedef struct {
  rh_val obj;
  uint32_t i, n; // maps and arrays: the next entry, and how many; strings:
                 // i is the UTF-16 index of the next character
  uint32_t pos;  // strings: byte offset of the next character
  rh_jit json;   // borrowed JSON containers
} rh_iter;

static inline rh_iter rh_iter_begin(rh_val v) {
  rh_iter it;
  memset(&it, 0, sizeof(it));
  if (v.tag == RH_JSON && yyjson_is_str(v.u.json)) v = rh_unwrap(v);
  it.obj = v;
  if (v.tag == RH_MAP) it.n = v.u.map->count;
  else if (v.tag == RH_TAB) it.n = v.u.tab->count;
  else if (v.tag == RH_ROW) it.n = v.u.tab->ty->ncols;
  else if (v.tag == RH_ARR) it.n = v.u.arr->count;
  else if (v.tag == RH_JSON) it.json = rh_jit_begin(v.u.json);
  return it;
}

static inline bool rh_iter_next(rh_iter *it, rh_val *key, rh_val *val) {
  if (it->obj.tag == RH_STR) {
    // one entry per character, keyed by its UTF-16 index. Divergence: JS
    // yields a supplementary character as two lone surrogates; here it is one
    // entry and the next index is skipped.
    rh_str s = rh_val_str(it->obj);
    if (it->pos >= s.len) return false;
    uint32_t l, cp = rh_utf8_at(s.ptr, s.len, it->pos, &l);
    *key = rh_i64(it->i);
    *val = rh_strv(s.ptr + it->pos, l);
    it->pos += l;
    it->i += cp >= 0x10000 ? 2 : 1;
    return true;
  }
  if (it->obj.tag == RH_MAP || it->obj.tag == RH_TAB || it->obj.tag == RH_ROW || it->obj.tag == RH_ARR) {
    // entries holding undefined are skipped, as rt.entries skips them -- a
    // slot rh_slot created but nothing filled, say. (Input containers have
    // none: JSON has no undefined.)
    while (it->i < it->n) {
      uint32_t i = it->i++;
      rh_val v;
      if (it->obj.tag == RH_MAP) {
        rh_entry *e = &it->obj.u.map->entries[i];
        v = e->val;
        *key = e->key;
      } else if (it->obj.tag == RH_TAB) {
        v = rh_tab_entry(it->obj.u.tab, i);
        *key = rh_tab_key(it->obj.u.tab, i);
      } else if (it->obj.tag == RH_ROW) {
        v = rh_tab_cell(it->obj.u.tab, i, it->obj.len);
        *key = rh_row_key(it->obj.u.tab, i);
      } else {
        v = it->obj.u.arr->items[i];
        *key = rh_i64(i);
      }
      if (v.tag == RH_UNDEF) continue;
      *val = v;
      return true;
    }
    return false;
  }
  // borrowed JSON (anything else has no entries: rh_jit is empty)
  yyjson_val *name, *e;
  size_t i;
  if (!rh_jit_step(&it->json, &name, &i, &e)) return false;
  // an index-like name is an integer, as it would be in a map
  *key = name ? rh_to_key(rh_box_str(rh_jstr(name))) : rh_i64((int64_t)i);
  *val = rh_jsonv(e);
  return true;
}

// ----- path slots (src/simple-runtime.js:453-486) -----
//
// rt.init / rt.update walk a path of keys, auto-vivifying an object at each
// level, and bail out if any key is undefined. The C form returns a pointer to
// the destination slot, or NULL when the walk bails.
//
// Like JS's `obj[ix] ??= {}`, a level holding null is replaced by a fresh
// object. A level holding a borrowed JSON object is replaced by a copy of it,
// where JS would write into the input object itself; so is a typed table
// (see typed tables), which only generated code writes. rt.init's `obj[ix] ??= init()` on the final slot is the caller's:
// `if (rh_is_nullish(*p)) *p = init;`.

static inline rh_val *rh_slot(rh_val *root, const rh_val *keys, int n) {
  rh_val *cur = root;
  for (int i = 0; i < n; i++) {
    if (rh_is_undef(keys[i])) return NULL;
    if (cur->tag != RH_MAP) {
      if (rh_is_nullish(*cur)) *cur = rh_mapv(rh_map_new());
      // a borrowed input object, a table or a row is read-only here: write
      // into a copy of it
      else if (cur->tag == RH_TAB || cur->tag == RH_ROW || (cur->tag == RH_JSON && yyjson_is_obj(cur->u.json))) *cur = rh_update_init(*cur);
      else return NULL; // not an object: cannot descend
    }
    rh_entry *e = rh_map_slot(cur->u.map, keys[i], NULL);
    cur = &e->val;
  }
  return cur;
}

// ----- typed access: the unboxed representations of src/cnew/value.js -----
//
// Where the schema gives a value a concrete type, c-new reads input JSON as
// yyjson_val* and C scalars directly, and computes with C's operators in the
// C types, as the old "c" backend does.
//
// The schema is a contract: a typed read of a value that does not have its
// type aborts (rh_schema_fail). Missing values are not violations where the
// schema allows them; the reads take `req`, whether the value must be there.

RH_FAIL void rh_schema_fail(const char *want, yyjson_val *j) {
  fprintf(stderr, "rhyme: input does not match schema: expected %s, got %s\n", want,
          j ? yyjson_get_type_desc(j) : "nothing");
  exit(1);
}

// The integer a JSON number holds, if it holds one; an integral real counts.
RH_HOT bool rh_j_int64(yyjson_val *j, int64_t *out) {
  if (yyjson_is_sint(j)) { *out = yyjson_get_sint(j); return true; }
  if (yyjson_is_uint(j)) {
    uint64_t u = yyjson_get_uint(j);
    if (u > INT64_MAX) return false;
    *out = (int64_t)u;
    return true;
  }
  if (yyjson_is_real(j)) {
    double d = yyjson_get_real(j);
    if (!rh_is_int64(d)) return false;
    *out = (int64_t)d;
    return true;
  }
  return false;
}

// rh_j_<type>(j, req): the value of JSON j as a C value of a Rhyme type. A
// NULL j is 0 (the caller tracks presence), or a violation if req. A number
// out of the type's range is a violation, not wrapped around.
#define RH_J_INT(NAME, T, LO, HI)                                       \
  RH_HOT T rh_j_##NAME(yyjson_val *j, bool req) {                       \
    int64_t v;                                                          \
    if (!j) {                                                           \
      if (req) rh_schema_fail(#NAME, j);                                \
      return 0;                                                         \
    }                                                                   \
    if (!rh_j_int64(j, &v) || v < (int64_t)(LO) || v > (int64_t)(HI))   \
      rh_schema_fail(#NAME, j);                                         \
    return (T)v;                                                        \
  }
RH_J_INT(u8, uint8_t, 0, UINT8_MAX)
RH_J_INT(u16, uint16_t, 0, UINT16_MAX)
RH_J_INT(u32, uint32_t, 0, UINT32_MAX)
RH_J_INT(i8, int8_t, INT8_MIN, INT8_MAX)
RH_J_INT(i16, int16_t, INT16_MIN, INT16_MAX)
RH_J_INT(i32, int32_t, INT32_MIN, INT32_MAX)
RH_J_INT(i64, int64_t, INT64_MIN, INT64_MAX)
#undef RH_J_INT

RH_HOT uint64_t rh_j_u64(yyjson_val *j, bool req) {
  if (!j) {
    if (req) rh_schema_fail("u64", j);
    return 0;
  }
  if (yyjson_is_uint(j)) return yyjson_get_uint(j);
  int64_t v;
  if (yyjson_is_sint(j) && (v = yyjson_get_sint(j)) >= 0) return (uint64_t)v;
  if (yyjson_is_real(j)) {
    double d = yyjson_get_real(j);
    if (d == trunc(d) && d >= 0 && d < 18446744073709551616.0) return (uint64_t)d;
  }
  rh_schema_fail("u64", j);
  return 0;
}

RH_HOT double rh_j_f64(yyjson_val *j, bool req) {
  if (!j) {
    if (req) rh_schema_fail("f64", j);
    return 0;
  }
  if (!yyjson_is_num(j)) rh_schema_fail("f64", j);
  return yyjson_get_num(j);
}

RH_HOT float rh_j_f32(yyjson_val *j, bool req) {
  if (!j) {
    if (req) rh_schema_fail("f32", j);
    return 0;
  }
  if (!yyjson_is_num(j)) rh_schema_fail("f32", j);
  // rounded as Math.fround: a number past the float range rounds to infinity
  double d = yyjson_get_num(j), f = rh_fround(d);
  if (isinf(f) && !isinf(d)) rh_schema_fail("f32", j);
  return (float)f;
}

RH_HOT bool rh_j_boolean(yyjson_val *j, bool req) {
  if (!j) {
    if (req) rh_schema_fail("boolean", j);
    return false;
  }
  if (!yyjson_is_bool(j)) rh_schema_fail("boolean", j);
  return yyjson_get_bool(j);
}

// a string: missing is the NULL pointer, as in every rh_str
RH_HOT rh_str rh_j_str(yyjson_val *j, bool req) {
  if (!j) {
    if (req) rh_schema_fail("string", j);
    return rh_no_str;
  }
  if (!yyjson_is_str(j)) rh_schema_fail("string", j);
  return rh_jstr(j);
}

// (the uncommon cases of rh_jget / rh_jat, out of line: j not an object /
// not an array, or i not an index of it)
RH_OUT_OF_LINE yyjson_val *rh_jget_other(yyjson_val *j, const char *name, uint32_t len) {
  return rh_json_get(j, rh_strv(name, len));
}
RH_OUT_OF_LINE yyjson_val *rh_jat_other(yyjson_val *j, int64_t i) {
  return rh_json_get(j, rh_i64(i));
}
// rh_json_get with a typed key: a name, a string, an integer. A name in an
// object -- a field read, typed code's most frequent step -- goes straight
// to the member lookup rh_json_get would make.
RH_HOT yyjson_val *rh_jget(yyjson_val *j, const char *name, uint32_t len) {
  if (j && yyjson_is_obj(j)) return rh_json_obj_get(j, name, len);
  return rh_jget_other(j, name, len);
}
RH_HOT yyjson_val *rh_jget_s(yyjson_val *j, rh_str k) {
  return k.ptr ? rh_jget(j, k.ptr, k.len) : NULL;
}
RH_HOT yyjson_val *rh_jat(yyjson_val *j, int64_t i) {
  if (j && yyjson_is_arr(j) && i >= 0 && i <= UINT32_MAX) return rh_json_arr_at(j, (uint32_t)i);
  return rh_jat_other(j, i);
}

// Typed loops over a borrowed JSON container (rh_jit): _i yields the key as
// an integer (an array index, or an object member's name as a number,
// rh_name_num), _s as a string (a member's name, or an array index rendered).
// (an object member's name as an integer key, an array index as a string
// key: out of line)
RH_OUT_OF_LINE int64_t rh_jit_name_int(yyjson_val *name) {
  double d = rh_name_num(rh_jstr(name));
  if (!rh_is_int64(d)) rh_schema_fail("an integer key", name);
  return (int64_t)d;
}
RH_OUT_OF_LINE rh_str rh_jit_index_str(size_t i) {
  char *s = (char *)rh_alloc(24);
  return rh_str_lit(s, (uint32_t)snprintf(s, 24, "%zu", i));
}

RH_HOT bool rh_jit_next_i(rh_jit *it, int64_t *key, yyjson_val **val) {
  yyjson_val *name;
  size_t i;
  if (!rh_jit_step(it, &name, &i, val)) return false;
  *key = name ? rh_jit_name_int(name) : (int64_t)i;
  return true;
}

RH_HOT bool rh_jit_next_s(rh_jit *it, rh_str *key, yyjson_val **val) {
  yyjson_val *name;
  size_t i;
  if (!rh_jit_step(it, &name, &i, val)) return false;
  *key = name ? rh_jstr(name) : rh_jit_index_str(i);
  return true;
}

// A boxed value as a typed one, where a typed consumer reads a boxed
// producer (a tmp, a projection key). Missing is 0 or the NULL string; the
// caller tests presence on the rh_val. A fraction becomes an integer as a C
// cast does, toward zero, and wraps around modulo 2^64.
static inline uint64_t rh_unbox_u64(rh_val v) {
  uint64_t u;
  if (rh_to_uint64(v, &u)) return u;
  double d = rh_num(v);
  if (!isfinite(d)) return 0;
  return rh_to_uint64(rh_f64(trunc(d)), &u) ? u : 0;
}
static inline int64_t rh_unbox_i64(rh_val v) { return (int64_t)rh_unbox_u64(v); }
static inline double rh_unbox_f64(rh_val v) { return rh_num(v); }
static inline bool rh_unbox_boolean(rh_val v) {
  v = rh_unwrap(v);
  return v.tag == RH_BOOL && v.u.b;
}
static inline rh_str rh_unbox_str(rh_val v) {
  return rh_is_undef(v) ? rh_no_str : rh_to_string(v);
}


// ----- output: JSON.stringify -----

static inline void rh_print_val(rh_val v);

static inline void rh_print_str(rh_str s) {
  putchar('"');
  for (uint32_t i = 0; i < s.len; i++) {
    char ch = s.ptr[i];
    switch (ch) {
      case '"': fputs("\\\"", stdout); break;
      case '\\': fputs("\\\\", stdout); break;
      case '\b': fputs("\\b", stdout); break;
      case '\f': fputs("\\f", stdout); break;
      case '\n': fputs("\\n", stdout); break;
      case '\r': fputs("\\r", stdout); break;
      case '\t': fputs("\\t", stdout); break;
      default:
        if ((unsigned char)ch < 0x20) printf("\\u%04x", ch);
        else putchar(ch);
    }
  }
  putchar('"');
}

static inline void rh_print_map(rh_map *m) {
  // insertion order; see the divergences at the top of the file
  putchar('{');
  bool first = true;
  for (uint32_t i = 0; i < m->count; i++) {
    rh_entry *e = &m->entries[i];
    if (rh_is_undef(e->val)) continue; // JSON.stringify drops undefined values
    if (!first) putchar(',');
    first = false;
    char buf[16];
    rh_print_str(rh_key_name(e->key, buf)); // an index rendered as its name
    putchar(':');
    rh_print_val(e->val);
  }
  putchar('}');
}

// a row: its fields in the record's order
static inline void rh_print_row(rh_val row) {
  const rh_tab *t = row.u.tab;
  putchar('{');
  for (uint32_t k = 0; k < t->ty->ncols; k++) {
    if (k) putchar(',');
    const char *n = t->ty->names[k];
    rh_print_str(rh_str_lit(n, (uint32_t)strlen(n)));
    putchar(':');
    rh_print_val(rh_tab_cell(t, k, row.len));
  }
  putchar('}');
}

static inline void rh_print_tab(rh_tab *t) {
  putchar('{');
  bool first = true;
  for (uint32_t i = 0; i < t->count; i++) {
    rh_val v = rh_tab_entry(t, i);
    if (rh_is_undef(v)) continue;
    if (!first) putchar(',');
    first = false;
    if (t->ty->str_keys) rh_print_str(t->keys.s[i]);
    else printf("\"%lld\"", (long long)t->keys.i[i]);
    putchar(':');
    rh_print_val(v);
  }
  putchar('}');
}

// Walked here rather than handed to yyjson_val_write, so that borrowed numbers
// and strings print exactly as computed ones do -- yyjson writes a real 3.0 as
// "3.0", JSON.stringify as "3".
static inline void rh_print_json(yyjson_val *j) {
  if (yyjson_is_obj(j)) {
    putchar('{');
    yyjson_obj_iter it;
    yyjson_obj_iter_init(j, &it);
    yyjson_val *k;
    bool first = true;
    while ((k = yyjson_obj_iter_next(&it))) {
      if (!first) putchar(',');
      first = false;
      rh_print_str(rh_jstr(k));
      putchar(':');
      rh_print_json(yyjson_obj_iter_get_val(k));
    }
    putchar('}');
  } else if (yyjson_is_arr(j)) {
    putchar('[');
    size_t idx, max;
    yyjson_val *e;
    yyjson_arr_foreach(j, idx, max, e) {
      if (idx) putchar(',');
      rh_print_json(e);
    }
    putchar(']');
  } else {
    rh_print_val(rh_unwrap(rh_jsonv(j)));
  }
}

static inline void rh_print_val(rh_val v) {
  char buf[40];
  switch (v.tag) {
    case RH_UNDEF: fputs("undefined", stdout); break;
    case RH_NULL: fputs("null", stdout); break;
    case RH_BOOL: fputs(v.u.b ? "true" : "false", stdout); break;
    case RH_I64: printf("%lld", (long long)v.u.i64); break;
    case RH_F64:
      rh_fmt_double(buf, sizeof(buf), v.u.f64);
      fputs(buf, stdout);
      break;
    case RH_STR: rh_print_str(rh_val_str(v)); break;
    case RH_JSON: rh_print_json(v.u.json); break;
    case RH_MAP: rh_print_map(v.u.map); break;
    case RH_TAB: rh_print_tab(v.u.tab); break;
    case RH_ROW: rh_print_row(v); break;
    case RH_ARR: {
      putchar('[');
      for (uint32_t i = 0; i < v.u.arr->count; i++) {
        if (i) putchar(',');
        // JSON.stringify has no undefined, and writes null in an array
        if (rh_is_undef(v.u.arr->items[i])) fputs("null", stdout);
        else rh_print_val(v.u.arr->items[i]);
      }
      putchar(']');
      break;
    }
    default: fputs("null", stdout);
  }
}

// ----- input -----

static inline yyjson_doc *rh_load_json(const char *path) {
  yyjson_read_err err;
  yyjson_doc *doc = yyjson_read_file(path, 0, NULL, &err);
  if (!doc) {
    fprintf(stderr, "rhyme: cannot read %s: %s\n", path, err.msg);
    exit(1);
  }
  return doc;
}

// The query's runtime input (JS's `inp`): JSON text in argv[1], as the root
// of its document. No argument is NULL -- undefined, as inp is when the query
// is called without one.
static inline yyjson_val *rh_read_input_json(int argc, char **argv) {
  if (argc < 2) return NULL;
  yyjson_read_err err;
  yyjson_doc *doc = yyjson_read_opts(argv[1], strlen(argv[1]), 0, NULL, &err);
  if (!doc) {
    fprintf(stderr, "rhyme: cannot parse input: %s\n", err.msg);
    exit(1);
  }
  return yyjson_doc_get_root(doc);
}

#endif // RHYME_RT_H
