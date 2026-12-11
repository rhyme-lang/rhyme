// Cross-check the c-new backend against the js backend on the whole test
// corpus. A jest setup file (see the "test:cnew" script in package.json):
//
//   npm run test:cnew
//   CNEW_SETTINGS='{"optLoopgen":true}' npm run test:cnew
//   CNEW_TYPED=1 npm run test:cnew
//
// Every query a test compiles with the js backend is also emitted with
// c-new. Each call of the compiled function records its input and the js
// result; after the test file, each distinct C program is built once and run
// on its recorded inputs, and the outputs are compared with the js results.
// A mismatch fails the test file unless it is listed in
// expected-divergences.js. Run on some files only with
// npm run test:cnew -- test/semantics/se-basic.test.js
//
// The tests themselves are unaffected: they get the js function they asked
// for. Queries c-new does not support yet (a todo at emission) are skipped.
//
// CNEW_SETTINGS: compile settings, as JSON, for both sides of the comparison:
// c-new, and a js reference compiled with the same settings (so that, say,
// an optLoopgen bug shows in both and is not a c-new divergence).
//
// Loop schedules: c-new defaults to optLoopgen (simple-eval reset), so with
// no CNEW_SETTINGS every program is opt-loopgen's -- test/utils.js compiles
// each query with and without optLoopgen, and both compiles give the same C
// program, run once. CNEW_SETTINGS='{"optLoopgen":false}' checks emitLoops'.
//
// CNEW_TYPED=1: typed mode, against the js backend compiled with the same
// schema. Each call is compiled for its input: with a schema inferred from
// the input (infer-schema.js), so the types are true of it by construction,
// or with the test's own schema if it gives one. A call without an input, or
// one the type checker rejects under that schema, is skipped. (Typed c-new
// does not handle overflow, which the corpus inputs do not reach.)
//
// Comparison: outputs are parsed and compared with object keys sorted, since
// c-new keeps insertion order where JS moves integer-like keys first (a
// documented divergence). Inputs travel as JSON in argv, so a call whose input
// JSON cannot represent exactly (holes, undefined, NaN, -0, non-plain
// objects) is skipped, as is one larger than MAX_INPUT.
//
// What was compared and skipped, and why, is appended per test file to
// out/cnew-crosscheck/summary-<mode>.jsonl (mode: untyped or typed); in typed
// mode with a tally of the programs' storage plans (cnew/storage.js).

const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const cp = require("child_process")

const root = path.resolve(__dirname, "../..")
const cg = require(root + "/src/c-codegen")
const build = require(root + "/src/cgen/build")
const { expectedDivergences } = require("./expected-divergences")
const { inferSchema } = require("./infer-schema")

const MAX_INPUT = 100000 // bytes of JSON: argv is limited (128 KB on Linux)
const RUNS_PER_PROGRAM = 5 // distinct inputs per program
const TYPED_COMPILES_PER_QUERY = 5 // typed mode compiles per call: cap them
const RUN_TIMEOUT_MS = 30000
const overrides = JSON.parse(process.env.CNEW_SETTINGS || "{}")
const typed = !!process.env.CNEW_TYPED
const mode = typed ? "typed" : "untyped"

// Capture the C text of c-new compiles made here, instead of building them:
// simple-eval calls buildBinary(code, ...). Must happen before simple-eval is
// loaded, which takes the function by destructuring.
let capturing = false, captured, capturedStorage
const buildBinary = cg.buildBinary
cg.buildBinary = (code, settings, explain) => {
  if (!capturing) return buildBinary(code, settings, explain)
  captured = code
  capturedStorage = explain?.storage
  return Promise.resolve(() => { throw new Error("cross-check: capture only") })
}
const se = require(root + "/src/simple-eval")
const compile = se.compile

// is x something JSON carries exactly?
let exact = x => {
  if (x === null || typeof x == "string" || typeof x == "boolean") return true
  if (typeof x == "number") return Number.isFinite(x) && !Object.is(x, -0)
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) if (!(i in x) || !exact(x[i])) return false
    return true
  }
  if (typeof x == "object" && [Object.prototype, null].includes(Object.getPrototypeOf(x)))
    return Object.values(x).every(exact)
  return false
}

// canonical JSON text: object keys sorted
let canon = v => v === null || typeof v != "object" ? JSON.stringify(v)
  : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]"
  : "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}"
let canonOut = s => (s = s.trim()) == "undefined" ? "undefined" : canon(JSON.parse(s))
// a BigInt (typed js: convert_u64 / convert_i64) compares as the number the C
// output parses to
let canonJS = v => v === undefined ? "undefined"
  : canon(JSON.parse(JSON.stringify(v, (k, x) => typeof x == "bigint" ? Number(x) : x)))

// program hash -> { code, runs: [{ test, inputJson, want }] }
let programs = new Map()
let skipped = { unsupported: 0, input: 0, noInput: 0, typing: 0, reference: 0, capped: 0 }
let compared = 0
// typed mode: the storage plan of each typed program (cnew/storage.js),
// tallied: how many tmps would be scalars, tables, or stay boxed, and why
let storage = { scalar: 0, table: 0, stored: 0, boxed: {} }
let tallyStorage = (code, plan) => {
  if (programs.has(crypto.createHash("sha1").update(code).digest("hex").slice(0, 16))) return
  for (let t of plan ?? []) {
    if (t.storage == "boxed") storage.boxed[t.reason] = (storage.boxed[t.reason] ?? 0) + 1
    else storage[t.storage]++
  }
}

let inputJsonOf = input => {
  if (input !== undefined && !exact(input)) return null
  let json = input === undefined ? undefined : JSON.stringify(input)
  if (json && json.length > MAX_INPUT) return null
  return json
}

let record = (code, test, inputJson, result) => {
  let h = crypto.createHash("sha1").update(code).digest("hex").slice(0, 16)
  let p = programs.get(h)
  if (!p) programs.set(h, p = { code, runs: [] })
  if (p.runs.length >= RUNS_PER_PROGRAM || p.runs.some(r => r.inputJson === inputJson)) return
  p.runs.push({ test, inputJson, want: canonJS(result) })
}

// the c-new C text for q under settings, or undefined if c-new rejects it
let captureC = (q, settings) => {
  try {
    capturing = true; captured = undefined
    compile(q, { ...settings, backend: "c-new" })
    return captured
  } catch (e) {
    return undefined
  } finally {
    capturing = false
  }
}

// untyped: one C program per query, compiled now
let wrapUntyped = (q, opts, f) => {
  let settings = { ...opts, ...overrides }
  let code = captureC(q, settings)
  if (code === undefined) { skipped.unsupported++; return f }
  let ref = Object.keys(overrides).length ? compile(q, settings) : f
  let test = expect.getState().currentTestName
  return (...args) => {
    let res = f(...args)
    let inputJson = inputJsonOf(args[0])
    if (inputJson === null) { skipped.input++; return res }
    if (res instanceof Promise) return res
    try {
      record(code, test, inputJson, ref === f ? res : ref(...args))
    } catch (e) {
      // a reference that throws, or a result JSON cannot hold: not compared
      skipped.reference++
    }
    return res
  }
}

// typed: compiled per call, for a schema of its input
let wrapTyped = (q, opts, f) => {
  let test = expect.getState().currentTestName
  let compiles = 0
  return (...args) => {
    let res = f(...args)
    let input = args[0]
    if (input === undefined && !opts.schema) { skipped.noInput++; return res }
    let inputJson = inputJsonOf(input)
    if (inputJson === null) { skipped.input++; return res }
    if (res instanceof Promise) return res
    if (compiles >= TYPED_COMPILES_PER_QUERY) { skipped.capped++; return res }
    compiles++
    let schema = opts.schema ?? inferSchema(input)
    let settings = { ...opts, ...overrides, schema }
    let ref
    try {
      ref = compile(q, settings)
    } catch (e) {
      skipped.typing++ // the type checker rejects the query under this schema
      return res
    }
    let code = captureC(q, settings)
    if (code === undefined) { skipped.unsupported++; return res }
    tallyStorage(code, capturedStorage)
    try {
      record(code, test, inputJson, ref(...args))
    } catch (e) {
      skipped.reference++
    }
    return res
  }
}

se.compile = (q, opts = {}) => {
  let f = compile(q, opts)
  if ((opts.backend ?? "js") != "js" || opts.newCodegen || typeof f != "function") return f
  let wrapped = typed ? wrapTyped(q, opts, f) : wrapUntyped(q, opts, f)
  return wrapped === f ? f : Object.assign(wrapped, f)
}

// run a binary, killing it after RUN_TIMEOUT_MS
let runBinary = (file, args) => new Promise((resolve, reject) => {
  cp.execFile(file, args, { timeout: RUN_TIMEOUT_MS }, (err, stdout, stderr) => {
    if (err) {
      err.stderr = err.killed ? `timed out after ${RUN_TIMEOUT_MS} ms` : stderr
      reject(err)
    } else {
      resolve(stdout)
    }
  })
})

// build and run every recorded program, a few at a time
let runAll = async (file) => {
  let dir = path.join(root, "out/cnew-crosscheck", mode, file.replace(/[\/.]/g, "_"))
  fs.mkdirSync(dir, { recursive: true })
  let failures = []
  let jobs = [...programs].map(([h, p]) => async () => {
    let cFile = path.join(dir, h + ".c"), out = path.join(dir, h)
    fs.writeFileSync(cFile, p.code)
    try {
      await build.compile({ cFile, out, compiler: "clang", optFlags: ["-O1"], needsYYJSON: true })
    } catch (e) {
      failures.push({ test: p.runs[0].test, why: "C compile error", detail: String(e.stderr || e.message).split("\n")[0], cFile })
      return
    }
    for (let r of p.runs) {
      compared++
      let got
      try {
        got = canonOut(await runBinary(out, r.inputJson === undefined ? [] : [r.inputJson]))
      } catch (e) {
        failures.push({ test: r.test, why: "run failed", detail: String(e.stderr || e.message).split("\n")[0], cFile })
        continue
      }
      if (got != r.want) failures.push({ test: r.test, why: "output differs", want: r.want.slice(0, 200), got: got.slice(0, 200), cFile })
    }
  })
  let next = 0
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < jobs.length) await jobs[next++]() }))
  return failures
}

afterAll(async () => {
  let file = path.relative(path.join(root, "test"), expect.getState().testPath)
  let failures = programs.size ? await runAll(file) : []

  let summaryDir = path.join(root, "out/cnew-crosscheck")
  fs.mkdirSync(summaryDir, { recursive: true })
  fs.appendFileSync(path.join(summaryDir, `summary-${mode}.jsonl`),
    JSON.stringify({ file, programs: programs.size, compared, failures: failures.length, skipped, ...(typed ? { storage } : {}) }) + "\n")
  if (programs.size == 0) return

  // an entry applies in its mode only, or in both if it names none
  let expected = expectedDivergences.filter(d => d.file == file && (d.mode ?? mode) == mode)
  let isExpected = f => expected.some(d => d.test == f.test)
  let unexpected = failures.filter(f => !isExpected(f))
  // an expected divergence that no longer shows: the list is stale
  let stale = expected.filter(d => !failures.some(f => f.test == d.test) &&
    [...programs.values()].some(p => p.runs.some(r => r.test == d.test)))
  for (let d of stale)
    console.warn(`cross-check (${mode}): ${file} "${d.test}" now agrees with js; remove it from expected-divergences.js`)
  // one line per distinct failure: a test often compiles one query twice
  let lines = new Set(unexpected.map(f => `  "${f.test}": ${f.why}` +
    (f.detail ? ` -- ${f.detail}` : `\n    js:    ${f.want}\n    c-new: ${f.got}`) +
    `\n    C: ${f.cFile}`))
  if (unexpected.length)
    throw new Error(`c-new (${mode}) differs from js in ${file}:\n` + [...lines].join("\n"))
}, 600000)
