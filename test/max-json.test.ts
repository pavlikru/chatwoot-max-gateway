import { describe, expect, it } from 'vitest';
import { parseMaxJson } from '../src/max/json.js';

describe('parseMaxJson', () => {
  it('keeps int64 values beyond 2^53 exact as strings', () => {
    const parsed = parseMaxJson(
      '{"a":9007199254740993,"b":-9223372036854775808,"c":[9223372036854775807]}',
    );
    expect(parsed).toEqual({
      a: '9007199254740993',
      b: '-9223372036854775808',
      c: ['9223372036854775807'],
    });
  });

  it('leaves safe integers, floats, exponents and other values untouched', () => {
    expect(
      parseMaxJson(
        '{"n":9007199254740991,"m":-42,"f":1.5,"e":1e300,"s":"9007199254740993","t":true,"z":null}',
      ),
    ).toEqual({
      n: 9007199254740991,
      m: -42,
      f: 1.5,
      e: 1e300,
      s: '9007199254740993',
      t: true,
      z: null,
    });
  });

  it('throws on invalid JSON', () => {
    expect(() => parseMaxJson('{')).toThrow(SyntaxError);
  });
});
