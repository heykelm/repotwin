import { roundCents } from './money.mjs';
export const discounted = (cents, percent) => roundCents(cents * (100 - percent) / 100);
