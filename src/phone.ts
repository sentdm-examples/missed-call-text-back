import { dialCodeOf } from './dial-codes';

const E164 = /^\+[1-9]\d{7,14}$/;

const HIDDEN_PLACEHOLDERS = new Set(['+266696687', '+464647298', '+7378742833', '+86282452253']);
const NANP_NON_MOBILE_AREA = new Set(['700', '800', '822', '833', '844', '855', '866', '877', '880', '881', '882', '883', '884', '885', '886', '887', '888', '889', '900']);

export const isE164 = (value: string): boolean => E164.test(value);

export function normalizePhone(input: unknown, defaultCountryCode = '+1'): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (trimmed === '' || /[^\d\s()+.-]/.test(trimmed) || trimmed.indexOf('+', 1) > 0) return undefined;
  const international = trimmed.replace(/^((?:\+|00)[1-9]\d{0,2})[\s.-]*\(0\)/, '$1');
  const digits = international.replace(/\D/g, '');
  let candidate: string;
  if (trimmed.startsWith('+')) candidate = `+${digits}`;
  else if (digits.startsWith('00')) candidate = `+${digits.slice(2)}`;
  else if (digits.length === 10 && defaultCountryCode === '+1') candidate = `+1${digits}`;
  else candidate = `+${digits}`;
  return E164.test(candidate) ? candidate : undefined;
}

export const isHiddenNumber = (phone: string): boolean => HIDDEN_PLACEHOLDERS.has(phone) || /^\+(\d)\1{6,}$/.test(phone);

export type TextableVerdict = { ok: true } | { ok: false; reason: 'invalid_number' | 'not_mobile' };

export function textableVerdict(phone: string): TextableVerdict {
  if (!E164.test(phone)) return { ok: false, reason: 'invalid_number' };
  if (phone.startsWith('+1')) {
    const national = phone.slice(2);
    if (national.length !== 10 || !/^[2-9]\d{2}[2-9]\d{6}$/.test(national) || national.slice(1, 3) === '11') return { ok: false, reason: 'invalid_number' };
    if (NANP_NON_MOBILE_AREA.has(national.slice(0, 3))) return { ok: false, reason: 'not_mobile' };
    return { ok: true };
  }
  if (phone.startsWith('+44') && !/^\+447\d{9}$/.test(phone)) return { ok: false, reason: 'not_mobile' };
  if (phone.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(phone)) return { ok: false, reason: 'not_mobile' };
  if (phone.startsWith('+61') && !/^\+614\d{8}$/.test(phone)) return { ok: false, reason: 'not_mobile' };
  return { ok: true };
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return 'Hidden number';
  const code = dialCodeOf(phone);
  return `${code ?? '+'} *** *** ${phone.slice(-4)}`;
}
