const { api, rh } = require('../../src/rhyme')
const { compile } = require('../../src/simple-eval')
const { typing, types } = require('../../src/typing')

const fs = require('fs/promises')
const { execFileSync } = require('child_process')
const { prepareRuntime } = require('../../src/c-old/codegen')

let hasCuda = false
try {
  execFileSync('nvcc', ['--version'], { stdio: 'ignore' })
  hasCuda = true
} catch (e) {}
let testCuda = hasCuda ? test : test.skip

let outDir = "out/tensors"

beforeAll(async () => {
  await fs.rm(outDir, { recursive: true, force: true })
  await fs.mkdir(outDir, { recursive: true })
})

// build the C runtime up front, so the first query does not pay for it
beforeAll(prepareRuntime, 60000)

let key = typing.createKey(types.u32)

let matSchema = typing.parseType({
  "-": typing.keyval(key, {
    "-": typing.keyval(key, types.u32)
  })
})

let matSchema1 = typing.createVec("dense", types.u32, 2, types.u32)

let batchedMatSchema = typing.parseType({
  "-": typing.keyval(key, {
    "-": typing.keyval(key, {
      "-": typing.keyval(key, types.u32)
    })
  })
})

let vecSchema = typing.parseType({
  "-": typing.keyval(key, key, types.u32)
})

let vecSchema1 = typing.createVec("dense", types.u32, 1, types.u32)

let matA = rh`loadJSON "./data/json/tensors/matA.json" ${matSchema1}`
let batchedMatA = rh`loadJSON "./data/json/tensors/batchedMatA.json" ${batchedMatSchema}`

let matB = rh`loadJSON "./data/json/tensors/matB.json" ${matSchema1}`
let batchedMatB = rh`loadJSON "./data/json/tensors/batchedMatB.json" ${batchedMatSchema}`

let vecA = rh`loadJSON "./data/json/tensors/vecA.json" ${vecSchema1}`
let vecB = rh`loadJSON "./data/json/tensors/vecB.json" ${vecSchema1}`

test("transpose", async () => {
  let query = { "*j": { "*i": rh`${matB}.*i.*j` } }

  let func = await compile(query, { backend: "c-old", outDir, outFile: "transpose" })
  let res = await func()

  let expected = { 0: { 0: 1, 1: 4 }, 1: { 0: 2, 1: 5 }, 2: { 0: 3, 1: 6 } }

  expect(JSON.parse(res)).toEqual(expected)
})

test("sum", async () => {
  let query = rh`sum ${matB}.*i.*j`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "sum" })
  let res = await func()

  let expected = 21
  expect(JSON.parse(res)).toEqual(expected)
})

test("columnSum", async () => {
  let query = rh`{*j: sum ${matB}.*i.*j}`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "columnSum" })
  let res = await func()

  let expected = { 0: 5, 1: 7, 2: 9 }
  expect(JSON.parse(res)).toEqual(expected)
})

test("rowSum", async () => {
  let query = rh`{*i: sum ${matB}.*i.*j}`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "columnSum" })
  let res = await func()

  let expected = { 0: 6, 1: 15 }
  expect(JSON.parse(res)).toEqual(expected)
})

test("matmul", async () => {
  let query = rh`{*i: {*j: sum(${matA}.*i.*k * ${matB}.*k.*j)}}`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "matmul" })
  let res = await func()

  let expected = { 0: { 0: 9, 1: 12, 2: 15 }, 1: { 0: 19, 1: 26, 2: 33 } }
  expect(JSON.parse(res)).toEqual(expected)
})

// test("matmulCuda", async () => {
//   let query = rh`{*i: {*j: sum(${matA}.*i.*k * ${matB}.*k.*j)}}`

//   let func = await compile(query, { backend: "cuda", outDir, outFile: "matmul", enableOptimizations: false })
//   let res = await func()

//   let expected = { 0: { 0: 9, 1: 12, 2: 15 }, 1: { 0: 19, 1: 26, 2: 33 } }
//   expect(JSON.parse(res)).toEqual(expected)
// })

// test("matmulCuda1", async () => {
//   let mulAB = rh`{*i0: {*j0: sum(${matA}.*i0.*k0 * ${matB}.*k0.*j0)}}`

//   let query = rh`{*i1: {*j1: sum(${mulAB}.*i1.*k1 * ${matB}.*k1.*j1)}}`

//   let func = await compile(query, { backend: "cuda", outDir, outFile: "matmul", enableOptimizations: false })
//   let res = await func()
// })

test("hadamard", async () => {
  let query = rh`{*i: {*j: ${matA}.*i.*j * ${matA}.*i.*j}}`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "hadamard" })
  let res = await func()

  let expected = { 0: { 0: 1, 1: 4 }, 1: { 0: 9, 1: 16 } }
  expect(JSON.parse(res)).toEqual(expected)
})

test("dotProduct", async () => {
  let query = rh`sum(${vecA}.*i * ${vecB}.*i)`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "dotProduct" })
  let res = await func()

  let expected = 10
  expect(JSON.parse(res)).toEqual(expected)
})

testCuda("dotProductCuda", async () => {
  let query = rh`dotProduct ${vecA} ${vecB}`

  let func = await compile(query, { backend: "cuda", outDir, outFile: "dotProductCuda" })
  let res = await func()

  let expected = 10
  expect(JSON.parse(res)).toEqual(expected)
})

test("batchedMatmul", async () => {
  let query = rh`{*i: {*j: {*l: sum(${batchedMatA}.*i.*j.*k * ${batchedMatB}.*i.*k.*l)}}}`

  let func = await compile(query, { backend: "c-old", outDir, outFile: "batchedMatmul", enableOptimizations: false })
  let res = await func()

  let expected = { 0: { 0: { 0: 9, 1: 12, 2: 15 }, 1: { 0: 19, 1: 26, 2: 33 } }, 1: { 0: { 0: 95, 1: 106, 2: 117 }, 1: { 0: 129, 1: 144, 2: 159 } } }
  expect(JSON.parse(res)).toEqual(expected)
})

// Not supported
// test("diagonal", async () => {
//   let query = rh`{*i: ${matA}.*i.*i}`

//   let func = await compile(query, { backend: "c-old", outDir, outFile: "diagonal" })
//   let res = await func()

//   let expected = {0: 1, 1: 4}
//   expect(JSON.parse(res)).toEqual(expected)
// })
