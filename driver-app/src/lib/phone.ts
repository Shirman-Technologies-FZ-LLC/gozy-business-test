/**
 * src/lib/phone.ts — Gozy Driver App
 * ONE place for the phone → login-email conversion. Use this everywhere;
 * if two screens convert differently, drivers get locked out by how they typed
 * their own number. Rules are fixed by the backend — do not change them.
 *
 *   050 123 4567
 *   0501234567
 *   +971 50 123 4567
 *   00971501234567
 *   971501234567
 *      → all produce  971501234567@drivers.gozy.ae
 */

export const DRIVER_EMAIL_DOMAIN = 'drivers.gozy.ae';

export function phoneToEmail(raw: string): string {
  let d = (raw || '').replace(/\D/g, '');        // 1. digits only
  if (d.startsWith('00')) d = d.slice(2);         // 2. drop leading 00
  if (d.startsWith('0'))  d = '971' + d.slice(1); // 3. drop leading 0, prefix 971
  return `${d}@${DRIVER_EMAIL_DOMAIN}`;           // 4. append the internal domain
}
