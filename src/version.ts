export const VERSION = '0.4.0';

/** `a < b` for plain `x.y.z` versions. */
export function olderThan(a: string, b: string): boolean {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const x = left[index] ?? 0;
    const y = right[index] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}
