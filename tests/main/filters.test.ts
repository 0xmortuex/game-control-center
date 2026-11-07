import { describe, expect, it } from 'vitest'
import { filterParam } from '../../src/main/filters'

describe('result filter validation', () => {
  it('passes a valid filter through', () => {
    expect(filterParam({ text: 'img', categories: ['image'], statuses: ['deleted'], minSize: 10, sort: { key: 'size', dir: 'desc' } })).toEqual({
      text: 'img',
      categories: ['image'],
      statuses: ['deleted'],
      qualities: undefined,
      minSize: 10,
      sort: { key: 'size', dir: 'desc' }
    })
    expect(filterParam(undefined)).toEqual({})
  })

  it('rejects wrong types and unknown values with a clear error', () => {
    expect(() => filterParam({ text: 5 })).toThrow(/filter.text/)
    expect(() => filterParam({ categories: ['image', 'bogus'] })).toThrow(/filter.categories/)
    expect(() => filterParam({ minSize: -1 })).toThrow(/minSize/)
    expect(() => filterParam({ sort: { key: 'constructor', dir: 'asc' } })).toThrow(/filter.sort/)
    expect(() => filterParam([])).toThrow(/object/)
  })
})
