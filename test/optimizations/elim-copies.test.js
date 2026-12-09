// Copy elimination (optimizer.elimCopies, setting elimCopies): an update that
// only copies an aggregate key by key into a fresh object is dropped, and the
// aggregate is stored where the copy would put it.
//
// The pass marks the IR (dest, elimUpdate) and the loopgens act on the
// marks. These tests check the marks, and that results are unchanged.

const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")

// the pass's report for a query: each aggregate's dest, the copies whose
// update is eliminated, and why each refused candidate was refused
let analyse = (q, settings = {}) => {
  let f = compile(rh([q]), { ...settings, elimCopies: true })
  let r = f.explain.elimCopies
  let refused = {}
  for (let { tmp, reason } of r.refused) refused[tmp] = reason
  let dests = {}
  for (let { tmp, at } of r.dests) dests[tmp] = at
  return { dests, elimUpdate: r.elimUpdate, refused }
}

test("a group-by's copy is stored in place", () => {
  // tmp0[K0] = sum(..); tmp1[] = {}{ K0: tmp0[K0] }
  let r = analyse("{ data.*A.key: sum(data.*A.value) }")
  expect(r.dests).toEqual({ 0: "tmp1[K0]" })
  expect(r.elimUpdate).toEqual([1])
})

test("reducers with an init and updates of objects qualify", () => {
  for (let op of ["sum", "count", "max", "min", "array"])
    expect(analyse(`{ data.*A.key: ${op}(data.*A.value) }`).dests).toEqual({ 0: "tmp1[K0]" })
  // an object under a key: a record node, which is not a copy of an
  // aggregate, so not a candidate
  expect(analyse("{ data.*A.key: { total: sum(data.*A.value) } }")).toEqual({ dests: {}, elimUpdate: [], refused: {} })
  // as an update chain (record: false), the inner record keeps its
  // constant-key update (not a copy), and is itself stored in the outer result
  let r = analyse("{ data.*A.key: { total: sum(data.*A.value) } }", { record: false })
  expect(r.dests).toEqual({ 1: "tmp2[K0]" })
  expect(r.refused[1]).toBe("constant key")
})

test("nested copies collapse onto the outermost result", () => {
  // tmp0[K1,K0] = count; tmp1[K1] = {}{K0: tmp0[..]}; tmp2[] = {}{K1: tmp1[K1]}
  let r = analyse("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }")
  expect(r.dests).toEqual({ 0: "tmp2[K1][K0]", 1: "tmp2[K1]" })
  expect(r.elimUpdate).toEqual([1, 2])
})

test("an aggregate that may be undefined at a key is not stored", () => {
  // the copy omits keys whose value is undefined; the aggregate would hold
  // them
  for (let op of ["first", "last", "single"])
    expect(analyse(`{ data.*A.key: ${op}(data.*A.value) }`).refused[1]).toBe(`tmp0 = ${op} may be undefined`)
  expect(analyse("{ data.*A.key: sum?(data.*A.value) }").refused[1]).toBe("tmp0 = sum? may be undefined")
  // a computed value is a single
  expect(analyse("{ data.*A.key: sum(data.*A.value) + 1 }").refused[2]).toBe("tmp1 = single may be undefined")
})

test("other refusals: different keys, shared aggregates, extended bases", () => {
  // the aggregate is not keyed by the copy's key: a broadcast
  expect(analyse("{ data.*A.key: sum(other.*B.value) }").refused[1]).toMatch(/^keys differ/)
  // the aggregate is read by something besides the copy
  let r = analyse("[{ data.*A.key: sum(data.*A.value) }, { data.*A.key: sum(data.*A.value) + 1 }]")
  expect(r.refused[1]).toBe("tmp0 has 2 reads")
  expect(r.dests).toEqual({})
  // a base that is not a fresh {}: the second field of a record chain
  expect(Object.values(analyse("{ data.*A.key: count(data.*A.value), total: sum(data.*A.value) }").refused))
    .toContain("base is not a fresh {}")
})

test("results are unchanged, under both loopgens and for no rows", () => {
  let data = [{ key: "a", value: 1 }, { key: "b", value: 2 }, { key: "a", value: 3 }]
  for (let q of ["{ data.*A.key: sum(data.*A.value) }", "{ data.*A.key: { data.*A.value: count(data.*A.key) } }"])
    for (let optLoopgen of [false, true]) {
      let off = compile(rh([q]), { optLoopgen, elimCopies: false })
      let on = compile(rh([q]), { optLoopgen, elimCopies: true })
      expect(on({ data })).toEqual(off({ data }))
      // no rows: the copy's init still makes the result {}
      expect(on({ data: [] })).toEqual({})
    }
})

test("the aggregate is written at its dest, and the copy's update is gone", () => {
  let code = compile(rh`{ data.*A.key: sum(data.*A.value) }`, { elimCopies: true }).explain.code
  expect(code).toContain("rt.update(tmp,1,K0)(rt.stateful.sum(")
  expect(code).not.toContain("rt.stateful.update(")
})

test("on by default, and can be switched off", () => {
  let q = rh`{ data.*A.key: sum(data.*A.value) }`
  expect(compile(q).explain.elimCopies.dests).toEqual([{ tmp: 0, at: "tmp1[K0]" }])
  let off = compile(q, { elimCopies: false })
  expect(off.explain.elimCopies).toBeUndefined()
  expect(off.explain.ir.assignments.some(a => a.dest || a.elimUpdate)).toBe(false)
})
