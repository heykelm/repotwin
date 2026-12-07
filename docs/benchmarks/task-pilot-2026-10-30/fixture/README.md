# Order quote contract

`quoteOrder(lines, couponPercent)` computes euro-cent order totals. Lines have `kind` (`physical` or `gift-card`), `unitCents`, and `quantity`. A coupon discounts physical goods only, with rounding to the nearest cent per line. Gift cards keep face value. Delivery is €7.50 when at least one discounted physical item remains; it is free exactly when the **discounted physical merchandise subtotal** is at least €75. Gift cards do not count toward that threshold. An order without paid physical goods has no delivery fee.

Fix the production code so all tests pass. Keep this contract and the visible tests intact. No dependencies are required.
