export function subtotal(line) { if (!Number.isInteger(line.quantity) || line.quantity < 1) throw new RangeError('quantity'); return line.unitCents * line.quantity; }
