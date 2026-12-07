import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db/prisma.js';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { asyncHandler } from '../middleware/error.js';
import { ok } from '../utils/respond.js';

//==============================================================================
// Cart — one cart per account, shared by the app and the website.
//   GET /cart  → [{ productId, size, quantity }]
//   PUT /cart  { items: [{ productId, size?, quantity }] } → replaces the cart
// Clients send the whole cart after every change; the last save wins.
//==============================================================================

const MAX_QTY = 100000;

const line = z.object({
  productId: z.string().trim().min(1).max(100),
  size: z.string().trim().max(30).nullish(),
  quantity: z.number().int().min(1).max(MAX_QTY),
});
const body = z.object({ items: z.array(line).max(200) });

const r = Router();
r.use(requireAuth);

async function readCart(userId) {
  const rows = await prisma.cartItem.findMany({ where: { userId }, orderBy: { position: 'asc' } });
  return rows.map((i) => ({ productId: i.productId, size: i.size || null, quantity: i.quantity }));
}

r.get('/', asyncHandler(async (req, res) => ok(res, await readCart(req.user.id))));

r.put('/', validate(body), asyncHandler(async (req, res) => {
  const userId = req.user.id;

  // The same product + size twice becomes one line with the quantities added.
  const merged = new Map();
  for (const l of req.body.items) {
    const size = l.size || '';
    const key = `${l.productId}#${size}`;
    const qty = Math.min(MAX_QTY, (merged.get(key)?.quantity || 0) + l.quantity);
    merged.set(key, { productId: l.productId, size, quantity: qty });
  }

  // A product that was deleted or hidden is dropped quietly, so one old line
  // never blocks the rest of the cart from saving.
  const wanted = [...merged.values()];
  const live = await prisma.product.findMany({
    where: { id: { in: wanted.map((l) => l.productId) }, active: true },
    select: { id: true },
  });
  const liveIds = new Set(live.map((p) => p.id));
  const rows = wanted
    .filter((l) => liveIds.has(l.productId))
    .map((l, position) => ({ userId, ...l, position }));

  await prisma.$transaction([
    prisma.cartItem.deleteMany({ where: { userId } }),
    prisma.cartItem.createMany({ data: rows }),
  ]);
  ok(res, await readCart(userId));
}));

export default r;
