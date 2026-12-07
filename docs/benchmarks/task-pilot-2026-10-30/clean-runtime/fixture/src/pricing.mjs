export function quoteOrder(lines, couponPercent = 0) {
  if (!Number.isInteger(couponPercent) || couponPercent < 0 || couponPercent > 100) throw new RangeError('Invalid coupon');
  let physicalBeforeDiscount = 0;
  let physicalAfterDiscount = 0;
  let giftCardCents = 0;
  for (const line of lines) {
    if (!Number.isInteger(line.unitCents) || line.unitCents < 0 || !Number.isInteger(line.quantity) || line.quantity < 1) throw new RangeError('Invalid line');
    const amount = line.unitCents * line.quantity;
    if (line.kind === 'physical') {
      physicalBeforeDiscount += amount;
      physicalAfterDiscount += Math.round(amount * (100 - couponPercent) / 100);
    } else if (line.kind === 'gift-card') {
      giftCardCents += amount;
    } else throw new RangeError('Invalid kind');
  }
  const shippingCents = physicalAfterDiscount === 0 ? 0 : physicalBeforeDiscount >= 7500 ? 0 : 750;
  const merchandiseCents = physicalAfterDiscount + giftCardCents;
  return { merchandiseCents, shippingCents, totalCents: merchandiseCents + shippingCents };
}
