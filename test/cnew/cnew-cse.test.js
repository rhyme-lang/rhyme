// Common subexpressions in the c-new emitter (src/c-codegen.js).
//
// These drive emitCodeLowLevelC directly with hand-built loopgen statements,
// so they check the generated C text only -- nothing is compiled. The
// invalidation cases (kills) cannot be reached from queries today, since
// loopgen reads a tmp only after the nest that writes it, but the emitter must
// not depend on that.

const { emitCodeLowLevelC } = require('../../src/c-codegen')
const { setEmitPseudoState } = require('../../src/prettyprint')

// IR builders, in the shapes loopgen produces
let v = op => ({ key: "var", op })
let k = op => ({ key: "const", op })
let input = { key: "input", op: "inp" }
let get = (a, b) => ({ key: "get", arg: [a, b] })
let ref = i => ({ key: "ref", op: i })
let sum = (x, fre) => ({ key: "stateful", op: "sum", mode: "reluctant", arg: [x], fre })
let update = (i, q) => ({ key: "update", arg: [ref(i), q] })
let loop = (x, i, g, body) => ({ key: "for", arg: [x, i, g], body })

let data = get(input, k("data"))
let other = get(input, k("other"))

let emit = (loops, settings = {}, assignments = [{ fre: ["K"] }, { fre: ["K"] }, { fre: ["K"] }]) => {
  let ir = { settings, filters: [], assignments }
  setEmitPseudoState(ir) // for the comments, which pretty-print the statements
  return emitCodeLowLevelC(loops, ir)
}

let count = (code, s) => code.split(s).length - 1

// a get is computed once per block, and reused by nested blocks
test("getSharedPerBlock", () => {
  // for K in data: two updates both read data[K].value
  let x = get(get(data, v("K")), k("value"))
  let code = emit([loop("K", 0, data, [
    update(1, sum(x, ["K"])),
    update(2, sum(x, ["K"])),
  ])])
  // data is read once, at the top; data[K] is the loop's gen0
  expect(count(code, `rh_get(inp, rh_strv("data", 4))`)).toBe(1)
  expect(count(code, `rh_get(gen0, rh_strv("value", 5))`)).toBe(1)
  // cnewCSE: false: one read per use
  let off = emit([loop("K", 0, data, [
    update(1, sum(x, ["K"])),
    update(2, sum(x, ["K"])),
  ])], { cnewCSE: false })
  expect(count(off, `rh_strv("value", 5)`)).toBe(2)
})

// a write to a tmp invalidates reads through tmps
test("tmpWriteKillsTmpReads", () => {
  // tmp0[K] read, tmp0 written, tmp0[K] read again: the second read must not
  // reuse the first
  let code = emit([loop("K", 0, data, [
    update(1, sum(ref(0), ["K"])),
    update(0, sum(get(data, v("K")), ["K"])),
    update(2, sum(ref(0), ["K"])),
  ])])
  expect(count(code, "rh_get(tmp0, K)")).toBe(2)
})

// a write to another tmp keeps reads through a tmp
test("otherTmpWriteKeepsReads", () => {
  // tmp1 written between two reads of tmp0[K]: one read
  let code = emit([loop("K", 0, data, [
    update(1, sum(ref(0), ["K"])),
    update(2, sum(ref(0), ["K"])),
  ])])
  expect(count(code, "rh_get(tmp0, K)")).toBe(1)
})

// tmp<i>[fre] = e0 { vars: e2 }: an object update (rt.deepUpdate)
let objUpdate = (i, e0, vars, e2, mode) => ({
  key: "update", arg: [ref(i), { key: "update", mode, fre: ["K"],
    arg: [e0, { key: "pure", op: "vars", arg: vars.map(v), vars }, e2] }],
})

// an update that may alias another tmp's maps kills every read through a tmp
test("aliasingUpdateKillsTmpReads", () => {
  let reads = (...writes) => count(emit([loop("K", 0, data, [
    update(1, sum(ref(0), ["K"])),
    ...writes,
    update(2, sum(ref(0), ["K"])),
  ])]), "rh_get(tmp0, K)")
  let base = ref(1), val = get(get(data, v("K")), k("value"))
  // one level below a copy of e0: writes into the copy only
  expect(reads(objUpdate(2, base, ["K"], val))).toBe(1)
  // two levels: the nested map is shared with e0's source
  expect(reads(objUpdate(2, base, ["K", "K"], val))).toBe(2)
  // inplace: the slot is e0's map itself
  expect(reads(objUpdate(2, base, ["K"], val, "inplace"))).toBe(2)
  // a fresh e0 ({}) aliases nothing, however deep
  expect(reads(objUpdate(2, k({}), ["K", "K"], val))).toBe(1)
})

// a loop that writes a tmp invalidates reads made before it
test("loopWriteKillsEarlierReads", () => {
  // tmp0[K] read in the outer body, then an inner loop reads it before
  // writing it: from the inner loop's second iteration on, the outer read is
  // stale, so the inner one must read again
  let code = emit([loop("K", 0, data, [
    update(1, sum(ref(0), ["K"])),
    loop("J", 1, other, [
      update(2, sum(ref(0), ["K"])),
      update(0, sum(get(other, v("J")), ["K"])),
    ]),
  ])])
  expect(count(code, "rh_get(tmp0, K)")).toBe(2)
})

// a loop's gen stands for a get only until its source is written
test("genReusedUntilSourceWrite", () => {
  // for K in tmp0: tmp0[K] is gen0 until tmp0 is written
  let code = emit([loop("K", 0, ref(0), [
    update(1, sum(get(ref(0), v("K")), ["K"])),
    update(0, sum(get(data, v("K")), ["K"])),
    update(2, sum(get(ref(0), v("K")), ["K"])),
  ])], {}, [{ fre: [] }, { fre: ["K"] }, { fre: ["K"] }])
  expect(count(code, "rh_get(tmp0, K)")).toBe(1) // the second; the first is gen0
  expect(code).toContain("rh_stateful_sum(*p1, gen0)")
})

let ifIn = (x, i, g, body) => ({ key: "if", arg: [x, i, g], body })

// an if reuses a get already computed as its gen
test("ifReusesGen", () => {
  // other[K] read by an update, then `if K in other`: one rh_get, and the if's
  // gen is that local rather than a new gen1
  let code = emit([loop("K", 0, data, [
    update(1, sum(get(other, v("K")), ["K"])),
    ifIn("K", 1, other, [update(2, sum(get(other, v("K")), ["K"]), ["K"])]),
  ])])
  expect(count(code, ", K)")).toBe(1)
  expect(code).not.toContain("gen1")
})

// sibling ifs on one filter share their gen
test("siblingIfsShareGen", () => {
  // an if's gen is its get, bound before the if: a sibling if on the same
  // filter, in the same block, reuses it
  let body = () => ifIn("K", 1, other, [update(2, sum(get(other, v("K")), ["K"]))])
  let code = emit([loop("K", 0, data, [body(), body()])])
  expect(count(code, ", K);")).toBe(1)
  expect(count(code, "if (!rh_is_undef(e3))")).toBe(2)
  // with cse off each if gets its own, and the body reads its own too
  let off = emit([loop("K", 0, data, [body(), body()])], { cnewCSE: false })
  expect(count(off, ", K);")).toBe(4)
  expect(off).toContain("rh_stateful_sum(*p")
})

// a write to a loop's source kills reads through its gen
test("sourceWriteKillsGenReads", () => {
  // for K in tmp0: gen0 is tmp0[K], so gen0.x read, tmp0 written, gen0.x read
  // again must read twice (the get is tagged as filter 0, as soft mode does)
  let g = { ...get(ref(0), v("K")), filter: 0 }
  let x = get(g, k("x"))
  let code = emit([loop("K", 0, ref(0), [
    update(1, sum(x, ["K"])),
    update(0, sum(get(data, v("K")), ["K"])),
    update(2, sum(x, ["K"])),
  ])], { extractFilters: true }, [{ fre: [] }, { fre: ["K"] }, { fre: ["K"] }])
  expect(count(code, `rh_get(gen0, rh_strv("x", 1))`)).toBe(2)
})

// reads that do not go through a tmp survive writes
test("inputReadsSurviveWrites", () => {
  let x = get(get(data, v("K")), k("value"))
  let code = emit([loop("K", 0, data, [
    update(1, sum(x, ["K"])),
    update(0, sum(x, ["K"])),
    update(2, sum(x, ["K"])),
  ])])
  expect(count(code, `rh_strv("value", 5)`)).toBe(1)
})

// an entry made in a block is not visible after it
test("blockEntriesScoped", () => {
  // sibling loops: each reads data[J].value inside its own block
  let x = get(get(other, v("J")), k("value"))
  let code = emit([
    loop("K", 0, data, [loop("J", 1, other, [update(1, sum(x, ["K"]))])]),
    loop("K", 0, data, [loop("J", 1, other, [update(2, sum(x, ["K"]))])]),
  ])
  expect(count(code, `rh_strv("value", 5)`)).toBe(2)
  // the same holds for the inner generator, read inside each outer block;
  // the outer one is read at the top and shared
  expect(count(code, `rh_get(inp, rh_strv("other", 5))`)).toBe(2)
  expect(count(code, `rh_get(inp, rh_strv("data", 4))`)).toBe(1)
})

// fresh containers are not shared
test("freshContainersNotShared", () => {
  // two {} constants must stay two maps
  let code = emit([loop("K", 0, data, [
    update(1, sum(get(k({}), v("K")), ["K"])),
    update(2, sum(get(k({}), v("K")), ["K"])),
  ])])
  expect(count(code, "rh_map_new()")).toBe(2)
})
