// Value representations for the c-new backend (src/c-codegen.js).
//
// A value describes *where a C expression lives and how to read it*, not a
// runtime object: everything here is compile-time metadata. Expression
// emitters return values; statements consume them through the accessors at
// the bottom, never by reading `expr` directly. That keeps the choice of
// representation local to this file and the emitters that produce it.
//
// Fields of every value:
//
//   repr          which representation (REPR below)
//   expr          the C expression: a primary or unary expression -- a name,
//                 a literal, a call, a cast, or parenthesized -- so it can be
//                 an operand as it stands, e.g. cast with (T)expr
//   schema        the type checker's annotation of the IR node it came from
//                 ({ type, props }), or undefined
//   deps          the C names expr reads, as a Set: loop bindings, gen<i>,
//                 tmp<i>, proj<id>, and HEAP for anything read through a tmp
//                 or projection. The CSE in c-codegen.js drops a shared value
//                 when one of them may have changed. A value computed from
//                 others reads what they read: unionDeps.
//   unshared      true if the expression must be evaluated at each use: it
//                 may make a new object ({}, [], mkset, ...), or be computed
//                 from one that does. CSE never shares those -- each use
//                 must get its own object, since either may be stored and
//                 mutated.
//   maybeMissing  false if the value is statically known to be there (a
//                 constant, a loop key, a read the schema requires); then no
//                 presence test is emitted for it
//   constant      for a typed constant: its JS value (a number, boolean or
//                 string), or undefined. Constants are rendered where they
//                 are used -- boxed as rh_i64(1), as a literal of the type an
//                 operation needs, as a name argument ("value", 5) -- and
//                 never bound to a local.
//
// ----- representations -----
//
//   boxed    expr is an rh_val, the tagged union of runtime/rhyme_rt.h.
//            Holds any value; missing is RH_UNDEF.
//
//   scalar   expr is a C number or bool of the Rhyme primitive type `type`
//            (u8 .. u64, i8 .. i64, f32, f64, boolean; C types in
//            cnew/types.js). Has no spare state for missing, so it carries
//            `present`: a C condition, true when the value is there, or
//            null when it always is (maybeMissing is then false). A
//            comparison is a boolean scalar `true` whose presence is the
//            test: true or missing, never false, as rt.pure's comparisons.
//
//   str      expr is an rh_str (pointer + byte length) borrowed from the
//            input, a literal or the arena. Missing is a NULL pointer.
//
//   json     expr is a yyjson_val* borrowed from an input document. Missing
//            is NULL.
//
//   tab      expr is an rh_tab* (runtime/rhyme_rt.h, typed tables): a level
//            of a result table, `tab` = { tmp, level } -- which table, and
//            how many keys lead to this level -- for the key and value types
//            (the tmp's storage plan, cnew/storage.js). Missing is NULL (a
//            child table a get did not find). Boxed code sees it through
//            rh_tabv.
//
// The boxed, str, json and tab representations keep missing in-band; a scalar
// keeps it in a C condition. guard / presentOf answer for all of them, and
// skip the test for a value that is not maybeMissing.
//
// guard, presentOf and asBoxed may repeat expr (and present) in the text
// they build. c-codegen.js binds every step to a local, so the values they
// see are names or constants.
//
// Which representation an IR node gets is decided from its type (cnew/
// types.js, unboxedType) and where the value comes from; the storage of tmps is
// planned in cnew/storage.js.

const { cTypeOf, boxClass } = require("./types")
const { cStr } = require("./utils")

const REPR = {
  BOXED: "boxed",
  SCALAR: "scalar",
  STR: "str",
  JSON: "json",
  TAB: "tab",
}

let value = {}

const NO_DEPS = new Set()

let common = ({ deps = NO_DEPS, unshared = false, schema, constant, maybeMissing = true } = {}) =>
  ({ schema, deps, unshared, constant, maybeMissing: constant === undefined && maybeMissing })

value.boxed = (expr, opts) => ({ repr: REPR.BOXED, expr, ...common(opts) })

// type: the Rhyme primitive type, as its typeSym ("u32", "f64", "boolean")
value.scalar = (expr, type, { present = null, ...opts } = {}) => {
  cTypeOf(type) // fails on a type with no C counterpart
  return { repr: REPR.SCALAR, expr, type, present, ...common({ ...opts, maybeMissing: present != null }) }
}

value.str = (expr, opts) => ({ repr: REPR.STR, expr, ...common(opts) })

value.json = (expr, opts) => ({ repr: REPR.JSON, expr, ...common(opts) })

// tab: { tmp, level }
value.tab = (expr, tab, opts) => ({ repr: REPR.TAB, expr, tab, ...common(opts) })

// the deps of a value computed from the values xs
let unionDeps = xs => {
  let s = new Set()
  for (let x of xs) for (let d of x.deps) s.add(d)
  return s
}

let unknownRepr = x => {
  throw new Error("c-new: unknown value representation " + JSON.stringify(x))
}

// The C type to declare a local holding the value as: decided by the
// representation (and a scalar's type). A scalar's presence, when it has
// one, needs a bool local of its own.
let cDeclType = x => {
  switch (x.repr) {
    case REPR.BOXED: return "rh_val"
    case REPR.SCALAR: return cTypeOf(x.type)
    case REPR.STR: return "rh_str"
    case REPR.JSON: return "yyjson_val *"
    case REPR.TAB: return "rh_tab *"
    default: return unknownRepr(x)
  }
}

// C predicate that is true when the value is missing, or null when it
// statically cannot be.
let guard = x => {
  if (!x.maybeMissing) return null
  switch (x.repr) {
    case REPR.BOXED: return `rh_is_undef(${x.expr})`
    case REPR.SCALAR: return `!(${x.present})`
    case REPR.STR: return `(${x.expr}).ptr == NULL` // . binds tighter than a cast
    case REPR.JSON: case REPR.TAB: return `${x.expr} == NULL`
    default: return unknownRepr(x)
  }
}

// C predicate that is true when the value is present ("true" if always).
let presentOf = x => {
  if (!x.maybeMissing) return "true"
  switch (x.repr) {
    case REPR.BOXED: return `!rh_is_undef(${x.expr})`
    case REPR.SCALAR: return x.present
    case REPR.STR: return `(${x.expr}).ptr != NULL`
    case REPR.JSON: case REPR.TAB: return `${x.expr} != NULL`
    default: return unknownRepr(x)
  }
}

// The rh_val text of a constant. number -> rh_i64 for safe integers, rh_f64
// otherwise; string -> rh_strv; {} and [] -> a new map / array. A non-empty
// object or array literal is an error, as in quoteConst.
let cConst = k => {
  if (k === undefined) return "rh_undef"
  if (k === null) return "rh_null"
  if (typeof k == "boolean") return `rh_bool(${k})`
  if (typeof k == "number") {
    if (Number.isSafeInteger(k)) return `rh_i64(${k})`
    if (Number.isNaN(k)) return "rh_f64(NAN)"
    if (!Number.isFinite(k)) return `rh_f64(${k > 0 ? "INFINITY" : "-INFINITY"})`
    return `rh_f64(${k})`
  }
  if (typeof k == "string") {
    let { lit, len } = cStr(k)
    return `rh_strv(${lit}, ${len})`
  }
  if (k instanceof Array && k.length == 0) return "rh_arrv(rh_arr_new())"
  if (typeof k == "object" && Object.keys(k).length == 0) return "rh_mapv(rh_map_new())"
  throw new Error("c-new: unsupported constant " + JSON.stringify(k))
}

// rh_val text for a present scalar of Rhyme type `type`, by its boxClass:
// the boxing functions' parameter types do the conversion. u64 goes through
// rh_u64v, which falls back to a double above INT64_MAX, as convert_u64 does.
const boxers = { boolean: "rh_bool", f64: "rh_f64", u64: "rh_u64v", i64: "rh_i64" }
let boxScalar = (type, e) => `${boxers[boxClass(type)]}(${e})`

// The value in boxed representation: itself if already boxed, otherwise a
// conversion to rh_val. The single boundary where a value becomes boxed;
// every rh_* runtime call takes its arguments through here, as .expr.
let asBoxed = x => {
  if (x.repr == REPR.BOXED) return x
  let opts = { deps: x.deps, unshared: x.unshared, schema: x.schema, maybeMissing: x.maybeMissing }
  if (x.constant !== undefined) return value.boxed(cConst(x.constant), opts)
  let text
  switch (x.repr) {
    case REPR.SCALAR:
      text = boxScalar(x.type, x.expr)
      if (x.maybeMissing) text = `((${x.present}) ? ${text} : rh_undef)`
      break
    case REPR.STR: text = `rh_box_str(${x.expr})`; break
    case REPR.JSON: text = `rh_jsonv(${x.expr})`; break
    case REPR.TAB: text = `rh_tabv(${x.expr})`; break // NULL is rh_undef
    default: return unknownRepr(x)
  }
  return value.boxed(text, opts)
}

module.exports = { REPR, value, unionDeps, asBoxed, cDeclType, guard, presentOf, cConst }
