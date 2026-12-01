const { api } = require('./rhyme')
const { parse } = require('./parser')
const { ops, ast } = require('./shared')

//
// Preprocess: convert Rhyme AST after parser and desugar to a stratified version
//
// Fields of a term:
//
//  - key: one of 
//        const                       -- constant
//        input, var, placeholder     -- references to existing values
//        get, hint, pure, mkset,     -- pure scalar operations
//        stateful, prefix, update    -- stateful collective operations
//
//  - arg: array of subterms (ir passes will process these recursively)
//
//  - op:
//        literal value if key = const
//        variable name if key = var
//        any other plain JS value
//
//  - mode:
//        may be 'reluctant' if key = stateful or prefix
//        may be 'inplace' if key = update
//

let isVar = s => s.startsWith("*")

function resolveHole(p) {
    if (p === true || p === false) {
      return { xxkey: "const", xxop: Boolean(p) }
    } else if (p instanceof Array && p.length == 0) {
      return { xxkey: "const", xxop: [] }
    } else if (typeof p == "number" /*|| !Number.isNaN(Number(p))*/) { // number?
        return { xxkey: "const", xxop: Number(p) }
    } else if (typeof p == "string") {
        if (p == "-" || p == "$display")
          return { xxkey: "const", xxop: p }
        return parse(p).rhyme_ast // includes desugaring, i.e., no internal holes left
    } else if (typeof p == "object" || typeof (p) == "function") { // treat fct as obj
        if ("rhyme_ast" in p) {
            return p.rhyme_ast
        } else if (p instanceof Array) {
            return { xxkey: "array", xxparam: p.map(ast.unwrap) }
        } else {
            if (p.xxkey)
              console.error("ERROR: double wrapping of ast node " + JSON.stringify(e))
            return { xxkey: "object", xxparam: Object.entries(p).flat().map(ast.unwrap) }
        }
    } else {
        console.error("ERROR: unknown obect in query hole: " + JSON.stringify(p))  // user-facing error
    }
}

exports.resolveHole = resolveHole

let inputFormat = {
  "csv": true,
  "tbl": true,
  "json": true,
  "ndjson": true
}

let settings = {}

let preproc = q => {
  console.assert(q && q.xxkey && !q.rhyme_ast)
  if (q.xxkey == "raw") {
    if (q.xxop == "inp") return { key: "input" }
    console.error("unexpected raw input: ", q)
  } if (q.xxkey == "const") {
    // false is nothing: a condition is true or missing (rt.pure.equal, ...)
    if (q.xxop === false)
      return { key: "const", op: undefined }
    return { key: "const", op: q.xxop }
  } else if (q.xxkey.startsWith && q.xxkey.startsWith("load")) {
    // Only process the first argument which is the filename
    let e1 = preproc(q.xxparam[0])
    if (q.xxparam[1] === undefined || q.xxparam[1].xxkey != "hole") {
      console.error("schema expected for " + q.xxkey)
    }
    if (!Object.hasOwn(inputFormat, q.xxkey.substring(4).toLowerCase())) {
      console.error("unknown file format for loadInput " + q.xxkey.substring(4).toLowerCase())
    }
    return { key: "loadInput", op: q.xxkey.substring(4).toLowerCase(), arg: [e1], inputSchema: q.xxparam[1].xxop }
  } else if (q.xxkey == "ident") {
    if (isVar(q.xxop)) return { key: "var", op: q.xxop }
    else return { key: "const", op: q.xxop }
  } else if (q.xxkey == "get" || q.xxkey == "get?") {
    let e1 = preproc(q.xxparam[0])
    // special case for literal "*": moved from here to extract
    let e2
    if (q.xxparam[1] === undefined) {
      e2 = e1
      e1 = { key: "input" }
    } else
      e2 = preproc(q.xxparam[1])
    return { key: q.xxkey, arg: [e1,e2] }
  } else if (q.xxkey == "apply") {
    let [q1,...qs2] = q.xxparam
    let e1 = preproc(q1)
    if (e1.key == "const") // built-in op
      return preproc({...q, xxkey:e1.op, xxparam:qs2})
    else // udf apply
      return { key: "pure", op: "apply", arg: [e1,...qs2.map(preproc)] }
  } else if (q.xxkey == "hint") {
    let [q1,...qs2] = q.xxparam
    let e1 = preproc(q1)
    if (e1.key == "const")
      return { key: "hint", op: e1.op, arg: [...qs2.map(preproc)] }
    else
      return { key: "hint", op: "generic", arg: [e1,...qs2.map(preproc)] }
  } else if (q.xxkey == "array") {
    let p = q.xxparam
    if (p.length == 1)
      return { key: "stateful", op: "array", arg: p.map(preproc) }
    else
      return { key: "pure", op: "flatten", 
        arg: p.map(x => preproc({ xxkey: "array", xxparam: [x]})) }
  } else if (q.xxkey == "hole") {
    return preproc(resolveHole(q.xxop))
  } else if (q.xxkey == "object" || q.xxkey == "object?") {
    let res = q.xxkey == "object" ? { key: "const", op: {} } : { key: "const", op: undefined }
    let constKeys = true
    let arg = []
    for (let i = 0; i < q.xxparam.length; i += 2) {
      let k = q.xxparam[i]
      let v = q.xxparam[i+1]
      let e1 = k.xxkey == "array" ? { key: "pure", op: "combine", arg: k.xxparam.map(preproc) } : preproc(k)
      let e2 = preproc(v)
      if (e2.key == "merge" || e2.key == "keyval") { // TODO: support 'flatten'
        e1 = e2.arg[0]
        e2 = e2.arg[1]
      }
      if (e1.key != "const") constKeys = false
      arg.push(e1)
      arg.push(e2)
      res = { key: "update", arg: [res,e1,e2] }
    }
    // An all-constant-key record can be built in one step instead of as a
    // chain of updates. The two must stay observationally equal, so this is
    // a switch, not a semantic choice.
    // A maybe record ({...}?) starts from nothing rather than {}, as its
    // update chain does; the mode carries that.
    if (settings.record && q.xxparam.length > 0 && constKeys)
      return q.xxkey == "object?" ? { key: "record", mode: "maybe", arg } : { key: "record", arg }
    return res
  } else if (q.xxkey) {
    // if 'update .. ident ..', convert ident to input ref?
    let op = q.xxkey
    console.assert(typeof op === "string", op)
    // if (op in ops.pure && op == "sort") {
    //   let e1 = q.xxparam[0].xxkey == "array" ? { key: "pure", op: "combine", arg: q.xxparam[0].xxparam.map(preproc) } : preproc(q.xxparam[0])
    //   let e2 = preproc(q.xxparam[1])
    //   return { key: "pure", op: op, arg: [e1, e2] }
    // }
    let es2 = q.xxparam?.map(preproc)
    // Object.hasOwn rather than 'in': op may be any user ident, e.g. 'toString'
    if (Object.hasOwn(ops.special, op))
      return { key: op, arg: es2 }
    else if (Object.hasOwn(ops.pure, op)) {
      return { key: "pure", op: op, arg: es2 }
    } else if (Object.hasOwn(ops.stateful, op) || op == "print")
      return { key: "stateful", op: op, arg: es2 }
    else if (op.startsWith && op.startsWith("prefix_") && Object.hasOwn(ops.stateful, op.substring(7)))
      return { key: "prefix", op: op.substring(7), arg: es2 }
    console.error("unknown op", q)
  } else {
    console.error("malformed op", q)
  }
}

// Entry point. Callers pass their settings explicitly; the module local above
// is an implementation detail of the recursion, not shared global state.
exports.preproc = (q, userSettings = {}) => {
  settings = { ...userSettings }
  return preproc(q)
}