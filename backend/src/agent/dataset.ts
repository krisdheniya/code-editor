type List = number[];
type Operation = [string, (values: List) => List];
const transforms: Operation[] = [
  ['keep all values unchanged', (a) => a],
  ['discard negative numbers', (a) => a.filter((x) => x >= 0)],
  ['keep only odd numbers', (a) => a.filter((x) => x % 2 !== 0)],
  ['remove duplicates keeping first occurrences', (a) => [...new Set(a)]],
  ['replace each value by its absolute value', (a) => a.map(Math.abs)],
  [
    'replace each value by its running prefix sum',
    (a) => a.map((_, i) => a.slice(0, i + 1).reduce((x, y) => x + y, 0)),
  ],
  [
    'replace values by successive differences (next minus previous)',
    (a) => a.slice(1).map((x, i) => x - a[i]),
  ],
  ['keep only values occurring exactly once', (a) => a.filter((x) => a.indexOf(x) === a.lastIndexOf(x))],
  [
    'replace each value with its zero-based rank among sorted distinct values',
    (a) => a.map((x) => new Set(a.filter((y) => y < x)).size),
  ],
  [
    'replace each adjacent pair with its maximum (overlapping windows)',
    (a) => a.slice(1).map((x, i) => Math.max(x, a[i])),
  ],
];
const tasks: [string, (a: List) => unknown][] = [
  ['the sum', (a) => a.reduce((s, x) => s + x, 0)],
  ['the sorted array in ascending numeric order', (a) => a.sort((x, y) => x - y)],
  [
    'an array of [value,count] pairs sorted by descending count then ascending value',
    (a) =>
      [...new Set(a)]
        .map((x) => [x, a.filter((y) => y === x).length])
        .sort(([x, c], [y, d]) => d - c || x - y),
  ],
  [
    'the number of index pairs i<j with sum zero',
    (a) => a.reduce((s, x, i) => s + a.slice(i + 1).filter((y) => y === -x).length, 0),
  ],
  [
    'the length of the longest strictly increasing subsequence',
    (a) => {
      const dp: List = [];
      for (const x of a) {
        const i = dp.findIndex((y) => y >= x);
        dp[i < 0 ? dp.length : i] = x;
      }
      return dp.length;
    },
  ],
  [
    'the maximum contiguous subarray sum allowing the empty subarray',
    (a) => {
      let m = 0,
        s = 0;
      for (const x of a) {
        s = Math.max(0, s + x);
        m = Math.max(m, s);
      }
      return m;
    },
  ],
  [
    'the number of inversions (i<j and a[i]>a[j])',
    (a) => a.reduce((s, x, i) => s + a.slice(i + 1).filter((y) => y < x).length, 0),
  ],
  [
    'an array of next strictly greater values to the right, null when absent',
    (a) => a.map((x, i) => a.slice(i + 1).find((y) => y > x) ?? null),
  ],
  [
    'the largest sum of nonadjacent elements allowing none',
    (a) => {
      let p = 0,
        q = 0;
      for (const x of a) [p, q] = [q, Math.max(q, p + x)];
      return q;
    },
  ],
  [
    'the unsigned CRC32 (IEEE) of the compact UTF-8 JSON array, as a decimal integer',
    (a) => {
      let c = -1;
      for (const b of Buffer.from(JSON.stringify(a))) {
        c ^= b;
        for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
      return (c ^ -1) >>> 0;
    },
  ],
];
const inputs = [[], [0], [-5, -1, -5], [2, 2, 1, 0, 2, -2, 11], [-3, 0, 4, -4, 8, 1, -1, 3, 12]];
export const problems = transforms.flatMap(([transform, f], i) =>
  tasks.map(([goal, g], j) => ({
    id: i * 10 + j,
    difficulty: j < 2 ? 'easy' : j < 5 ? 'medium' : 'hard',
    docs: j === 9,
    task:
      'Read one JSON array of integers from stdin. First ' +
      transform +
      '. Then print ' +
      goal +
      ' as compact JSON without spaces. Empty arrays are valid.',
    tests: inputs.map((a) => ({
      input: JSON.stringify(a) + '\n',
      expected: JSON.stringify(g(f([...a]))),
    })),
  })),
);
