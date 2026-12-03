import { isIP } from 'node:net';
import {
  clientIp,
  json,
  newOtpCode,
  newOtpToken,
  rateLimit,
  readBody,
  refreshSignupOtp,
  requireEnv,
  storeOtp
} from './_lib.js';
import { validateSignupPayload } from './_signup-validation.js';

export const config = { maxDuration: 20 };

async function verifyTurnstile(token, ip) {
  const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) throw new Error('Turnstile is not configured');

  const body = new URLSearchParams({ secret, response: token });
  if (isIP(ip)) body.set('remoteip', ip);
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(5_000)
  });
  if (!response.ok) throw new Error('Turnstile verification is unavailable');

  const result = await response.json();
  return result?.success === true && result.action === 'signup' && result.hostname === 'signup.sofy.fr';
}

function smsRecipient(phone) {
  return String(phone || '').replace(/\D/g, '');
}

async function sendOtpSms({ to, code }) {
  const response = await fetch('https://api.sofy.fr/v2/sms', {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${requireEnv('SOFY_V2_API_KEY')}`
    },
    body: JSON.stringify({
      from: process.env.SIGNUP_OTP_SMS_FROM || 'SOFY',
      to: `+${to}`,
      body: `Votre code de validation Sofy est ${code}. Il expire dans 10 minutes.`,
      shortenUrls: false,
      isTransactional: true
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || data.message || data.detail || `Sofy SMS HTTP ${response.status}`);
  }
  return data;
}

async function pushPendingSignup(payload) {
  const url = requireEnv('SOFY_SCRAP_HOTLEAD_URL');
  const token = requireEnv('SIGNUP_HOTLEAD_TOKEN');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sofy-Signup-Token': token
    },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || data.erreur || data.detail || `Sofy Scrap HTTP ${response.status}`);
  }
  return data;
}

async function capture(name, promise) {
  try {
    return { name, ok: true, value: await promise };
  } catch (error) {
    return { name, ok: false, error };
  }
}

function smsErrorMessage(error) {
  const message = String(error?.message || '');
  if (/please provide a mobile phone number as ['"]to['"] parameter/i.test(message)) {
    return 'Veuillez renseigner un numéro de téléphone mobile valide.';
  }
  return message;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });

  let body;
  try {
    body = await readBody(req);
  } catch (_) {
    return json(res, 400, { error: 'Invalid JSON body' });
  }

  const ip = clientIp(req);
  const ipLimit = await rateLimit(`otp:ip:${ip}`, 12, 60 * 60);
  if (!ipLimit.ok) return json(res, 429, { error: 'Trop de demandes de code.', retry_after: ipLimit.retryAfter });

  const { errors, normalized, status } = await validateSignupPayload(body);
  if (errors.length) return json(res, status, { error: 'Validation failed', errors });

  const resend = body.otp_token !== undefined;
  const expiredSession = () => json(res, 410, {
    code: 'OTP_SESSION_EXPIRED',
    error: 'La session SMS a expiré. Demandez un nouveau code.'
  });
  if (resend) {
    if (typeof body.otp_token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(body.otp_token)) return expiredSession();
  } else {
    const turnstileToken = body['cf-turnstile-response'];
    const captchaError = 'La vérification de sécurité a échoué. Veuillez réessayer.';
    if (typeof turnstileToken !== 'string' || !turnstileToken.trim() || turnstileToken.length > 2048) {
      return json(res, 403, { error: captchaError });
    }
    try {
      if (!await verifyTurnstile(turnstileToken, ip)) return json(res, 403, { error: captchaError });
    } catch (_) {
      return json(res, 503, { error: 'La vérification de sécurité est momentanément indisponible. Veuillez réessayer.' });
    }
  }

  const token = resend ? body.otp_token : newOtpToken();
  const to = smsRecipient(normalized.phone);
  if (!to) return json(res, 400, { error: 'Numéro de téléphone invalide.' });

  try {
    const identity = { token, email: normalized.email, phone: normalized.phone };
    const code = resend ? await refreshSignupOtp(identity) : newOtpCode();
    if (!code) return expiredSession();

    const phoneLimit = await rateLimit(`otp:phone:${normalized.phone}`, 20, 60 * 60);
    if (!phoneLimit.ok) return json(res, 429, { error: 'Trop de demandes pour ce numéro.', retry_after: phoneLimit.retryAfter });
    if (!resend) await storeOtp({ ...identity, code, turnstileVerified: true });

    const smsResult = await capture('SMS', sendOtpSms({ to, code }));
    const hotleadResult = await capture('Sofy Scrap', pushPendingSignup({
      ...normalized,
      otp_token: token,
      sms_verification_status: smsResult.ok ? 'pending' : 'not_received',
      sms_verification_reported_at: smsResult.ok ? null : new Date().toISOString(),
      sms_verification_code: smsResult.ok ? null : code
    }));
    if (!hotleadResult.ok) {
      return json(res, 502, {
        error: 'Impossible d’enregistrer la demande.',
        detail: hotleadResult.error.message
      });
    }
    if (!smsResult.ok) {
      return json(res, 200, {
        ok: true,
        otp_token: token,
        signup_reference: token,
        expires_in: 10 * 60,
        sms_sent: false,
        signup_recorded: true
      });
    }
    return json(res, 200, {
      ok: true,
      otp_token: token,
      signup_reference: token,
      expires_in: 10 * 60,
      sms_sent: true,
      sms_id: smsResult.value.id || null
    });
  } catch (err) {
    return json(res, 502, { error: 'Impossible de préparer la demande.', detail: smsErrorMessage(err) });
  }
}
