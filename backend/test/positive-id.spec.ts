import { positiveId } from '../src/common/positive-id';

describe('positiveId', () => {
  it.each([1, '4', ' 7 '])('accepts a positive integer id (%s)', (value) => {
    expect(positiveId(value)).toBe(Number(value));
  });

  it.each([undefined, null, true, '', 'abc', 0, -1, 1.5, Number.NaN])(
    'rejects a non-positive or non-numeric value (%s)',
    (value) => {
      expect(positiveId(value)).toBeNull();
    },
  );
});
