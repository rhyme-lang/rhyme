const { api } = require('./rhyme')
const { parse } = require('./parser')
const { sets, checkBackend } = require('./shared')
const { scc } = require('./scc')
const { generate } = require('./c1/new-codegen')
const { preproc } = require('./preprocess')
const { runtime } = require('./simple-runtime')
const { pretty, setEmitPseudoState, emitPseudo } = require('./prettyprint')
const cOld = require('./c-old/codegen')
const { emitCodeLowLevelC, buildBinary } = require('./c-codegen')
const { planStorage } = require('./cnew/storage')
const { typing, types, typeSyms } = require('./typing')
const { optimizer } = require('./optimizer')

const { unique, union, intersect, diff, subset, same } = sets



// ----- configuration space -----

let defaultSettings = {

  // frontend -- preprocess.js
  //
  // An all-constant-key record is a single record node, built in one step,
  // rather than a chain of stateful updates that copies the object at each
  // field and needs a pass of its own per field. The original C backend
  // requires it: it lays a record out as one C value per field.
  record: true,

  // analysis and extraction -- simple-eval.js
  altInfer: false,
  antiSubstGroupKey: false,
  singleResult: true, // TODO: elim flag? 14 tests failing when false globally
  extractGroupKeys: false,
  extractAssignments: true,
  extractAssignmentsLate: false, // works, but makes aoc tests go from 5s to 20s!
  extractFilters: true,
  extractFiltersHard: true,

  // middle tier -- typing.js, optimizer.js
  schema: types.unknown,
  typeConversions: false,  // insert convert_<type> nodes (see typing.validateIR)
  enableOptimizations: false,

  // optimizations
  // store an aggregate where an update that only copies it would put it
  // (optimizer.elimCopies): the loopgens write the aggregate at its dest and
  // keep only the copy's init
  elimCopies: true,
  // replace a single that reduces over nothing with its argument
  // (optimizer.inlineSingles): a record field or update value that is a
  // plain value is then computed where it is stored, not in a tmp of its own
  inlineSingles: true,

  // backend selection -- simple-eval.js
  backend: "js",
  newCodegen: false,

  // js codegen -- simple-codegen.js, simple-loopgen.js, opt-loopgen.js
  loopGen: true,
  optLoopgen: false, // schedule with opt-loopgen instead of emitLoops (c-new: true, see reset)
  elimProjections: true,

  // c-new codegen -- c-codegen.js, cnew/storage.js
  // within a C block, compute a step (a get, a lookup by path) once and
  // reuse its local, rather than once per use
  cnewCSE: true,
  // values and tmps of a concrete type (from the schema) in plain C
  // storage, rather than boxed
  cnewUnbox: true,
  // with cnewUnbox: tmps keyed by concrete types as typed tables (rh_tab),
  // rather than boxed objects
  cnewUnboxTables: true,

  // the c backend defaults its own settings at the point of use,
  // see reset() in c-old/codegen.js and c-old/collections.js
}


// ----- auxiliary state -----

let settings

let prefixes      // canonicalize * for every prefix, e.g., data.* (preproc)
let path          // current grouping path variables (extract)

let vars          // deps var->var, var->tmp
let varTypes      // var -> its type, as the type checker inferred it
let hints
let filters
let assignments

let reset = (userSettings) => {
  settings = { ...defaultSettings, ...userSettings }

  checkBackend(settings.backend)

  // c-new generates C from loopgen's output, so it cannot run without it
  if (settings.backend == "c-new" && !settings.loopGen)
    throw new Error("backend 'c-new' requires loopGen")
  // newCodegen returns a JS function before the backend is consulted, so
  // c-new would silently run JS
  if (settings.backend == "c-new" && settings.newCodegen)
    throw new Error("backend 'c-new' does not support newCodegen")

  // c-new schedules with opt-loopgen by default, as the c-old backend
  // does (new-codegen.js): it fuses the passes emitLoops runs one per
  // assignment, and C pays for each pass. Only a default: an explicit
  // setting wins.
  if (userSettings?.optLoopgen === undefined && settings.backend == "c-new")
    settings.optLoopgen = true

  prefixes = []
  path = []

  vars = {}
  varTypes = {}
  hints = []
  filters = []
  assignments = []
  hasStrict = {}
}


// ----- front end -----

//
// 1. Preprocess: convert from Rhyme AST to our slightly stratified version
//
// We currently support: input, const, var, get, plus, times, sum, group
//

let isVar = s => s.startsWith("*")





//
// 2,4,7,8. Extract: extract key information from program
//  into external data structures
//

// 2: extract0:
// - canonicalize *
// - insert 'single' in nested stateful positions
// - transform 'get?', 'sum?', etc to 'get', 'sum' with mode 'maybe'
// - recognize other modes, e.g. 'update_inplace'
// - ensure all grouping is wrt a variable, i.e.,
//   transform { e1: e2 } to {}{ K1: e2 } / mkset(e1).K1

let canonicalVarName = (e1, isCorrelatedGroupKey) => {
  let str = JSON.stringify(e1)
  let key = prefixes.indexOf(str)
  if (key < 0) { key = prefixes.length; prefixes.push(str) }
  // let name = e1.key == "mkset" ? "K" : "D"
  let name = isCorrelatedGroupKey ? "K" : "D"
  return name+key
}

let extractFlex0 = q => {
  // if (q.key == "record") {
    // return { key:"stateful", op: "single", mode: "reluctant", arg:[{ ...q, arg: q.arg.map(extractFlex0) }], schema: q.schema }
    
  if (q.key == "stateful" || q.key == "group" || q.key == "update" || q.key == "record") // prefix?
    return extract0(q)
  else
    return extract0({ key:"stateful", op: "single", mode: "reluctant", arg:[q], schema: q.schema })
}

let extractKey0 = q => {
  if (q.key == "var" && q.op == "*WILDCARD") { // XXX
    return { key: "placeholder", op: "*", arg: [] }
  }
  return extract0(q)   // could move more logic here
}


let extract0 = q => {
  // A record's fields are the values of its update chain wherever the record
  // stands, so they are reduced (extractFlex0) here too, not only as the value
  // of an enclosing update -- e.g. sum({a: data.*.value}.a) reduces the field.
  if (q.key == "record")
    return { ...q, arg: q.arg.map((e, i) => i % 2 == 0 ? extract0(e) : extractFlex0(e)), schema: q.schema }
  if (q.key == "var") {
    if (q.op == "*") throw new Error("cannot support free-standing *")
    return q
  } else if (q.key == "get" || q.key == "get?") {
    let [e1,e2] = q.arg
    if (e2.key == "var") {
      // canonicalize '*' in 'data.*' to a unique variable
      // NOTE: we use e1 _before_ extract as key -- XXX consistent with 'update' below?
      if (e2.op == "*")
        e2 = {...e2, op: canonicalVarName(e1, false) }
    }
    e1 = extract0(e1)
    e2 = extract0(e2)
    if (q.key == "get?")
      return { ...q, key: "get", mode: "maybe", arg: [e1,e2]}
    return { ...q, arg: [e1,e2]}
  } else if (q.key == "group" || q.key == "group?") {
    // Maybe mode here is handled differently
    // Update does not have a "maybe" mode
    // "not initialized if nothing builds it" is currently achieved by initializing to undefined
    let arg = q.key == "group" ? [{key:"const",op:{}}] : [{key:"const",op:undefined}]
    if (q.arg.length == 1) arg.push({key:"placeholder",op:"*",arg:[]})
    arg.push(...q.arg)
    return extract0({...q, key:"update", arg})
  } else if (q.key == "update" || q.key == "update_inplace") {
    let e0 = extract0(q.arg[0])
    let e1 = extractKey0(q.arg[1])
    let e2 = extractFlex0(q.arg[2])
    let mode
    if (q.key == "update_inplace") {
      mode = "inplace"
    }
    // A constant key stays as it is
    if (e1.key == "const" && settings.backend != "c-old" && settings.backend != "cuda")
      return { ...q, key: "update", arg: [e0,e1,e2], mode: mode }
    if (e1.key != "var" && e1.key != "placeholder" && (e1.key != "pure" || e1.op != "vars")) {
      let prefix = { key:"mkset", arg:[e1] }
      let v1 = { key: "var", op: canonicalVarName(prefix, true) }
      let v2 = { key: "var", op: canonicalVarName(prefix, true) }

      if (settings.backend != "js" || !settings.extractGroupKeys)
        return { ...q, key: "update", arg: [e0, v1, e2, { key: "get", arg: [prefix, v2] }], mode: mode }

      // desugar update(e1,e2) as:
      //   count(mkset(e1).K1) & update(K1, e2)

      let p = { key: "stateful", op: "count", arg: [
                { key: "get", arg: [prefix, v2] }] }

      q = { ...q, key: "update", arg: [e0, v1, e2], mode: mode }

      return { key: "pure", op: "and", arg: [p, q] }

      // return { ...q, arg: [v1,
      //   { key:"stateful", op: "single", mode: "reluctant", arg:[
      //     { key: "pure", op: "and", arg:[
      //       { key: "get", arg: [prefix, v2] }, e2]}]} ]}
    } else
      return { ...q, key: "update", arg: [e0,e1,e2], mode: mode }
  } else if ((q.key == "stateful" || q.key == "prefix") && q.op.endsWith("?")) {
    let es = q.arg.map(extract0)
    return { ...q, op: q.op.slice(0,-1), mode: "maybe", arg: es }
  } else if (q.arg) {
    let es = q.arg.map(extract0)
    return { ...q, arg: es }
  } else {
    return q
  }
}


// prototype anti-substitution
//
// motivation:
//
//   { data.*.key: data.*.key + 1 }
//
// it's clear that there is a 1:1 mapping,
// so no aggregation is necessary.
// represent this as:
//
//   mkset(data.*.key).K &
//   { K: K + 1 }
//
// but we need to be carefeul:
//
//   { data.*: count(data.*) }
//
// here it seems more logical iterpret
// this as counting multiples


// NOTE: this is early in the pipeline, we
// have not computed dims/bnd/fre yet
let extract0b = (q, out) => {
  if (!prefixes.length) return q // early exit

  if (q.key == "stateful" && q.mode != "reluctant") {
    q.arg = q.arg.map(x => extract0b(x, []))
  } else if (q.key == "update") {
    let [e0,e1,e2,e3] = q.arg
    e0 = extract0b(e0, out)
    if (e1.key == "var" && e1.op.startsWith("K")) {
      e2 = extract0b(e2, union(out,[e1.op]))
    } else {
      e2 = extract0b(e2, out)
    }
    if (e3) {
      e3 = extract0b(e3, out)
      q.arg = [e0,e1,e2,e3]
    } else {
      q.arg = [e0,e1,e2]
    }
  } else {
    if (q.arg) q.arg = q.arg.map(x => extract0b(x, out))
  }

  // return q

  if (!out.length) return q // early exit

  let e1 = { key:"mkset", arg:[q] }
  let str = JSON.stringify(e1)
  let key = prefixes.indexOf(str)
  if (key >= 0 && subset(["K"+key],out)) {
    // console.log("FOUND: K"+key)
    return { key: "var", op: "K"+key }
  }

  return q
}


// 5: extract var -> filter variable deps
//    - runs after inferBound()
//    - in a fixpoint loop, hence checking convergence

let varsChanged = false

// variables with a strict generator (data.*A): a maybe generator (data.*A?)
// of such a variable does not produce its values, so it adds no dependencies
let strictVars = q => {
  let res = {}
  let go = q => {
    q.arg?.forEach(go)
    if (q.key == "get" && q.arg[1].key == "var" && q.mode != "maybe")
      res[q.arg[1].op] = true
  }
  go(q)
  return res
}
let hasStrict

let isMaybeFilter = q => q.mode == "maybe" && hasStrict[q.arg[1].op]

let extract1 = q => {
  if (q.arg) q.arg.map(extract1)
  if (q.key == "var") {
    vars[q.op] ??= { }
    vars[q.op].vars ??= []
    vars[q.op].vars1 ??= []
  } else if (q.key == "get") {
    let [e1,e2] = q.arg
    if (e2.key == "var" && !isMaybeFilter(q)) {
      // matching the "get" special case in inferDims
      // we always want the prefix to aggregate
      // use mind instead of dims for e1
      if (!subset(e1.fre ?? e1.mind, vars[e2.op].vars)) {
        varsChanged = true
        vars[e2.op].vars = union(vars[e2.op].vars, e1.fre ?? e1.mind)
        vars[e2.op].vars1 = union(vars[e2.op].vars1, e1.fre ?? e1.mind)
      }
    }
  }
}

// TODO: cse for array-valued udfs?

// 8: extract assignments
//    - runs after inferFree()
//    NOTE: the input is NOT a tree, it is a DAG
let extract2 = (q, seen = new WeakMap()) => {
  if (seen.get(q)) return seen.get(q)
  if (q.key == "genref") {
    // late mode: filters[q.op] is already extracted
    // not a real leaf node
    // so inherit its tmp dependencies
    let res = { ...q, tmps: filters[q.op].tmps }
    seen.set(q, res)
    return res
  }
  if (!q.arg) {
    let res = { ...q, tmps:[] }
    seen.set(q, res)
    return res
  }
  let es = q.arg.map(e => extract2(e, seen))
  let tmps = unique(es.flatMap(x => x.tmps))
  if (q.key == "prefix" || q.key == "stateful" || q.key == "update") {
    let q1 = { ...q, arg: es, tmps }
    let ix = assignments.length
    assignments.push(q1)
    let res = { ...q, key: "ref", op: ix, arg: [], tmps:[ix] }
    seen.set(q, res)
    return res
  }
  let res = { ...q, arg: es, tmps }
  seen.set(q, res)
  return res
}


// 9: extract filters and hints
//    - runs after inferFree()
let extract3 = (q, seen = new WeakMap()) => {
  if (seen.get(q)) return seen.get(q)
  if (!q.arg) {
    let res = { ...q, filters:[] }
    seen.set(q, res)
    return res
  }
  let es = q.arg.map(e => extract3(e, seen))
  let deps = unique(es.flatMap(x => x.filters))
  let q1 = { ...q, arg: es, filters: deps }
  let res = q1
  if (q.key == "get") {
    let [e1,e2] = q.arg
    // Unwrap type conversions.
    while(e2.key == "pure" && e2.op.startsWith("convert_"))
      e2 = e2.arg[0]
    if (e2.key == "var") {
      let ix = filters.length
      // hard mode: keep the raw generator, so that filters never
      // reference each other through genrefs
      filters.push(settings.extractFiltersHard ? q : q1)
      // NOTE: in soft mode we leave the expression in place, and
      // just add a 'filter' field. This way, we can either generate
      // the expression or a reference, depending on scope.
      // In hard mode we return a ref expression instead.
      if (settings.extractFiltersHard)
        q.filter = ix // in place: nested uses of q inside other filters see it
      if (settings.extractFiltersHard)
        res = { ...q, key: "genref", op: ix, arg: [], filters: [ix] }
      else
        res = { ...q1, filter: ix } // XXX: filters excludes ix (was [...deps, ix], then overwritten)
    }
  } else if (q.key == "hint" && !settings.extractFiltersHard) {
    let ix = hints.length
    hints.push(q1)
    res = { ...q1, hint: ix }
  }
  seen.set(q, res)
  return res
}



// ----- middle-tier -----

//
// 3. Infer dependencies bottom up:
//    - vars: variables used
//    - mind: minimum set of variables in output (not removed through reductions)
//    - dims: desired set of variables in output
//

let inferDims = q => {
  if (q.key == "input" || q.key == "const" || q.key == "placeholder") {
    q.vars = []
    q.mind = []
    q.dims = []
  } else if (q.key == "var") {
    q.vars = [q.op]
    q.mind = [q.op]
    q.dims = [q.op]
  } else if (q.key == "get" || q.key == "pure" || q.key == "record" || q.key == "hint" || q.key == "mkset" || q.key == "loadInput") {
    let es = q.arg.map(inferDims)
    q.vars = unique(es.flatMap(x => x.vars))
    q.mind = unique(es.flatMap(x => x.mind))
    q.dims = unique(es.flatMap(x => x.dims))
    // special case for 'get': nudge reluctant prefix to aggregate
    if (q.key == "get")
      q.dims = union(es[0].mind, es[1].dims)
  } else if (q.key == "stateful" || q.key == "prefix") {
    let [e1] = q.arg.map(inferDims)

    // NOTE: wo do not include vars/tmps/dims information from path,
    // only from e1. What is the rationale for this?

    // In short: we want to decorrelate paths but we don't have enough
    // information yet. Specifically, transitive var dependencies are
    // only available after inferDims.

    q.vars = e1.vars
    q.mind = [] // can always reduce to one elem
    if (q.mode == "reluctant") {
      q.dims = e1.dims // but prefer not to
    } else {
      q.dims = []
    }
  } else if (q.key == "update") {
    let [e0,e1,e2,e3] = q.arg.map(inferDims)
    e3 ??= { vars: [], mind: [], dims: [] }
    q.vars = unique([...e0.vars, ...e1.vars, ...e2.vars, ...e3.vars])
    // treat e3 like a reduction: do not propagate it's inner mind/dims
    if (e1.key == "placeholder") {
      q.mind = []
      q.dims = e0.dims
    } else {
      q.mind = union(e0.mind, diff(e2.mind, e1.vars))
      q.dims = union(e0.dims, diff(e2.dims, e1.vars))
    }
  } else {
    console.error("unknown op", q)
  }
  console.assert(subset(q.mind, q.dims))
  console.assert(subset(q.dims, q.vars))
  return q
}


//
// 4. Infer dependencies top down:
//    - out:  maximum allowed set of variables in output (provided as input arg)
//    - free: free variables, anticipating conversion to loops
//    - bound: bound variables, anticipating conversion to loops (allBound: incl deep in subterms)
//    - (iter: iteration space for stms (= free + bound))
//
//    Decorrelate paths and eliminate trivial recursion
//

let isCorrelatedKeyVar = s => s.startsWith("K") || s.startsWith("*KEYVAR") // 2nd is a temp hack?

let trans = ps => unique([...ps,...ps.flatMap(x => vars[x].vars)])

let trans1 = ps => unique(ps.flatMap(x => vars[x].vars))


let intersects = (a,b) => intersect(a,b).length > 0

let overlaps = (a,b) => intersects(trans(a),trans(b))

let assertSame = (a,b,msg) => console.assert(same(a,b), msg+": "+a+" != "+b)


// infer bound vars (simple mode)
let inferBound = out => q => {
  if (q.key == "input" || q.key == "const" || q.key == "placeholder") {
    q.bnd = []
  } else if (q.key == "var") {
    q.bnd = []
  } else if (q.key == "get" || q.key == "pure" || q.key == "record" || q.key == "hint" || q.key == "mkset" || q.key == "loadInput") {
    let es = q.arg.map(inferBound(out))
    q.bnd = []
  } else if (q.key == "stateful" || q.key == "prefix") {
    let out1 = union(out,q.arg[0].dims) // need to consider mode?
    let [e1] = q.arg.map(inferBound(out1))
    q.bnd = diff(e1.dims, out)
  } else if (q.key == "update") {
    let e0 = inferBound(out)(q.arg[0]) // what are we extending
    let e1 = inferBound(out)(q.arg[1]) // key variable

    if (e1.key == "placeholder") {
      let bnd = diff(q.arg[2].dims, out)
      e1 = q.arg[1] = { key: "pure", op: "vars",
        arg: bnd.map(x => ({ key: "var", op: x, arg:[], vars: [x], mind: [x], dims: [x], bnd: [] })),
        vars: bnd, mind: bnd, dims: bnd, bnd: []
      }
    }

    if (q.arg[3]) {
      let out3 = union(out, q.arg[3].dims)
      let e3 = inferBound(out3)(q.arg[3]) // filter expr
      console.assert(e3.key == "get")
      console.assert(e3.arg[0].key == "mkset")
      console.assert(e3.arg[1].key == "var" && e1.key == "var" && e3.arg[1].op == e1.op)
      let e1Body = e3.arg[0].arg[0]
    }

    let e2 = inferBound(union(out, e1.vars))(q.arg[2])

    q.bnd = diff(e1.vars, out)

  } else {
    console.error("unknown op", q)
  }

  console.assert(subset(q.mind, q.dims))
  console.assert(subset(q.dims, q.vars))

  console.assert(!intersects(q.bnd, out))

  return q
}

// infer free vars (simple mode)
let inferFree = out => q => {
  if (q.key == "input" || q.key == "const" || q.key == "placeholder") {
    q.fre = []
  } else if (q.key == "var") {
    // check that variables are always defined -- currently not for K vars
    console.assert(subset([q.op], out))
    q.fre = [q.op]
  } else if (q.key == "get" || q.key == "pure" || q.key == "record" || q.key == "hint" || q.key == "mkset" || q.key == "loadInput") {
    let es = q.arg.map(inferFree(out))
    q.fre = unique(es.flatMap(x => x.fre))
  } else if (q.key == "stateful" || q.key == "prefix") {
    let out1 = union(out,q.arg[0].dims) // need to consider mode?
    assertSame(out1, union(out,q.bnd)) // same as adding bnd
    let [e1] = q.arg.map(inferFree(out1))

    // find correlated path keys: check overlap with our own bound vars
    // - x is uncorrelated: trans(x) /\ trans(q.bnd) < out
    let extra = path
    .filter(isCorrelatedKeyVar) // testGroup0-a1 is the only one that needs this!
    .filter(x => intersects(diff(trans([x]),out), trans(q.bnd)))

    // free variables: anything from current scope (out) that is:
    // - used in any filter for q.bnd
    // - free in e1
    // - an extra K from outer grouping
    q.fre = intersect(trans(union(q.bnd, union(e1.fre, extra))), out)
    // NOTE: the 'trans' is necessary for aoc day11 -- it's also
    // the only case where it makes a difference to just trans(q.bnd)

    // NOTE: we cannot just subtract q.bnd, because we'd retain the
    // parts of trans(q.bnd) in q.fre which aren't part of 'out'.
    // Those will be iterated over, but projected out.

    // existentials: we explicitly compute the variables projected out
    // - everything transitively implied by fre/bnd but not fre/bnd itself
    let full = trans(union(q.fre, q.bnd))
    q.ext = diff(diff(full, q.bnd), q.fre)
    q.extInit = diff(trans(q.fre), q.fre) // for init: disregard q.bnd

  } else if (q.key == "update") {
    let e0 = inferFree(out)(q.arg[0]) // what are we extending
    let e1 = inferFree(union(out,q.arg[1].dims))(q.arg[1]) // key variable

    if (q.arg[3]) {
      // XXX NOTE: we should do this properly -- wrap it in a count(...) or something
      let out3 = union(out, q.arg[3].dims)
      let e3 = inferFree(out3)(q.arg[3]) // filter expr
      console.assert(e3.key == "get")
      console.assert(e3.arg[0].key == "mkset")
      console.assert(e3.arg[1].key == "var" &&  e1.key == "var" && e3.arg[1].op == e1.op)
      let e1Body = e3.arg[0].arg[0]
    }

    // NOTE: path vs out
    // We want to correlate key vars only when they really occur in
    // a *key* position -- i.e., here, in an 'update'.
    //
    // Otherwise, if we desugar as count(singleton(...).K2) then K2
    // is bound in the enclosing 'count', and will induce 
    // a recursive dependency.

    let save = path
    path = [...path, ...e1.vars]

    let e2 = inferFree(union(out, e1.vars))(q.arg[2])

    path = save

    // find correlated path keys: check overlap with our own bound vars
    let extra = path
    .filter(isCorrelatedKeyVar) // not strictly needed!
    .filter(x => intersects(diff(trans([x]),out), trans(q.bnd)))

    // e3 registered as filter, not necessary to include it here
    let fv = unique([...e0.fre, ...e1.fre, ...e2.fre])

    // free variables: see note at stateful above
    q.fre = intersect(trans(union(q.bnd, union(fv, extra))), out)
    // NOTE: same as just trans(q.bnd) in all cases

    // existentials: compute variables projected out
    let full = trans(union(q.fre, q.bnd))
    q.ext = diff(diff(full, q.bnd), q.fre)
    q.extInit = diff(trans(q.fre), q.fre) // for init: disregard q.bnd

  } else {
    console.error("unknown op", q)
  }

  if (q.ext === undefined) q.ext = []

  console.assert(subset(q.mind, q.dims))
  console.assert(subset(q.dims, q.vars))

  console.assert(subset(q.fre, out))

  console.assert(!intersects(q.bnd, out))
  console.assert(!intersects(q.bnd, q.ext))

  console.assert(!intersects(q.fre, q.bnd))
  console.assert(!intersects(q.fre, q.ext))

  return q
}



// XXX. alternative "denotational" formulation:
//    - try to make "infer" compositional
//    - combine forward and backward pass into a single function
//    - k: dims -> out, i.e. minimum we can produce -> what is observed
//
// (currently not used, needs more work to bring up to date)

let deno = q => k => {
  if (q.key == "input") {
    let {out} = k({vars:[],dims:[]})
    q.real = []
    return pretty(q)
  } else if (q.key == "const") {
    let {out} = k({vars:[],dims:[]})
    q.real = []
    return pretty(q)
  } else if (q.key == "var") {
    let {out} = k({vars:[q.op],dims:[q.op]})
    q.real = [q.op]
    return pretty(q)
  } else if (q.key == "get" || q.key == "pure" || q.key == "record") {
    console.assert(q.arg.length == 2)
    let [e1,e2] = q.arg
    let r1 = deno(e1)(v1 => { // todo: support multiple?
      let r2 = deno(e2)(v2 => {
        let {out} = k({
          vars: union(v1.vars,v2.vars),
          dims: union(v1.dims,v2.dims)
        })
        q.out = out
        return {out:q.out} // for v2
      })
      return {out:q.out} // for v2
    })
    q.real = union(e1.real, e2.real)
    return pretty(q)
  } else if (q.key == "stateful") {
    console.assert(q.arg.length == 1)
    let [e1] = q.arg
    deno(e1)(v1 => {
      let {out} = k({
        vars: v1.vars,
        dims: []
      })
      q.out = out
      return {out:union(q.out,v1.dims)}
    })
    q.real = intersect(q.out,e1.real)
    console.log("SUM", ""+e1.real+"->"+q.real + " / "+q.out , " --- ", pretty(q))
    return pretty(q)
/*  } else if (q.key == "group") {
    let e1 = extract(q.arg[0])
    let save = path
    path = [...path,e1]
    let e2 = extract(q.arg[1])
    path = save
    let x = assignments.length
    assignments.push({ ...q, arg: [e1,e2], path, vars:[], dims:[], tmps: [] })
    return { key: "ref", arg: x }*/
  } else {
    console.error("unknown op", q)
  }
}


//
// 6: Compute dependencies between vars
//    - fill in vars[i].vars, which has been
//      initialized to q.dims of filter
//      expressions by extract1
//
//    This runs between infer and inferBwd
//
//    NOTE: codegen recomputes dependencies
//    based on q.fre of filter expressions
//

let computeDependencies = () => {
  // calculate transitive dependencies between vars directly

  let deps = {
    var2var: {},
  }

  let followVarVar = (i,j) => {
    if (deps.var2var[i][j]) return
    deps.var2var[i][j] = true
    for (let k of vars[j].vars) followVarVar(i,k)
  }

  for (let i in vars) {
    deps.var2var[i] ??= {}
    for (let j of vars[i].vars) followVarVar(i,j)
  }

  // inject transitive closure info so "inferBwd" will pick it up
  for (let i in deps.var2var) {
    vars[i].vars = Object.keys(deps.var2var[i])
  }
}




//
// 10: Compute legal order of assignments
//    - topological sort based on q.iter/q.free
//

let computeOrder = q => {
  // after inferBwd, schedule based on union(q.fre, q.bnd)

  if (assignments.length == 0) return [] // do nothing of disabled

  let deps = {
    // var2var: {},
    var2tmp: {},
    tmp2var: {},
    tmp2tmp: {}
  }

  for (let v in vars) {
    // deps.var2var[v] = {}
    deps.var2tmp[v] = {}
  }

  for (let i in assignments) {
    deps.tmp2var[i] = {}
    deps.tmp2tmp[i] = {}
    let q = assignments[i]
    for (let v of trans(union(q.fre,q.bnd))) deps.tmp2var[i][v] = true
    for (let j of q.tmps) deps.tmp2tmp[i][j] = true
  }

  for (let i in filters) {
    let f = filters[i]
    if (isMaybeFilter(f)) continue
    let v = f.arg[1].op // var name
    f = f.arg[0] // skip dep on var itself
    // for (let w of f.fre) deps.var2var[v][w] = true
    for (let j of f.tmps) deps.var2tmp[v][j] = true
  }

  // compute topological order of statements

  // tmp->tmp + tmp->var->tmp
  let deps2 = {
    tmp2tmp: {}
  }
  for (let i in deps.tmp2tmp) {
    deps2.tmp2tmp[i] = {}
    for (let j in deps.tmp2tmp[i])
      deps2.tmp2tmp[i][j] = true
    for (let v in deps.tmp2var[i])
      for (let j in deps.var2tmp[v])
        deps2.tmp2tmp[i][j] = true
  }

  // console.dir(deps)
  // console.dir(deps2)

  let order = scc(Object.keys(deps2.tmp2tmp), x => Object.keys(deps2.tmp2tmp[x])).reverse()
  return order
}



// ----- back end -----

const { 
  setLoopgenState, 
  emitLoops,
} = require('./simple-loopgen')

const {
  setOptLoopgenState,
  scheduleC2,
} = require('./opt-loopgen')


const { 
  setCodegenState, 
  codegen, 
  translateToNewCodegen, 
  emitCode,
  emitCodeLowLevel,
  emitCodeCPP,
  fixIndent
} = require('./simple-codegen')


let compile = (q,userSettings={}) => {

  if (q.rhyme_ast) q = q.rhyme_ast
  if (!q.xxkey) q = { xxkey: "hole", xxop: q}

  reset(userSettings)

  // c-new handles genrefs, as the js backend does; the other backends do not
  if (settings.newCodegen || (settings.backend != "js" && settings.backend != "c-new")) {
    settings.extractAssignments = true
    settings.extractFiltersHard = false
  }

  let trace = {
    log: () => {}
    // log: console.log
  }

  // ---- front end ----
  // 1. Preprocess (after parse, desugar)
  q = preproc(q, settings)
  // rh`sum (x)` -> {op: "sum", arg: [x], deps: fre: [], bnd: []}.
  // rh`update a k v` -> {op: "update", arg: [a, k, v]}

  let src = q

  if (settings.altInfer) { // alternative analysis implementation
    trace.log(q)
    let q0 = JSON.parse(JSON.stringify(q))
    let q1 = deno(q0)(x => {
      let y = { out: x.dims }
      trace.log("K:", x, "->", y)
      return y
    })
    trace.log("RES:",q1)
  }

  // 2. Extract
  q = extract0(q) // basic massaging

  if (settings.antiSubstGroupKey && !settings.newCodegen) {
    // anti-substitution: find occurrences of group key
    // in body and replace with K variable
    q = extract0b(q,[])
  }

  // ---- middle tier ----

  // 3. Infer dependencies bottom up
  q = inferDims(q)

  // 4. Backward pass to infer output dimensions
  let out = settings.singleResult ? q.mind : q.dims
  q = inferBound(out)(q)


  // Fixpoint loop:

  // 5. Extract var->var dependencies due to filters

  // 6. Calculate transitive var->var dependencies

  // 7. Infer free variables of term

  hasStrict = strictVars(q)

  varsChanged = false
  extract1(q)
  computeDependencies()
  q = inferFree(out)(q)

  while (true) {
    varsChanged = false
    extract1(q)
    if (!varsChanged) break
    computeDependencies()
    q = inferFree(out)(q)
  }

  // Wrap top level if necessary

  if (out.length > 0) {
    // wrap as (group (vars q.mind) q)
    q = {
     key: "update",
     arg: [
      { key: "const", op: {}, arg: [], vars: [], mind: [], dims: [], bnd: [], fre: [] },
      // NOTE: non-standard way of encoding *multiple*
      // key variables: (vars x y z)
      { key: "pure", op: "vars",
        arg: out.map(x => ({ key: "var", op: x, arg:[], vars: [x], mind: [x], dims: [x] })),
        vars: out, mind: out, dims: out, bnd: [], fre: [] },
      q],
     vars: q.vars,
     mind: [],
     dims: [],
     bnd: out,
     fre: [],
     ext: diff(trans(out), out),
     extInit: [],
    }
    // NOTE: compared to adding it earlier and
    //       following desugaring pipeline:
    //  1: no embedded 'single' (not needed)
    //  2: multiple vars encoded using (vars *A *B *C)
  }

  if (settings.backend == "cuda") {
    q = cOld.findMatmuls(q)
  }

  // Deduplicate
  //   deduplication turns the tree-structure IR into a DAG
  //   so later passes on the IR should be aware of that and
  //   avoid revisiting or rewriting the IR back into a tree
  q = optimizer.deduplicate(q, {});

  // Perform type checking, and modify ast to include types.
  if(settings.schema) {
    q = typing.validateIR(settings.schema, q, settings.typeConversions, varTypes);
  }

  // ---- middle tier, imperative form ----
  if(settings.enableOptimizations && settings.schema) {
    q = optimizer.loopsConsolidate(q, vars);
    // consolidation renames vars, which can make distinct nodes equal
    q = optimizer.deduplicate(q);
  }

  // 7b. Trivial singles: a single that reduces over nothing is its argument
  if (settings.inlineSingles && !settings.newCodegen &&
      (settings.backend == "js" || settings.backend == "c-new"))
    q = optimizer.inlineSingles(q)

  if (settings.extractAssignments && !((settings.enableOptimizations && settings.schema) || settings.extractAssignmentsLate)) {
    // 8. Extract assignments
    q = extract2(q)
  }

  // 9. Extract filters
  //    one memo shared across all roots: assignments and q share nodes
  let seen3 = new WeakMap()
  for (let i in assignments)
    assignments[i] = extract3(assignments[i], seen3)
  q = extract3(q, seen3)

  if(settings.enableOptimizations && settings.schema) {
    // Assignments must not be extracted yet.
    q = optimizer.shrinking(q);
  }

  if (settings.extractAssignments  && ((settings.enableOptimizations && settings.schema) || settings.extractAssignmentsLate)) {
    let seen2 = new WeakMap()
    for (let i in filters)
      filters[i] = extract2(filters[i], seen2)
    q = extract2(q, seen2)
  }

  // 9b. Copies of aggregates: store the aggregate in the copy's place
  let copies
  if (settings.elimCopies && settings.extractAssignments && settings.loopGen && !settings.newCodegen &&
      (settings.backend == "js" || settings.backend == "c-new"))
    copies = optimizer.elimCopies({ assignments, filters, vars, q })

  // 10. Compute legal order of assignments
  let order = computeOrder(q)


  // ---- back end ----

  let backendIR = { 
    settings, 
    prefixes,
    path,
    vars,
    varTypes,
    hints,
    filters,
    assignments
  }

  setEmitPseudoState(backendIR)
  setCodegenState(backendIR)
  setLoopgenState(backendIR)
  setOptLoopgenState(backendIR)

  // 11. Pretty print (debug out)
  let pseudo = emitPseudo(q)
  
  // 12. Codegen

  if (settings.newCodegen)
    return translateToNewCodegen(q)

  if (settings.backend == "c-old" || settings.backend == "cuda") {
    let ir = {filters, assignments, vars, order, pseudo}
    return cOld.generateC(q, ir, settings)
  }

  if (settings.backend == "cpp") {
    const fs = require('fs/promises')
    const os = require('child_process')

    // argv array rather than a shell string -- the include paths below are
    // absolute paths into node_modules and may well contain spaces
    let execFilePromise = function(file, args) {
      return new Promise(function(resolve, reject) {
        os.execFile(file, args, function(err, stdout, stderr) {
          if (err) { err.stderr = stderr; return reject(err); }
          resolve(stdout);
        });
      });
    }

    const nodePath = require('path')
    const paths = require('./c-utils/paths')

    let outFile = settings.outFile || "tmp"
    // baked into the generated code by emitCodeCPP as the location of the
    // marshalled input files, so default it in place
    settings.outDir = settings.outDir || paths.defaultOutDir()
    let outDir = settings.outDir
    let code = emitCodeCPP(q,order)
    // include paths come from this package's own location, not the cwd
    let flags = ["-std=c++17", `-I${paths.runtimeDir}`, `-I${paths.jsonIncludeDir}`]

    let cppFile = nodePath.join(outDir, outFile + ".cpp")
    let out = nodePath.join(outDir, outFile)

    let func = (async () => {
      await fs.mkdir(outDir, { recursive: true })
      await fs.writeFile(cppFile, code);
      await execFilePromise("g++", [...flags, cppFile, "-o", out])
      return out
    })()

    let wrap = async (input) => {
      let file = await func
      for (let obj in input) {
        await fs.writeFile(nodePath.join(outDir, obj + ".json"), JSON.stringify(input[obj]));
      }
      let res = await execFilePromise(nodePath.resolve(file), [])
      return res
    }

    wrap.explain = {
      src,
      ir: {filters, assignments, vars, order},
      pseudo, code
    }
    return wrap
  }

  // let code
  // emitCode(q,order)

  // code = fixIndent(code)

  trace.log(pseudo)
  // trace.log(code)
  let code

  if (settings.loopGen) {

    let loops = settings.optLoopgen ? scheduleC2(q) : emitLoops(q,order)

    if (settings.backend == "c-new") {
      // where each tmp lives (cnew/storage.js): planned once, used by the
      // emitter and shown in the explain record
      backendIR.storage = planStorage(backendIR)
      code = emitCodeLowLevelC(loops, backendIR)
    } else {
      code = emitCodeLowLevel(loops)
      code = fixIndent(code)
    }

    // if (code0 != code) {
    //   console.log(code0)
    //   console.log(code)
    //   expect(code.split("\n")).toEqual(code0.split("\n"))
    // }

    api.logDebugOutput({pseudo: pseudo, c2: code})
  } else {
    code = emitCode(q,order)
    api.logDebugOutput({pseudo: pseudo, c2_old: code})
  }

  // ---- link / eval ----

  let explain = {
    src,
    resultType: q.schema,
    ir: {filters, assignments, vars, order},
    pseudo, code, elimCopies: copies
  }

  if (settings.backend == "c-new") {
    explain.storage = backendIR.storage
    return buildBinary(code, settings, explain)
  }

  let rt = runtime // make available in scope for generated code
  let func = eval(code)

  let wrap = (input) => {
    let res = func(input)
    return res;
  }

  wrap.explain = explain
  return wrap
}


// ------- an alternative code generator follows ------ //

let compilePrimitive = (q,userSettings={}) => {

  reset(userSettings)

  settings.extractAssignments = false
  settings.extractFilters = false

  let trace = {
    log: () => {}
    // log: console.log
  }


  // ---- front end ----

  // 1. Preprocess (after parse, desugar)
  q = preproc(q, settings)
  let src = q


  // 2. Extract
  q = extract0(q) // basic massaging


  // ---- middle tier ----

  // 3. Infer dependencies bottom up
  q = inferDims(q)

  // 4. Extract var->var dependencies due to filters
  extract1(q)

  // 5. Calculate transitive var->var dependencies
  computeDependencies()

  // 6. Backward pass to infer output dimensions
  let out = settings.singleResult ? q.mind : q.dims
  q = inferBound(out)(q)

  varsChanged = false
  extract1f(q)
  computeDependenciesf()
  q = inferFree(out)(q)

  while (true) {
    varsChanged = false
    extract1f(q)
    if (!varsChanged) break
    computeDependenciesf()
    q = inferFree(out)(q)
  }


  if (out.length > 0) {
    // wrap as (group (vars q.mind) q)
    q = {
     key: "update",
     arg: [
      { key: "const", op: {}, arg: [], vars: [], dims: [] },
      { key: "pure", op: "vars",
        arg: out.map(x => ({ key: "var", op: x, arg:[] })),
        vars: out, dims: out },
      q],
     vars: q.vars,
     dims: [],
     bnd: out,
     fre: [],
    }
    // NOTE: compared to adding it earlier and
    //       following desugaring pipeline:
    //  1: no embedded 'single' (not needed)
    //  2: multiple vars encoded using (vars *A *B *C)
  }

  // ---- middle tier, imperative form ----


  // 8. Extract filters
  q = extract3(q)

  // ---- back end ----

  // 10. Pretty print (debug out)
  let pseudo = emitPseudo(q)

  // 11. Codegen
  let code = emitCode(q/*,order*/)

  code = fixIndent(code)

  trace.log(pseudo)
  trace.log(code)


  // ---- link / eval ----

  let rt = runtime // make available in scope for generated code
  let func = eval(code)

  let wrap = (input) => {
    return func(input)
  }

  wrap.explain = {
    src,
    ir: { filters },
    pseudo, code
  }
  return wrap
}


exports.compile = compile

exports.compilePrimitive = compilePrimitive

// exports.compile = compilePrimitive // TEMP

// exports.compile = require('./primitive-eval').compile



