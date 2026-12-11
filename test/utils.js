// Differential testing: compile a query with several pipelines, run all of
// them on every invocation, and check that they agree. Each wrapper exposes
// the compiled functions (and their explain) as properties.
//
// The pipelines:
//   c1      the original IR-based codegen (c1-codegen.js)
//   c1_opt  the IR-based optimized codegen (new-codegen.js)
//   c2      simple-eval, the canonical pipeline behind api.compile
//   c2_opt  simple-eval with optLoopgen: true (opt-loopgen instead of emitLoops)
//   c2_c    simple-eval with backend: "c-new", with and without optLoopgen
//           (compileC2CrossCheckC only; async)
//
// new-codegen.js is only exercised through c1_opt; the C2 crosschecks use
// opt-loopgen rather than simple-eval's newCodegen setting.
//
// opts are simple-eval settings, as for api.compile; the C1 pipelines
// ignore them.

const { api } = require('../src/rhyme')
const codegen = require('../src/c1/c1-codegen')
const new_codegen = require('../src/c1/new-codegen')
const ir = require('../src/c1/c1-ir')
const simpleEval = require('../src/simple-eval')
const { ast } = require('../src/shared')

// all four pipelines, returns c2's result (formerly api.compile)
exports.compileCrossCheck = (query, opts = {}) => {
  query = ast.unwrap(query)
  let rep = ir.createIR(query)
  let c1 = codegen.generate(rep)
  let c1_opt = new_codegen.generate(rep)
  let c2 = simpleEval.compile(query, opts)
  let c2_opt = simpleEval.compile(query, { ...opts, optLoopgen: true })
  let wrapper = (x) => {
    let res1 = c1(x)
    let res1_opt = c1_opt(x)
    let res2 = c2(x)
    let res2_opt = c2_opt(x)
    expect(res1_opt).toEqual(res1)
    expect(res2).toEqual(res1)
    expect(res2_opt).toEqual(res2)
    return res2
  }
  api.logDebugOutput({
    c1: c1.explain.codeString,
    c1_opt: c1_opt.explain.codeString,
    c2: c2.explain.code,
    c2_opt: c2_opt.explain.code,
  })
  wrapper.c1 = c1
  wrapper.c1_opt = c1_opt
  wrapper.c2 = c2
  wrapper.c2_opt = c2_opt
  wrapper.explain1 = c1.explain
  wrapper.explain1_opt = c1_opt.explain
  wrapper.explain2 = c2.explain
  wrapper.explain2_opt = c2_opt.explain
  return wrapper
}

// the two C1 pipelines, returns c1's result (formerly api.compileC1)
exports.compileC1CrossCheck = (query) => {
  query = ast.unwrap(query)
  let rep = ir.createIR(query)
  let c1 = codegen.generate(rep)
  let c1_opt = new_codegen.generate(rep)
  let wrapper = (x) => {
    let res1 = c1(x)
    let res1_opt = c1_opt(x)
    expect(res1_opt).toEqual(res1)
    return res1
  }
  api.logDebugOutput({
    c1: c1.explain.codeString,
    c1_opt: c1_opt.explain.codeString,
  })
  wrapper.c1 = c1
  wrapper.c1_opt = c1_opt
  wrapper.explain1 = c1.explain
  wrapper.explain1_opt = c1_opt.explain
  return wrapper
}

// optimized C1 against the C2 pipelines, returns c2's result
// (formerly api.compileNew)
exports.compileC1OptCrossCheck = (query, opts = {}) => {
  query = ast.unwrap(query)
  let rep = ir.createIR(query)
  let c1_opt = new_codegen.generate(rep)
  let c2 = simpleEval.compile(query, opts)
  let c2_opt = simpleEval.compile(query, { ...opts, optLoopgen: true })
  let wrapper = (x) => {
    let res1_opt = c1_opt(x)
    let res2 = c2(x)
    let res2_opt = c2_opt(x)
    expect(res2).toEqual(res1_opt)
    expect(res2_opt).toEqual(res2)
    return res2
  }
  api.logDebugOutput({
    c1_opt: c1_opt.explain.codeString,
    c2: c2.explain.code,
    c2_opt: c2_opt.explain.code,
  })
  wrapper.c1_opt = c1_opt
  wrapper.c2 = c2
  wrapper.c2_opt = c2_opt
  wrapper.explain1_opt = c1_opt.explain
  wrapper.explain2 = c2.explain
  wrapper.explain2_opt = c2_opt.explain
  return wrapper
}

// c2 against opt-loopgen, returns c2's result (formerly api.compileC2)
exports.compileC2CrossCheck = (query, opts = {}) => {
  query = ast.unwrap(query)
  let c2 = simpleEval.compile(query, opts)
  let c2_opt = simpleEval.compile(query, { ...opts, optLoopgen: true })
  let wrapper = (x) => {
    let res2 = c2(x)
    let res2_opt = c2_opt(x)
    expect(res2_opt).toEqual(res2)
    return res2
  }
  api.logDebugOutput({
    c2: c2.explain.code,
    c2_opt: c2_opt.explain.code,
  })
  wrapper.c2 = c2
  wrapper.c2_opt = c2_opt
  wrapper.explain2 = c2.explain
  wrapper.explain2_opt = c2_opt.explain
  return wrapper
}

// c2 against the c-new backend, under both emitLoops and opt-loopgen; returns
// c2's result. Async: the C pipelines compile and run a binary, so callers
// await the wrapper.

let parseCOutput = out => {
  out = out.trim()
  return out == "undefined" ? undefined : JSON.parse(out)
}

exports.compileC2CrossCheckC = (query, opts = {}) => {
  query = ast.unwrap(query)
  let c2 = simpleEval.compile(query, opts)
  let c2_c = simpleEval.compile(query, { ...opts, backend: "c-new", optLoopgen: false, outDir: "out" })
  let c2_c_opt = simpleEval.compile(query, { ...opts, backend: "c-new", optLoopgen: true, outDir: "out" })
  // a failed compile is reported when the wrapper awaits it, not as an
  // unhandled rejection in between
  c2_c.catch(() => {})
  c2_c_opt.catch(() => {})
  let wrapper = async (x) => {
    let res2 = c2(x)
    let [c, c_opt] = await Promise.all([c2_c, c2_c_opt])
    api.logDebugOutput({
      c2: c2.explain.code,
      c2_c: c.explain.code,
      c2_c_opt: c_opt.explain.code,
    })
    expect(parseCOutput(await c(x))).toEqual(res2)
    expect(parseCOutput(await c_opt(x))).toEqual(res2)
    return res2
  }
  wrapper.c2 = c2
  wrapper.c2_c = c2_c
  wrapper.c2_c_opt = c2_c_opt
  wrapper.explain2 = c2.explain
  return wrapper
}
