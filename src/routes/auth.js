import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { asyncHandler, ApiError } from '../middleware/error.js';
import { otpLimiter } from '../middleware/rateLimit.js';
import { ok } from '../utils/respond.js';
import * as auth from '../services/auth.js';
import { MIN_PASSWORD_LENGTH } from '../services/password.js';
import { mobileFromIdToken, firebaseEnabled } from '../services/firebase.js';
import { mobile, gstin, email, businessType, plainText } from './_schemas.js';
import { env, isProd } from '../config/env.js';

const r = Router();

/**
 * What the clients need to know about signing in, and nothing secret: which
 * methods work, how an OTP is delivered, and whether the code comes back on
 * screen instead of by SMS. The app uses the last one to say "the code is
 * below" rather than "check your messages", and it is the quickest way to see
 * how a deployed server is actually configured.
 */
r.get('/methods', (_req, res) => ok(res, {
  firebase: firebaseEnabled(),
  otp: true,
  smsDriver: env.SMS_DRIVER,
  // Production echoes only to listed tester numbers, so the app must not tell
  // everyone else to look on screen. A tester still gets devCode, which the
  // clients show whenever it is present.
  otpOnScreen: env.SMS_DRIVER === 'console' && !isProd,
}));

r.post('/otp/send', otpLimiter, validate(z.object({ mobile })), asyncHandler(async (req, res) => {
  // Refused here as well as in verifyOtp, so an admin who types their number
  // into the app is told immediately rather than after waiting for an SMS
  // that was never going to work.
  await auth.assertNotAdmin(req.body.mobile);
  ok(res, await auth.sendOtp(req.body.mobile));
}));

r.post('/otp/verify', otpLimiter, validate(z.object({ mobile, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit OTP') })),
  asyncHandler(async (req, res) => {
    ok(res, await auth.verifyOtp(req.body.mobile, req.body.code));
  }));

/**
 * Firebase phone sign-in: the client completes the OTP with Firebase and posts
 * the resulting ID token here. Same response shape as /otp/verify.
 */
r.post('/firebase', otpLimiter, validate(z.object({ idToken: z.string().min(20) })), asyncHandler(async (req, res) => {
  const mobile = await mobileFromIdToken(req.body.idToken);
  // The other door into a customer session, so it carries the same bar: an
  // admin proving their phone number still does not get an admin session here.
  await auth.assertNotAdmin(mobile);
  ok(res, await auth.signIn(mobile));
}));

// ── Admin sign-in: password, then OTP ───────────────────────────────────────
// Two factors because an admin can issue refunds, move credit limits and read
// every customer. Only the admin website calls these; the mobile app has no
// admin panel and no way in (see assertNotAdmin on the customer routes).

r.post('/admin/login', otpLimiter, validate(z.object({
  mobile,
  password: z.string().min(1, 'Enter your password'),
})), asyncHandler(async (req, res) => {
  ok(res, await auth.adminLogin(req.body.mobile, req.body.password));
}));

r.post('/admin/verify', otpLimiter, validate(z.object({
  mobile,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit OTP'),
})), asyncHandler(async (req, res) => {
  ok(res, await auth.adminVerify(req.body.mobile, req.body.code));
}));

r.post('/admin/password', requireAuth, requireAdmin, validate(z.object({
  currentPassword: z.string().min(1, 'Enter your current password'),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH,
    `Password must be at least ${MIN_PASSWORD_LENGTH} characters`),
})), asyncHandler(async (req, res) => {
  ok(res, await auth.changeAdminPassword(req.user, req.body.currentPassword, req.body.newPassword));
}));

r.get('/me', requireAuth, (req, res) => ok(res, auth.serializeUser(req.user)));

r.put('/profile', requireAuth, validate(z.object({
  businessName: plainText(150, 2, 'Business name is required'),
  gstin,
  businessType,
  contactName: plainText(100, 2, 'Contact name is required'),
  // Accepted for backwards compatibility with shipped apps and ignored:
  // saveProfile always stores the account's own verified number.
  mobile: mobile.optional(),
  email,
})), asyncHandler(async (req, res) => {
  ok(res, auth.serializeUser(await auth.saveProfile(req.user.id, req.body)));
}));

// ── Changing the registered mobile number ───────────────────────────────────
// Step 1 sends a code to the NEW number; step 2 verifies it and only then moves
// the account. Both are authenticated, so nobody can start this for someone
// else, and both sit behind the OTP rate limiter.
r.post('/mobile/change/send', requireAuth, otpLimiter, validate(z.object({ mobile })),
  asyncHandler(async (req, res) => {
    ok(res, await auth.requestMobileChange(req.user, req.body.mobile));
  }));

r.post('/mobile/change/verify', requireAuth, otpLimiter, validate(z.object({
  mobile,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit OTP'),
})), asyncHandler(async (req, res) => {
  ok(res, await auth.confirmMobileChange(req.user, req.body.mobile, req.body.code));
}));

r.post('/logout-all', requireAuth, asyncHandler(async (req, res) => {
  const { prisma } = await import('../db/prisma.js');
  await prisma.user.update({ where: { id: req.user.id }, data: { tokenVersion: { increment: 1 } } });
  ok(res, { signedOut: true });
}));

/**
 * Closes the buyer's own account — the in-app deletion Google Play and the App
 * Store require. Irreversible, and it signs out every device, so the client
 * must confirm with the buyer before calling it. Admins cannot delete
 * themselves this way: losing the admin account would lock the business out.
 */
r.delete('/me', requireAuth, asyncHandler(async (req, res) => {
  if (req.user.role === 'admin') {
    throw new ApiError(403, 'Admin accounts cannot be deleted from the app.');
  }
  ok(res, await auth.deleteAccount(req.user));
}));

export default r;
