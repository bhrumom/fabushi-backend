import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { handleAlipayCallback } from '../alipay-login-functions.js';
import { handleAuthProviderBridgeRequest, isFabushiBrowserAlipayState } from '../src/handlers/auth-provider-bridge.js';

assert.equal(isFabushiBrowserAlipayState(`fbs_${'a'.repeat(32)}`), true);
assert.equal(isFabushiBrowserAlipayState('legacy-state'), false);

const baseEnv = {
  AUTH_PROVIDER_BRIDGE_SECRET: 'x'.repeat(48),
  ALIPAY_APP_ID: '2021000000000000',
  ALIPAY_PRIVATE_KEY: 'private',
  ALIPAY_PUBLIC_KEY: 'public',
  ALIPAY_MOBILE_AUTH_REDIRECT_URL: 'https://legacy.example/api/auth/alipay/callback',
};

const unauthorized = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/capabilities',
  method: 'GET',
  request: new Request('https://legacy.example/api/internal/auth-provider/capabilities'),
  env: baseEnv,
});
assert.equal(unauthorized.status, 403);

const headers = { 'X-Fabushi-Auth-Bridge': baseEnv.AUTH_PROVIDER_BRIDGE_SECRET };
const authorized = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/capabilities',
  method: 'GET',
  request: new Request('https://legacy.example/api/internal/auth-provider/capabilities', { headers }),
  env: baseEnv,
});
assert.equal(authorized.status, 200);
assert.deepEqual(await authorized.json(), { ok: true, alipay: true, email: false });

const incompleteEmailEnv = {
  ...baseEnv,
  AUTH_SYSTEM_MAIL_URL: 'https://ai.ombhrum.com/internal/fabushi-mail/v1/send',
};
const incompleteEmailCapabilities = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/capabilities',
  method: 'GET',
  request: new Request('https://legacy.example/api/internal/auth-provider/capabilities', { headers }),
  env: incompleteEmailEnv,
});
assert.deepEqual(await incompleteEmailCapabilities.json(), { ok: true, alipay: true, email: false });

const disabledEmailEnv = {
  ...incompleteEmailEnv,
  AUTH_SYSTEM_MAIL_TOKEN: 'm'.repeat(64),
};
const disabledEmailCapabilities = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/capabilities',
  method: 'GET',
  request: new Request('https://legacy.example/api/internal/auth-provider/capabilities', { headers }),
  env: disabledEmailEnv,
});
assert.deepEqual(await disabledEmailCapabilities.json(), { ok: true, alipay: true, email: false });

const emailEnv = {
  ...disabledEmailEnv,
  AUTH_SYSTEM_MAIL_ENABLED: 'true',
};
const emailCapabilities = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/capabilities',
  method: 'GET',
  request: new Request('https://legacy.example/api/internal/auth-provider/capabilities', { headers }),
  env: emailEnv,
});
assert.deepEqual(await emailCapabilities.json(), { ok: true, alipay: true, email: true });

const originalFetch = globalThis.fetch;
let mailRequest = null;
globalThis.fetch = async (url, init) => {
  mailRequest = { url: String(url), init };
  return new Response(JSON.stringify({ ok: true, provider: 'bhrum2-postfix' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
const emailResponse = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/email/send-registration-code',
  method: 'POST',
  request: new Request('https://legacy.example/api/internal/auth-provider/email/send-registration-code', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'user@example.com', code: '123456' }),
  }),
  env: emailEnv,
});
assert.equal(emailResponse.status, 200);
assert.equal((await emailResponse.json()).provider, 'bhrum2-postfix');
assert.equal(mailRequest.url, emailEnv.AUTH_SYSTEM_MAIL_URL);
assert.equal(mailRequest.init.headers.Authorization, `Bearer ${emailEnv.AUTH_SYSTEM_MAIL_TOKEN}`);
assert.deepEqual(JSON.parse(mailRequest.init.body), {
  email: 'user@example.com',
  subject: 'Fabushi 注册验证码',
  text: '你的 Fabushi 注册验证码是：123456\n\n验证码 10 分钟内有效。如果不是你本人操作，请忽略这封邮件。',
});
globalThis.fetch = originalFetch;

const state = `fbs_${'b'.repeat(32)}`;
const redirect = await handleAuthProviderBridgeRequest({
  pathname: '/api/internal/auth-provider/alipay/authorize',
  method: 'GET',
  request: new Request(`https://legacy.example/api/internal/auth-provider/alipay/authorize?state=${state}`),
  env: baseEnv,
});
assert.equal(redirect.status, 302);
const locationStr = redirect.headers.get('location');
const location = new URL(locationStr);
assert.equal(location.origin + location.pathname, 'https://openauth.alipay.com/oauth2/publicAppAuthorize.htm');
assert.equal(location.searchParams.get('state'), state);
assert.equal(location.searchParams.get('scope'), 'auth_user');
assert.equal(location.searchParams.get('redirect_uri'), baseEnv.ALIPAY_MOBILE_AUTH_REDIRECT_URL);
assert.ok(
  locationStr.indexOf(`state=${state}`) < locationStr.indexOf('redirect_uri='),
  'state must precede redirect_uri per Alipay Open Platform docs',
);

// Generate an ephemeral RSA-2048 keypair at test runtime to exercise real RSA2 signing in handleAlipayExchange.
const { privateKey: rsaPrivPem, publicKey: rsaPubPem } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const alipayExchangeEnv = {
  ...baseEnv,
  ALIPAY_PRIVATE_KEY: rsaPrivPem,
  ALIPAY_PUBLIC_KEY: rsaPubPem,
};

// 1. Exchange MUST succeed when alipay.system.oauth.token verifies open_id and optional alipay.user.info.share returns non-10000
{
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const bodyParams = new URLSearchParams(String(init?.body || ''));
    const method = bodyParams.get('method');
    if (method === 'alipay.system.oauth.token') {
      return new Response(
        JSON.stringify({
          alipay_system_oauth_token_response: {
            access_token: 'authusr_real_token_123456',
            open_id: '074a1CcTG1LelxKe4xQC0zgNdId0nxi95b5lsNpazWYoCo5',
            expires_in: 3600,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'alipay.user.info.share') {
      return new Response(
        JSON.stringify({
          alipay_user_info_share_response: {
            code: '40006',
            msg: 'Insufficient Permissions',
            sub_code: 'isv.insufficient-isv-permissions',
            sub_msg: 'ISV权限不足',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  try {
    const resp = await handleAuthProviderBridgeRequest({
      pathname: '/api/internal/auth-provider/alipay/exchange',
      method: 'POST',
      request: new Request('https://api.ombhrum.com/api/internal/auth-provider/alipay/exchange', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ authCode: 'real_alipay_auth_code_1234567890' }),
      }),
      env: alipayExchangeEnv,
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.ok, true);
    assert.equal(json.identity.subject, '074a1CcTG1LelxKe4xQC0zgNdId0nxi95b5lsNpazWYoCo5');
    assert.equal(json.identity.displayName, '支付宝用户');
  } finally {
    globalThis.fetch = savedFetch;
  }
}

// 2. Exchange MUST survive optional user.info.share network exceptions AND USERS_KV quota errors
{
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const bodyParams = new URLSearchParams(String(init?.body || ''));
    const method = bodyParams.get('method');
    if (method === 'alipay.system.oauth.token') {
      return new Response(
        JSON.stringify({
          alipay_system_oauth_token_response: {
            access_token: 'authusr_real_token_kv_resilience',
            user_id: '2088102199990001',
            open_id: 'open_id_kv_resilience_001',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error('simulated transient network error on user.info.share');
  };
  try {
    const resp = await handleAuthProviderBridgeRequest({
      pathname: '/api/internal/auth-provider/alipay/exchange',
      method: 'POST',
      request: new Request('https://api.ombhrum.com/api/internal/auth-provider/alipay/exchange', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ authCode: 'real_alipay_auth_code_kv_987654' }),
      }),
      env: {
        ...alipayExchangeEnv,
        USERS_KV: {
          async get() { throw new Error('KV read transient error'); },
          async put() { throw new Error('429 KV put() limit exceeded for the day'); },
        },
      },
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.ok, true);
    assert.equal(json.identity.subject, 'open_id_kv_resilience_001');
    assert.equal(json.identity.legacySubject, '2088102199990001');
  } finally {
    globalThis.fetch = savedFetch;
  }
}

// 3. Exchange MUST still fail closed (401) when alipay.system.oauth.token rejects an invalid code
{
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      error_response: {
        code: '40002',
        msg: 'Invalid Arguments',
        sub_code: 'isv.code-invalid',
        sub_msg: '授权码code无效',
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
  try {
    const resp = await handleAuthProviderBridgeRequest({
      pathname: '/api/internal/auth-provider/alipay/exchange',
      method: 'POST',
      request: new Request('https://api.ombhrum.com/api/internal/auth-provider/alipay/exchange', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ authCode: 'invalid_alipay_auth_code_00000' }),
      }),
      env: alipayExchangeEnv,
    });
    assert.equal(resp.status, 401);
    const json = await resp.json();
    assert.equal(json.ok, false);
    assert.equal(json.error, 'alipay_identity_exchange_failed');
  } finally {
    globalThis.fetch = savedFetch;
  }
}

// 4. handleAlipayCallback with fbs_* state MUST forward internally via MAHAYANA_PLATFORM without 302 to *.workers.dev
{
  let forwardedUrl = null;
  const resp = await handleAlipayCallback(
    new Request(`https://api.ombhrum.com/api/auth/alipay/callback?state=${state}&auth_code=real_code_abc123456`),
    {
      AUTH_PROVIDER_BRIDGE_RETURN_BASE: 'https://mahayana-platform.bhrumom.workers.dev',
      MAHAYANA_PLATFORM: {
        async fetch(req) {
          forwardedUrl = new URL(req.url);
          return new Response('<html><h1>登录成功</h1></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      },
    },
  );
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('location'), null);
  assert.equal(resp.headers.get('x-fabushi-control-plane'), 'mahayana-platform');
  assert.equal(forwardedUrl.pathname, '/api/auth/oauth/callback');
  assert.equal(forwardedUrl.searchParams.get('state'), state);
  assert.equal(forwardedUrl.searchParams.get('auth_code'), 'real_code_abc123456');
  assert.match(await resp.text(), /登录成功/);
}

// 5. Even without MAHAYANA_PLATFORM binding, *.workers.dev AUTH_PROVIDER_BRIDGE_RETURN_BASE MUST be edge-proxied, never 302-redirected
{
  const savedFetch = globalThis.fetch;
  let proxiedTarget = null;
  globalThis.fetch = async (url) => {
    proxiedTarget = new URL(String(url));
    return new Response('<html><h1>登录成功</h1></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  };
  try {
    const resp = await handleAlipayCallback(
      new Request(`https://api.ombhrum.com/api/auth/alipay/callback?state=${state}&code=alias_code_xyz987654`),
      {
        AUTH_PROVIDER_BRIDGE_RETURN_BASE: 'https://mahayana-platform.bhrumom.workers.dev',
      },
    );
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('location'), null);
    assert.equal(proxiedTarget.hostname, 'mahayana-platform.bhrumom.workers.dev');
    assert.equal(proxiedTarget.pathname, '/api/auth/oauth/callback');
    assert.equal(proxiedTarget.searchParams.get('auth_code'), 'alias_code_xyz987654');
  } finally {
    globalThis.fetch = savedFetch;
  }
}

console.log('auth-provider-bridge.test.js passed');
