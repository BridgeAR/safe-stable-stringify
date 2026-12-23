const { test } = require('tap')
const { stringify } = require('.')
const clone = require('clone')
const { constants: { MAX_STRING_LENGTH } } = require('buffer')
const { runInNewContext } = require('vm')

test('escaping preserves output across runtime and string length boundaries', (assert) => {
  const paths = [require.resolve('./index.js'), require.resolve('.')]
  const cached = paths.map(path => require.cache[path])
  const nativeProcess = globalThis.process
  const exportSymbol = Symbol.for('safe-stable-stringify@3.0.2')
  const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis, exportSymbol))
  for (const process of [undefined, null, {}, { versions: {} }, { versions: { node: '21.0.0' } }, { versions: { node: '22.0.0' } }, { versions: { node: '26.3.1' } }]) {
    let serializer
    try {
      // @ts-expect-error
      globalThis.process = process
      for (const path of paths) delete require.cache[path]
      delete globalThis[exportSymbol]
      serializer = require('.')
    } finally {
      globalThis.process = nativeProcess
      Object.defineProperty(globalThis, exportSymbol, descriptor)
      for (let i = 0; i < paths.length; i++) require.cache[paths[i]] = cached[i]
    }
    for (const length of [0, 31, 32, 127, 128, 4999, 5000]) {
      const original = JSON.stringify
      let calls = 0
      try {
        JSON.stringify = value => {
          calls++
          return original(value)
        }
        const value = 'x'.repeat(length)
        const output = serializer(value)
        const threshold = Number.parseInt(process?.versions?.node ?? '') >= 22 ? 128 : 5000
        assert.equal(calls, length >= threshold ? 1 : 0, 'native escaping follows the runtime threshold')
        assert.equal(output, original(value))
      } finally {
        JSON.stringify = original
      }
      for (const ending of ['', '"', '\\', '\n', '\ud800', '\udfff', '\ud83d\ude00', '\u0100']) {
        const value = 'x'.repeat(Math.max(0, length - ending.length)) + ending
        for (const input of [value, [value], { [value]: value }]) {
          for (const replacer of [null, (_, value) => value, [value]]) {
            for (const space of [undefined, 2]) {
              // @ts-expect-error
              assert.equal(serializer(input, replacer, space), JSON.stringify(input, replacer, space))
            }
          }
        }
      }
    }
  }
  assert.end()
})

for (const name of ['Float16Array', 'Float32Array', 'Float64Array']) {
  const TypedArray = globalThis[/** @type {'Float16Array' | 'Float32Array' | 'Float64Array'} */ (name)]
  test(`${name} serializes non-finite values`, { skip: TypedArray === undefined },
    /** @param {import('tap').Test} assert */
    (assert) => {
      const strict = stringify.configure({ strict: true })
      const safeStrict = stringify.configure({ strict: true, safe: true })
      for (const space of [undefined, 2]) {
        for (const number of [NaN, Infinity, -Infinity]) {
          for (const values of [[number, 1], [1, number]]) {
            const value = { metrics: new TypedArray(values) }
            assert.equal(stringify(value, null, space), JSON.stringify(value, null, space))
            assert.throws(() => strict(value, null, space), {
              message: `Object can not safely be stringified. Received type number (${number})`
            })
            const expected = { metrics: {} }
            for (let i = 0; i < values.length; i++) {
              expected.metrics[i] = Number.isFinite(values[i])
                ? values[i]
                : `Error: Stringification failed (Object can not safely be stringified. Received type number (${values[i]}))`
            }
            assert.equal(safeStrict(value, null, space), JSON.stringify(expected, null, space))
          }
        }
        const finite = new TypedArray([-0, 1.5, -2])
        assert.equal(strict(finite, null, space), JSON.stringify(finite, null, space))
        const empty = new TypedArray(0)
        assert.equal(strict(empty, null, space), JSON.stringify(empty, null, space))
        const limited = stringify.configure({ strict: true, maximumBreadth: 1 })
        assert.equal(limited(new TypedArray([1, NaN]), null, space),
          JSON.stringify({ 0: 1, '...': '1 item not stringified' }, null, space))
      }
      assert.end()
    })
}

test('floating typed arrays retain their intrinsic type',
  /** @param {import('tap').Test} assert */
  (assert) => {
    class FloatSubclass extends Float32Array {}
    const foreign = runInNewContext('new Float64Array([1, Infinity])')
    const subclass = new FloatSubclass([1, -Infinity])
    const disguised = new Float32Array([1, NaN])
    Object.defineProperties(disguised, {
      constructor: { value: Int32Array },
      [Symbol.toStringTag]: { value: 'Int32Array' }
    })
    for (const value of [foreign, subclass, disguised]) {
      for (const space of [undefined, 2]) {
        assert.equal(stringify(value, null, space), JSON.stringify(value, null, space))
      }
    }
    assert.end()
  })

test('integer and bigint typed arrays retain their formatting',
  /** @param {import('tap').Test} assert */
  (assert) => {
    for (const TypedArray of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array,
      Uint16Array, Int32Array, Uint32Array]) {
      const value = new TypedArray([0, 1, 2])
      for (const space of [undefined, 2]) {
        assert.equal(stringify(value, null, space), JSON.stringify(value, null, space))
      }
    }
    for (const TypedArray of [BigInt64Array, BigUint64Array]) {
      const value = new TypedArray([0n, 1n, 2n])
      for (const bigint of /** @type {const} */ ([true, 'string'])) {
        const serialize = stringify.configure({ bigint })
        const expected = bigint === 'string' ? { 0: '0', 1: '1', 2: '2' } : { 0: 0, 1: 1, 2: 2 }
        for (const space of [undefined, 2]) {
          assert.equal(serialize(value, null, space), JSON.stringify(expected, null, space))
        }
      }
    }
    assert.end()
  })

test('bigint typed arrays apply the configured bigint policy',
  /** @param {import('tap').Test} assert */
  (assert) => {
    for (const TypedArray of [BigInt64Array, BigUint64Array]) {
      for (const values of [[], [0n], [1n, 2n]]) {
        const value = new TypedArray(values)
        for (const space of [undefined, 2]) {
          for (const safe of [false, true]) {
            const omit = stringify.configure({ bigint: false, safe })
            assert.equal(omit(value, null, space), '{}')
            assert.equal(omit({ nested: value }, null, space), JSON.stringify({ nested: {} }, null, space))
            for (const bigint of [undefined, false]) {
              const strict = stringify.configure({ strict: true, bigint, safe })
              const expected = {}
              for (let i = 0; i < values.length; i++) {
                expected[i] = `Error: Stringification failed (Object can not safely be stringified. Received type bigint (${values[i]}))`
              }
              if (safe || values.length === 0) {
                assert.equal(strict(value, null, space), JSON.stringify(expected, null, space))
                assert.equal(strict({ nested: value }, null, space), JSON.stringify({ nested: expected }, null, space))
              } else {
                assert.throws(() => strict(value, null, space), {
                  message: `Object can not safely be stringified. Received type bigint (${values[0]})`
                })
              }
            }
            for (const bigint of /** @type {const} */ ([true, 'string'])) {
              const strict = stringify.configure({ strict: true, bigint, safe })
              const expected = {}
              for (let i = 0; i < values.length; i++) {
                expected[i] = bigint === 'string' ? String(values[i]) : Number(values[i])
              }
              assert.equal(strict(value, null, space), JSON.stringify(expected, null, space))
            }
          }
        }
      }
    }
    assert.end()
  })

test('omitted bigint typed array entries preserve property order and breadth',
  /** @param {import('tap').Test} assert */
  (assert) => {
    for (const TypedArray of [BigInt64Array, BigUint64Array]) {
      const value = Object.assign(new TypedArray(12), { z: 1, a: 2 })
      const descending = /** @param {string} left @param {string} right */ (left, right) => right.localeCompare(left)
      for (const deterministic of [true, false, descending]) {
        for (const maximumBreadth of [1, 11, 12, 13, 14, 15]) {
          for (const safe of [false, true]) {
            const serialize = stringify.configure({ bigint: false, deterministic, maximumBreadth, safe })
            const expected = {}
            if (maximumBreadth > 12) {
              const keys = deterministic === true ? ['a', 'z'] : ['z', 'a']
              for (const key of keys.slice(0, maximumBreadth - 12)) expected[key] = value[key]
            }
            if (maximumBreadth < 14) {
              const count = 14 - maximumBreadth
              expected['...'] = `${count} ${count === 1 ? 'item' : 'items'} not stringified`
            }
            for (const space of [undefined, 2]) {
              assert.equal(serialize(value, null, space), JSON.stringify(expected, null, space))
            }
          }
        }
      }
    }
    assert.end()
  })

test('bigint typed array policy uses the intrinsic type',
  /** @param {import('tap').Test} assert */
  (assert) => {
    class BigIntSubclass extends BigInt64Array {}
    const foreign = runInNewContext('new BigUint64Array([1n, 2n])')
    const subclass = new BigIntSubclass([1n, 2n])
    const disguised = new BigInt64Array([1n, 2n])
    Object.defineProperties(disguised, {
      constructor: { value: Int32Array },
      [Symbol.toStringTag]: { value: 'Int32Array' }
    })
    const serialize = stringify.configure({ bigint: false })
    const strict = stringify.configure({ strict: true })
    for (const value of [foreign, subclass, disguised]) {
      for (const space of [undefined, 2]) {
        assert.equal(serialize(value, null, space), '{}')
        assert.throws(() => strict(value, null, space), {
          message: 'Object can not safely be stringified. Received type bigint (1)'
        })
      }
    }
    assert.end()
  })

/**
 * @param {string} key
 * @param {unknown} value
 */
function identityReplacer (key, value) {
  return value
}

/**
 * @param {import('tap').Test} assert
 * @param {ReturnType<typeof stringify.configure>} serializer
 * @param {object} value
 * @param {object} expected
 * @param {string[]} keys
 */
function assertCircularOutput (assert, serializer, value, expected, keys) {
  for (const replacer of [undefined, identityReplacer, keys]) {
    for (const space of [undefined, 2]) {
      assert.equal(serializer(value, replacer, space), JSON.stringify(expected, null, space))
    }
  }
}

test('circular markers report ancestor depth in every serialization mode', /** @param {import('tap').Test} assert */ (assert) => {
  const root = { child: { array: [] } }
  const child = root.child
  const array = child.array
  root.root = root
  child.root = root
  child.self = child
  array.push(root, child, array)

  const expected = {
    child: {
      array: ['[Circular: 0]', '[Circular: 1]', '[Circular: 2]'],
      root: '[Circular: 0]',
      self: '[Circular: 1]'
    },
    root: '[Circular: 0]'
  }
  const arrayRoot = []
  const nestedArray = []
  arrayRoot.push(nestedArray, arrayRoot)
  nestedArray.push(arrayRoot, nestedArray)
  for (const serializer of [stringify, stringify.configure({ deterministic: false }), stringify.configure({ safe: true })]) {
    assertCircularOutput(assert, serializer, root, expected, ['child', 'array', 'root', 'self'])
    assertCircularOutput(assert, serializer, arrayRoot, [['[Circular: 0]', '[Circular: 1]'], '[Circular: 0]'], [])
  }
  assert.end()
})

test('shared objects use the depth of their current branch', /** @param {import('tap').Test} assert */ (assert) => {
  const child = {}
  child.self = child
  const root = { child, nested: { child } }
  const expected = {
    child: { self: '[Circular: 1]' },
    nested: { child: { self: '[Circular: 2]' } }
  }
  assertCircularOutput(assert, stringify, root, expected, ['child', 'nested', 'self'])
  assert.end()
})

test('circular depth takes precedence over maximumDepth', /** @param {import('tap').Test} assert */ (assert) => {
  const root = { array: /** @type {object[]} */ ([]), child: {} }
  root.array.push(root, root.array)
  root.child.root = root
  root.child.self = root.child
  const keys = ['array', 'child', 'root', 'self']
  assertCircularOutput(assert, stringify.configure({ maximumDepth: 1 }), root, {
    array: '[Array]', child: '[Object]'
  }, keys)
  assertCircularOutput(assert, stringify.configure({ maximumDepth: 2 }), root, {
    array: ['[Circular: 0]', '[Circular: 1]'],
    child: { root: '[Circular: 0]', self: '[Circular: 1]' }
  }, keys)
  assert.end()
})

test('toJSON results refer to serialized ancestor depths', /** @param {import('tap').Test} assert */ (assert) => {
  const root = { child: { link: { toJSON () { return root } } } }
  const wrapper = { toJSON () { return root } }
  assertCircularOutput(assert, stringify, wrapper, {
    child: { link: '[Circular: 0]' }
  }, ['child', 'link'])
  assert.end()
})

test('function replacers can create circular references to ancestors', /** @param {import('tap').Test} assert */ (assert) => {
  /**
   * @this {object}
   * @param {string} key
   * @param {unknown} value
   */
  function circularReplacer (key, value) {
    return key === 'self' ? this : value
  }
  const root = { child: { self: 0 }, self: 0 }
  const expected = { child: { self: '[Circular: 1]' }, self: '[Circular: 0]' }
  for (const space of [undefined, 2]) {
    assert.equal(stringify(root, circularReplacer, space), JSON.stringify(expected, null, space))
  }
  assert.end()
})

test('explicit circular values retain their behavior in every mode', /** @param {import('tap').Test} assert */ (assert) => {
  const root = { array: /** @type {object[]} */ ([]) }
  root.array.push(root)
  root.self = root
  for (const circularValue of ['', '[Circular]', 'custom', null, undefined]) {
    const expected = circularValue === undefined
      ? { array: [null] }
      : { array: [circularValue], self: circularValue }
    assertCircularOutput(assert, stringify.configure({ circularValue }), root, expected, ['array', 'self'])
  }
  for (const circularValue of [Error, TypeError]) {
    const serializer = stringify.configure({ circularValue })
    for (const replacer of [undefined, identityReplacer, ['array', 'self']]) {
      for (const space of [undefined, 2]) {
        assert.throws(() => serializer(root, replacer, space), TypeError)
      }
    }
  }
  assert.end()
})

test('circular depths can have multiple digits', /** @param {import('tap').Test} assert */ (assert) => {
  const root = {}
  let child = root
  const expected = {}
  let expectedChild = expected
  for (let i = 1; i < 12; i++) {
    child.next = {}
    child = child.next
    expectedChild.next = {}
    expectedChild = expectedChild.next
  }
  child.self = child
  expectedChild.self = '[Circular: 11]'
  assertCircularOutput(assert, stringify, root, expected, ['next', 'self'])
  assert.end()
})

test('toJSON accessors are read once', (assert) => {
  const wrappers = [value => value, value => ({ item: value }), value => [value]]
  for (const safe of [false, true]) {
    const serializer = stringify.configure({ safe })
    for (const inherited of [false, true]) {
      for (const space of [undefined, 2]) {
        for (const replacer of [undefined, ['item', 'value'], (key, value) => value]) {
          for (const wrap of wrappers) {
            const createInput = () => {
              let reads = 0
              const calls = []
              const holder = Object.defineProperty({}, 'toJSON', {
                get () {
                  reads++
                  /** @this {object} @param {string} key */
                  function toJSON (key) {
                    calls.push([this === value, key])
                    return { value: reads }
                  }
                  return toJSON
                }
              })
              const value = inherited ? Object.create(holder) : holder
              return { input: wrap(value), calls, readCount: () => reads }
            }
            const native = createInput()
            const actual = createInput()
            // @ts-expect-error Replacer covers both native overloads.
            const expected = JSON.stringify(native.input, replacer, space)
            assert.equal(serializer(actual.input, replacer, space), expected)
            assert.equal(actual.readCount(), 1)
            assert.same(actual.calls, native.calls, 'hook receives the original value and string key')
          }
        }
      }
    }
  }
  assert.end()
})

test('cached toJSON hooks can have their own call property', (assert) => {
  /** @this {{value: number}} @param {string} key */
  const toJSON = function (key) { return [this.value, key] }
  toJSON.call = undefined
  const input = { value: 1, toJSON }
  for (const space of [undefined, 2]) {
    for (const replacer of [undefined, ['value'], (key, value) => value]) {
      // @ts-expect-error Replacer covers both native overloads.
      assert.equal(stringify(input, replacer, space), JSON.stringify(input, replacer, space))
    }
  }
  assert.end()
})

test('toJSON receives array keys as string', /** @param {import('tap').Test} assert */ (assert) => {
  for (const safe of [false, true]) {
    const serializer = stringify.configure({ safe })
    for (const replacer of [undefined, identityReplacer, ['nested']]) {
      for (const space of [undefined, 2]) {
        const keys = []
        const array = new Array(1001)
        for (const index of [0, 10, 1000]) {
          array[index] = {
            /** @param {string} key */
            toJSON (key) {
              keys.push(key)
              return index
            }
          }
        }
        array[1] = {
          /** @param {string} key */
          toJSON (key) {
            keys.push(key)
            return {
              nested: [{
                /** @param {string} key */
                toJSON (key) {
                  keys.push(key)
                  return null
                }
              }]
            }
          }
        }
        const expected = new Array(1001)
        expected[0] = 0
        expected[1] = { nested: [null] }
        expected[10] = 10
        expected[1000] = 1000
        assert.equal(serializer(array, replacer, space), JSON.stringify(expected, null, space))
        assert.strictSame(keys, ['0', '1', '0', '10', '1000'])
      }
    }
  }
  assert.end()
})

test('primitive values preserve their formatting in every mode', (assert) => {
  const values = [0, -0, 1.5, NaN, Infinity, -Infinity, '', 'text', '\n"\\', '\ud800', null, undefined, true, false, Symbol('value'), () => {}, { value: 42 }]
  for (const safe of [false, true]) {
    const serializer = stringify.configure({ safe })
    for (const replacer of [undefined, identityReplacer, ['value']]) {
      for (const space of [undefined, 2]) {
        for (const value of values) {
          for (const input of [value, [value, value], [value], { value }]) {
            assert.equal(serializer(input, replacer, space), JSON.stringify(input, null, space))
          }
          const wrapped = { toJSON () { return value } }
          assert.equal(serializer([wrapped, wrapped], replacer, space), JSON.stringify([wrapped, wrapped], null, space))
        }
        assert.equal(serializer(new Array(2), replacer, space), JSON.stringify([null, null], null, space))
      }
    }
  }
  assert.end()
})

test('primitive escaping failures preserve adjacent elements in every mode', (assert) => {
  const serializer = stringify.configure({ safe: true })
  const value = '\n'
  const nativeStringify = JSON.stringify
  const message = 'Error: Stringification failed (Invalid string length)'
  JSON.stringify = (input, replacer, space) => {
    if (input === value) throw new RangeError('Invalid string length')
    return nativeStringify(input, replacer, space)
  }
  try {
    for (const replacer of [undefined, identityReplacer, ['value']]) {
      for (const space of [undefined, 2]) {
        assert.equal(serializer([value], replacer, space), nativeStringify([message], null, space))
        assert.equal(serializer([value, 0, '\t'], replacer, space), nativeStringify([message, 0, '\t'], null, space))
        assert.equal(serializer(['\t', 0, value], replacer, space), nativeStringify(['\t', 0, message], null, space))
      }
    }
  } finally {
    JSON.stringify = nativeStringify
  }
  assert.end()
})

test('primitive failures and bigint options retain their behavior in every mode', (assert) => {
  const unsupported = /** @type {[number | symbol | (() => void), string][]} */ ([
    [NaN, 'number (NaN)'],
    [Infinity, 'number (Infinity)'],
    [-Infinity, 'number (-Infinity)'],
    [Symbol('value'), 'symbol (Symbol(value))'],
    [() => {}, 'function']
  ])
  const strict = stringify.configure({ strict: true })
  const safeStrict = stringify.configure({ strict: true, safe: true })
  const serializer = stringify.configure({ safe: true })
  const failing = { get value () { throw new Error('Oops') } }
  for (const replacer of [undefined, identityReplacer, ['value']]) {
    for (const space of [undefined, 2]) {
      for (const [value, description] of unsupported) {
        assert.throws(() => strict([value, 0], replacer, space), /Object can not safely be stringified/)
        assert.throws(() => strict([0, value], replacer, space), /Object can not safely be stringified/)
        const message = `Error: Stringification failed (Object can not safely be stringified. Received type ${description})`
        assert.equal(safeStrict([value, 0], replacer, space), JSON.stringify([message, 0], null, space))
        assert.equal(safeStrict([0, value], replacer, space), JSON.stringify([0, message], null, space))
      }
      assert.equal(safeStrict([undefined, undefined], replacer, space), JSON.stringify([null, null], null, space))
      for (const bigint of /** @type {const} */ ([true, false, 'string'])) {
        for (const safe of [false, true]) {
          for (const strict of [false, true]) {
            const serializer = stringify.configure({ bigint, safe, strict })
            if (strict && !bigint && !safe) {
              assert.throws(() => serializer([1n, 0], replacer, space), /Received type bigint \(1\)/)
              assert.throws(() => serializer([0, 1n], replacer, space), /Received type bigint \(1\)/)
            } else {
              const expected = bigint === 'string'
                ? '1'
                : bigint
                  ? 1
                  : strict
                    ? 'Error: Stringification failed (Object can not safely be stringified. Received type bigint (1))'
                    : null
              assert.equal(serializer([1n, 0], replacer, space), JSON.stringify([expected, 0], null, space))
              assert.equal(serializer([0, 1n], replacer, space), JSON.stringify([0, expected], null, space))
            }
          }
        }
      }
      const error = 'Error: Stringification failed (Oops)'
      const expected = typeof replacer === 'function' ? { value: error } : error
      assert.equal(serializer([failing, 0], replacer, space), JSON.stringify([expected, 0], null, space))
      assert.equal(serializer([0, failing], replacer, space), JSON.stringify([0, expected], null, space))
    }
  }
  assert.end()
})

test('function replacers run after toJSON and can change each input type', (assert) => {
  for (const space of [undefined, 2]) {
    const calls = []
    const input = [{ toJSON (key) { calls.push(`toJSON:${key}`); return 1 } }, {}, undefined]
    /** @this {object} */
    function replacer (key, value) {
      calls.push(`replacer:${key}`)
      if (key === '0') {
        assert.equal(this, input)
        assert.equal(value, 1)
        return { value }
      }
      if (key === '1') return false
      if (key === '2') return 'filled'
      return value
    }
    assert.equal(stringify(input, replacer, space), JSON.stringify([{ value: 1 }, false, 'filled'], null, space))
    assert.strictSame(calls, ['replacer:', 'toJSON:0', 'replacer:0', 'replacer:value', 'replacer:1', 'replacer:2'])
  }
  assert.end()
})

test('circular reference to root', function (assert) {
  const fixture = { name: 'Tywin Lannister' }
  fixture.circle = fixture
  const expected = JSON.stringify(
    { circle: '[Circular: 0]', name: 'Tywin Lannister' }
  )
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('nested circular reference to root', function (assert) {
  const fixture = { name: 'Tywin\n\t"Lannister' }
  fixture.id = { circle: fixture }
  const expected = JSON.stringify(
    { id: { circle: '[Circular: 0]' }, name: 'Tywin\n\t"Lannister' }
  )
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('throw if circularValue is set to TypeError', function (assert) {
  const noCircularStringify = stringify.configure({ circularValue: TypeError })
  const object = { number: 42, boolean: true, string: 'Yes!' }
  object.circular = object

  assert.throws(() => noCircularStringify(object), TypeError)
  assert.end()
})

test('throw if circularValue is set to Error', function (assert) {
  const noCircularStringify = stringify.configure({ circularValue: Error })
  const object = { number: 42, boolean: true, string: 'Yes!' }
  object.circular = object

  assert.throws(() => noCircularStringify(object), TypeError)
  assert.end()
})

test('child circular reference', function (assert) {
  const fixture = { name: 'Tywin Lannister', child: { name: 'Tyrion\n\t"Lannister'.repeat(20) } }
  fixture.child.dinklage = fixture.child
  const expected = JSON.stringify({
    child: {
      dinklage: '[Circular: 1]', name: 'Tyrion\n\t"Lannister'.repeat(20)
    },
    name: 'Tywin Lannister'
  })
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('nested child circular reference', function (assert) {
  const fixture = { name: 'Tywin Lannister', child: { name: 'Tyrion Lannister' } }
  fixture.child.actor = { dinklage: fixture.child }
  const expected = JSON.stringify({
    child: {
      actor: { dinklage: '[Circular: 1]' }, name: 'Tyrion Lannister'
    },
    name: 'Tywin Lannister'
  })
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('circular objects in an array', function (assert) {
  const fixture = { name: 'Tywin Lannister' }
  fixture.hand = [fixture, fixture]
  const expected = JSON.stringify({
    hand: ['[Circular: 0]', '[Circular: 0]'], name: 'Tywin Lannister'
  })
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('nested circular references in an array', function (assert) {
  const fixture = {
    name: 'Tywin Lannister',
    offspring: [{ name: 'Tyrion Lannister' }, { name: 'Cersei Lannister' }]
  }
  fixture.offspring[0].dinklage = fixture.offspring[0]
  fixture.offspring[1].headey = fixture.offspring[1]

  const expected = JSON.stringify({
    name: 'Tywin Lannister',
    offspring: [
      { dinklage: '[Circular: 2]', name: 'Tyrion Lannister' },
      { headey: '[Circular: 2]', name: 'Cersei Lannister' }
    ]
  })
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('circular arrays', function (assert) {
  const fixture = []
  fixture.push(fixture, fixture)
  const expected = JSON.stringify(['[Circular: 0]', '[Circular: 0]'])
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('nested circular arrays', function (assert) {
  const fixture = []
  fixture.push(
    { name: 'Jon Snow', circular: fixture },
    { name: 'Ramsay Bolton', circular: fixture }
  )
  const expected = JSON.stringify([
    { circular: '[Circular: 0]', name: 'Jon Snow' },
    { circular: '[Circular: 0]', name: 'Ramsay Bolton' }
  ])
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('repeated non-circular references in objects', function (assert) {
  const daenerys = { name: 'Daenerys Targaryen' }
  const fixture = {
    motherOfDragons: daenerys,
    queenOfMeereen: daenerys
  }
  const expected = JSON.stringify(fixture)
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('repeated non-circular references in arrays', function (assert) {
  const daenerys = { name: 'Daenerys Targaryen' }
  const fixture = [daenerys, daenerys]
  const expected = JSON.stringify(fixture)
  const actual = stringify(fixture)
  assert.equal(actual, expected)
  assert.end()
})

test('double child circular reference', function (assert) {
  // create circular reference
  const child = { name: 'Tyrion Lannister' }
  child.dinklage = child

  // include it twice in the fixture
  const fixture = { name: 'Tywin Lannister', childA: child, childB: child }
  const cloned = clone(fixture)
  const expected = JSON.stringify({
    childA: {
      dinklage: '[Circular: 1]', name: 'Tyrion Lannister'
    },
    childB: {
      dinklage: '[Circular: 1]', name: 'Tyrion Lannister'
    },
    name: 'Tywin Lannister'
  })
  const actual = stringify(fixture)
  assert.equal(actual, expected)

  // check if the fixture has not been modified
  assert.same(fixture, cloned)
  assert.end()
})

test('child circular reference with toJSON', function (assert) {
  // Create a test object that has an overridden `toJSON` property
  TestObject.prototype.toJSON = function () { return { special: 'case' } }
  function TestObject () {}

  // Creating a simple circular object structure
  const parentObject = {}
  parentObject.childObject = new TestObject()
  // @ts-expect-error
  parentObject.childObject.parentObject = parentObject

  // Creating a simple circular object structure
  const otherParentObject = new TestObject()
  // @ts-expect-error
  otherParentObject.otherChildObject = {}
  // @ts-expect-error
  otherParentObject.otherChildObject.otherParentObject = otherParentObject

  // Making sure our original tests work
  // @ts-expect-error
  assert.same(parentObject.childObject.parentObject, parentObject)
  // @ts-expect-error
  assert.same(otherParentObject.otherChildObject.otherParentObject, otherParentObject)

  // Should both be idempotent
  assert.equal(stringify(parentObject), '{"childObject":{"special":"case"}}')
  assert.equal(stringify(otherParentObject), '{"special":"case"}')

  // Therefore the following assertion should be `true`
  // @ts-expect-error
  assert.same(parentObject.childObject.parentObject, parentObject)
  // @ts-expect-error
  assert.same(otherParentObject.otherChildObject.otherParentObject, otherParentObject)

  assert.end()
})

test('null object', function (assert) {
  const expected = JSON.stringify(null)
  const actual = stringify(null)
  assert.equal(actual, expected)
  assert.end()
})

test('null property', function (assert) {
  const obj = { f: null }
  const expected = JSON.stringify(obj)
  const actual = stringify(obj)
  assert.equal(actual, expected)
  assert.end()
})

test('null property', function (assert) {
  const obj = { toJSON () { return null } }
  const expected = JSON.stringify(obj)
  const actual = stringify(obj)
  assert.equal(actual, expected)
  assert.end()
})

test('nested child circular reference in toJSON', function (assert) {
  const circle = { some: 'data' }
  circle.circle = circle
  const a = {
    b: {
      toJSON: function () {
        // @ts-expect-error
        a.b = 2
        return '[Redacted]'
      }
    },
    baz: {
      circle,
      toJSON: function () {
        // @ts-expect-error
        a.baz = circle
        return '[Redacted]'
      }
    }
  }
  const o = {
    a,
    bar: a
  }

  const expected = JSON.stringify({
    a: {
      b: '[Redacted]',
      baz: '[Redacted]'
    },
    bar: {
      b: 2,
      baz: {
        circle: '[Circular: 2]',
        some: 'data'
      }
    }
  })
  const actual = stringify(o)
  assert.equal(actual, expected)
  assert.end()
})

test('invalid replacer being ignored', function (assert) {
  const obj = { a: true }

  // @ts-expect-error
  const actual = stringify(obj, 'invalidReplacer')
  // @ts-expect-error
  const expected = stringify(obj, 'invalidReplacer')
  assert.equal(actual, expected)

  assert.end()
})

test('replacer removing elements', function (assert) {
  const replacer = function (k, v) {
    assert.type(k, 'string')
    if (k === 'remove') return
    if (k === '0') typedkeysInReplacer = true
    return v
  }
  const obj = { f: null, remove: true, typed: new Int32Array(1) }

  let typedkeysInReplacer = false
  const expected = JSON.stringify(obj, replacer)
  assert.ok(typedkeysInReplacer)
  typedkeysInReplacer = false

  let actual = stringify(obj, replacer)
  assert.ok(typedkeysInReplacer)
  typedkeysInReplacer = false

  assert.equal(actual, expected)

  obj.obj = obj
  actual = stringify(obj, replacer)
  assert.equal(actual, '{"f":null,"obj":"[Circular: 0]","typed":{"0":0}}')

  assert.end()
})

test('replacer removing elements and indentation', function (assert) {
  const replacer = function (k, v) {
    if (k === 'remove') return
    return v
  }
  const obj = { f: null, remove: true }
  const expected = JSON.stringify(obj, replacer, 2)
  const actual = stringify(obj, replacer, 2)
  assert.equal(actual, expected)
  assert.end()
})

test('replacer removing all elements', function (assert) {
  const replacer = function (k, v) {
    assert.type(k, 'string')
    if (k !== '') return
    return k
  }
  const obj = [{ f: null, remove: true }]
  let expected = JSON.stringify(obj, replacer)
  let actual = stringify(obj, replacer)
  assert.equal(actual, expected)

  expected = JSON.stringify({ toJSON () { return obj } }, replacer)
  actual = stringify({ toJSON () { return obj } }, replacer)
  assert.equal(actual, expected)

  assert.end()
})

test('replacer removing all elements and indentation', function (assert) {
  const replacer = function (k, v) {
    if (k !== '') return
    return k
  }
  const obj = [{ f: null, remove: true }]
  const expected = JSON.stringify(obj, replacer, 2)
  const actual = stringify(obj, replacer, 2)
  assert.equal(actual, expected)
  assert.end()
})

test('array replacer', function (assert) {
  const replacer = ['f', 1, null]
  const obj = { f: null, null: true, 1: false }
  // The null element will be ignored!
  // @ts-expect-error
  const expected = JSON.stringify(obj, replacer)
  // @ts-expect-error
  let actual = stringify(obj, replacer)
  assert.equal(actual, expected)

  // @ts-expect-error
  obj.f = obj

  // @ts-expect-error
  actual = stringify({ toJSON () { return obj } }, replacer)
  assert.equal(actual, expected.replace('null', '"[Circular: 0]"'))

  assert.end()
})

test('empty array replacer', function (assert) {
  const replacer = []
  const obj = { f: null, null: true, 1: false }
  // The null element will be removed!
  const expected = JSON.stringify(obj, replacer)
  const actual = stringify(obj, replacer)
  assert.equal(actual, expected)

  assert.end()
})

test('array replacer and indentation', function (assert) {
  const replacer = ['f', 1, null]
  const obj = { f: null, null: true, 1: [false, -Infinity, 't'] }
  // The null element will be removed!
  // @ts-expect-error
  const expected = JSON.stringify(obj, replacer, 2)
  // @ts-expect-error
  const actual = stringify(obj, replacer, 2)
  assert.equal(actual, expected)
  assert.end()
})

test('indent zero', function (assert) {
  const obj = { f: null, null: true, 1: false }
  const expected = JSON.stringify(obj, null, 0)
  const actual = stringify(obj, null, 0)
  assert.equal(actual, expected)
  assert.end()
})

test('replacer and indentation without match', function (assert) {
  const replacer = function (k, v) {
    if (k === '') return v
  }
  const obj = { f: 1, b: null, c: 't', d: Infinity, e: true }
  const expected = JSON.stringify(obj, replacer, '   ')
  const actual = stringify(obj, replacer, '   ')
  assert.equal(actual, expected)
  assert.end()
})

test('array replacer and indentation without match', function (assert) {
  const replacer = ['']
  const obj = { f: 1, b: null, c: 't', d: Infinity, e: true }
  const expected = JSON.stringify(obj, replacer, '   ')
  const actual = stringify(obj, replacer, '   ')
  assert.equal(actual, expected)
  assert.end()
})

test('indentation without match', function (assert) {
  const obj = { f: undefined }
  const expected = JSON.stringify(obj, undefined, 3)
  const actual = stringify(obj, undefined, 3)
  assert.equal(actual, expected)
  assert.end()
})

test('array nulls and indentation', function (assert) {
  const obj = [null, null]
  const expected = JSON.stringify(obj, undefined, 3)
  const actual = stringify(obj, undefined, 3)
  assert.equal(actual, expected)
  assert.end()
})

test('array nulls, replacer and indentation', function (assert) {
  const obj = [null, Infinity, 5, true, false]
  const expected = JSON.stringify(obj, (_, v) => v, 3)
  const actual = stringify(obj, (_, v) => v, 3)
  assert.equal(actual, expected)
  assert.end()
})

test('array nulls and replacer', function (assert) {
  const obj = [null, Infinity, 5, true, false, [], {}]
  const expected = JSON.stringify(obj, (_, v) => v)
  const actual = stringify(obj, (_, v) => v)
  assert.equal(actual, expected)
  assert.end()
})

test('array nulls, array replacer and indentation', function (assert) {
  const obj = [null, null, [], {}]
  // @ts-expect-error
  const expected = JSON.stringify(obj, [false], 3)
  // @ts-expect-error
  const actual = stringify(obj, [false], 3)
  assert.equal(actual, expected)
  assert.end()
})

test('array and array replacer', function (assert) {
  const obj = [null, null, 't', Infinity, true, false, [], {}]
  const expected = JSON.stringify(obj, [2])
  const actual = stringify(obj, [2])
  assert.equal(actual, expected)
  assert.end()
})

test('indentation with elements', function (assert) {
  const obj = { a: 1, b: [null, 't', Infinity, true] }
  const expected = JSON.stringify(obj, null, 5)
  const actual = stringify(obj, null, 5)
  assert.equal(actual, expected)
  assert.end()
})

test('object with undefined values', function (assert) {
  let obj = { a: 1, c: undefined, b: 'hello', d: [], e: {} }

  let expected = JSON.stringify(obj)
  let actual = stringify(obj)
  assert.equal(actual, expected)

  // @ts-expect-error
  obj = { b: 'hello', a: undefined, c: 1 }

  expected = JSON.stringify(obj)
  actual = stringify(obj)
  assert.equal(actual, expected)

  assert.end()
})

test('undefined values and indented', function (assert) {
  const obj1 = { a: 1, c: undefined, b: 'hello' }

  let expected = JSON.stringify(obj1, null, 2)
  let actual = stringify(obj1, null, 2)
  assert.equal(actual, expected)

  const obj2 = { b: 'hello', a: undefined, c: 1 }

  expected = JSON.stringify(obj2)
  actual = stringify(obj2)
  assert.equal(actual, expected)

  assert.end()
})

test('bigint option', function (assert) {
  const stringifyNoBigInt = stringify.configure({ bigint: false })
  const stringifyBigInt = stringify.configure({ bigint: true })

  const obj = { a: 1n }
  const actualBigInt = stringifyBigInt(obj, null, 1)
  const actualNoBigInt = stringifyNoBigInt(obj, null, 1)
  const actualDefault = stringify(obj, null, 1)
  const expectedBigInt = '{\n "a": 1\n}'
  const expectedNoBigInt = '{}'

  assert.equal(actualNoBigInt, expectedNoBigInt)
  assert.throws(() => JSON.stringify(obj, null, 1), TypeError)

  assert.equal(actualBigInt, expectedBigInt)
  assert.equal(actualDefault, expectedBigInt)

  // @ts-expect-error
  assert.throws(() => stringify.configure({ bigint: null }), /bigint/)

  assert.end()
})

test('bigint option as string', function (assert) {
  const stringifyBigIntString = stringify.configure({ bigint: 'string' })
  const obj = { a: 1n, b: 9_007_199_254_740_993n }
  const expected = '{"a":"1","b":"9007199254740993"}'

  assert.equal(stringifyBigIntString(obj), expected)

  const typed = { a: new BigInt64Array([1n, 2n]) }
  const expectedTyped = '{"a":{"0":"1","1":"2"}}'
  assert.equal(stringifyBigIntString(typed), expectedTyped)

  const expectedIndent = '{\n "a": "1",\n "b": "9007199254740993"\n}'
  assert.equal(stringifyBigIntString(obj, null, 1), expectedIndent)
  assert.equal(stringifyBigIntString(obj, (key, value) => value), expected)
  assert.equal(stringifyBigIntString(obj, ['a']), '{"a":"1"}')

  assert.end()
})

test('bigint option invalid values', /** @param {import('tap').Test} assert */ function (assert) {
  // @ts-expect-error
  assert.throws(() => stringify.configure({ bigint: 'nope' }), /bigint/)
  // @ts-expect-error
  assert.throws(() => stringify.configure({ bigint: 1 }), /bigint/)
  assert.end()
})

test('bigint option with replacer', function (assert) {
  const stringifyBigInt = stringify.configure({ bigint: true })

  const obj = { a: new BigUint64Array([1n]), 0: 1n }
  const actualArrayReplacer = stringifyBigInt(obj, ['0', 'a'])
  const actualFnReplacer = stringifyBigInt(obj, (k, v) => v)
  const expected = '{"0":1,"a":{"0":1}}'

  assert.equal(actualArrayReplacer, expected)
  assert.equal(actualFnReplacer, expected)

  assert.end()
})

test('bigint and typed array with indentation', function (assert) {
  const obj = { a: 1n, t: new Int8Array(1) }
  const expected = '{\n "a": 1,\n "t": {\n  "0": 0\n }\n}'
  const actual = stringify(obj, null, 1)
  assert.equal(actual, expected)
  assert.end()
})

test('bigint and typed array without indentation', function (assert) {
  const obj = { a: 1n, t: new Int8Array(1) }
  const expected = '{"a":1,"t":{"0":0}}'
  const actual = stringify(obj, null, 0)
  assert.equal(actual, expected)
  assert.end()
})

test('no bigint without indentation', function (assert) {
  const stringifyNoBigInt = stringify.configure({ bigint: false })
  const obj = { a: 1n, t: new Int8Array(1) }
  const expected = '{"t":{"0":0}}'
  const actual = stringifyNoBigInt(obj, null, 0)
  assert.equal(actual, expected)
  assert.end()
})

test('circular value option should allow strings and null', function (assert) {
  let stringifyCircularValue = stringify.configure({ circularValue: 'YEAH!!!' })

  const obj = {}
  obj.circular = obj

  const expected = '{"circular":"YEAH!!!"}'
  const actual = stringifyCircularValue(obj)
  assert.equal(actual, expected)
  assert.equal(stringify(obj), '{"circular":"[Circular: 0]"}')

  stringifyCircularValue = stringify.configure({ circularValue: null })
  assert.equal(stringifyCircularValue(obj), '{"circular":null}')

  assert.end()
})

test('circular value option should throw for invalid values', function (assert) {
  // @ts-expect-error
  assert.throws(() => stringify.configure({ circularValue: { objects: 'are not allowed' } }), /circularValue/)

  assert.end()
})

test('circular value option set to undefined should skip serialization', function (assert) {
  const stringifyCircularValue = stringify.configure({ circularValue: undefined })

  const obj = { a: 1 }
  obj.circular = obj
  obj.b = [2, obj]

  const expected = '{"a":1,"b":[2,null]}'
  const actual = stringifyCircularValue(obj)
  assert.equal(actual, expected)

  assert.end()
})

test('non-deterministic', function (assert) {
  const stringifyNonDeterministic = stringify.configure({ deterministic: false })

  const obj = { b: true, a: false }

  const expected = JSON.stringify(obj)
  const actual = stringifyNonDeterministic(obj)
  assert.equal(actual, expected)

  // @ts-expect-error
  assert.throws(() => stringify.configure({ deterministic: 1 }), /deterministic/)

  assert.end()
})

test('non-deterministic with replacer', function (assert) {
  const stringifyNonDeterministic = stringify.configure({ deterministic: false, bigint: false })

  const obj = { b: true, a: 5n, c: Infinity, d: 4, e: [Symbol('null'), 5, Symbol('null')] }
  const keys = Object.keys(obj)

  const expected = stringify(obj, ['b', 'c', 'd', 'e'])
  const actualA = stringifyNonDeterministic(obj, keys)
  assert.equal(actualA, expected)

  const actualB = stringifyNonDeterministic(obj, (k, v) => v)
  assert.equal(actualB, expected)

  assert.end()
})

test('non-deterministic with indentation', function (assert) {
  const stringifyNonDeterministic = stringify.configure({ deterministic: false, bigint: false })

  const obj = { b: true, a: 5, c: Infinity, d: false, e: [Symbol('null'), 5, Symbol('null')] }

  const expected = JSON.stringify(obj, null, 1)
  const actual = stringifyNonDeterministic(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('check typed arrays', function (assert) {
  const obj = [null, null, new Float32Array(99), Infinity, Symbol('null'), true, false, [], {}, Symbol('null')]
  const expected = JSON.stringify(obj)
  const actual = stringify(obj)
  assert.equal(actual, expected)
  assert.end()
})

test('check small typed arrays with extra properties', function (assert) {
  const obj = new Uint8Array(0)
  // @ts-expect-error
  obj.foo = true
  let expected = JSON.stringify(obj)
  const actualA = stringify(obj)
  assert.equal(actualA, expected)

  expected = JSON.stringify(obj, null, 2)
  const actualB = stringify(obj, null, 2)
  assert.equal(actualB, expected)

  expected = JSON.stringify(obj, ['foo'])
  const actualC = stringify(obj, ['foo'])
  assert.equal(actualC, expected)

  expected = JSON.stringify(obj, (a, b) => b)
  const actualD = stringify(obj, (a, b) => b)
  assert.equal(actualD, expected)

  assert.end()
})

test('trigger sorting fast path for objects with lots of properties', function (assert) {
  const keys = []
  const obj = {}
  for (let i = 0; i < 1e4; i++) {
    obj[`a${i}`] = i
    keys.push(`a${i}`)
  }

  const start = Date.now()

  stringify(obj)
  assert.ok(Date.now() - start < 100)
  const now = Date.now()
  const actualTime = now - start
  keys.sort()
  const expectedTime = Date.now() - now
  assert.ok(Math.abs(actualTime - expectedTime) < 50)
  assert.end()
})

test('maximum spacer length', function (assert) {
  const input = { a: 0 }
  const expected = `{\n${' '.repeat(10)}"a": 0\n}`
  assert.equal(stringify(input, null, 11), expected)
  assert.equal(stringify(input, null, 1e5), expected)
  assert.equal(stringify(input, null, ' '.repeat(11)), expected)
  assert.equal(stringify(input, null, ' '.repeat(1e3)), expected)
  assert.end()
})

test('negative spacer length', function (assert) {
  const input = { a: 0 }
  // A negative number means no indentation, same as JSON.stringify (not a throw).
  assert.equal(stringify(input, null, -1), JSON.stringify(input, null, -1))
  assert.equal(stringify(input, null, -1e5), JSON.stringify(input, null, -1e5))
  assert.equal(stringify(input, null, -Infinity), JSON.stringify(input, null, -Infinity))
  assert.end()
})

test('indent properly; regression test for issue #16', function (assert) {
  const o = {
    collections: {},
    config: {
      label: 'Some\ttext\t',
      options: { toJSON () { return { exportNotes: true } } },
      preferences: []
    },
    items: [{
      creators: [{ lastName: 'Lander' }, { toJSON () { return null } }],
      date: { toJSON () { return '01/01/1989' } }
    }]
  }

  const arrayReplacer = ['config', 'items', 'options', 'circular', 'preferences', 'creators']

  const indentedJSON = JSON.stringify(o, null, 2)
  const indentedJSONArrayReplacer = JSON.stringify(o, arrayReplacer, 2)
  const indentedJSONArrayEmpty = JSON.stringify(o, [], 2)
  const indentedJSONReplacer = JSON.stringify(o, (k, v) => v, 2)

  assert.equal(
    stringify(o, null, 2),
    indentedJSON
  )
  assert.equal(
    stringify(o, arrayReplacer, 2),
    indentedJSONArrayReplacer
  )
  assert.equal(
    stringify(o, [], 2),
    indentedJSONArrayEmpty
  )
  assert.equal(
    stringify(o, (k, v) => v, 2),
    indentedJSONReplacer
  )

  o.items[0].circular = o

  const circularReplacement = '"items": [\n    {\n      "circular": "[Circular: 0]",\n'
  const circularIdentifier = '"items": [\n    {\n'

  assert.equal(
    stringify(o, arrayReplacer, 2),
    indentedJSONArrayReplacer.replace(circularIdentifier, circularReplacement)
  )
  assert.equal(
    stringify(o, null, 2),
    indentedJSON.replace(circularIdentifier, circularReplacement)
  )
  assert.equal(
    stringify(o, (k, v) => v, 2),
    indentedJSONReplacer.replace(circularIdentifier, circularReplacement)
  )

  assert.end()
})

test('should stop if max depth is reached', (assert) => {
  const serialize = stringify.configure({
    maximumDepth: 5
  })
  const nested = {}
  const MAX_DEPTH = 10
  let currentNestedObject = null
  for (let i = 0; i < MAX_DEPTH; i++) {
    const k = 'nest_' + i
    if (!currentNestedObject) {
      currentNestedObject = nested
    }
    currentNestedObject[k] = {
      foo: 'bar'
    }
    currentNestedObject = currentNestedObject[k]
  }
  const res = serialize(nested)
  assert.ok(res.indexOf('"nest_4":"[Object]"'))
  assert.end()
})

test('should serialize only first 10 elements', (assert) => {
  const serialize = stringify.configure({
    maximumBreadth: 10
  })
  const breadth = {}
  const MAX_BREADTH = 100
  for (let i = 0; i < MAX_BREADTH; i++) {
    const k = 'key_' + i
    breadth[k] = 'foobar'
  }
  const res = serialize(breadth)
  const expected = '{"key_0":"foobar","key_1":"foobar","key_10":"foobar","key_11":"foobar","key_12":"foobar","key_13":"foobar","key_14":"foobar","key_15":"foobar","key_16":"foobar","key_17":"foobar","...":"90 items not stringified"}'
  assert.equal(res, expected)
  assert.end()
})

test('should serialize only first 10 elements with custom replacer and indentation', (assert) => {
  const serialize = stringify.configure({
    maximumBreadth: 10,
    maximumDepth: 1
  })
  const breadth = { a: Array.from({ length: 100 }, (_, i) => i) }
  const MAX_BREADTH = 100
  for (let i = 0; i < MAX_BREADTH; i++) {
    const k = 'key_' + i
    breadth[k] = 'foobar'
  }
  const res = serialize(breadth, (k, v) => v, 2)
  const expected = `{
  "a": "[Array]",
  "key_0": "foobar",
  "key_1": "foobar",
  "key_10": "foobar",
  "key_11": "foobar",
  "key_12": "foobar",
  "key_13": "foobar",
  "key_14": "foobar",
  "key_15": "foobar",
  "key_16": "foobar",
  "...": "91 items not stringified"
}`
  assert.equal(res, expected)
  assert.end()
})

test('maximumDepth config', function (assert) {
  const obj = { a: { b: { c: 1 }, a: [1, 2, 3] } }

  const serialize = stringify.configure({
    maximumDepth: 2
  })

  const result = serialize(obj, (key, val) => val)
  assert.equal(result, '{"a":{"a":"[Array]","b":"[Object]"}}')

  const res2 = serialize(obj, ['a', 'b'])
  assert.equal(res2, '{"a":{"a":"[Array]","b":"[Object]"}}')

  const json = JSON.stringify(obj, ['a', 'b'])
  assert.equal(json, '{"a":{"a":[1,2,3],"b":{}}}')

  const serializeDepth1 = stringify.configure({
    maximumDepth: 1
  })
  const resDepth1 = serializeDepth1(obj, ['a', 'b'])
  assert.equal(resDepth1, '{"a":"[Object]"}')

  const res3 = serialize(obj, null, 2)
  assert.equal(res3, `{
  "a": {
    "a": "[Array]",
    "b": "[Object]"
  }
}`)

  const res4 = serialize(obj)
  assert.equal(res4, '{"a":{"a":"[Array]","b":"[Object]"}}')

  assert.end()
})

test('maximumBreadth config', function (assert) {
  const obj = { a: ['a', 'b', 'c', 'd', 'e'] }

  const serialize = stringify.configure({
    maximumBreadth: 3
  })

  const result = serialize(obj, (key, val) => val)
  assert.equal(result, '{"a":["a","b","c","... 2 items not stringified"]}')

  const res2 = serialize(obj, ['a', 'b'])
  assert.equal(res2, '{"a":["a","b","c","... 2 items not stringified"]}')

  const res3 = serialize(obj, null, 2)
  assert.equal(res3, `{
  "a": [
    "a",
    "b",
    "c",
    "... 2 items not stringified"
  ]
}`)

  const res4 = serialize({ a: { a: 1, b: 1, c: 1, d: 1, e: 1 } }, null, 2)
  assert.equal(res4, `{
  "a": {
    "a": 1,
    "b": 1,
    "c": 1,
    "...": "2 items not stringified"
  }
}`)

  const res5 = serialize(['a', 'b', 'c', 'd'])
  assert.equal(res5, '["a","b","c","... 1 item not stringified"]')

  assert.end()
})
test('limit number of keys with array replacer', function (assert) {
  const replacer = ['a', 'b', 'c', 'd', 'e']
  const obj = {
    a: 'a',
    b: 'b',
    c: 'c',
    d: 'd',
    e: 'e',
    f: 'f',
    g: 'g',
    h: 'h'
  }

  const serialize = stringify.configure({
    maximumBreadth: 3
  })
  const res = serialize(obj, replacer, 2)
  const expected = `{
  "a": "a",
  "b": "b",
  "c": "c",
  "d": "d",
  "e": "e"
}`
  assert.equal(res, expected)
  assert.end()
})

test('limit number of keys in array', (assert) => {
  const serialize = stringify.configure({
    maximumBreadth: 3
  })
  const arr = []
  const MAX_BREADTH = 100
  for (let i = 0; i < MAX_BREADTH; i++) {
    arr.push(i)
  }
  const res = serialize(arr)
  const expected = '[0,1,2,"... 97 items not stringified"]'
  assert.equal(res, expected)
  assert.end()
})

test('limit number of keys in typed array', (assert) => {
  const serialize = stringify.configure({
    maximumBreadth: 3
  })
  const MAX = 100
  const arr = new Int32Array(MAX)

  for (let i = 0; i < MAX; i++) {
    arr[i] = i
  }
  // @ts-expect-error we want to explicitly test this behavior.
  arr.foobar = true
  const res = serialize(arr)
  const expected = '{"0":0,"1":1,"2":2,"...":"98 items not stringified"}'
  assert.equal(res, expected)
  const res2 = serialize(arr, (a, b) => b)
  assert.equal(res2, expected)
  const res3 = serialize(arr, [0, 1, 2])
  assert.equal(res3, '{"0":0,"1":1,"2":2}')
  const res4 = serialize(arr, null, 4)
  assert.equal(res4, `{
    "0": 0,
    "1": 1,
    "2": 2,
    "...": "98 items not stringified"
}`)
  assert.end()
})

test('show skipped keys even non were serliazable', (assert) => {
  const serialize = stringify.configure({
    maximumBreadth: 1
  })

  const input = { a: Symbol('ignored'), b: Symbol('ignored') }

  const actual1 = serialize(input)
  let expected = '{"...":"1 item not stringified"}'
  assert.equal(actual1, expected)

  const actual2 = serialize(input, (a, b) => b)
  assert.equal(actual2, expected)

  const actual3 = serialize(input, null, 1)
  expected = '{\n "...": "1 item not stringified"\n}'
  assert.equal(actual3, expected)

  const actual4 = serialize(input, (a, b) => b, 1)
  assert.equal(actual4, expected)

  const actual5 = serialize(input, ['a'])
  expected = '{}'
  assert.equal(actual5, expected)

  const actual6 = serialize(input, ['a', 'b', 'c'])
  assert.equal(actual6, expected)

  assert.end()
})

test('array replacer entries are unique', (assert) => {
  const input = { 0: 0, b: 1 }

  const replacer = ['b', {}, [], 0, 'b', '0']
  // @ts-expect-error
  const actual = stringify(input, replacer)
  // @ts-expect-error
  const expected = JSON.stringify(input, replacer)
  assert.equal(actual, expected)

  assert.end()
})

test('should throw when maximumBreadth receives malformed input', (assert) => {
  assert.throws(() => {
    stringify.configure({
      // @ts-expect-error
      maximumBreadth: '3'
    })
  })
  assert.throws(() => {
    stringify.configure({
      maximumBreadth: 3.1
    })
  })
  assert.throws(() => {
    stringify.configure({
      maximumBreadth: 0
    })
  })
  assert.end()
})

test('maximumDepth and maximumBreadth accept the default Infinity', (assert) => {
  const input = { a: [1, 2, 3, { b: { c: [4, 5] } }], d: 6 }
  const expected = stringify.configure({})(input)
  assert.equal(stringify.configure({ maximumDepth: Infinity })(input), expected)
  assert.equal(stringify.configure({ maximumBreadth: Infinity })(input), expected)
  assert.equal(stringify.configure({ maximumDepth: Infinity, maximumBreadth: Infinity })(input, null, 2), stringify(input, null, 2))
  for (const value of [-Infinity, NaN]) {
    assert.throws(() => stringify.configure({ maximumDepth: value }))
    assert.throws(() => stringify.configure({ maximumBreadth: value }))
  }
  assert.end()
})

test('check that all single characters are identical to JSON.stringify', (assert) => {
  for (let i = 0; i < 2 ** 16; i++) {
    const string = String.fromCharCode(i)
    const actual = stringify(string)
    const expected = JSON.stringify(string)
    assert.equal(actual, expected)
  }
  assert.end()
})

test('check for lone surrogate pairs', { skip: Number(process.version.slice(1, 3)) <= 11 }, (assert) => {
  const edgeChar = String.fromCharCode(0xd799)

  for (let charCode = 0xD800; charCode < 0xDFFF; charCode++) {
    const surrogate = String.fromCharCode(charCode)

    assert.equal(
      stringify(surrogate),
      `"\\u${charCode.toString(16)}"`
    )
    assert.equal(
      stringify(`${'a'.repeat(200)}${surrogate}`),
      `"${'a'.repeat(200)}\\u${charCode.toString(16)}"`
    )
    assert.equal(
      stringify(`${surrogate}${'a'.repeat(200)}`),
      `"\\u${charCode.toString(16)}${'a'.repeat(200)}"`
    )
    if (charCode < 0xdc00) {
      const highSurrogate = surrogate
      const lowSurrogate = String.fromCharCode(charCode + 1024)
      assert.notOk(
        stringify(
          `${edgeChar}${highSurrogate}${lowSurrogate}${edgeChar}`
        ).includes('\\u')
      )
      assert.equal(
        (stringify(
          `${highSurrogate}${highSurrogate}${lowSurrogate}`
        ).match(/\\u/g) || []).length,
        1
      )
    } else {
      assert.equal(
        stringify(`${edgeChar}${surrogate}${edgeChar}`),
        `"${edgeChar}\\u${charCode.toString(16)}${edgeChar}"`
      )
    }
  }
  assert.end()
})

test('strict option possibilities', (assert) => {
  assert.throws(() => {
    // @ts-expect-error
    stringify.configure({ strict: 1 })
  }, {
    message: 'The "strict" argument must be of type boolean',
    name: 'TypeError'
  })

  const serializer = stringify.configure({ strict: false })

  serializer(NaN)

  const strictWithoutBigInt = stringify.configure({ strict: true, bigint: true })
  strictWithoutBigInt(5n)

  assert.throws(() => {
    strictWithoutBigInt(NaN)
  }, {
    message: 'Object can not safely be stringified. Received type number (NaN)'
  })

  const strictWithoutCircular = stringify.configure({ strict: true, circularValue: 'Circular' })
  strictWithoutBigInt(5n)

  const circular = {}
  circular.circular = circular
  strictWithoutCircular(circular)

  assert.end()
})

test('strict option simple', (assert) => {
  const strictSerializer = stringify.configure({ strict: true })

  assert.throws(() => {
    strictSerializer({ a: NaN })
  }, {
    message: 'Object can not safely be stringified. Received type number (NaN)',
    name: 'Error'
  })

  assert.throws(() => {
    strictSerializer({ a: 5n })
  }, {
    message: 'Object can not safely be stringified. Received type bigint (5)',
    name: 'Error'
  })

  assert.throws(() => {
    strictSerializer({ a () {} })
  }, {
    message: 'Object can not safely be stringified. Received type function',
    name: 'Error'
  })

  assert.throws(() => {
    const circular = {}
    circular.circular = circular
    strictSerializer(circular)
  }, {
    message: 'Converting circular structure to JSON',
    name: 'TypeError'
  })

  assert.end()
})

test('strict option indentation', (assert) => {
  const strictSerializer = stringify.configure({ strict: true })

  assert.throws(() => {
    strictSerializer({ a: -Infinity }, null, 2)
  }, {
    message: 'Object can not safely be stringified. Received type number (-Infinity)',
    name: 'Error'
  })

  assert.throws(() => {
    strictSerializer({ a: 5n }, null, 2)
  }, {
    message: 'Object can not safely be stringified. Received type bigint (5)',
    name: 'Error'
  })

  assert.throws(() => {
    strictSerializer({ a () {} }, null, 2)
  }, {
    message: 'Object can not safely be stringified. Received type function',
    name: 'Error'
  })

  assert.throws(() => {
    const circular = {}
    circular.circular = circular
    strictSerializer(circular, null, 2)
  }, {
    message: 'Converting circular structure to JSON',
    name: 'TypeError'
  })

  assert.end()
})

test('strict option replacer function', (assert) => {
  const strictSerializer = stringify.configure({ strict: true })

  assert.throws(() => {
    strictSerializer(Symbol('test'), (_key_, value) => value)
  }, {
    message: 'Object can not safely be stringified. Received type symbol (Symbol(test))'
  })

  assert.throws(() => {
    strictSerializer(5n, (_key_, value) => value)
  }, {
    message: 'Object can not safely be stringified. Received type bigint (5)'
  })

  assert.throws(() => {
    strictSerializer(NaN, (_key_, value) => value)
  }, {
    message: 'Object can not safely be stringified. Received type number (NaN)'
  })

  assert.throws(() => {
    const circular = {}
    circular.circular = circular
    strictSerializer(circular, (_key_, value) => value)
  }, {
    message: 'Converting circular structure to JSON',
    name: 'TypeError'
  })

  assert.end()
})

test('strict option replacer array', (assert) => {
  assert.throws(() => {
    // @ts-expect-error
    stringify.configure({ strict: 1 })
  }, {
    message: 'The "strict" argument must be of type boolean',
    name: 'Error'
  })

  const strictSerializer = stringify.configure({ strict: true })

  assert.throws(() => {
    strictSerializer({ a () {} }, ['a'])
  }, {
    message: 'Object can not safely be stringified. Received type function'
  })

  assert.throws(() => {
    strictSerializer({ a: 5n }, ['a'])
  }, {
    message: 'Object can not safely be stringified. Received type bigint (5)'
  })

  assert.throws(() => {
    strictSerializer({ a: Infinity }, ['a'])
  }, {
    message: 'Object can not safely be stringified. Received type number (Infinity)'
  })

  assert.throws(() => {
    const circular = {}
    circular.circular = circular
    strictSerializer(circular, ['circular'])
  }, {
    message: 'Converting circular structure to JSON',
    name: 'TypeError'
  })

  assert.end()
})

test('deterministic option possibilities', (assert) => {
  assert.throws(() => {
    // @ts-expect-error
    stringify.configure({ deterministic: 1 })
  }, {
    message: 'The "deterministic" argument must be of type boolean or comparator function',
    name: 'TypeError'
  })

  const serializer1 = stringify.configure({ deterministic: false })
  serializer1(NaN)

  const serializer2 = stringify.configure({ deterministic: (a, b) => a.localeCompare(b) })
  serializer2(NaN)

  assert.end()
})

test('deterministic default sorting', function (assert) {
  const serializer = stringify.configure({ deterministic: true })

  const obj = { b: 2, c: 3, a: 1 }
  const expected = '{\n "a": 1,\n "b": 2,\n "c": 3\n}'
  const actual = serializer(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('deterministic sorting preserves keys across insertion and native sort boundaries', /** @param {import('tap').Test} assert */ (assert) => {
  for (const size of [0, 1, 2, 3, 8, 9, 31, 32, 33, 34, 199, 200, 201]) {
    const keys = Array.from({ length: size }, /** @param {unknown} value @param {number} index */ (value, index) => `key${String(index).padStart(3, '0')}`)
    const adjacent = keys.slice()
    if (size > 1) [adjacent[0], adjacent[1]] = [adjacent[1], adjacent[0]]
    const rotated = size > 0 ? [keys[size - 1], ...keys.slice(0, -1)] : []
    for (const order of [keys, keys.slice().reverse(), adjacent, rotated]) {
      const value = {}
      const expected = {}
      for (const key of order) value[key] = key
      for (const key of keys) expected[key] = key
      for (const replacer of [undefined, identityReplacer]) {
        for (const space of [undefined, 2]) {
          assert.equal(stringify({ nested: value }, replacer, space), JSON.stringify({ nested: expected }, null, space))
        }
      }
    }
  }
  assert.end()
})

test('array replacers are only processed in the object branch', (assert) => {
  for (const options of /** @type {const} */ ([{}, { safe: true }, { strict: true }, { safe: true, strict: true }, { bigint: false }, { bigint: 'string' }])) {
    const serialize = stringify.configure(options)
    for (const property of ['0', Symbol.iterator]) {
      let reads = 0
      const replacer = ['value']
      const error = new Error('replacer read')
      Object.defineProperty(replacer, property, {
        get () {
          reads++
          throw error
        }
      })
      for (const value of ['value', 0, NaN, Infinity, true, false, undefined, 42n, Symbol('value'), identityReplacer]) {
        let expected
        try {
          expected = serialize(value)
        } catch (error) {
          assert.throws(() => serialize(value, replacer), /** @type {Error} */ (error))
          continue
        }
        for (const space of [undefined, 2, '\t']) {
          assert.equal(serialize(value, replacer, space), expected)
        }
      }
      assert.equal(reads, 0, 'primitive roots do not read the array replacer')
      for (const value of [null, {}, { value: 1 }, []]) {
        assert.throws(() => serialize(value, replacer), error)
      }
      assert.equal(reads, 4, 'the object branch still processes the array replacer')
    }
    assert.equal(serialize({ value: 1, other: 2 }, ['value', 'value']), '{"value":1}')
  }
  assert.end()
})

test('deterministic custom sorting', function (assert) {
  // Descending
  const serializer = stringify.configure({ deterministic: (a, b) => b.localeCompare(a) })

  const obj = { b: 2, c: 3, a: 1 }
  const expected = '{\n "c": 3,\n "b": 2,\n "a": 1\n}'
  const actual = serializer(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe option defaults and explicit false', function (assert) {
  const defaultSerializer = stringify.configure({})
  const falseSerializer = stringify.configure({ safe: false })

  assert.equal(defaultSerializer({ a: 1 }), '{"a":1}')
  assert.equal(falseSerializer({ a: 1 }), '{"a":1}')

  assert.end()
})

test('safe option must be boolean', /** @param {import('tap').Test} assert */ function (assert) {
  // @ts-expect-error
  assert.throws(() => stringify.configure({ safe: 'yes' }), /safe/)
  assert.end()
})

test('safe mode safeguards against failing getters', function (assert) {
  const serializer = stringify.configure({ safe: true })

  const obj = { b: 2, c: { a: true, get b () { throw new Error('Oops') } }, a: 1 }
  const expected = '{\n "a": 1,\n "b": 2,\n "c": "Error: Stringification failed (Oops)"\n}'
  const actual = serializer(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against too long string', function (assert) {
  const serializer = stringify.configure({ safe: true })

  const obj = {
    a: 1,
    b: 2,
    get c () {
      return 'a'.repeat(MAX_STRING_LENGTH + 1)
    }
  }
  const expected = '"Error: Stringification failed (Invalid string length)"'
  const actual = serializer(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against too long string in nested object still being stringified', function (assert) {
  const serializer = stringify.configure({ safe: true })

  const obj = {
    a: 1,
    b: 2,
    get c () {
      return 'a'.repeat(MAX_STRING_LENGTH)
    }
  }
  const expected = '{\n "a": 1,\n "b": 2,\n "c": "Error: Stringification failed (Invalid string length)"\n}'
  const actual = serializer(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against failing toJSON method in nested object', function (assert) {
  const serializer = stringify.configure({ safe: true })

  // eslint-disable-next-line
  const obj = { b: 2, c: { a: true, toJSON () { throw 'Oops' } }, a: 1 }
  const expected = '{\n "a": 1,\n "b": 2,\n "c": "Error: Stringification failed with toJSON (Oops)"\n}'
  const actual = serializer(obj, ['a', 'b', 'c'], 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against failing toJSON on root object', function (assert) {
  const serializer = stringify.configure({ safe: true })

  const obj = { toJSON () { throw new Error('Oops') } }
  const expected = '"Error: Stringification failed with toJSON (Oops)"'
  const actual = serializer(obj)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against failing replacer function', function (assert) {
  const serializer = stringify.configure({ safe: true })

  const replacer = (key, value) => {
    if (key === 'b') throw new Error('Oops')
    return value
  }
  const obj = { a: 1, b: 2 }
  const expected = '{\n "a": 1,\n "b": "Error: Stringification failed with replacer (Oops)"\n}'
  const actual = serializer(obj, replacer, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against failing toJSON method in nested object with replacer function', function (assert) {
  const serializer = stringify.configure({ safe: true })

  const replacer = (key, value) => {
    return value
  }
  const obj = { a: 1, b: 2, c: { toJSON () { throw new Error('Oops') } } }
  const expected = '{\n "a": 1,\n "b": 2,\n "c": "Error: Stringification failed with toJSON (Oops)"\n}'
  const actual = serializer(obj, replacer, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode safeguards against failing toJSON and a difficult to stringify error', function (assert) {
  const serializer = stringify.configure({ safe: true })

  // eslint-disable-next-line
  const obj = { b: 2, c: { a: true, toJSON () { throw { toString() { throw new Error('Yikes') } } } }, a: 1 }
  const expected = '{\n "a": 1,\n "b": 2,\n "c": "Error: Stringification failed with toJSON (Failed)"\n}'
  const actual = serializer(obj, null, 1)
  assert.equal(actual, expected)

  assert.end()
})

test('safe mode escapes error messages from throwing getters', (assert) => {
  const serializer = stringify.configure({ safe: true })
  for (const message of ['Missing "token"', 'line\nbreak', 'path\\file', '\u0000', '\ud800']) {
    const input = { get token () { throw new Error(message) } }
    const expected = `Error: Stringification failed (${message})`
    const results = [
      serializer(input),
      serializer(input, null, 2),
      serializer(input, ['token'])
    ]
    for (const result of results) {
      assert.equal(result, JSON.stringify(expected))
      assert.equal(JSON.parse(/** @type {string} */ (result)), expected)
    }
    const replaced = serializer(input, (key, value) => value)
    assert.same(JSON.parse(/** @type {string} */ (replaced)), { token: expected })
  }
  assert.end()
})

test('safe mode restores the stack after a failing object', (assert) => {
  const getFailing = () => ({ get x () { throw new Error('Oops') } })
  const error = 'Error: Stringification failed (Oops)'
  const failing = getFailing()
  const shared = [failing, failing]
  /** @type {Record<string, unknown>} */
  const circular = { a: getFailing(), b: {} }
  /** @type {Record<string, unknown>} */
  const self = {}
  self.x = self
  circular.b = self
  const siblings = [getFailing(), getFailing(), { x: { x: 1 } }, [[1]]]

  const serializer = stringify.configure({ safe: true })
  const limited = stringify.configure({ safe: true, maximumDepth: 3 })
  for (const replacer of [undefined, ['a', 'b', 'x']]) {
    for (const space of [undefined, 2]) {
      // The same object is not circular if it is only used multiple times.
      assert.equal(serializer(shared, replacer, space), JSON.stringify([error, error], null, space))
      // The circular depth is not influenced by former siblings.
      assert.equal(
        serializer(circular, replacer, space),
        JSON.stringify({ a: error, b: { x: '[Circular: 1]' } }, null, space)
      )
      // Neither is the maximum depth.
      assert.equal(
        limited(siblings, replacer, space),
        JSON.stringify([error, error, { x: { x: 1 } }, [[1]]], null, space)
      )
    }
  }
  assert.end()
})

test('safe mode restores the stack after a failing object with a replacer function', (assert) => {
  const error = 'Error: Stringification failed (Oops)'
  const failing = new Proxy({}, { ownKeys () { throw new Error('Oops') } })
  const nested = { get a () { return 1 }, b: failing }
  // Throwing for circular values fails while the object is on the stack.
  /** @type {Record<string, unknown>} */
  const circular = {}
  circular.self = circular
  const serializer = stringify.configure({ safe: true, circularValue: Error })
  for (const space of [undefined, 2]) {
    assert.equal(
      serializer([circular, circular, nested, nested], (key, value) => value, space),
      JSON.stringify([
        'Error: Stringification failed (Converting circular structure to JSON)',
        'Error: Stringification failed (Converting circular structure to JSON)',
        { a: 1, b: error },
        { a: 1, b: error }
      ], null, space)
    )
  }
  assert.end()
})
