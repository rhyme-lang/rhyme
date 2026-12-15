const { pretty } = require("./prettyprint");
const { typing, props } = require("./typing");
const { runtime } = require("./simple-runtime");
const { sets } = require("./shared");

let optimizer = {}
exports.optimizer = optimizer;

let getSize = (q) => {
    if(q.arg)
        return q.arg.map(getSize).reduce((prev, curr) => prev + curr, 1);
    return 1;
}


let deduplicate = (q) => {
    let list = []
    let map = {}
    let go = (q) => {
        let argIds = q.arg?.map(go);
        let key = JSON.stringify({...q, arg: argIds})
        if (map[key] !== undefined) return map[key]
        if (q.arg) q.arg = argIds.map(i => list[i])
        let id = list.length
        list.push(q)
        map[key] = id
        return id
    }
    return list[go(q)];
}

optimizer.deduplicate = deduplicate;

let getConstantObjectExp = (q) => {
    if(q.key == "const")
        return q.op;
    if(q.key != "update")
        return {};
    let prevObj = getConstantObjectExp(q.arg[0]);
    let keyExp = q.arg[1];
    let valExp = q.arg[2];
    if(!(keyExp && keyExp.key == "const")) {
        let newObj = {};
        if(keyExp.schema) { // If typing is enabled, check for intersections.
            for(let key of Object.keys(prevObj)) {
                if(typing.typeDisjoint(key.schema.type, keyExp.schema.type)) {
                    newObj[key] = prevObj[key];
                }
            }
        }
        return newObj;
    }
    // genExp exists and first arg is mkset.
    let keyValue = keyExp.op;
    return {...prevObj, [keyValue]: valExp};
}

let constantFold = (q) => {
    if(q.schema && !q.schema.props.includes(props.nothing) && typeof q.schema.type === "string") {
        return {
            ...q,
            key: "const",
            op: q.schema.type,
        };
    }
    if(q.arg)
        q.arg = q.arg.map(constantFold);
    if (q.key === "get") {
        if(q.arg[1].key == "const") {
            let constObjPart = getConstantObjectExp(q.arg[0])
            let key = q.arg[1].op;
            if(constObjPart[key]) {
                return constObjPart[key];
            }
        }
    } else if (q.key === "pure") {
        if (q.op == "and") {
            if (q.arg[0].schema && !q.arg[0].schema.props.includes(props.nothing)) {
                return {
                    ...q,
                    arg: [avoidEvaluation(q.arg[0]), q.arg[1]]
                };
            }
            if (q.arg[0].key == "const" && q.arg[0].op === undefined) {
                return {
                    ...q,
                    key: "const",
                    op: undefined
                };
            }
            return q;
        } else if (q.op == "orElse") {
            if (q.arg[0].key == "const") {
                if(q.arg[0].op === undefined) {
                    return q.arg[1];
                } else {
                    return q.arg[0];
                }
            }
            return q;
        } else if (q.op === "equal" || q.op === "notEqual" || q.op === "fdiv" || q.op == "concat" ||
            q.op === "plus" || q.op === "minus" || q.op === "times" || q.op === "div" || q.op === "mod") {
            if(q.arg[0].key == "const" && q.arg[1].key == "const") {
                let val1 = q.arg[0].op;
                let val2 = q.arg[1].op;
                let res;
                res = runtime.pure[q.op](val1, val2);
                return {
                    ...q,
                    key: "const",
                    op: res
                }
            }
        }
    } else if (q.key === "stateful") {
        if (q.op === "print")
            return q;
        if (q.op == "array")
            return q;
        if (q.op == "mkset")
            return q;
        if(q.arg[0].key == "const" && (q.op == "single" || q.bnd.length == 0)) {
            // If const, then it can't be "nothing".
            // Must not be bound over specific variable, otherwise cardinality can't be known.
            // But for single, only one value is needed, hence it will be valid.
            return {
                ...q,
                key: "const",
                op: runtime.stateful[q.op](undefined)(q.arg[0].op)
            };
        }
        // TODO: X & Y observation. Can reduce stateful(X & Y) to X & stateful(Y) in certain circumstances.
        return q;
    }
    return q;
}
optimizer.constantFold = constantFold;

// Return an expression that retains the same nothing properties and variables.
// However, without regard to the resulting value, because it will not be used.
let avoidEvaluation = (q) => {
    if(q.key == "const")
        return q;
    if((!q.arg || q.vars.length == 0) && !q.schema.props.includes(props.nothing)) {
        return {
            ...q,
            key: "const",
            op: 1,
            arg: []
        };
    }
    if(!q.schema.props.includes(props.nothing)) {
        // Optimizations run after generators are extracted, so none need to
        // be kept here: a value that is always present can become a constant.
        return {
            ...q,
            key: "const",
            op: 1,
            arg: []
        };
    }
    if(q.key == "pure") {
        if(q.op == "and" || q.op == "andAlso") {
            // Logical conjunction of nothing properties
            if(!isArgumentNecessary(q.arg[0]))
                return avoidEvaluation(q.arg[1]);
            if(!isArgumentNecessary(q.arg[1]))
                return avoidEvaluation(q.arg[0]);
            return {
                ...q,
                arg: [
                    avoidEvaluation(q.arg[0]),
                    avoidEvaluation(q.arg[1])
                ]
            };
        } else if (q.op === "equal" || q.op === "notEqual" ||
                    q.op === "lessThan" || q.op === "greaterThan" ||
                    q.op === "lessThanOrEqual" || q.op === "greaterThanOrEqual") {
            // In order to determine if nothing is returned, the exact value of the arguments are necessary to be obtained.
            // TOOD: X = X is always true.
            return {
                ...q,
                arg: [
                    optimizer.shrinking(q.arg[0]),
                    optimizer.shrinking(q.arg[1])
                ]
            };
        } else {
            
            // Logical disjunction of nothing properties
            // TODO: Is there any other form? (Answer: Yes, functions that return boolean false can yield nothing).
            let argList = [];
            for(let argI in q.arg) {
                let arg = q.arg[argI];
                if(!isArgumentNecessary(arg))
                    continue;
                argList.push(avoidEvaluation(arg));
            }
            // If only 1 value can be nothing, only evaluate that value.
            if(argList.length == 1)
                return argList[0];
            let prevVal = argList[0];
            for(let i = 1; i < argList.length; i++) {
                prevVal = {
                    ...q,
                    key: "pure",
                    op: "orElse",
                    arg: [prevVal, argList[i]]
                };
            }
            return prevVal;
        }
        return q;
    } else if(q.key == "stateful") {
        // The "all" aggregator has a conjunction nature, versus other aggregator's disjunction nature (when only in maybe mode).
        if (q.op == "all") {
            // For the conjunction aggregator of "all", all values must be defined for the result to be defined.
            // Therefore, the "all" aggregator is used.
            return {
                ...q,
                key: "stateful",
                op: "all",
                arg: [avoidEvaluation(q.arg[0])]
            };
        } else {
            // For a disjunction aggregator, finding a singular non-nothing value is enough.
            // Therefore, the "any" aggregator is used.
            return {
                ...q,
                key: "stateful",
                op: "any",
                arg: [avoidEvaluation(q.arg[0])]
            }
        }
    }
    return q;
}
let isArgumentNecessary = (q) => {
    if(q.schema.props.includes(props.nothing))
        return true;
    return false;
}

let deadCodeElimination = (q) => {
    if (q.arg)
        q.arg = q.arg.map(deadCodeElimination);
    if (q.key === "input") {
        return q;
    } else if (q.key === "loadInput") {
        return q;
    } else if (q.key === "const") {
        return q;
    } else if (q.key === "var") {
        return q;
    } else if (q.key === "get") {
        if(q.arg[1].key == "const") {
            let constObjPart = getConstantObjectExp(q.arg[0])
            let key = q.arg[1].op;
            if(constObjPart[key]) {
                return constObjPart[key];
            }
        }
        return q;
    } else if (q.key === "pure") {
        if (q.op == "and" || q.op == "andAlso") {
            // If the first argument is never nothing, then there's no need to evaluate it.
            if(q.arg[0].schema && !q.arg[0].schema.props.includes(props.nothing))  {
                return q.arg[1];
            } else {
                let newArg = avoidEvaluation(q.arg[0]);
                return {
                    ...q,
                    key: "pure",
                    arg: [newArg, q.arg[1]]
                };
            }
        } else if (q.op == "orElse") {
            // If the first argument is never nothing, there's no need to calculate the second arg.
            if(q.arg[0].schema && !q.arg[0].schema.props.includes(props.nothing)) {
                return q.arg[0];
            } else {
                return q;
            }
        }
    } else if (q.key === "hint") {
        return q;
    } else if (q.key === "mkset") {
        return q;
    } else if (q.key === "stateful") {
        if (q.op === "print")
            return q;
        if (q.op == "array")
            return q;
        // If the aggregator isn't aggregating over anything, just propagate the value through.
        if (q.op == "count") {
            if (q.bnd.length == 0) {
                return avoidEvaluation(q.arg[0]);
            } else {
                return {
                    ...q,
                    key: "stateful",
                    op: "count",
                    arg: [avoidEvaluation(q.arg[0])]
                };
            }
        }
        if (q.bnd.length == 0) {
            if(q.op == "sum" || q.op == "product") {
                // If default value need not be considered.
                if(q.mode == "maybe" || !q.schema.props.includes(props.nothing)) {
                    return q.arg[0];
                } else {
                    // Otherwise, need to get default value for possibility of nothing.
                    let defaultVal = {
                        key: "const",
                        op: runtime.stateful[q.op + "_init"](),
                    };
                    return {
                        ...q,
                        key: "pure",
                        op: "orElse",
                        arg: [q.arg[0], defaultVal]
                    };
                }
            } else if(q.op == "count") {
                // If value is guaranteed to exist (not nothing).
                if(!q.schema.props.includes(props.nothing)) {
                    return {key: "const", op: 1};
                } else {
                    // Otherwise, need to get default value for possibility of nothing.
                    return {
                        ...q,
                        key: "pure",
                        op: "orElse",
                        // If argument exists, then return 1, otherwise return 0.
                        arg: [{
                            ...q,
                            key: "pure",
                            op: "and",
                            arg: [avoidEvaluation(q.arg[0]), {
                                key: "const",
                                op: 1,
                            }]
                        }, {
                            ...q,
                            key: "const",
                            op: 0,
                            arg: undefined
                        }]
                    };
                }
            }
        }
        // TODO: X & Y observation. Can reduce stateful(X & Y) to X & stateful(Y) in certain circumstances.
        return q;
    } else if(q.key == "group") {
        return q;
    } else if (q.key === "update") {
        return q;
    } else if(q.key == "prefix") {
        return q;
    } else if(q.key == "placeholder") {
        return q;
    }
    return q;
}
optimizer.deadCodeElimination = deadCodeElimination;

/*
 sum(*B & sum(data.*A.value + data.*B.value))

 sum(data.*A.value / sum(data.*B.value))
*/

// andThen is the only conjunction for nothings.
// This has the property of being able to be hoisted in best case.
// As such, attempt to hoist andThen expressions whenever the free variables of the exp are not bound.
let hoistAndThen = (q) => {
    
}

let reduceCount = (q) => {
    if (q.arg)
        q.arg = q.arg.map(reduceCount);
    if(q.key == "stateful" && q.op == "count") {
        q.arg[0] = avoidEvaluation(q.arg[0]);
    }
    return q;
}

optimizer.shrinking = (q) => {
    let oldSize = getSize(q);
    let newSize = oldSize;
    do {
        oldSize = newSize;
        q = deadCodeElimination(q);
        q = constantFold(q);
        newSize = getSize(q);
    } while(newSize < oldSize);
    return q;
};

optimizer.extremeHoisting = (q) => {
    // sum(A / B) -> sum(A) / B
    // convert_i64(sum(convert_i64(q))) -> convert_i64(convert_i64(sum(q))) -> convert_i64(sum(q))
}

let loopsIdentify = (q, filters, vars) => {
    if(!q.fre)
        return;
    let freeVars = q.fre;
    for (let i = 0; i < freeVars.length; i++) {
        let varName = freeVars[i];
        freeVars = sets.unique(sets.union(freeVars, vars[varName].vars));
    }
    let trueBndVars = sets.diff(q.vars, freeVars);
    for (let varName of freeVars) {
        let otherVars = sets.diff(sets.union(trueBndVars, freeVars), [varName]);
        if (filters[varName]) {
            filters[varName].orthogVars = sets.union(filters[varName].orthogVars, otherVars);
            for(let orthogVar of otherVars) {
                if(!filters[orthogVar])
                    filters[orthogVar] = {orthogVars: []};
                filters[orthogVar].orthogVars = sets.union(filters[orthogVar].orthogVars, [varName]);
            }
        } else {
            filters[varName] = {};
            filters[varName].orthogVars = otherVars;
            for(let orthogVar of otherVars) {
                if(!filters[orthogVar])
                    filters[orthogVar] = {orthogVars: []};
                filters[orthogVar].orthogVars = sets.union(filters[orthogVar].orthogVars, [varName]);
            }
        }
    }
    if (q.arg)
        q.arg.map(arg => loopsIdentify(arg, filters, vars));
    if (q.key == "var") {
        filters[q.op].type = q.schema.type;
    }
}

let setUnion = (name, name2, setObj, filters) => {
    let val1 = setFind(name, setObj);
    let val2 = setFind(name2, setObj);
    if (val1 != val2) {
        filters[val1].orthogVars = sets.unique(sets.union(filters[val1].orthogVars, filters[val2].orthogVars));
        filters[val2].orthogVars = filters[val1].orthogVars;
        setObj[val1] = val2;
    }
}

let setFind = (name, setObj) => {
    while (setObj[name] !== undefined) {
        name = setObj[name];
    }
    return name;
}

let loopsConsolidate = (q, setObj) => {
    if(!q.fre || !q.ext)
        return;
    if (q.arg)
        q.arg.map(elem => loopsConsolidate(elem, setObj));
    q.vars = sets.unique(q.vars.map((elem) => setFind(elem, setObj)));
    q.fre = sets.unique(q.fre.map((elem) => setFind(elem, setObj)));
    q.bnd = sets.unique(q.bnd.map((elem) => setFind(elem, setObj)));
    q.mind = sets.unique(q.mind.map((elem) => setFind(elem, setObj)));
    q.dims = sets.unique(q.dims.map((elem) => setFind(elem, setObj)));
    q.ext = sets.unique(q.ext.map((elem) => setFind(elem, setObj)));
    if (q.key == "var") {
        q.op = setFind(q.op, setObj);
    }
}


optimizer.loopsConsolidate = (q, vars) => {
    let filters = {};
    let setObj = {};
    loopsIdentify(q, filters, vars);

    for (let varName of Object.keys(vars)) {
        if (setObj[varName] !== undefined) {
            delete vars[varName];
            continue;
        }
        vars[varName].vars = sets.unique(vars[varName].vars.map(varName => setFind(varName, setObj)));
        vars[varName].vars1 = sets.unique(vars[varName].vars1.map(varName => setFind(varName, setObj)));
        filters[varName].orthogVars = sets.union(filters[varName].orthogVars, vars[varName].vars);
        for(let depName of vars[varName].vars) {
            filters[depName].orthogVars = sets.union(filters[depName].orthogVars, [varName]);
        }
    }

    for (let varName of Object.keys(filters)) {
        let filterObj = filters[varName];
        let queue = filterObj.orthogVars.map((elem) => setFind(elem, setObj));
        let alreadyFound = [];
        while (queue.length > 0) {
            let varName = queue.pop();
            alreadyFound.push(varName);
            let extraVars = vars[varName].vars.map((elem) => setFind(elem, setObj));
            filterObj.orthogVars = [...filterObj.orthogVars, ...extraVars];
            queue = sets.diff([...queue, ...extraVars], alreadyFound);
        }
    }

    for (let varName of Object.keys(filters)) {
        let set = setFind(varName, setObj);
        let filterObj = filters[set];
        let orthogVars = filterObj.orthogVars.map((elem) => setFind(elem, setObj));

        let potentialConsolidations;
        do {
            potentialConsolidations = Object.keys(filters).filter((filterName) => {
                let filterSet = setFind(filterName, setObj);
                if (set == filterSet)
                    return false;
                if (orthogVars.includes(filterSet))
                    return false;
                if (filters[filterName].orthogVars.includes(set))
                    return false;
                let obj = filters[filterName];
                if (typing.isUnknown(obj.type))
                    return false;
                return typing.typeEquals(filterObj.type, obj.type);
            });
            if(potentialConsolidations.length == 0)
                break;
            let filterName = potentialConsolidations[0];
            setUnion(set, filterName, setObj, filters);
            set = setFind(varName, setObj);
        } while(potentialConsolidations.length > 0);
    }
    loopsConsolidate(q, setObj);

    return q;
};

// ----- copy elimination (elimCopies) -----
//
// An update that only copies an aggregate, key by key, into a fresh object:
//
//   tmp0[K0] = sum(gen0[value])
//   tmp1[]   = {}{ K0: tmp0[K0] } / gen1
//
// tmp1 ends up equal to tmp0 itself, built in extra loop passes. Instead, the
// aggregate is stored where the copy would put it -- tmp0's slot tmp0[K0]
// lives at tmp1[K0] -- and the copy keeps only its init (so that no rows
// still give {}):
//
//   tmp0.dest = { tmp: 1, path: [K0] }    tmp1.elimUpdate = true
//
// No expression changes: readers of tmp0 and tmp1 stay as they are, and the
// backends read and write tmp0 through its dest, and emit tmp1's init but
// not its update. Applied in index order,
// which extract2 makes inner-first, nested copies collapse onto the
// outermost result: {K1: {K2: sum}} stores the sum at tmp2[K1][K2].
//
// The pass marks the IR -- `dest` and `elimUpdate` -- and reports what it did
// and why other candidates were refused; the loopgens (simple-loopgen,
// opt-loopgen) act on the marks. Every update whose value is a
// ref is a candidate. The copy C = {}{ K...: A[...] } is eliminated when:
//
//   1. C is a plain update (not inplace) of the fresh constant {}
//   2. every key of C is a var -- not a constant or a deep var
//   3. C's value is exactly a ref to A
//   4. A's free vars are C's free vars and keys: both nests iterate the same
//      generators (filters belong to vars), so the same keys, in the same
//      order
//   5. A is defined at every key it holds: a reducer with an init (not all,
//      not maybe mode), or an update of an object. Otherwise A holds
//      undefined-valued keys the copy would omit.
//   6. no var involved has a maybe filter (outer joins, data.*A?)
//   7. no aliasing: C's value is A's only read, nothing extends A, and
//      nothing extends C in place or more than one level deep
//
// Records: a copy whose value is a record of aggregates,
// C = {}{ K...: record(k1, A1[...], k2, A2[...], ...) } (settings.record),
// stores each field's aggregate at its field: Ai.dest = { tmp, path, field }.
// That needs 1, 2, and for every Ai 4-7 as above (the record is Ai's only
// read), and
//
//   8. the record is not a maybe record ({...}?), its keys are distinct
//      string constants, and each value is a ref to a reducer -- an Ai that
//      is an object, or holds aggregates stored in it, would need a path
//      mixing vars and fields
//
// so that every field is defined at every key: the record C would build has
// all of them, as the fields stored in place do. The loopgens write a field
// as any dest; the backends write it at the slot's path then the field name.
// The fields' order in the record is the order they are first written in,
// which may differ from the record's (emitLoops writes them in reverse).

const { initRequired, updateKeys } = require("./simple-codegen")

let isDeepVar = s => s.startsWith("**")

// every ref to tmp i in q, counting a shared node once per path to it
let countRefs = (q, i) => {
    if (!q || typeof q != "object") return 0
    let n = q.key == "ref" && q.op == i ? 1 : 0
    for (let e of q.arg ?? []) n += countRefs(e, i)
    return n
}

let sameSet = (a, b) => a.length == b.length && a.every(x => b.includes(x))

// Why aggregate a cannot be stored at slot S (the var names of C's free vars
// and keys), or undefined if it can: conditions 4-7 for a.
let storeRefusal = (ir, a, S) => {
    let { assignments, filters, vars, q } = ir
    let A = assignments[a]
    if (!sameSet(A.fre, S)) return `keys differ: tmp${a}[${A.fre}] stored at [${S}]`
    let defined = A.key == "update" ? !(A.arg[0].key == "const" && A.arg[0].op === undefined)
        : initRequired(A) && A.op != "all"
    if (!defined) return `tmp${a} = ${A.op ?? A.key}${A.mode == "maybe" ? "?" : ""} may be undefined`
    let involved = [...S, ...A.bnd]
    involved = [...new Set([...involved, ...involved.flatMap(v => vars[v]?.vars ?? [])])]
    let maybe = filters.find(f => f.mode == "maybe" && involved.includes(f.arg[1].op))
    if (maybe) return "maybe generator for " + maybe.arg[1].op
    let reads = countRefs(q, a) + filters.reduce((n, f) => n + countRefs(f, a), 0) +
        assignments.reduce((n, x) => n + countRefs(x, a), 0)
    if (reads != 1) return `tmp${a} has ${reads} reads`
    if (assignments.some(X => X.key == "update" && X.arg[0].key == "ref" && X.arg[0].op == a))
        return `tmp${a} is extended`
}

// Why the record value of copy c cannot be folded into fields (8, then 4-7
// for each field), or undefined if it can.
let recordRefusal = (ir, rec, S) => {
    let { assignments } = ir
    if (rec.mode == "maybe") return "maybe record"
    let names = []
    for (let j = 0; j < rec.arg.length; j += 2) {
        let k = rec.arg[j], v = rec.arg[j + 1]
        if (k.key != "const" || typeof k.op != "string") return "field key " + JSON.stringify(k.op)
        if (names.includes(k.op)) return "duplicate field " + k.op
        names.push(k.op)
        if (v.key != "ref") return `field ${k.op} is not a ref`
        let a = v.op, A = assignments[a]
        if (A.key != "stateful") return `field ${k.op}: tmp${a} is not a reducer`
        if (assignments.some(X => X.dest?.tmp == a)) return `field ${k.op}: tmp${a} holds stored aggregates`
        let why = storeRefusal(ir, a, S)
        if (why) return `field ${k.op}: ${why}`
    }
}

// Why the copy at index c cannot be eliminated, or undefined if it can.
let copyRefusal = (ir, c) => {
    let { assignments } = ir
    let C = assignments[c]
    let [base, , value] = C.arg
    if (C.mode == "inplace") return "inplace update"
    if (base.key != "const" || typeof base.op != "object" || base.op === null || Object.keys(base.op).length)
        return "base is not a fresh {}"
    let keys = updateKeys(C)
    for (let k of keys) {
        if (k.key != "var") return "constant key"
        if (isDeepVar(k.op)) return "deep var key " + k.op
    }
    for (let X of assignments)
        if (X.key == "update" && X.arg[0].key == "ref" && X.arg[0].op == c && (X.mode == "inplace" || updateKeys(X).length > 1))
            return `tmp${c} is extended in place or below one level`
    let S = [...C.fre, ...keys.map(k => k.op)]
    if (value.key == "record") return recordRefusal(ir, value, S)
    if (value.key != "ref") return "value is not a ref"
    return storeRefusal(ir, value.op, S)
}

// The pass. ir: { assignments, filters, vars, q }. Sets
// A.dest = { tmp, path } (path: the var names of the slot, outermost
// first; for a record field also field and shape, see records above) on
// each eliminated copy's aggregate and C.elimUpdate = true on the copy (its
// update is dropped, its init kept), and returns a report: the dests, the
// copies whose update is eliminated, and each refused candidate with its
// reason.
optimizer.elimCopies = (ir) => {
    let { assignments } = ir
    let report = { dests: [], refused: [] }
    assignments.forEach((C, c) => {
        if (C.key != "update" || (C.arg[2].key != "ref" && C.arg[2].key != "record")) return
        let refusalReason = copyRefusal(ir, c)
        if (refusalReason) {
            report.refused.push({ tmp: c, reason: refusalReason })
            return
        }
        let path = [...C.fre, ...updateKeys(C).map(k => k.op)]
        C.elimUpdate = true
        if (C.arg[2].key == "record") {
            let rec = C.arg[2]
            for (let j = 0; j < rec.arg.length; j += 2)
                assignments[rec.arg[j + 1].op].dest = { tmp: c, path, field: rec.arg[j].op }
            return
        }
        let a = C.arg[2].op
        let A = assignments[a]
        A.dest = { tmp: c, path }
        // what A held stored is now below C's slot: re-root it
        for (let X of assignments)
            if (X.dest && X.dest.tmp == a && X !== A)
                X.dest = { ...X.dest, tmp: c, path: [...A.dest.path, ...X.dest.path.slice(A.fre.length)] }
    })
    assignments.forEach((X, i) => {
        if (X.dest) report.dests.push({ tmp: i, at: `tmp${X.dest.tmp}[${X.dest.path.join("][")}]` +
            (X.dest.field !== undefined ? "." + X.dest.field : "") })
    })
    report.elimUpdate = assignments.flatMap((X, i) => X.elimUpdate ? [i] : [])
    return report
}

// ----- trivial singles (inlineSingles) -----
//
// extract0 wraps a plain value in a reducing position -- a record field, an
// update's value -- in a reluctant single, so that the value is reduced over
// any vars its context does not have:
//
//   [{ k: data.*A.key }]      tmp0[*A] = single(gen0[key])
//                             tmp1[*A] = {}{ k: tmp0[*A] }
//
// When the single reduces over nothing -- no bound vars, and no vars it
// projects out -- it holds exactly its argument, at each of its free vars,
// which its readers have bound. It is then replaced with its argument:
//
//                             tmp0[*A] = {}{ k: gen0[key] }
//
// which saves a tmp per value, its write and its read, and single's check
// for a second, different value. The original C backend does the same at
// emit time (c-old/codegen.js, isTrivialSingle).
//
// Runs on the tree before extract2, so that assignments, filters and
// their deps are extracted from the result as usual. q is a DAG (after
// deduplicate): shared nodes stay shared.

let isTrivialSingle = q => q.key == "stateful" && q.op == "single" && q.mode == "reluctant" &&
    q.bnd?.length == 0 && (q.ext ?? []).length == 0

optimizer.inlineSingles = (q) => {
    let seen = new Map()
    let go = q => {
        if (seen.has(q)) return seen.get(q)
        let res = q
        if (isTrivialSingle(q)) {
            res = go(q.arg[0])
        } else if (q.arg) {
            let arg = q.arg.map(go)
            if (arg.some((e, i) => e !== q.arg[i])) res = { ...q, arg }
        }
        seen.set(q, res)
        return res
    }
    return go(q)
}


/*
 TODO: 
 - Eta Reduction
 - Constant Folding
 - Non-intersection of object key and get key
 - Combine *A and *B if not interfering.
 Thoughts:
 - Once dependencies are determined, "and" can be removed, no?
    - a & b = b - Given a doesn't have the nothing property.
    - *A || b = *A - Given *A doesn't have the nothing property.
    - sum (a + b) & b = b
    - (a + b) & c -> (a & b) & c

X = X -> true
X < X -> false
A & A -> A
A & (A & B) -> A & B
A || A -> A
A || (A || B) -> A || B

agg(A & B) -> A & agg(B) if all of A's free vars aren't bound by agg.

*/