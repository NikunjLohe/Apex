import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PRODUCTS, productLongLabel, productShortLabel, getProductForRecord,
  resolveInternalPlanCode, parseProductCode, isTenureAllowed, productsForPlan,
} from '../../src/data/products.js'

test('existing policies without product_code show the category default', () => {
  assert.equal(getProductForRecord({ planCode: 'RD3Y', planType: 'RD' }).code, 'JJMWP')
  assert.equal(getProductForRecord({ planCode: 'FD-5Y', planType: 'FD' }).code, 'JJSD')
  assert.equal(getProductForRecord({ planCode: 'PENS2Y', planType: 'PENS' }).code, 'JJGLMP')
  assert.equal(productLongLabel({ planCode: 'RD-3Y' }), 'JJ Monthly Wealth Plan (JJMWP) · 3 Years')
  assert.equal(productShortLabel({ planCode: 'PENS1Y' }), 'JJGLMP-1Y')
})

test('stored product is used when it matches the category', () => {
  assert.equal(productShortLabel({ planCode: 'RD2Y', planType: 'RD', productCode: 'JJLP' }), 'JJLP-2Y')
  assert.equal(productShortLabel({ planCode: 'RD3Y', planType: 'RD', product_code: 'jjcfp' }), 'JJCFP-3Y')
  // mismatched product (FD product on an RD policy) falls back to the RD default
  assert.equal(getProductForRecord({ planCode: 'RD3Y', planType: 'RD', productCode: 'JJSD' }).code, 'JJMWP')
})

test('tenure rules', () => {
  assert.deepEqual(PRODUCTS.JJLP.tenures, [2, 3])
  assert.deepEqual(PRODUCTS.JJCFP.tenures, [3])
  assert.ok(isTenureAllowed('JJLP', 2))
  assert.ok(!isTenureAllowed('JJLP', 1))
  assert.ok(!isTenureAllowed('JJCFP', 2))
  assert.throws(() => resolveInternalPlanCode('JJLP', 5), /not available/)
})

test('internal plan code keeps existing plans_master codes', () => {
  const master = [
    { code: 'RD-2Y', type: 'RD', duration: 2 },
    { code: 'RD-3Y', type: 'RD', duration: 3 },
    { code: 'FD-5Y', type: 'FD', duration: 5 },
    { code: 'OLD-3Y', type: 'RD', duration: 3, status: 'inactive' },
  ]
  assert.equal(resolveInternalPlanCode('JJLP', 2, master), 'RD-2Y')
  assert.equal(resolveInternalPlanCode('JJCFP', 3, master), 'RD-3Y')
  assert.equal(resolveInternalPlanCode('JJMWP', 3, master), 'RD-3Y')
  assert.equal(resolveInternalPlanCode('JJSD', 5, master), 'FD-5Y')
  assert.equal(resolveInternalPlanCode('JJSD', 1, master), 'FD1Y')
  assert.equal(resolveInternalPlanCode('JJGLMP', 4, master), 'PENS4Y')
})

test('excel product codes', () => {
  assert.deepEqual(parseProductCode('JJLP-2Y'), { productCode: 'JJLP', years: 2 })
  assert.deepEqual(parseProductCode('jjsd5y'), { productCode: 'JJSD', years: 5 })
  assert.deepEqual(parseProductCode('JJGLMP 3Y'), { productCode: 'JJGLMP', years: 3 })
  assert.deepEqual(parseProductCode('JJCFP'), { productCode: 'JJCFP', years: null })
  assert.equal(parseProductCode('RD3Y'), null)
  assert.equal(parseProductCode('JJDSP-1Y'), null) // daily saving plan is not offered
})

test('settings: which products sell through a plan', () => {
  assert.deepEqual(productsForPlan('RD', 'RD3Y', 3).map(p => p.code), ['JJMWP', 'JJLP', 'JJCFP'])
  assert.deepEqual(productsForPlan('RD', 'RD1Y', 1).map(p => p.code), ['JJMWP'])
  assert.deepEqual(productsForPlan('FD', 'FD2Y', 2).map(p => p.code), ['JJSD'])
})
