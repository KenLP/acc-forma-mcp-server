import { describe, it, expect } from 'vitest';
import { unitSuffix } from '../../../src/apis/model-derivative.js';

describe('unitSuffix — the unit text Model Derivative writes after a value', () => {
  it('reads the unit of an imperial and of a metric model', () => {
    expect(unitSuffix('465.6 ft^2')).toBe('ft^2');
    expect(unitSuffix('4.486 m^2')).toBe('m^2');
    expect(unitSuffix('12.25 CF')).toBe('CF');
  });

  it('copes with thousands separators, negatives and exponents', () => {
    expect(unitSuffix('1,234.5 m^2')).toBe('m^2');
    expect(unitSuffix('-0.5 m')).toBe('m');
    expect(unitSuffix('1.2e+3 mm')).toBe('mm');
  });

  it('is empty when the value carries no unit', () => {
    expect(unitSuffix('465.6')).toBe('');
    expect(unitSuffix(465.6)).toBe('');
    expect(unitSuffix(undefined)).toBe('');
    expect(unitSuffix('Level 3')).toBe('');
  });
});
