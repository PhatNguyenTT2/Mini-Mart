import test from 'node:test'
import assert from 'node:assert/strict'
import { isSafeInternalPath } from './safeNavLink.js'

test('allows safe single-slash internal app paths', () => {
  assert.equal(isSafeInternalPath('/reports/insights?tab=reorder'), true)
  assert.equal(isSafeInternalPath('/reports/insights'), true)
  assert.equal(isSafeInternalPath('/'), true)
})

test('rejects protocol-relative //evil.com and external/unsafe URLs (Q3)', () => {
  assert.equal(isSafeInternalPath('//evil.com'), false)
  assert.equal(isSafeInternalPath('//evil.com/reports/insights'), false)
  assert.equal(isSafeInternalPath('https://evil.com'), false)
  assert.equal(isSafeInternalPath('http://localhost:8080/reports/insights'), false)
  assert.equal(isSafeInternalPath('javascript:alert(1)'), false)
  assert.equal(isSafeInternalPath(''), false)
  assert.equal(isSafeInternalPath(null), false)
})
