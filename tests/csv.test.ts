import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type CsvColumn, toCsv } from '../src/csv';

type Row = { name: string | null; count: number | null; ok: boolean };
const COLUMNS: CsvColumn<Row>[] = [
  { header: 'name', value: (r) => r.name },
  { header: 'count', value: (r) => r.count },
  { header: 'ok', value: (r) => r.ok },
];

describe('toCsv', () => {
  test('quotes every field, writes a header row and ends each row with CRLF', () => {
    assert.equal(toCsv(COLUMNS, [{ name: 'Ada', count: 2, ok: true }]), '"name","count","ok"\r\n"Ada","2","true"\r\n');
  });

  test('an empty list is the header row alone', () => {
    assert.equal(toCsv(COLUMNS, []), '"name","count","ok"\r\n');
  });

  test('null is an empty field', () => {
    assert.equal(toCsv(COLUMNS, [{ name: null, count: null, ok: false }]).split('\r\n')[1], '"","","false"');
  });

  test('commas, quotes and line breaks stay inside one field', () => {
    const line = toCsv(COLUMNS, [{ name: 'Say "hi", then\nleave', count: 1, ok: true }]).split('\r\n')[1];
    assert.equal(line, '"Say ""hi"", then\nleave","1","true"');
  });

  test('text a spreadsheet would run as a formula is kept as text', () => {
    for (const [input, output] of [
      ['=HYPERLINK("x")', `"'=HYPERLINK(""x"")"`],
      ['+1 *** *** 0142', `"'+1 *** *** 0142"`],
      ['-2+3', `"'-2+3"`],
      ['@SUM(A1)', `"'@SUM(A1)"`],
      ['\t=1', `"'\t=1"`],
      ['a=b', '"a=b"'],
    ] as const) {
      assert.equal(toCsv(COLUMNS, [{ name: input, count: 0, ok: true }]).split('\r\n')[1]?.split(',')[0], output, input);
    }
  });

  test('numbers are not prefixed, even negative ones', () => {
    assert.equal(toCsv(COLUMNS, [{ name: 'x', count: -1, ok: true }]).split('\r\n')[1], '"x","-1","true"');
  });
});
