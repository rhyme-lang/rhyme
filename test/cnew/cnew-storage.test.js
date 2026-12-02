// Storage plan for c-new tmps (src/cnew/storage.js): which tmps can be
// unboxed, given the types the checker annotated, and why the rest stay boxed.

const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")
const { planStorage } = require("../../src/cnew/storage")
const { typing } = require("../../src/typing")

let schema = typing.parseType`{data: {*u32: {key: string, cat: u32, value: u32, f: f64, m: u32 | string}}}`

// the plan for a query: compiled by the js backend, which builds the same IR.
// Copy elimination is off, so that a grouped aggregate is planned on its own
// (see the last test for it on)
let plan = (q, settings = {}) => {
  let f = compile(rh([q]), { schema, elimCopies: false, ...settings })
  let ir = { ...f.explain.ir, settings }
  return planStorage(ir)
}

test("a scalar reducer with no free vars is a scalar", () => {
  expect(plan("sum(data.*A.value)")).toEqual([{ storage: "scalar", value: "u64" }])
  expect(plan("max(data.*A.f)")).toEqual([{ storage: "scalar", value: "f64" }])
  expect(plan("count(data.*A.key)")).toEqual([{ storage: "scalar", value: "u64" }])
})

test("a reducer that picks a string holds it as a scalar", () => {
  expect(plan("first(data.*A.key)")).toEqual([{ storage: "scalar", value: "string" }])
  expect(plan("last(data.*A.key)")).toEqual([{ storage: "scalar", value: "string" }])
})

test("a reducer over an untyped argument stays boxed", () => {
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

test("a grouped reducer is a table keyed by its free vars", () => {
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

test("what stays boxed, and why", () => {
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
  expect(plan("sum(data.*A.value)", { unbox: false })).toEqual([{ storage: "boxed", reason: "unbox: false" }])
})

test("an aggregate stored in its copy's place (elimCopies) is its dest's storage", () => {
  let [t0, t1] = plan("{ data.*A.key: sum(data.*A.value) }", { elimCopies: true })
  expect(t0).toEqual({ storage: "boxed", reason: "stored in tmp1" })
  expect(t1).toEqual({ storage: "boxed", reason: "object construction" })
})
