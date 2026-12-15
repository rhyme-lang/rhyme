// Storage plan for c-new tmps (src/cnew/storage.js): which tmps can be
// unboxed, given the types the checker annotated, and why the rest stay boxed.

const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")
const { planStorage } = require("../../src/cnew/storage")
const { typing } = require("../../src/typing")

let schema = typing.parseType`{data: {*u32: {key: string, cat: u32, value: u32, f: f64, m: u32 | string}}}`

// the plan for a query: compiled by the js backend, which
// builds the same IR. Copy elimination is off, so that a grouped aggregate is
// planned on its own (see result tables for it on)
let plan = (q, settings = {}) => {
  settings = { elimCopies: false, ...settings }
  let f = compile(rh([q]), { schema, ...settings })
  let ir = { ...f.explain.ir, settings }
  return planStorage(ir)
}

// a scalar reducer with no free vars is a scalar
test("scalarReducer", () => {
  expect(plan("sum(data.*A.value)")).toEqual([{ storage: "scalar", value: "u64" }])
  expect(plan("max(data.*A.f)")).toEqual([{ storage: "scalar", value: "f64" }])
  expect(plan("count(data.*A.key)")).toEqual([{ storage: "scalar", value: "u64" }])
})

// a reducer that picks a string holds it as a scalar
test("scalarPickedString", () => {
  expect(plan("first(data.*A.key)")).toEqual([{ storage: "scalar", value: "string" }])
  expect(plan("last(data.*A.key)")).toEqual([{ storage: "scalar", value: "string" }])
})

// a reducer over an untyped argument stays boxed
test("untypedArgumentBoxed", () => {
  let untyped = typing.parseType`{data: {*u32: {value: u32}}, other: unknown}`
  let p = q => {
    let f = compile(rh([q]), { schema: untyped })
    return planStorage({ ...f.explain.ir, settings: {} })[0]
  }
  expect(p("sum(data.*A.value)")).toEqual({ storage: "scalar", value: "u64" })
  expect(p("sum(other.*B)")).toMatchObject({ storage: "boxed", reason: expect.stringMatching(/^(argument|value) /) })
  // over unknown data even count's type carries the error prop: boxed
  expect(p("count(other.*B)")).toMatchObject({ storage: "boxed" })
  expect(p("count(data.*A.value)")).toEqual({ storage: "scalar", value: "u64" })
})

// a grouped reducer is a table keyed by its free vars
test("groupedReducerTable", () => {
  let [t0, t1] = plan("{ data.*A.key: sum(data.*A.value) }")
  expect(t0).toMatchObject({ storage: "table", value: "u64" })
  expect(t0.keys).toHaveLength(1)
  expect(t0.keys[0]).toMatch(/: string$/)
  // the object built from it stays boxed
  expect(t1).toEqual({ storage: "boxed", reason: "object construction" })

  let [n] = plan("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }")
  expect(n.storage).toBe("table")
  expect(n.keys.map(k => k.split(": ")[1])).toEqual(["string", "u32"])
})

// what stays boxed, and why
test("boxedReasons", () => {
  // no schema: every type is unknown
  let f = compile(rh`sum(data.*A.value)`)
  expect(planStorage({ ...f.explain.ir, settings: {} })[0]).toMatchObject({ storage: "boxed" })
  // a key of mixed type
  expect(plan("{ data.*A.m: sum(data.*A.value) }")[0]).toMatchObject({ storage: "boxed", reason: expect.stringMatching(/^key /) })
  // a float key
  expect(plan("{ data.*A.f: count(data.*A.value) }")[0]).toMatchObject({ storage: "boxed", reason: expect.stringMatching(/^key .*f64/) })
  // collection reducers
  expect(plan("array(data.*A.value)")[0]).toEqual({ storage: "boxed", reason: "collection reducer array" })
  // a value that is not a number, boolean or picked string
  expect(plan("first(data.*A)")[0]).toEqual({ storage: "boxed", reason: "value object" })
  // switched off
  expect(plan("sum(data.*A.value)", { cnewUnbox: false })).toEqual([{ storage: "boxed", reason: "cnewUnbox: false" }])
})

// settings.cnewUnboxTables = false keeps tables boxed
test("tablesOff", () => {
  let [t0, t1] = plan("{ data.*A.key: sum(data.*A.value) }", { cnewUnboxTables: false })
  expect(t0).toEqual({ storage: "boxed", reason: "cnewUnboxTables: false" })
  expect(t1).toEqual({ storage: "boxed", reason: "object construction" })
  // scalars do not depend on it
  expect(plan("sum(data.*A.value)", { cnewUnboxTables: false })).toEqual([{ storage: "scalar", value: "u64" }])
  // all's value can go missing again: no table for it
  expect(plan("{ data.*A.key: all(data.*A.value > 1) }")[0]).toEqual({ storage: "boxed", reason: "all in a table" })
})

// result tables: with elimCopies on, a group-by's result object holds the
// aggregate, and is the table
let planResult = q => plan(q, { elimCopies: true })

// a group-by's result is a table its aggregate is stored in
test("resultTable", () => {
  expect(planResult("{ data.*A.key: sum(data.*A.value) }")).toEqual([
    { storage: "stored", tmp: 1, level: 1 },
    { storage: "table", keys: [expect.stringMatching(/: string$/)], value: "u64" },
  ])
})

// a record of aggregates per key, folded into its fields (settings.record):
// a column per field, in the record's order, each of its field's type
test("resultTableRecord", () => {
  expect(planResult("{ data.*A.key: { total: sum(data.*A.value), n: count(data.*A.value) } }")).toEqual([
    { storage: "stored", tmp: 2, level: 1, col: 0 },
    { storage: "stored", tmp: 2, level: 1, col: 1 },
    { storage: "table", keys: ["K0: string"], fields: [{ name: "total", type: "u64", tmp: 0 }, { name: "n", type: "u64", tmp: 1 }] },
  ])
  // one field is a record too
  expect(planResult("{ data.*A.key: { total: sum(data.*A.value) } }")[1])
    .toEqual({ storage: "table", keys: ["K0: string"], fields: [{ name: "total", type: "u64", tmp: 0 }] })
  // nested: the record at the last level, the copy nesting it at level 1
  let [lo, n, copy, root] = planResult("{ data.*A.key: { data.*A.cat: { lo: min(data.*A.f), n: count(data.*A.value) } } }")
  expect(root).toEqual({ storage: "table", keys: ["K1: string", "K0: u32"],
    fields: [{ name: "lo", type: "f64", tmp: 0 }, { name: "n", type: "u64", tmp: 1 }] })
  expect([lo, n, copy]).toEqual([
    { storage: "stored", tmp: 3, level: 2, col: 0 },
    { storage: "stored", tmp: 3, level: 2, col: 1 },
    { storage: "stored", tmp: 3, level: 1 },
  ])
})

// a nested group-by is one table, a level per key
test("resultTableNested", () => {
  // tmp0[K1,K0] = count; tmp1[K1] = {}{K0: tmp0[..]}; tmp2 = {}{K1: tmp1[K1]}
  let [leaf, copy, root] = planResult("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }")
  expect(root).toMatchObject({ storage: "table", value: "u64" })
  expect(root.keys.map(k => k.split(": ")[1])).toEqual(["string", "u32"])
  // the values are at level 2, the inner objects are the child tables at 1
  expect(leaf).toEqual({ storage: "stored", tmp: 2, level: 2 })
  expect(copy).toEqual({ storage: "stored", tmp: 2, level: 1 })
})

// results that are not tables, and why
test("resultTableRefusals", () => {
  let why = q => planResult(q).find(p => p.reason?.startsWith("result table"))?.reason
  expect(why("{ data.*A.key: array(data.*A.value) }")).toBe("result table: tmp0: collection reducer array")
  expect(why("{ data.*A.f: sum(data.*A.value) }")).toBe("result table: tmp0: key K0: f64")
  // a record per key as an update chain (record: false): object
  // construction, for now (folded into its fields, it is a table: see
  // resultTableRecord)
  expect(plan("{ data.*A.key: { total: sum(data.*A.value) } }", { elimCopies: true, record: false })
    .find(p => p.reason?.startsWith("result table"))?.reason).toBe("result table: tmp1: object construction")
  // a record whose fields cannot be table values: the field is named
  expect(planResult("{ data.*A.f: { total: sum(data.*A.value), n: count(data.*A.value) } }")).toEqual([
    { storage: "boxed", reason: "stored in tmp2" },
    { storage: "boxed", reason: "stored in tmp2" },
    { storage: "boxed", reason: "result table: field total: tmp0: key K0: f64" },
  ])
  // what is stored in a result that is not a table stays boxed
  expect(planResult("{ data.*A.key: array(data.*A.value) }")[0]).toEqual({ storage: "boxed", reason: "stored in tmp1" })
})

// aggregates a computed value reads stay tables of their own
test("computedValueOwnTables", () => {
  // the average: two tables, and a third for the quotient, read by a copy
  // that is not eliminated (its value may be undefined)
  let [sum, count, avg, res] = planResult("{ data.*A.key: sum(data.*A.value) / count(data.*A.value) }")
  expect(sum).toMatchObject({ storage: "table", value: "u64" })
  expect(count).toMatchObject({ storage: "table", value: "u64" })
  expect(avg).toMatchObject({ storage: "table", value: "f64" })
  expect(res).toEqual({ storage: "boxed", reason: "object construction" })
})
