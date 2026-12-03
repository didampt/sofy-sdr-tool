import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import test from 'node:test';

// Exercise handlers without production database, SMS, Slack or account writes.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
process.env.SOFY_V2_API_KEY = 'test-key';
process.env.SOFY_SCRAP_HOTLEAD_URL = 'https://sdr.example/intake';
process.env.SIGNUP_HOTLEAD_TOKEN = 'test-token';
process.env.TURNSTILE_SECRET_KEY = 'test-turnstile-secret';
const otpHandler = (await import('../api/signup-otp.js')).default;
const signupHandler = (await import('../api/signup.js')).default;
const { storeOtp } = await import('../api/_lib.js');
const siteverify = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const validTurnstile = { success: true, action: 'signup', hostname: 'signup.sofy.fr' };
const payload = {
  first_name: 'Test', last_name: 'Signup', email: 'otp-test@example.com',
  phone: '+33612345678', country: 'France', country_code: 'FR',
  fonction: 'Direction', password: 'Example-Test123!', cgv_accepted: true,
  'cf-turnstile-response': 'test-turnstile-token',
  company: { name: 'Test', siret: '12345678901234', secteur: 'Commerce' }
};
let requestNumber = 0;
async function call(handler, body, ip = `otp-test-${++requestNumber}`) {
  const headers = {};
  const res = { setHeader(name, value) { headers[name] = value; }, end(value) { this.body = JSON.parse(value); } };
  await handler({ method: 'POST', body, headers: {}, socket: { remoteAddress: ip } }, res);
  return { status: res.statusCode, body: res.body, headers };
}
function reply(body, status = 200) { return new Response(JSON.stringify(body), { status }); }

function dnsError(code) {
  return Object.assign(new Error(code), { code });
}

test('signup rejects disposable and non-mail domains before sending SMS or provisioning', async t => {
  const lookupMx = t.mock.method(Resolver.prototype, 'resolveMx', async domain => {
    if (domain === 'example.com') return [{ exchange: '', priority: 0 }];
    if (domain === 'missing.invalid') throw dnsError('ENOTFOUND');
    if (domain === 'no-mail.example' || domain === 'implicit-mx.example') throw dnsError('ENODATA');
    if (domain === 'unavailable.example') throw dnsError('ETIMEOUT');
    assert.fail(`Unexpected MX query for ${domain}`);
  });
  t.mock.method(Resolver.prototype, 'resolve4', async () => { throw dnsError('ENODATA'); });
  t.mock.method(Resolver.prototype, 'resolve6', async domain => {
    if (domain === 'implicit-mx.example') return ['2001:db8::1'];
    throw dnsError('ENODATA');
  });
  const fetchMock = t.mock.method(globalThis, 'fetch', async url => reply(url === siteverify ? validTurnstile : { ok: true }));

  for (const [email, message] of [
    [' Test@MAILINATOR.COM ', /temporaires/],
    ['test@sub.mailinator.com', /temporaires/],
    ['test@ｍailinator.com', /temporaires/],
    ['test@yopmail.com', /temporaires/],
    ['test@invalid..com', /email valide/]
  ]) {
    const result = await call(otpHandler, { ...payload, email });
    assert.equal(result.status, 400, email);
    assert.equal(result.body.errors.length, 1);
    assert.match(result.body.errors[0], message);
  }
  assert.equal(lookupMx.mock.callCount(), 0);

  for (const [email, status, message] of [
    ['test@mailinator.com', 400, /temporaires/],
    ['test@example.com', 400, /ne peut pas recevoir/],
    ['test@missing.invalid', 400, /ne peut pas recevoir/],
    ['test@no-mail.example', 400, /ne peut pas recevoir/],
    ['test@unavailable.example', 503, /momentanément indisponible/]
  ]) {
    const input = { ...payload, email };
    for (const [handler, body] of [
      [otpHandler, input],
      [signupHandler, input],
      [signupHandler, { ...input, sms_verification_status: 'not_received' }]
    ]) {
      const result = await call(handler, body);
      assert.equal(result.status, status, email);
      assert.equal(result.body.errors.length, 1);
      assert.match(result.body.errors[0], message);
    }
  }
  assert.equal(fetchMock.mock.callCount(), 0);

  const result = await call(otpHandler, { ...payload, email: 'test@implicit-mx.example' });
  assert.equal(result.status, 200);
  assert.equal(result.body.sms_sent, true);
});

test('Turnstile gates the first SMS and resends require the same verified signup session', async t => {
  t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'mx.example.com', priority: 10 }]);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const ip = '192.0.2.10';
  let smsCalls = 0;
  const smsCodes = [];
  let intakeCalls = 0;
  let tokenRedeemed = false;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === siteverify) {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('secret'), 'test-turnstile-secret');
      assert.equal(options.body.get('remoteip'), ip);
      switch (options.body.get('response')) {
        case 'wrong-action': return reply({ ...validTurnstile, action: 'contact' });
        case 'wrong-host': return reply({ ...validTurnstile, hostname: 'other.example' });
        case 'unavailable': return reply({}, 503);
        case 'fresh':
          if (!tokenRedeemed) {
            tokenRedeemed = true;
            return reply(validTurnstile);
          }
          return reply({ success: false, 'error-codes': ['timeout-or-duplicate'] });
        default: return reply({ success: false });
      }
    }
    if (url === 'https://api.sofy.fr/v2/sms') {
      smsCalls++;
      smsCodes.push(JSON.parse(options.body).body.match(/\b\d{6}\b/)[0]);
      return reply({ id: 'sms-test' });
    }
    assert.equal(url, process.env.SOFY_SCRAP_HOTLEAD_URL);
    assert.equal(JSON.parse(options.body)['cf-turnstile-response'], undefined);
    intakeCalls++;
    return reply({ ok: true });
  });
  const send = token => call(otpHandler, { ...payload, 'cf-turnstile-response': token }, ip);

  assert.equal((await send(undefined)).status, 403);
  assert.equal((await send('a'.repeat(2049))).status, 403);
  assert.equal(fetchMock.mock.callCount(), 0);
  for (const token of ['invalid', 'wrong-action', 'wrong-host']) {
    assert.equal((await send(token)).status, 403);
  }
  assert.equal((await send('unavailable')).status, 503);
  assert.equal(smsCalls, 0);
  assert.equal(intakeCalls, 0);

  const accepted = await send('fresh');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.sms_sent, true);
  assert.equal((await send('fresh')).status, 403);
  assert.equal(smsCalls, 1);
  assert.equal(intakeCalls, 1);

  const resend = (changes = {}) => call(otpHandler, {
    ...payload, 'cf-turnstile-response': undefined, otp_token: accepted.body.otp_token, ...changes
  });
  const beforeResends = fetchMock.mock.callCount();
  assert.equal((await resend({ otp_token: 'a'.repeat(32) })).status, 410);
  assert.equal((await resend({ email: 'another@example.com' })).status, 410);
  assert.equal((await resend({ phone: '+33687654321' })).status, 410);

  const legacyToken = 'b'.repeat(32);
  await storeOtp({ token: legacyToken, code: '123456', email: payload.email, phone: payload.phone });
  assert.equal((await resend({ otp_token: legacyToken })).status, 410);
  const legacySignup = { ...payload, 'cf-turnstile-response': undefined, otp_token: legacyToken, otp_code: '123456' };
  assert.equal((await call(signupHandler, legacySignup)).status, 401);
  assert.equal((await call(signupHandler, { ...legacySignup, sms_verification_status: 'not_received' })).status, 401);
  assert.equal(fetchMock.mock.callCount(), beforeResends);

  now += 60_000;
  const resent = await resend();
  assert.equal(resent.status, 200);
  assert.equal(resent.body.otp_token, accepted.body.otp_token);
  assert.equal(resent.body.signup_reference, accepted.body.signup_reference);
  assert.equal(smsCodes[1], smsCodes[0]);
  assert.equal(fetchMock.mock.callCount(), beforeResends + 2);

  now += 600_000;
  const expired = await resend();
  assert.equal(expired.status, 410);
  assert.equal(expired.body.code, 'OTP_SESSION_EXPIRED');
  assert.equal(smsCalls, 2);
  assert.equal(intakeCalls, 2);
});

test('OTP status follows sending and explicit manual review', async t => {
  t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'mx.example.com', priority: 10 }]);
  const originalFetch = globalThis.fetch;
  let smsFails = false;
  let intakeFails = false;
  let backendCalls = 0;
  let sentCode;
  const records = [];
  globalThis.fetch = async (url, options) => {
    if (url === siteverify) return reply(validTurnstile);
    const body = JSON.parse(options.body);
    if (url === 'https://api.sofy.fr/v2/sms') {
      sentCode = body.body.match(/\b\d{6}\b/)[0];
      return smsFails ? reply({ error: 'Unavailable' }, 503) : reply({ id: 'sms-test' });
    }
    if (url === process.env.SOFY_SCRAP_HOTLEAD_URL) {
      records.push(body);
      return intakeFails ? reply({ error: 'Unavailable' }, 503) : reply({ ok: true });
    }
    backendCalls++;
    return reply({ user_id: 'test-user', organization_id: 'test-org' });
  };
  try {
    let challenge;
    await t.test('successful sending records pending with no missing-code claim', async () => {
      challenge = await call(otpHandler, payload);
      assert.equal(challenge.status, 200);
      assert.equal(challenge.body.sms_sent, true);
      assert.equal(records.at(-1).sms_verification_status, 'pending');
      assert.equal(records.at(-1).sms_verification_code, null);
      assert.equal(records.at(-1).sms_verification_reported_at, null);
    });
    await t.test('explicit missing-code report updates the same signup without creating an account', async () => {
      const result = await call(signupHandler, {
        ...payload, otp_token: challenge.body.otp_token,
        signup_reference: 'unrelated-record', sms_verification_status: 'not_received'
      });
      assert.equal(result.status, 202);
      assert.match(result.body.conversion.id, /^[a-f0-9]{64}$/);
      assert.notEqual(result.body.conversion.id, challenge.body.otp_token);
      assert.ok(result.body.hubspot);
      assert.equal(records.at(-1).otp_token, challenge.body.signup_reference);
      assert.equal(records.at(-1).sms_verification_status, 'not_received');
      assert.equal(records.at(-1).sms_verification_code, sentCode);
      assert.equal(backendCalls, 0);
      const count = records.length;
      const replay = await call(signupHandler, {
        ...payload, otp_token: challenge.body.otp_token, sms_verification_status: 'not_received'
      });
      assert.equal(replay.status, 401);
      assert.equal(replay.body.conversion, undefined);
      assert.equal(records.length, count);
    });
    await t.test('a send failure still records the manual-review warning', async () => {
      const issued = await call(otpHandler, payload);
      assert.equal(issued.status, 200);
      smsFails = true;
      const result = await call(otpHandler, {
        ...payload, 'cf-turnstile-response': undefined, otp_token: issued.body.otp_token
      });
      assert.equal(result.body.sms_sent, false);
      assert.equal(records.at(-1).sms_verification_status, 'not_received');
      assert.equal(records.at(-1).sms_verification_code, sentCode);
      assert.equal(records.at(-1).otp_token, issued.body.signup_reference);
    });
    await t.test('failed manual-review persistence returns no conversion', async () => {
      smsFails = false;
      const input = { ...payload, email: 'manual-failure@example.com' };
      const challenge = await call(otpHandler, input);
      assert.equal(challenge.status, 200);
      intakeFails = true;
      const result = await call(signupHandler, {
        ...input, otp_token: challenge.body.otp_token,
        signup_reference: challenge.body.signup_reference, sms_verification_status: 'not_received'
      });
      assert.equal(result.status, 502);
      assert.equal(result.body.conversion, undefined);
      assert.equal(backendCalls, 0);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('one signup per IP every five minutes across verified and manual-review submissions', async t => {
  t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'mx.example.com', priority: 10 }]);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const env = ['BACKEND_SIGNUP_URL', 'SOFY_SIGNUP_TOKEN', 'HUBSPOT_API_KEY'];
  const saved = Object.fromEntries(env.map(key => [key, process.env[key]]));
  process.env.BACKEND_SIGNUP_URL = 'https://backend.example/signup';
  process.env.SOFY_SIGNUP_TOKEN = 'test-only';
  delete process.env.HUBSPOT_API_KEY;
  t.after(() => {
    for (const key of env) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  let recordedSignups = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === process.env.SOFY_SCRAP_HOTLEAD_URL) recordedSignups++;
    return reply({ ok: true });
  });

  const code = '123456';
  const verified = { ...payload, otp_token: 'rate-1', otp_code: code };
  const manual = { ...payload, otp_token: 'rate-2', sms_verification_status: 'not_received' };
  const other = { ...manual, otp_token: 'rate-3' };
  for (const input of [verified, manual, other]) {
    await storeOtp({ token: input.otp_token, email: input.email, phone: input.phone, code, turnstileVerified: true });
  }

  const ip = '192.0.2.1';
  const invalid = await call(signupHandler, { ...verified, otp_code: '000000' }, ip);
  assert.equal(invalid.status, 401);

  const requests = [verified, manual];
  const results = await Promise.all(requests.map(input => call(signupHandler, input, ip)));
  const blocked = results.findIndex(result => result.status === 429);
  assert.notEqual(blocked, -1);
  assert.equal(results[1 - blocked].status, blocked === 0 ? 202 : 201);
  assert.equal(results[blocked].headers['Retry-After'], '300');
  assert.equal(results[blocked].body.retry_after, 300);
  assert.equal(recordedSignups, 1);
  assert.equal((await call(signupHandler, other, '192.0.2.2')).status, 202);

  now += 299_000;
  const stillBlocked = await call(signupHandler, requests[blocked], ip);
  assert.equal(stillBlocked.status, 429);
  assert.equal(stillBlocked.body.retry_after, 1);
  now += 1_000;
  const retried = await call(signupHandler, requests[blocked], ip);
  assert.equal(retried.status, blocked === 0 ? 201 : 202);
  assert.equal(recordedSignups, 3);
});

test('Slack distinguishes pending verification and a later missing-code report', async () => {
  const { readFile } = await import('node:fs/promises');
  const vm = await import('node:vm');
  const crypto = await import('node:crypto');
  const source = (await readFile(new URL('../../api/signup-hotlead.js', import.meta.url), 'utf8'))
    .replace(/^import .*;\n/gm, '')
    .replace('export const config', 'const config')
    .replace('export default async function handler', 'async function handler');
  const messages = [];
  const stored = [];
  let result = { ajoute: true, liste_id: 1, cle_fiche: 'test' };
  const context = vm.createContext({
    crypto, Buffer,
    process: { env: { SIGNUP_HOTLEAD_TOKEN: 'test-token', SLACK_WEBHOOK_URL: 'https://slack.example/test' } },
    sql: {}, ensureSchema: async () => {}, encryptSignupProvisioning: () => 'encrypted-test',
    ajouterHotLead: async profile => { stored.push(profile); return result; },
    fetch: async (_url, options) => { messages.push(JSON.parse(options.body).text); }
  });
  vm.runInContext(`${source}\nthis.handler = handler;`, context);
  async function intake(status, code = null) {
    const res = { status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; } };
    await context.handler({ method: 'POST', headers: { 'x-sofy-signup-token': 'test-token' },
      body: { ...payload, sms_verification_status: status, sms_verification_code: code } }, res);
    assert.equal(res.statusCode, 200);
  }
  await intake('pending');
  assert.equal(stored.at(-1).signup.sms_verification_status, 'pending');
  assert.match(messages.at(-1), /Code SMS en attente de validation/);
  assert.doesNotMatch(messages.at(-1), /non reçu|validation manuelle|Code :/);
  result = { ...result, ajoute: false, updated: true, previous_sms_verification_status: 'pending' };
  await intake('not_received', '123456');
  assert.equal(messages.length, 2);
  assert.match(messages.at(-1), /Code SMS non reçu — validation manuelle requise/);
  result.previous_sms_verification_status = 'not_received';
  await intake('not_received', '123456');
  assert.equal(messages.length, 2);
  await intake('verified');
  assert.equal(stored.at(-1).signup.sms_verification_status, 'verified');
  assert.equal(stored.at(-1).signup.sms_verification_code, null);
  assert.equal(messages.length, 2);
});

test('verified signup returns a non-reversible conversion ID only after account creation', async t => {
  t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'mx.example.com', priority: 10 }]);
  const originalFetch = globalThis.fetch;
  const saved = Object.fromEntries(['BACKEND_SIGNUP_URL', 'SOFY_SIGNUP_TOKEN', 'HUBSPOT_API_KEY'].map(key => [key, process.env[key]]));
  process.env.BACKEND_SIGNUP_URL = 'https://backend.example/signup';
  process.env.SOFY_SIGNUP_TOKEN = 'test-only';
  delete process.env.HUBSPOT_API_KEY;
  let sentCode;
  let backendPayload;
  globalThis.fetch = async (url, options) => {
    if (url === siteverify) return reply(validTurnstile);
    const request = JSON.parse(options.body);
    if (url === 'https://api.sofy.fr/v2/sms') {
      sentCode = request.body.match(/\b\d{6}\b/)[0];
      return reply({ id: 'sms-test' });
    }
    if (url === process.env.BACKEND_SIGNUP_URL) {
      backendPayload = request;
      return reply({ user_id: 'test-user', organization_id: 'test-org' });
    }
    return reply({ ok: true });
  };
  try {
    const input = { ...payload, email: 'confirmed@example.com', tracking: { original: { gbraid: 'braid', wbraid: 'web-braid', utm_campaign: 'sms' } } };
    const challenge = await call(otpHandler, input);
    assert.equal(challenge.status, 200);
    const result = await call(signupHandler, {
      ...input, 'cf-turnstile-response': undefined,
      otp_code: sentCode, otp_token: challenge.body.otp_token
    });
    assert.equal(result.status, 201);
    assert.match(result.body.conversion.id, /^[a-f0-9]{64}$/);
    assert.notEqual(result.body.conversion.id, challenge.body.otp_token);
    assert.equal(backendPayload.tracking.original.gbraid, 'braid');
    assert.equal(backendPayload.tracking.original.wbraid, 'web-braid');
    const replay = await call(signupHandler, { ...input, otp_code: sentCode, otp_token: challenge.body.otp_token });
    assert.equal(replay.status, 401);
    assert.equal(replay.body.conversion, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
