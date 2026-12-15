// The reducers (stateful ops) of the c-new backend, and what the storage
// plan (cnew/storage.js) and the codegen (c-codegen.js) need to know of each.
// A reducer listed here has rh_stateful_<op> and, where it starts from a
// value, rh_stateful_<op>_init in runtime/rhyme_rt.h, so it works boxed.
//
//   typed     its state can be a single typed value: a scalar tmp, or the
//             value of a result table's entry
//   picks     it keeps one of its argument's values, so its state may be a
//             string as well as a number or boolean
//   presence  only whether its argument is there matters, not its value
//   start(t)  its start value as C text in the state's type t, for a reducer
//             that starts from one (simple-codegen's initRequired); one that
//             does not starts missing and takes its first value as it is
//
// How each one steps is c-codegen.js's emitReducer.

// the limits of each number type: the start values of max and min
const typeMin = {
  u8: "0", u16: "0", u32: "0", u64: "0",
  i8: "INT8_MIN", i16: "INT16_MIN", i32: "INT32_MIN", i64: "INT64_MIN",
  f32: "-INFINITY", f64: "-INFINITY",
}
const typeMax = {
  u8: "UINT8_MAX", u16: "UINT16_MAX", u32: "UINT32_MAX", u64: "UINT64_MAX",
  i8: "INT8_MAX", i16: "INT16_MAX", i32: "INT32_MAX", i64: "INT64_MAX",
  f32: "INFINITY", f64: "INFINITY",
}

const reducers = {
  sum: { typed: true, start: () => "0" },
  product: { typed: true, start: () => "1" },
  count: { typed: true, presence: true, start: () => "0" },
  min: { typed: true, start: t => typeMax[t] },
  max: { typed: true, start: t => typeMin[t] },
  all: { typed: true, presence: true, start: () => "true" },
  first: { typed: true, picks: true },
  last: { typed: true, picks: true },
  single: { typed: true, picks: true },
  any: { typed: true }, // keeps a value too, but typing makes it boolean
  array: {},
  mkset: {},
}

let reducerOf = op => Object.hasOwn(reducers, op) ? reducers[op] : undefined

// the start value of reducer op in the state's type t
let startValue = (op, t) => {
  let s = reducerOf(op)?.start?.(t)
  if (s === undefined) throw new Error("c-new: internal: no start value for " + op)
  return s
}

module.exports = { reducerOf, startValue }
