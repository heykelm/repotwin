import { roundCents } from './money.mjs';
export const tax = (basis, rate) => roundCents(basis * rate / 100);
