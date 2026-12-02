import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

const unavailable = () => Object.assign(new Error('MorphX could not send a verification email. Please try again later.'), { status: 503 });

export function createMorphXEmail({ key = process.env.MORPHX_RESEND_API_KEY, from = process.env.MORPHX_EMAIL_FROM, secret = process.env.MORPHX_EMAIL_CODE_SECRET, fetchImpl = fetch } = {}) {
  if (!key && !from && !secret) return null;
  if (!key || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(from || '') || !/^[a-f0-9]{64}$/i.test(secret || '')) {
    throw new Error('MorphX email requires MORPHX_RESEND_API_KEY, MORPHX_EMAIL_FROM, and a 32-byte hex MORPHX_EMAIL_CODE_SECRET.');
  }
  return {
    secret,
    async send(email, code) {
      try {
        const response = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'MorphX <' + from + '>', to: [email], subject: 'Your MorphX verification code',
            text: 'Your MorphX verification code is ' + code + '. It expires in 10 minutes. If you did not request it, you can ignore this email.'
          })
        });
        if (!response.ok) throw unavailable();
      } catch { throw unavailable(); }
    }
  };
}

export const newEmailCode = () => String(randomInt(100000, 1000000));
export const emailCodeDigest = (secret, flowId, code) =>
  createHmac('sha256', secret).update(flowId + ':' + code).digest('hex');

export function matchesEmailCode(secret, flowId, code, expected) {
  return /^[a-f0-9]{64}$/.test(expected || '') &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(emailCodeDigest(secret, flowId, code), 'hex'));
}
