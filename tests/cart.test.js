// Server cart shared by the app and the website. Runs against the local
// Postgres in .env with the seeded catalogue.
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import app from '../src/app.js';
import { prisma } from '../src/db/prisma.js';

async function signIn(mobile) {
  await prisma.otpCode.deleteMany({ where: { mobile } });
  const sent = await request(app).post('/api/v1/auth/otp/send').send({ mobile });
  const res = await request(app).post('/api/v1/auth/otp/verify').send({ mobile, code: sent.body.data.devCode });
  return res.body.data.token;
}

describe('cart sync', () => {
  let a; let b; let products;
  beforeAll(async () => {
    a = await signIn('9876500301');
    b = await signIn('9876500302');
    products = await prisma.product.findMany({ where: { active: true }, take: 2, orderBy: { id: 'asc' } });
  });

  it('needs a session', async () => {
    expect((await request(app).get('/api/v1/cart')).status).toBe(401);
    expect((await request(app).put('/api/v1/cart').send({ items: [] })).status).toBe(401);
  });

  it('what one device saves, another device reads back', async () => {
    const [p1, p2] = products;
    const put = await request(app).put('/api/v1/cart').set('Authorization', `Bearer ${a}`).send({ items: [
      { productId: p2.id, quantity: 12 },
      { productId: p1.id, size: 'M', quantity: 10 },
      { productId: p2.id, quantity: 3 },               // same line twice → merged
      { productId: 'no-such-product', quantity: 5 },   // gone → dropped quietly
    ] });
    expect(put.status).toBe(200);
    expect(put.body.data).toEqual([
      { productId: p2.id, size: null, quantity: 15 },
      { productId: p1.id, size: 'M', quantity: 10 },
    ]);

    // "Another device" is just another request with the same account.
    const got = await request(app).get('/api/v1/cart').set('Authorization', `Bearer ${a}`);
    expect(got.body.data).toEqual(put.body.data);
  });

  it('carts are private to each account', async () => {
    const got = await request(app).get('/api/v1/cart').set('Authorization', `Bearer ${b}`);
    expect(got.body.data).toEqual([]);
  });

  it('a save replaces the whole cart, and an empty save clears it', async () => {
    const [p1] = products;
    await request(app).put('/api/v1/cart').set('Authorization', `Bearer ${a}`).send({ items: [{ productId: p1.id, quantity: 20 }] });
    let got = await request(app).get('/api/v1/cart').set('Authorization', `Bearer ${a}`);
    expect(got.body.data).toEqual([{ productId: p1.id, size: null, quantity: 20 }]);

    await request(app).put('/api/v1/cart').set('Authorization', `Bearer ${a}`).send({ items: [] });
    got = await request(app).get('/api/v1/cart').set('Authorization', `Bearer ${a}`);
    expect(got.body.data).toEqual([]);
  });

  it('rejects bad quantities', async () => {
    const [p1] = products;
    for (const quantity of [0, -1, 1.5, 100001, '5']) {
      const res = await request(app).put('/api/v1/cart').set('Authorization', `Bearer ${a}`).send({ items: [{ productId: p1.id, quantity }] });
      expect(res.status, String(quantity)).toBe(400);
    }
  });
});
