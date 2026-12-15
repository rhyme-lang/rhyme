// Storage plan for the tmps of a c-new program: where each assignment's
// slots live, decided from the types the checker annotated (cnew/types.js).
//
//   boxed    an rh_val tree walked with rh_slot. Holds anything.
//   scalar   a tmp with no free vars, as a C local of its value's type
//            (c-codegen.js, "scalar tmps")
//   table    a typed hash table (rh_tab in rhyme_rt.h, one level per key)
//            of values of one type. Two kinds:
//            - a tmp keyed by its free vars (an aggregate per group)
//            - a result object that optimizer.elimCopies made the dest of
//              one aggregate: keyed by the aggregate's dest path, its fre
//              empty (see result tables)
//   stored   an aggregate, or a copy nesting it, that elimCopies stores in a
//            result table: { tmp, level }, the table and how many of its
//            keys lead to it (the aggregate's values are at the last level,
//            a copy's objects are the child tables at its level)
//
// settings.cnewUnboxTables = false keeps tables boxed, as "cnewUnboxTables: false".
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
// A result table is the exception: it is an object, read whole as well (the
// query's result, a generator, a get with a computed key) -- typed where the
// key's type fits a level (c-codegen.js, reading tables), otherwise through
// its boxed view, rh_tabv.
//
// settings.cnewUnbox = false keeps everything boxed.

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
  // an entry of a table exists exactly when its value is present; all's
  // value can go missing again, which would need a flag per entry
  if (q.op == "all") return boxed("all in a table")
  return { storage: "table", keys, value: val }
}

// ----- result tables -----
//
// optimizer.elimCopies stores an aggregate in the object its copy would have
// built, the copy's root R: `{ data.*A.key: sum(data.*A.value) }` stores
// tmp0 = sum(..) at tmp1[K0], and tmp1 = {}{ K0: tmp0[K0] } keeps only its
// init, {}. Nested group-bys store each level's copy in R too.
//
// R is a table when it holds one aggregate, a leaf, under a chain of copies
// one key each: R's keys are the leaf's dest path, and the leaf and copies
// are stored in it. The leaf must be a table value as an aggregate of its own
// would be, keyed by that path.

// the constant {}
let isEmptyObject = q => q.key == "const" && typeof q.op == "object" && q.op !== null &&
  !Array.isArray(q.op) && Object.keys(q.op).length == 0

// why root r cannot be a table, or null; members: the tmps stored in it
let resultTableRefusal = (assignments, filters, r, members) => {
  let root = assignments[r]
  if (root.fre.length > 0) return "keyed by " + root.fre.join(", ")
  // the copies nesting the leaf are updates elimCopies eliminated; anything
  // else stored in r is a leaf
  let leaves = members.filter(i => !assignments[i].elimUpdate)
  if (leaves.some(i => assignments[i].dest.field !== undefined)) return "a record of aggregates stored in it"
  if (leaves.length != 1) return `${leaves.length} aggregates stored in it`
  let leaf = assignments[leaves[0]]
  let path = leaf.dest.path
  // each copy is one key below the one before, on the leaf's path
  let copies = members.filter(i => i != leaves[0]).map(i => assignments[i].dest.path)
  let nests = copies.length == path.length - 1 &&
    copies.every(p => p.length < path.length && p.every((v, j) => v == path[j])) &&
    new Set(copies.map(p => p.length)).size == copies.length
  if (!nests) return "copies do not nest on tmp" + leaves[0] + "'s path"
  // each copy's init (r's own too) is a new empty object, which the table's
  // level is: a child table, or the table itself
  let starts = [r, ...members.filter(i => i != leaves[0])].map(i => assignments[i])
  if (!starts.every(q => q.key == "update" && isEmptyObject(q.arg[0])))
    return "a copy starts from a non-empty object"
  let plan = planTmp({ ...leaf, dest: undefined, fre: path }, filters)
  if (plan.storage != "table") return `tmp${leaves[0]}: ${plan.reason}`
  return null
}

// result tables, as entries to replace in plans
let planResultTables = (assignments, filters, plans) => {
  let members = {}
  assignments.forEach((q, i) => { if (q.dest) (members[q.dest.tmp] ??= []).push(i) })
  for (let [r, ms] of Object.entries(members)) {
    r = Number(r)
    let why = resultTableRefusal(assignments, filters, r, ms)
    if (why) { plans[r] = { storage: "boxed", reason: "result table: " + why }; continue }
    let leaf = ms.find(i => !assignments[i].elimUpdate)
    let { keys, value } = planTmp({ ...assignments[leaf], dest: undefined, fre: assignments[leaf].dest.path }, filters)
    plans[r] = { storage: "table", keys, value }
    for (let i of ms) plans[i] = { storage: "stored", tmp: r, level: assignments[i].dest.path.length }
  }
}

// ir: simple-eval's backendIR (settings, filters, assignments)
let planStorage = ir => {
  if (ir.settings?.cnewUnbox === false) return ir.assignments.map(() => ({ storage: "boxed", reason: "cnewUnbox: false" }))
  let plans = ir.assignments.map(q => planTmp(q, ir.filters))
  if (ir.settings?.cnewUnboxTables === false)
    return plans.map(p => p.storage == "table" ? { storage: "boxed", reason: "cnewUnboxTables: false" } : p)
  planResultTables(ir.assignments, ir.filters, plans)
  return plans
}

module.exports = { planStorage }
