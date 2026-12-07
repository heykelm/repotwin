import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discounted } from '../src/coupon.mjs';
import { tax } from '../src/tax.mjs';
import { subtotal } from '../src/cart.mjs';
test('coupon rounding',()=>assert.equal(discounted(333,10),300));
test('tax rounding',()=>assert.equal(tax(101,5),5));
test('quantity validation',()=>assert.throws(()=>subtotal({quantity:0,unitCents:20})));
