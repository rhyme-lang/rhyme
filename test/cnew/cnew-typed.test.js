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

// compile q (query text, or a query) with c-new and with js; return both
// results and the C
let both = async (q, inp = input, sch = schema) => {
  if (typeof q == "string") q = rh([q])
  let settings = { schema: sch }
  let js = compile(q, settings)
  let f = await compile(q, { ...settings, backend: "c-new", outDir })
  return { want: viaJSON(js(inp)), got: parseOut(await f(inp)), code: f.explain.code }
}

// q agrees with js, and its C contains each of `typed`
let check = async (q, typed = [], inp = input, sch = schema) => {
  let { want, got, code } = await both(q, inp, sch)
  expect(got).toEqual(want)
  for (let t of typed) expect(code).toContain(t)
  return { got, code }
}

// fields are read typed, in loops over typed JSON
test("typedFieldReads", async () => {
  let { code } = await check("data.*A.value", ["rh_jit_begin", "rh_jget(gen0, \"value\", 5)"])
  expect(code).not.toContain("rh_iter_begin")
  // a string-keyed object: string keys
  await check("keys.*K.rate", ["rh_jit_next_s"])
})

// arithmetic is in C, in the operation's type
test("typedArithmetic", async () => {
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

// div and mod
test("typedDivMod", async () => {
  await check("data.*A.value // 3", [" / 3)"])
  await check("data.*A.value % 7", [" % 7)"])
  await check("data.*A.s // 7", [" / 7)"])
  await check("data.*A.s % 7", [" % 7)"])
  await check("data.*A.f / 4", [" / 4.0)"])
  await check("data.*A.f // 2", ["trunc("])
})

// float mod, and constants: f32, -0
test("typedFloatOps", async () => {
  await check("data.*A.f % 2", ["fmod("])
  await check(rh`data.*A.f * ${-0}`, ["-0.0"])
  await check(rh`data.*A.f + ${0.1}`)
})

// u64, i64, i8, f32 and boolean fields
test("typedWideAndNarrowTypes", async () => {
  // (inputs clear of overflow: typed c-new computes in the operation's type)
  let sch = typing.parseType`{ data: {*u32: {big: u64, w: i64, t: i8, x: f32, ok: boolean}} }`
  let inp = { data: [
    { big: 9007199254740000, w: -5, t: -50, x: 1.5, ok: true },
    { big: 3, w: 7, t: 50, x: -0.25, ok: false },
  ] }
  await check("data.*A.big + 1", ["rh_j_u64("], inp, sch)
  await check("data.*A.w * 3", ["rh_j_i64("], inp, sch)
  await check("data.*A.t * 2", ["rh_j_i8("], inp, sch)
  await check("data.*A.x * 2", ["rh_j_f32("], inp, sch)
  // an f32 constant is a float literal
  await check("data.*A.x + 0.5", ["0.5f"], inp, sch)
  await check("any(data.*A.ok)", ["rh_j_boolean("], inp, sch)
  await check("sum((data.*A.ok == true) & 1)", ["rh_j_boolean("], inp, sch)
  // u64 against a signed type compares as f64
  await check("sum((data.*A.big > data.*A.t) & 1)", ["(double)"], inp, sch)
  await check("max(data.*A.big)", [], inp, sch)
})

// comparisons are C conditions
test("typedComparisons", async () => {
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

// lookups with typed keys
test("typedKeyLookups", async () => {
  await check("sum(data.*A.value * keys.(data.*A.key).rate)", ["rh_jget_s"])
  await check("data.(data.(2).cat).key", ["rh_jat"])
})

// missing values: optional fields, and, orElse, ifElse
test("typedMissingValues", async () => {
  // opt is missing in data.(1)
  await check("data.*A.opt + 1", ["_p"])
  await check("data.*A.opt || 99")
  await check("(data.*A.opt > 3) & data.*A.key")
  await check("ifElse (data.*A.opt) (data.*A.value) 5")
  // a choice between strings
  await check(`ifElse (data.*A.b) (data.*A.key) "none"`)
  await check(`ifElse (data.*A.opt) (data.*A.key) (data.*A.name)`)
  await check("sum(data.*A.opt)")
  await check("count(data.*A.opt)")
  // a choice between a string that is always there and one that may be
  // missing may be missing: data.(1) has neither opt nor name, and a
  // missing string must not compare equal to ""
  let { got } = await check(`count((ifElse (data.*A.opt) (data.*A.key) (data.*A.name)) == "")`)
  expect(got).toBe(0)
  await check(`count((ifElse (data.*A.opt) (data.*A.name) (data.*A.key)) == "")`)
})

// strings: concat, as keys
test("typedStrings", async () => {
  await check(`data.*A.key :: "-"`, ["rh_str_concat"])
  await check("{ data.*A.key: sum(data.*A.value) }")
  await check("{ data.*A.cat: count(data.*A.key) }")
})

// a scalar tmp is a C local: no boxed reducer, no rh_val slot
let scalarTmp = code => {
  expect(code).not.toContain("rh_stateful_")
  expect(code).not.toMatch(/rh_val tmp0 =/)
}

// scalar tmps: reducers with no free vars are C locals
test("scalarTmps", async () => {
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

// scalar tmps: min / max over no values is the type's limit
test("scalarMinMaxEmpty", async () => {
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

// without a schema, or with cnewUnbox: false, values stay boxed
test("untypedStaysBoxed", async () => {
  let js = compile(rh`data.*A.value + 1`)
  let f = await compile(rh`data.*A.value + 1`, { backend: "c-new", outDir })
  expect(f.explain.code).toContain("rh_pure_plus")
  expect(parseOut(await f(input))).toEqual(js(input))
  let off = await compile(rh`data.*A.value + 1`, { schema, cnewUnbox: false, backend: "c-new", outDir })
  expect(off.explain.code).not.toContain("rh_jit")
  expect(off.explain.code).not.toContain("uint32_t")
})

// input that does not match the schema aborts
test("schemaViolationAborts", async () => {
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
  // an integer-keyed object with a name that is not a number
  let f = await compile(rh`data.*A.value`, { schema, backend: "c-new", outDir })
  r = await new Promise(resolve => cp.execFile(f.explain.binary, [JSON.stringify({ ...input, data: { x: input.data[0] } })],
    (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stderr })))
  expect(r.code).toBe(1)
  expect(r.stderr).toMatch(/a key is not a number/)
  // a float field missing
  r = await run("data.*A.f * 2", missing)
  expect(r.stderr).toMatch(/expected f64, got nothing/)
})

// an object keyed by integers: its names are read as numbers
test("typedIntegerKeyedObject", async () => {
  let sch = typing.parseType`{ data: {*u32: {v: u32}} }`
  let inp = { data: { "3": { v: 1 }, "10": { v: 2 }, "0": { v: 4 } } }
  await check("{ *A: data.*A.v + 1 }", ["rh_jit_next_i("], inp, sch)
  await check("sum(data.*A.v * *A)", [], inp, sch)
})

// a JSON file may write integers as reals: 3.0 is an integer
test("typedIntegersWrittenAsReals", async () => {
  fs.mkdirSync(outDir, { recursive: true })
  let file = path.join(outDir, "reals.json")
  // not JSON.stringify, which would write 3.0 as 3
  fs.writeFileSync(file, '[{"v": 3.0}, {"v": -2.0}, {"v": 4}]')
  let sch = typing.parseType`{*u32: {v: i32}}`
  let d = rh`loadJSON ${{ rhyme_ast: { xxkey: "const", xxop: file } }} ${sch}`
  let { code } = await check(rh`sum(${d}.*A.v)`, ["rh_j_i32("], undefined)
  expect(code).toContain("rh_load_json(")
})
