// Rhyme types, as the type checker (src/typing.js) annotates the IR, mapped
// to what the c backend computes them as.
//
// Where a value has a concrete type, the c backend computes in its C type with C's
// own operators, as the c-old backend does: a u32 is a uint32_t, and
// overflow is not handled for now. An accumulator is 64-bit (typing's
// widenAccumulator). JS semantics -- the boxed runtime -- remain for values
// whose type is unknown or mixed. Away from overflow the two agree.
//
// Vocabulary, here and in c/codegen.js:
//
//   type     a Rhyme type, as typing's type sym: "u32", "string", "object"
//   C type   the C type name a value is declared as: "uint32_t", "rh_str".
//            cTypeOf(type) for a scalar's type; cDeclType(value) in
//            c/value.js for a value, which depends on its representation
//            too -- an "object" is a yyjson_val* from the input, an rh_val
//            otherwise.
//
// unboxedType(schema) projects a { type, props } annotation onto the few
// types the c backend represents unboxed:
//
//   "u8" .. "u64", "i8" .. "i64", "f32", "f64"   a primitive number type --
//                         a numeric union or key resolves to one
//                         (generalizeNumber)
//   "boolean"
//   "string"              string, string literals and unions of them, keys
//   "object"              a record or a keyed collection
//   null                  anything else: unknown, never, a mixed union, a
//                         possible type error. Stays boxed.
//
// mayBeMissing(schema) is the 'nothing' prop: whether the value may be
// absent.

const { typing, props } = require("../typing")

// The C type of each primitive Rhyme type a scalar can have. Numbers as in
// the c-old backend (c-old/utils.js cTypes); booleans as C bool.
const cTypes = {
  boolean: "bool",
  u8: "uint8_t", u16: "uint16_t", u32: "uint32_t", u64: "uint64_t",
  i8: "int8_t", i16: "int16_t", i32: "int32_t", i64: "int64_t",
  f32: "float", f64: "double",
}

let cTypeOf = type => {
  if (!(type in cTypes)) throw new Error("c backend: no C type for " + type)
  return cTypes[type]
}

let isNumberType = type => type in cTypes && type != "boolean"
let isIntegerType = type => isNumberType(type) && type[0] != "f"

// The runtime class a scalar of this type boxes from and unboxes to: the
// suffix of rh_unbox_<class> and the rh_val it boxes as (rh_bool, rh_f64,
// rh_u64v, rh_i64).
let boxClass = type => type == "boolean" ? "boolean" : type[0] == "f" ? "f64" : type == "u64" ? "u64" : "i64"

let unboxedType = schema => {
  // (the type of the literal "" is "": test for absence, not falsiness)
  if (!schema || schema.type === undefined) return null
  let { type } = schema
  if ((schema.props ?? []).includes(props.error)) return null
  if (typing.isUnknown(type) || typing.isNever(type)) return null
  if (typing.isBoolean(type)) return "boolean"
  if (typing.isString(type)) return "string"
  if (typing.isNumber(type)) {
    let t
    try {
      t = typing.generalizeNumber(type).typeSym
    } catch (e) {
      return null
    }
    return isNumberType(t) ? t : null
  }
  if (typing.isObject(type)) return "object"
  return null
}

let mayBeMissing = schema => !schema || (schema.props ?? []).includes(props.nothing)

module.exports = { cTypes, cTypeOf, isNumberType, isIntegerType, boxClass, unboxedType, mayBeMissing }
