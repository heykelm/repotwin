import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invoice } from '../src/invoice.mjs';
const line = (unitCents,rate=20) => ({unitCents,rate,quantity:1});
test('coupon adjusts taxable goods',()=>assert.deepEqual(invoice({lines:[line(10000)],couponPercent:10,deliveryCents:500}),{net:9000,tax:1800,total:11300}));
test('mixed rates without coupon',()=>assert.deepEqual(invoice({lines:[line(1000,20),line(2000,5)]}),{net:3000,tax:300,total:3300}));
test('full coupon removes goods tax',()=>assert.equal(invoice({lines:[line(1000)],couponPercent:100,deliveryCents:300}).total,300));
