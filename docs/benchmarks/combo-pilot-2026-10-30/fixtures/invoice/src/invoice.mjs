import { subtotal } from './cart.mjs';
import { discounted } from './coupon.mjs';
import { tax } from './tax.mjs';
import { delivery } from './delivery.mjs';
export function invoice(order) {
 const lines = order.lines.map(line => { const base = subtotal(line); const net = discounted(base, order.couponPercent ?? 0); return {net, tax: tax(base, line.rate)}; });
 const net = lines.reduce((n,l) => n+l.net,0); const vat = lines.reduce((n,l) => n+l.tax,0);
 return {net, tax:vat, total:net+vat+delivery(order)};
}
