import app from './app.js';
import { env, isProd, otpEchoMobiles } from './config/env.js';
import { prisma } from './db/prisma.js';
import { startExpireUnpaidJob } from './jobs/expireUnpaid.js';

// Safety net: any BigInt that slips into a JSON response serialises as paise
// instead of crashing the request. Serialisers still convert to rupees explicitly.
BigInt.prototype.toJSON = function toJSON() { return Number(this); };

await prisma.$connect();
startExpireUnpaidJob();

// Loud and every single boot: with this on, anyone who knows a mobile number
// can sign in as it, because the code comes back in the response instead of an
// SMS. It exists so the app can be tested before DLT approval, and it has to go
// off the day real SMS is live.
if (env.DEV_OTP_ECHO) {
  const testers = otpEchoMobiles.size;
  console.warn(
    isProd
      ? `\n*** DEV_OTP_ECHO is ON in production: OTPs come back on screen for the ${testers} ` +
        'tester number(s) in OTP_ECHO_MOBILES only. Every other number needs real SMS. ***'
      : '\n*** DEV_OTP_ECHO is ON: OTPs are returned to the caller. ***',
  );
  if (env.SMS_DRIVER !== 'console') {
    console.warn(
      `*** SMS_DRIVER is "${env.SMS_DRIVER}", so every code is ALSO sent as a real ` +
      'SMS and charged. ***\n',
    );
  } else {
    console.warn('');
  }
}
if (isProd && env.SMS_DRIVER === 'console') {
  console.warn(
    '*** SMS_DRIVER=console in production: customers receive no OTP and cannot sign in. ' +
    'Set SMS_DRIVER=2factor (or msg91) with its key. ***',
  );
}

const server = app.listen(env.PORT, '0.0.0.0', () => {
  console.log(`SPOCART API listening on http://0.0.0.0:${env.PORT} (${env.NODE_ENV})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.close();
    await prisma.$disconnect();
    process.exit(0);
  });
}
