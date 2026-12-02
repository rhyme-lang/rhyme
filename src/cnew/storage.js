// Storage plan for the tmps of a c-new program: where each assignment's
// slots live, decided from the types the checker annotated (cnew/types.js).
//
//   boxed    an rh_val tree walked with rh_slot. Holds anything.
//   scalar   a tmp with no free vars, as a C local of its value's type
//            (c-codegen.js, "scalar tmps")
//   table    a tmp keyed by its free vars, as a typed hash table (rh_tab,
//            nested per key) of values of one type. Planned, not emitted
//            yet: codegen keeps these boxed.
//
// A tmp is unboxed only when every part has a concrete type (cnew/types.js
// unboxedType): its value a number or boolean and, for a table, each key an
// integer or a string.
// Anything else stays boxed, with the reason recorded -- the plan is in the
// c-new explain record, as `storage`, to show what stays boxed and why.
//
// Only reducers with a scalar result qualify: a number or boolean, or a
// string that first / last / single pick. Objects (update),
// collections (array, mkset) and prefix stay boxed for now.
//
// Reads of a tmp are always `ref` nodes indexed by all its free vars, so a
// scalar or table tmp is only ever read one value at a time; no use needs it
// as a whole object. Its value is boxed where a boxed consumer reads it.
//
// settings.unbox = false keeps everything boxed.

const { cTypes, isIntegerType, unboxedType } = require("./types")
const { prettyType } = require("../prettyprint")

// reducers whose state is a single value of the result's type
const scalarReducers = {
  sum: true, product: true, count: true, min: true, max: true,
  first: true, last: true, single: true, any: true, all: true,
}

// reducers that keep one of their argument's values, which may be a string
// (any keeps one too, but typing makes it boolean)
const pickReducers = { first: true, last: true, single: true }

// the kind of value a type is, for matching a reducer's argument to its state
let kindOf = t => t == "string" ? "string" : t == "boolean" ? "boolean" : t in cTypes ? "number" : null

// how a type shows in a reason: its unboxedType, or the type itself if untyped
let describe = schema => unboxedType(schema) ?? (schema?.type !== undefined ? `untyped (${prettyType(schema.type)})` : "untyped")

// The type of var v: that of the var in the filters that generate it, which
// must agree. { type } or { why }.
let varType = (filters, v) => {
  let schemas = filters.filter(f => f.arg[1].op == v).map(f => f.arg[1].schema)
  if (schemas.length == 0) return { why: "no generator" }
  let ts = schemas.map(unboxedType)
  if (ts.some(p => p != ts[0])) return { why: "generators disagree: " + schemas.map(describe).join(", ") }
  return ts[0] ? { type: ts[0] } : { why: describe(schemas[0]) }
}

let planTmp = (q, filters) => {
  let boxed = reason => ({ storage: "boxed", reason })
  // stored in another tmp's slots (optimizer.elimCopies): that tmp's storage
  if (q.dest) return boxed("stored in tmp" + q.dest.tmp)
  if (q.key == "update") return boxed("object construction")
  if (q.key == "prefix") return boxed("prefix")
  if (q.key != "stateful") return boxed("unexpected " + q.key)
  if (!scalarReducers[q.op]) return boxed("collection reducer " + q.op)

  // the value: a number or boolean, or a string that a reducer picks
  let val = unboxedType(q.schema)
  if (!(val in cTypes || (val == "string" && pickReducers[q.op]))) return boxed("value " + describe(q.schema))

  // the argument, for a reducer that keeps its values: of the same kind, and
  // typed -- an untyped argument keeps JS semantics, boxed. count keeps only
  // whether it is there; all only that it is.
  if (q.op != "count" && q.op != "all") {
    let arg = q.arg[0].schema
    if (kindOf(unboxedType(arg)) != kindOf(val)) return boxed("argument " + describe(arg))
  }

  // each key: an integer or a string, which a table hashes natively
  let keys = []
  for (let v of q.fre) {
    let { type, why } = varType(filters, v)
    if (!type) return boxed(`key ${v}: ${why}`)
    if (type != "string" && !isIntegerType(type)) return boxed(`key ${v}: ${type}`)
    keys.push(`${v}: ${type}`)
  }

  if (keys.length == 0) return { storage: "scalar", value: val }
  return { storage: "table", keys, value: val }
}

// ir: simple-eval's backendIR (settings, filters, assignments)
let planStorage = ir => {
  let off = ir.settings?.unbox === false
  return ir.assignments.map(q => off ? { storage: "boxed", reason: "unbox: false" } : planTmp(q, ir.filters))
}

module.exports = { planStorage }
