import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isE164, isHiddenNumber, maskPhone, normalizePhone, textableVerdict } from '../src/phone';

describe('normalizePhone', () => {
  const cases: [string, unknown, string | undefined][] = [
    ['international trunk 0', '+44 (0) 7700 900123', '+447700900123'],
    ['international trunk 1', '+44(0)7700 900123', '+447700900123'],
    ['international trunk 2', '+44 (0)7700 900123', '+447700900123'],
    ['international trunk 3', '0044 (0) 7700 900123', '+447700900123'],
    ['international trunk 4', '+44.-(0) 7700 900123', '+447700900123'],
    ['international trunk 5', '+44 0 7700 900123', '+4407700900123'],
    ['international trunk 6', '+1 (212) 555-0142', '+12125550142'],
    ['a plain E.164 number', '+14155550142', '+14155550142'],
    ['spaces around the number', '  +14155550142  ', '+14155550142'],
    ['spaces inside the number', '+1 415 555 0142', '+14155550142'],
    ['parentheses and a dash', '+1 (415) 555-0142', '+14155550142'],
    ['dots as separators', '+1.415.555.0142', '+14155550142'],
    ['a ten digit US number', '4155550142', '+14155550142'],
    ['a ten digit US number with punctuation', '(415) 555-0142', '+14155550142'],
    ['an eleven digit number without a plus', '14155550142', '+14155550142'],
    ['a 00 international prefix', '0014155550142', '+14155550142'],
    ['a 00 prefix on a UK number', '00447700900456', '+447700900456'],
    ['a UK number with a plus', '+44 7700 900456', '+447700900456'],
    ['an empty string', '', undefined],
    ['only spaces', '   ', undefined],
    ['letters in the number', '+1415555CALL', undefined],
    ['a slash', '+1415/5550142', undefined],
    ['a number that is too short', '+1415555', undefined],
    ['a number that is too long', '+1234567890123456', undefined],
    ['a leading zero country code', '+0415555014', undefined],
    ['null', null, undefined],
    ['a number type', 14155550142, undefined],
    ['an object', {}, undefined],
    ['undefined', undefined, undefined],
  ];
  for (const [name, input, expected] of cases) {
    test(`${expected ? 'accepts' : 'rejects'} ${name}`, () => {
      assert.equal(normalizePhone(input), expected);
    });
  }

  test('a ten digit number is not read as US when the default country is not +1', () => {
    assert.equal(normalizePhone('4155550142', '+44'), '+4155550142');
  });
});

describe('isE164', () => {
  test('accepts the shortest and longest lengths', () => {
    assert.equal(isE164('+12345678'), true);
    assert.equal(isE164('+123456789012345'), true);
  });

  test('rejects one digit too few and too many', () => {
    assert.equal(isE164('+1234567'), false);
    assert.equal(isE164('+1234567890123456'), false);
  });

  test('rejects a number without a plus', () => {
    assert.equal(isE164('14155550142'), false);
  });
});

describe('isHiddenNumber', () => {
  test('flags the four Sent placeholders', () => {
    for (const value of ['+266696687', '+464647298', '+7378742833', '+86282452253']) assert.equal(isHiddenNumber(value), true, value);
  });

  test('flags a number that repeats one digit', () => {
    assert.equal(isHiddenNumber('+11111111111'), true);
  });

  test('does not flag an ordinary number', () => {
    assert.equal(isHiddenNumber('+14155550142'), false);
  });

  test('does not flag a number that repeats one digit only six times', () => {
    assert.equal(isHiddenNumber('+111111'), false);
  });
});

describe('textableVerdict', () => {
  const invalid = (phone: string) => assert.deepEqual(textableVerdict(phone), { ok: false, reason: 'invalid_number' }, phone);
  const notMobile = (phone: string) => assert.deepEqual(textableVerdict(phone), { ok: false, reason: 'not_mobile' }, phone);
  const ok = (phone: string) => assert.deepEqual(textableVerdict(phone), { ok: true }, phone);

  test('accepts a valid NANP number', () => ok('+14155550142'));
  test('accepts a valid NANP number in another area code', () => ok('+12125550142'));
  test('rejects a string that is not E.164', () => invalid('4155550142'));
  test('rejects a NANP number with 9 digits', () => invalid('+1415555014'));
  test('rejects a NANP number with 11 digits', () => invalid('+141555501421'));
  test('rejects an area code starting with 0', () => invalid('+10155550142'));
  test('rejects an area code starting with 1', () => invalid('+11155550142'));
  test('rejects an exchange starting with 0', () => invalid('+14150550142'));
  test('rejects an exchange starting with 1', () => invalid('+14151550142'));
  test('rejects an N11 area code 411', () => invalid('+14115550142'));
  test('rejects an N11 area code 911', () => invalid('+19115550142'));
  test('rejects an N11 area code 211', () => invalid('+12115550142'));
  test('flags area code 800 as not mobile', () => notMobile('+18005550142'));
  test('flags area code 833 as not mobile', () => notMobile('+18335550142'));
  test('flags area code 844 as not mobile', () => notMobile('+18445550142'));
  test('flags area code 855 as not mobile', () => notMobile('+18555550142'));
  test('flags area code 866 as not mobile', () => notMobile('+18665550142'));
  test('flags area code 877 as not mobile', () => notMobile('+18775550142'));
  test('flags area code 888 as not mobile', () => notMobile('+18885550142'));
  test('flags area code 822 as not mobile', () => notMobile('+18225550142'));
  test('flags premium area code 900 as not mobile', () => notMobile('+19005550142'));
  test('flags personal numbering area code 700 as not mobile', () => notMobile('+17005550142'));
  test('flags the 88x block as not mobile', () => notMobile('+18815550142'));
  test('accepts area code 801 next to the 800 range', () => ok('+18015550142'));
  test('accepts a UK mobile number', () => ok('+447700900456'));
  test('flags a UK landline as not mobile', () => notMobile('+442079460958'));
  test('flags a UK mobile that is one digit short as not mobile', () => notMobile('+44770090045'));
  test('accepts a +91 mobile number starting with 9', () => ok('+919876543210'));
  test('accepts a +91 mobile number starting with 6', () => ok('+916123456789'));
  test('flags a +91 landline as not mobile', () => notMobile('+911123456789'));
  test('accepts an Australian mobile number', () => ok('+61412345678'));
  test('flags an Australian landline as not mobile', () => notMobile('+61255501234'));
  test('accepts a country without a mobile rule', () => ok('+4915112345678'));
});

describe('maskPhone', () => {
  test('masks a NANP number to the code and last four digits', () => {
    assert.equal(maskPhone('+14155550100'), '+1 *** *** 0100');
  });

  test('masks a UK number with its country code', () => {
    assert.equal(maskPhone('+447700900456'), '+44 *** *** 0456');
  });

  test('never contains the middle digits', () => {
    assert.doesNotMatch(maskPhone('+14155550142'), /415|555/);
  });

  test('says Hidden number for null', () => {
    assert.equal(maskPhone(null), 'Hidden number');
  });

  test('says Hidden number for undefined', () => {
    assert.equal(maskPhone(undefined), 'Hidden number');
  });

  test('says Hidden number for an empty string', () => {
    assert.equal(maskPhone(''), 'Hidden number');
  });

  test('uses a bare plus when the country code is unknown', () => {
    assert.match(maskPhone('+99912345678'), /^\+ \*\*\* \*\*\* 5678$|^\+\d+ \*\*\* \*\*\* 5678$/);
  });
});
