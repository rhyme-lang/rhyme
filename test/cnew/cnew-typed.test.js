// Typed values in the c-new backend (src/c-codegen.js, "typed values"):
// queries compiled with a schema, run as C, and compared with the js backend
// compiled with the same schema. Typed c-new computes with C's operators and
// does not handle overflow (as the old "c" backend), so the inputs stay clear
// of it.
//
// The rest of the test corpus has few operations on typed data (comparisons,
// arithmetic on fields); these cover them. Each case also checks that the
// operation was typed, by the C it produced.

const fs = require("fs")
const path = require("path")
const cp = require("child_process")
const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")
const { typing } = require("../../src/typing")

let outDir = path.join(__dirname, "../../out/cnew-typed")

// each test compiles and runs several C programs, slow when other test
// files are compiling C at the same time
jest.setTimeout(60000)

let schema = typing.parseType`{
  data: {*u32: {key: string, cat: u8, value: u32, s: i16, f: f64, b: boolean, opt?: u32, name?: string}},
  keys: {*string: {rate: u32}}
}`

let input = {
  data: [
    { key: "a", cat: 100, value: 10, s: -300, f: 0.5, b: true, opt: 7 },
    { key: "b", cat: 20, value: 4000000, s: 300, f: -2.25, b: false },
    { key: "a", cat: 0, value: 3, s: -1, f: 3, b: true, opt: 0, name: "" },
  ],
  keys: { a: { rate: 2 }, b: { rate: 3 } },
}

let parseOut = s => (s = s.trim()) == "undefined" ? undefined : JSON.parse(s)
let viaJSON = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v, (k, x) => typeof x == "bigint" ? Number(x) : x))

// compile q with c-new and with js; return both results and the C
let both = async (q, inp = input, sch = schema) => {
  let settings = { schema: sch }
  let js = compile(rh([q]), settings)
  let f = await compile(rh([q]), { ...settings, backend: "c-new", outDir })
  return { want: viaJSON(js(inp)), got: parseOut(await f(inp)), code: f.explain.code }
}

// q agrees with js, and its C contains each of `typed`
let check = async (q, typed = []) => {
  let { want, got, code } = await both(q)
  expect(got).toEqual(want)
  for (let t of typed) expect(code).toContain(t)
  return { got, code }
}

test("fields are read typed, in loops over typed JSON", async () => {
  let { code } = await check("data.*A.value", ["rh_jit_begin", "rh_jget(gen0, \"value\", 5)"])
  expect(code).not.toContain("rh_iter_begin")
  // a string-keyed object: string keys
  await check("keys.*K.rate", ["rh_jit_next_s"])
})

test("arithmetic is in C, in the operation's type", async () => {
  await check("data.*A.value + 1", ["rh_j_u32(", " + 1)"])
  await check("data.*A.value - 2", ["rh_j_u32("])
  await check("data.*A.value * 2", ["rh_j_u32("])
  await check("data.*A.cat + data.*A.cat", ["rh_j_u8("])
  await check("data.*A.s * 2", ["rh_j_i16("])
  // mixed signedness: u32 + i16 is i64, so both are cast to it first -- in
  // C's own conversions the i16 would become unsigned
  await check("data.*A.value + data.*A.s", ["(int64_t)"])
  await check("data.*A.f * 2", ["rh_j_f64("])
})

test("div and mod", async () => {
  await check("data.*A.value // 3", [" / 3)"])
  await check("data.*A.value % 7", [" % 7)"])
  await check("data.*A.s // 7", [" / 7)"])
  await check("data.*A.s % 7", [" % 7)"])
  await check("data.*A.f / 4", [" / 4.0)"])
  await check("data.*A.f // 2", ["trunc("])
})

test("comparisons are C conditions", async () => {
  await check("sum((data.*A.value > 5) & data.*A.value)", [" > "])
  // mixed signedness compares in a common type: -300 < 10
  await check("sum((data.*A.s < data.*A.value) & 1)", ["(int64_t)"])
  await check("sum((data.*A.f >= 0) & data.*A.f)")
  await check("sum((data.*A.b == true) & 1)")
  // strings
  await check(`sum((data.*A.key == "a") & data.*A.value)`, ["rh_str_eq"])
  await check(`sum((data.*A.key != "a") & data.*A.value)`, ["!rh_str_eq"])
  await check(`sum((data.*A.key < "b") & data.*A.value)`, ["rh_str_cmp"])
  // a join on a string key
  await check("{ *K: sum((data.*A.key == *K) & data.*A.value * keys.*K.rate) }", ["rh_str_eq"])
})

test("lookups with typed keys", async () => {
  await check("sum(data.*A.value * keys.(data.*A.key).rate)", ["rh_jget_s"])
  await check("data.(data.(2).cat).key", ["rh_jat"])
})

test("missing values: optional fields, and, orElse, ifElse", async () => {
  // opt is missing in data.(1)
  await check("data.*A.opt + 1", ["_p"])
  await check("data.*A.opt || 99")
  await check("(data.*A.opt > 3) & data.*A.key")
  await check("ifElse (data.*A.opt) (data.*A.value) 5")
  await check("sum(data.*A.opt)")
  await check("count(data.*A.opt)")
  // a choice between a string that is always there and one that may be
  // missing may be missing: data.(1) has neither opt nor name, and a
  // missing string must not compare equal to ""
  let { got } = await check(`count((ifElse (data.*A.opt) (data.*A.key) (data.*A.name)) == "")`)
  expect(got).toBe(0)
  await check(`count((ifElse (data.*A.opt) (data.*A.name) (data.*A.key)) == "")`)
})

test("strings: concat, as keys", async () => {
  await check(`data.*A.key :: "-"`, ["rh_str_concat"])
  await check("{ data.*A.key: sum(data.*A.value) }")
  await check("{ data.*A.cat: count(data.*A.key) }")
})

// a scalar tmp is a C local: no boxed reducer, no rh_val slot
let scalarTmp = code => {
  expect(code).not.toContain("rh_stateful_")
  expect(code).not.toMatch(/rh_val tmp0 =/)
}

test("scalar tmps: reducers with no free vars are C locals", async () => {
  let pending = []
  for (let q of [
    "sum(data.*A.value)", "sum(data.*A.s)", "sum(data.*A.f)", "product(data.*A.cat + 1)",
    "count(data.*A.value)", "count(data.*A.opt)",
    "min(data.*A.value)", "max(data.*A.s)", "min(data.*A.f)",
    "first(data.*A.value)", "last(data.*A.value)", `single((data.*A.key == "b") & data.*A.cat)`,
    "first(data.*A.key)", "last(data.*A.key)", "first(data.*A.name)",
    "any(data.*A.b)", "all(data.*A.b)", "all(data.*A.opt > 0)",
    "sum(data.*A.opt)", "min(data.*A.opt)", "first(data.*A.opt)",
    "sum?(data.*A.value)", "max?(data.*A.value)",
  ]) {
    pending.push(check(q).then(({ code }) => scalarTmp(code)))
  }
  await Promise.all(pending)
  // the state's type: a u32 sum accumulates in u64
  let { code } = await check("sum(data.*A.value)")
  expect(code).toContain("uint64_t tmp0 = 0;")
  // a reducer that can be empty carries a presence flag
  expect((await check("first(data.*A.value)")).code).toContain("bool tmp0_p = false;")
  // reducers feeding arithmetic, and each other
  await check("sum(data.*A.value) // count(data.*A.value)")
  await check("max(data.*A.value) - min(data.*A.value)")
  await check("{ total: sum(data.*A.value), n: count(data.*A.key), top: max(data.*A.cat) }")
})

test("scalar tmps: min / max over no values is the type's limit", async () => {
  // js gives -Infinity / Infinity (printed null); typed, it is the limit
  let { got, code } = await both("max((data.*A.value > 100000000) & data.*A.value)")
  scalarTmp(code)
  expect(got).toBe(0)
  ;({ got } = await both("min((data.*A.s > 1000) & data.*A.s)"))
  expect(got).toBe(32767)
  // a float type's limit is the infinity, as in js
  ;({ got } = await both("min((data.*A.f > 100) & data.*A.f)"))
  expect(got).toBe(null)
})

test("without a schema, or with unbox: false, values stay boxed", async () => {
  let js = compile(rh`data.*A.value + 1`)
  let f = await compile(rh`data.*A.value + 1`, { backend: "c-new", outDir })
  expect(f.explain.code).toContain("rh_pure_plus")
  expect(parseOut(await f(input))).toEqual(js(input))
  let off = await compile(rh`data.*A.value + 1`, { schema, unbox: false, backend: "c-new", outDir })
  expect(off.explain.code).not.toContain("rh_jit")
  expect(off.explain.code).not.toContain("uint32_t")
})

test("input that does not match the schema aborts", async () => {
  let run = async (q, inp) => {
    let f = await compile(rh([q]), { schema, backend: "c-new", outDir })
    return new Promise(resolve => cp.execFile(f.explain.binary, [JSON.stringify(inp)],
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stderr })))
  }
  // a u8 field out of range
  let bad = { ...input, data: [{ ...input.data[0], cat: 300 }] }
  let r = await run("data.*A.cat + 1", bad)
  expect(r.code).toBe(1)
  expect(r.stderr).toMatch(/does not match schema: expected u8, got uint/)
  // a required field missing
  let missing = { ...input, data: [{ key: "a" }] }
  r = await run("data.*A.value + 1", missing)
  expect(r.stderr).toMatch(/expected u32, got nothing/)
  // a string where a number is expected
  r = await run("data.*A.value * 2", { ...input, data: [{ ...input.data[0], value: "x" }] })
  expect(r.stderr).toMatch(/expected u32, got string/)
})
