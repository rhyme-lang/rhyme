// Untyped (boxed) values in the c-new backend: queries without a schema, run
// as C, and compared with the js backend. Boxed values follow JS semantics
// (rhyme_rt.h); the cross-check runs the whole test corpus this way, and
// these cover what the corpus does not reach: operators on values of mixed
// or unexpected types, strings, printing, reducers the corpus does not use,
// containers that outgrow their first allocation, and large input
// containers.

const fs = require("fs")
const path = require("path")
const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")
const { types, typing } = require("../../src/typing")

let outDir = path.join(__dirname, "../../out/cnew-boxed")

// each test compiles and runs several C programs
jest.setTimeout(60000)

let parseOut = s => (s = s.trim()) == "undefined" ? undefined : JSON.parse(s)
// what the C program prints is JSON: compare with the js result as JSON
let viaJSON = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v))

// a constant, as a query: any value, where a string in a query hole would
// be parsed as a query
let cst = v => ({ rhyme_ast: { xxkey: "const", xxop: v } })

// q (query text, or a query) agrees with js on inp, and its C contains each
// of `has`
let check = async (q, inp, has = [], settings = {}) => {
  if (typeof q == "string") q = rh([q])
  let js = compile(q, settings)
  let f = await compile(q, { ...settings, backend: "c-new", outDir })
  expect(parseOut(await f(inp))).toEqual(viaJSON(js(inp)))
  for (let t of has) expect(f.explain.code).toContain(t)
  return f.explain.code
}

// values of every JSON kind, for operators to coerce
let mixed = {
  data: [
    { x: 7, y: -2 },
    { x: "12", y: 5 },
    { x: " 3.5 ", y: "2" },
    { x: "0x1F", y: true },
    { x: "1e3", y: null },
    { x: "1x", y: [5] },
    { x: "", y: [1, 2] },
    { x: false, y: {} },
    { x: -0.5, y: "abc" },
  ],
}

// arithmetic on numbers, and on anything else as JS's Number() reads it
test("boxedArithmetic", async () => {
  let nums = { data: [{ n: 7, m: -2 }, { n: -7, m: 3 }, { n: 7.5, m: 0 }, { n: 0, m: 0 }] }
  await check("data.*A.n - data.*A.m", nums, ["rh_pure_minus("])
  await check("data.*A.n // data.*A.m", nums, ["rh_pure_div("])
  await check("data.*A.n % data.*A.m", nums, ["rh_pure_mod("])
  await check("data.*A.n / data.*A.m", nums, ["rh_pure_fdiv("])
  // strings with numbers in them: decimal, hex, exponents, whitespace;
  // null, booleans, arrays of one number
  await check("data.*A.x * 1", mixed, ["rh_pure_times("])
  await check("data.*A.x - data.*A.y", mixed)
})

// == and != compare without coercion, < and friends as JS does
test("boxedComparisons", async () => {
  await check("data.*A.x == data.*A.y", mixed, ["rh_pure_equal("])
  await check("data.*A.x != data.*A.y", mixed, ["rh_pure_notEqual("])
  let pairs = { data: [{ a: "a", b: "b" }, { a: "10", b: "9" }, { a: "10", b: 9 }, { a: 2, b: 10 }, { a: "x", b: 1 }, { a: true, b: 0 }] }
  await check("data.*A.a < data.*A.b", pairs, ["rh_pure_lessThan("])
  await check("data.*A.a >= data.*A.b", pairs, ["rh_pure_greaterThanOrEqual("])
  await check("ifElse (data.*A.a < data.*A.b) \"lt\" \"ge\"", pairs, ["rh_pure_ifElse("])
})

// numbers turned into strings as JS's String() does: integers, fractions,
// and the exponent forms for very large and very small magnitudes
test("boxedNumberStrings", async () => {
  let nums = { data: [{ n: 7 }, { n: -0.5 }, { n: 0.1 }, { n: 123456789012 }, { n: 1e21 }, { n: 2.5e-7 }, { n: -1.25e30 }, { n: 1e-6 }] }
  await check("data.*A.n :: \"!\"", nums, ["rh_pure_concat("])
  // as keys
  await check("{ data.*A.n: count(data.*A.n) }", nums)
  // anything else concatenated: its string form
  await check("data.*A.x :: data.*A.y", mixed)
})

// strings: indexing a character, iterating characters, printing escapes
test("boxedStrings", async () => {
  let strs = { data: [{ s: "héllo" }, { s: "ab" }, { s: "" }] }
  await check("data.*A.s.(1)", strs)
  await check("array(data.*A.s.*I)", strs)
  await check("{ data.*A.s.*I: count(data.*A.s.*I) }", strs)
  // quotes, backslashes, control characters, non-ASCII
  let esc = { data: [{ s: "say \"hi\"" }, { s: "a\\b" }, { s: "\n\t\r\b\f" }, { s: "\u0001\u001f" }, { s: "é€" }] }
  await check("array(data.*A.s)", esc)
  await check("{ data.*A.s: 1 }", esc)
})

// reducers the corpus does not use, boxed: product, first, all, any, last
test("boxedReducers", async () => {
  let nums = { data: [{ k: "a", n: 3 }, { k: "b", n: -2 }, { k: "a", n: 4 }, { k: "c", n: 0 }] }
  await check("product(data.*A.n)", nums, ["rh_stateful_product("])
  await check("first(data.*A.n)", nums, ["rh_stateful_first("])
  await check("last(data.*A.n)", nums)
  await check("all(data.*A.n > 0 - 5)", nums, ["rh_stateful_all("])
  await check("all(data.*A.n > 0)", nums)
  await check("any(data.*A.n > 3)", nums)
  await check("{ data.*A.k: product(data.*A.n) }", nums)
  await check("{ data.*A.k: first(data.*A.n) }", nums)
  await check("{ data.*A.k: all(data.*A.n > 0) }", nums)
  // over nothing
  await check("product(data.*A.n)", { data: [] })
  await check("first(data.*A.n)", { data: [] })
})

// maps, arrays and records past their first allocation
test("boxedGrowth", async () => {
  let rows = { data: Array.from({ length: 50 }, (_, i) => ({ k: "k" + (i % 40), n: i })) }
  await check("{ data.*A.k: sum(data.*A.n) }", rows)
  await check("array(data.*A.n)", rows)
  await check("{ data.*A.k: array(data.*A.n) }", rows)
  await check("{ data.*A.n: data.*A.k }", rows)
})

// lookups into large input containers, which build an index once they have
// paid for it (rh_jidx)
test("boxedLargeLookups", async () => {
  let n = 100
  let inp = {
    data: Array.from({ length: 200 }, (_, i) => ({ i: 50 + (i % 50), k: "m" + (i % 50) })),
    arr: Array.from({ length: n }, (_, i) => ({ w: i })),
    obj: Object.fromEntries(Array.from({ length: n }, (_, i) => ["m" + i, { w: i }])),
  }
  await check("sum(arr.(data.*A.i).w)", inp)
  await check("sum(obj.(data.*A.k).w)", inp)
  // missing keys
  await check("sum(arr.(data.*A.i + 60).w)", inp)
  await check("count(obj.(data.*A.k :: \"x\").w)", inp)
})

// records: a maybe record has no value when none of its fields does
test("boxedRecords", async () => {
  let rows = { data: [{ a: 1, b: 2 }, { a: 3 }, {}] }
  await check("array({ a: data.*A.a, b: data.*A.b })", rows, ["rh_record("])
  await check("array({ a: data.*A.a, b: data.*A.b }?)", rows, ["rh_record_maybe("])
  await check("{ a: first(data.*A.c) }?", rows)
})

// an update of an object from the input copies it
test("boxedUpdateOfInput", async () => {
  let inp = { data: [{ a: 1, b: { c: 2 } }, { a: 2 }] }
  await check("update data.(0) \"a\" 5", inp, ["rh_update_init("])
  await check("update data.*A \"d\" 4", inp)
  await check("update data.*A \"b\" (data.*A.a + 1)", inp)
})

// join of input arrays
test("boxedJoin", async () => {
  let inp = { data: [{ tags: ["x", "y"] }, { tags: [] }, { tags: ["z", 1, null] }] }
  await check("array(join(data.*A.tags))", inp, ["rh_pure_join("])
})

// constants C cannot spell directly: non-finite numbers, -0, strings with
// trigraph characters, control characters and non-ASCII. (Not quotes,
// backslashes or newlines: the js backend does not escape them.)
test("boxedConstants", async () => {
  await check(rh`[${NaN}, ${Infinity}, ${0 - Infinity}, ${-0}, 0.5]`, undefined)
  await check(rh`[${cst("c??=d??/")}, ${cst("\u0001\u001f")}, ${cst("é€")}]`, undefined)
})

// input read from a JSON file (loadJSON), parsed once at the top of main
test("boxedLoadJSON", async () => {
  fs.mkdirSync(outDir, { recursive: true })
  let file = path.join(outDir, "load.json")
  fs.writeFileSync(file, JSON.stringify([{ k: "a", n: 1 }, { k: "b", n: 2 }, { k: "a", n: 3 }]))
  let d = rh`loadJSON ${cst(file)} ${types.unknown}`
  let code = await check(rh`{ ${d}.*A.k: sum(${d}.*A.n) }`, undefined, ["rh_load_json("])
  // one parse, though the query names the file twice
  expect(code.split("rh_load_json(").length).toBe(2)
})

// typeConversions: a conversion of an untyped value is the boxed convert
test("boxedTypeConversions", async () => {
  let schema = typing.parseType`{data: unknown}`
  let inp = { data: [{ v: 1 }, { v: "2.5" }, { v: true }, { v: null }] }
  await check("data.*A.v + 1", inp, ["rh_pure_convert_f64("], { schema, typeConversions: true })
})

// soft filters (extractFiltersHard: false): generators stay in the
// expressions that use them
test("boxedSoftFilters", async () => {
  let inp = { data: [{ k: "a", n: 1 }, { k: "b", n: 2 }, { k: "a", n: 3 }] }
  await check("{ data.*A.k: sum(data.*A.n) }", inp, [], { extractFiltersHard: false })
  await check("{ data.*A.k: { data.*A.n: count(data.*A.n) } }", inp, [], { extractFiltersHard: false })
})
