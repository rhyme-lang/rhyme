// c-new compiled to WebAssembly (target "wasm", cgen/build.js) and run in
// Node (cgen/wasm.js): the same queries, compared with the js backend and
// with the native build.
//
// Needs Emscripten's emcc, on PATH or named by $EMCC; skipped without it.

const path = require("path")
const cp = require("child_process")
const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")
const { typing } = require("../../src/typing")
const { prepareRuntime, targetOf } = require("../../src/cgen/build")

let outDir = path.join(__dirname, "../../out/cnew-wasm")

let hasEmcc = (() => {
  try {
    cp.execFileSync(targetOf("wasm").compiler, ["--version"], { stdio: "ignore" })
    return true
  } catch (e) {
    return false
  }
})()
if (!hasEmcc)
  console.log("Skipping wasm tests: no emcc (put it on PATH, or set EMCC)")
let testWasm = hasEmcc ? test : test.skip

// emcc is slower than clang, and the first build compiles yyjson.c
jest.setTimeout(120000)
beforeAll(() => hasEmcc && prepareRuntime({ target: "wasm" }), 120000)

let schema = typing.parseType`{
  data: {*u32: {key: string, cat: u8, value: u32, s: i16, f: f64, b: boolean, opt?: u32}},
  keys: {*string: {rate: u32}}
}`

let input = {
  data: [
    { key: "a", cat: 100, value: 10, s: -300, f: 0.5, b: true, opt: 7 },
    { key: "b", cat: 20, value: 4000000, s: 300, f: -2.25, b: false },
    { key: "a", cat: 0, value: 3, s: -1, f: 3, b: true, opt: 0 },
  ],
  keys: { a: { rate: 2 }, b: { rate: 3 } },
}

let parseOut = s => (s = s.trim()) == "undefined" ? undefined : JSON.parse(s)
let viaJSON = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v))

// q under wasm agrees with js, and prints exactly what the native build does
// (unless native: false -- an input too large for its argv)
let check = async (q, settings = {}, inp = input, { native = true } = {}) => {
  let want = viaJSON(compile(rh([q]), settings)(inp))
  let [wasm, nat] = await Promise.all([
    compile(rh([q]), { ...settings, backend: "c-new", target: "wasm", outDir }),
    native && compile(rh([q]), { ...settings, backend: "c-new", outDir }),
  ])
  let out = await wasm(inp)
  expect(parseOut(out)).toEqual(want)
  if (nat) expect(out).toBe(await nat(inp))
  return wasm
}

testWasm("builds a loader and a .wasm", async () => {
  let f = await check("sum data.*A.value", { schema })
  expect(f.explain.binary).toMatch(/\.js$/)
  expect(f.explain.wasm).toMatch(/\.wasm$/)
})

testWasm("typed queries", async () => {
  await check("data.*A.value + data.*A.s", { schema })
  await check("{ data.*A.key: sum(data.*A.value) }", { schema })
  await check("sum(data.*A.value * keys.(data.*A.key).rate)", { schema })
  await check("data.*A.opt || 99", { schema })
  await check(`data.*A.key :: "-"`, { schema })
  await check("min(data.*A.f)", { schema })
})

testWasm("boxed queries, without a schema", async () => {
  await check("{ data.*A.key: sum(data.*A.value) }")
  await check("data.*A.f * 2")
  await check("count(data.*A.opt)")
})

testWasm("each call runs in a fresh instance", async () => {
  let f = await compile(rh`{ data.*A.key: sum(data.*A.value) }`, { schema, backend: "c-new", target: "wasm", outDir })
  let a = parseOut(await f(input))
  // a second call does not see the first one's sums
  expect(parseOut(await f(input))).toEqual(a)
  expect(parseOut(await f({ data: [{ key: "z", value: 1 }], keys: {} }))).toEqual({ z: 1 })
})

testWasm("a large input: no argv size limit", async () => {
  // ~3 MB of JSON: past both callMain's 64 KB stack and a native argv
  let data = Array.from({ length: 50000 }, (_, i) => ({ key: "k" + (i % 7), cat: 1, value: i, s: 0, f: 0, b: true }))
  await check("{ data.*A.key: sum(data.*A.value) }", { schema }, { data, keys: {} }, { native: false })
})

testWasm("an error rejects with stderr and the exit status, and leaves the process alone", async () => {
  let f = await compile(rh`sum data.*A.value`, { schema, backend: "c-new", target: "wasm", outDir })
  // value is a u32 in the schema
  let err = await f({ data: [{ value: "x" }] }).then(() => null, e => e)
  expect(err).toBeInstanceOf(Error)
  expect(err.code).toBe(1)
  expect(err.stderr).toContain("rhyme:")
  expect(process.exitCode ?? 0).toBe(0)
})

test("target wasm requires c-new", () => {
  expect(() => compile(rh`sum data.*A`, { target: "wasm" })).toThrow(/requires backend 'c-new'/)
})
