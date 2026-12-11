// Infer a Rhyme schema from a JSON value, for the typed cross-check
// (crosscheck-setup.js, CNEW_TYPED=1): the most precise type this value is
// an instance of, so that the type checker's annotations are true of it by
// construction.
//
//   integer        i32 if every value fits, else f64 (an i64 would make the
//                  js reference compute in BigInt)
//   other number   f64
//   string         string; boolean: boolean
//   array          a collection keyed by u32 of the elements' merged type
//   object         a record of its fields, a field optional if some of the
//                  merged objects lack it; or, with more than MAX_FIELDS
//                  fields of one merged type, a collection keyed by string
//   null, values of different kinds, an empty array's elements: unknown
//
// Elements of an array are merged into one type; so are the values of a
// keyed object.

const { typing, types } = require("../../src/typing")

const MAX_FIELDS = 16

// ----- shapes: a JSON value's structure, merged across values -----

let shapeOf = v => {
  if (v === null) return { k: "unknown" }
  if (typeof v == "boolean") return { k: "bool" }
  if (typeof v == "string") return { k: "str" }
  if (typeof v == "number") return Number.isInteger(v) ? { k: "int", min: v, max: v } : { k: "float" }
  if (Array.isArray(v)) return { k: "arr", elem: v.map(shapeOf).reduce(merge, { k: "never" }) }
  if (typeof v == "object") {
    let fields = new Map()
    for (let [name, x] of Object.entries(v)) fields.set(name, { shape: shapeOf(x), count: 1 })
    return { k: "obj", fields, count: 1 }
  }
  return { k: "unknown" }
}

let merge = (a, b) => {
  if (a.k == "never") return b
  if (b.k == "never") return a
  if (a.k == "unknown" || b.k == "unknown") return { k: "unknown" }
  let nums = ["int", "float"]
  if (nums.includes(a.k) && nums.includes(b.k)) {
    if (a.k == "int" && b.k == "int") return { k: "int", min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) }
    return { k: "float" }
  }
  if (a.k != b.k) return { k: "unknown" }
  if (a.k == "arr") return { k: "arr", elem: merge(a.elem, b.elem) }
  if (a.k == "obj") {
    let fields = new Map(a.fields)
    for (let [name, f] of b.fields) {
      let g = fields.get(name)
      fields.set(name, g ? { shape: merge(g.shape, f.shape), count: g.count + f.count } : f)
    }
    return { k: "obj", fields, count: a.count + b.count }
  }
  return a
}

// ----- shapes to types -----

let fitsI32 = s => s.min >= -(2 ** 31) && s.max < 2 ** 31

let typeOf = s => {
  switch (s.k) {
    case "int": return fitsI32(s) ? types.i32 : types.f64
    case "float": return types.f64
    case "str": return types.string
    case "bool": return types.boolean
    case "arr": return typing.objBuilder().add(typing.createKey(types.u32), typeOf(s.elem)).build()
    case "obj": {
      let values = [...s.fields.values()]
      if (values.length > MAX_FIELDS) {
        let merged = values.map(f => f.shape).reduce(merge, { k: "never" })
        if (merged.k != "unknown")
          return typing.objBuilder().add(typing.createKey(types.string), typeOf(merged)).build()
      }
      let b = typing.objBuilder()
      for (let [name, f] of s.fields) b.add(name, typeOf(f.shape), f.count < s.count)
      return b.build()
    }
    default: return types.unknown // unknown, never
  }
}

let inferSchema = v => typeOf(shapeOf(v))

module.exports = { inferSchema }
