import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setupDevice } from '../setup-device.mjs';
import { readAuthSnapshot, readCachedKiroModels, readProfileCatalog } from '../server/auth.mjs';
import { kiroLoginFailure, loginKiroAccount } from '../server/login.mjs';
import { OidcLoginError } from '../server/oidc-login.mjs';

function wizard(login, refresh, { version, authFile = '/fixture/auth.json' } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const steps = createInterface({ input: output })[Symbol.asyncIterator]();
  const key = 'PASSESSION_SETUP_UI_VERSION';
  const previous = process.env[key];
  if (version === undefined) delete process.env[key];
  else process.env[key] = version;
  let running;
  try {
    running = setupDevice({ input, output, signal: new AbortController().signal, authFile, login, refresh })
      .finally(() => { input.destroy(); output.end(); });
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  return {
    running,
    async read() { return JSON.parse((await steps.next()).value); },
    answer(step, value) { input.write(`${JSON.stringify({ id: step.id, value })}\n`); },
  };
}

test('setup sends only the public verification fields; a saved login survives discovery failure', async () => {
  let approved, refreshed, chosen, request;
  const w = wizard(async opts => {
    request = [opts.account, opts.provider, opts.startUrl, opts.region];
    approved = await opts.confirm({ account: opts.account, replacing: true });
    if (!approved) throw Error('not confirmed');
    await opts.onVerification({ verificationUri: 'https://device.sso.us-east-1.amazonaws.com/', userCode: 'WXYZ-1234', deviceCode: 'private-device-secret' });
    chosen = await opts.selectProfile({ profiles: Array.from({ length: 33 }, (_, i) => ({ name: `Profile ${i}`, arn: `arn:example:${i}` })) });
    return { profileLookupIncomplete: false, profileCount: 33 };
  }, async ({ account }) => { refreshed = account; throw Error('private diagnostic'); });
  for (const value of ['work', 'identity-center', 'https://example.awsapps.com/start', 'us-east-1']) w.answer(await w.read(), value);
  const replace = await w.read();
  assert.match(replace.label, /replace.*work/i);
  w.answer(replace, 'continue');
  const verify = await w.read();
  assert.deepEqual({ ...verify, label: '', id: '' }, { id: '', kind: 'verify', label: '', url: 'https://device.sso.us-east-1.amazonaws.com/', code: 'WXYZ-1234' });
  const first = await w.read();
  assert.ok(first.options.some(o => o.value === 'next'));
  w.answer(first, 'next');
  const next = await w.read();
  assert.ok(next.options.some(o => o.value === 'arn:example:32'));
  w.answer(next, 'arn:example:32');
  const result = await w.read();
  await w.running;
  assert.deepEqual(request, ['work', 'identity-center', 'https://example.awsapps.com/start', 'us-east-1']);
  assert.equal(chosen, 'arn:example:32');
  assert.equal(refreshed, 'work');
  assert.deepEqual(Object.keys(result).sort(), ['id', 'kind', 'label', 'refreshNeeded']);
  assert.equal(result.kind, 'done');
  assert.equal(result.refreshNeeded, true);
  assert.doesNotMatch(result.label, /private diagnostic/);
});

test('a stale step cannot advance sign-in or mutate credentials', async () => {
  let started = false;
  const w = wizard(async () => { started = true; }, async () => {});
  const first = await w.read();
  w.answer(first, 'work');
  assert.equal((await w.read()).kind, 'select');
  w.answer(first, 'github');
  await w.running;
  assert.equal(started, false);
});

for (const version of [undefined, '3', '2']) {
  test(`device UI version ${version ?? 'absent'} negotiates only known protocol fields`, async () => {
    const w = wizard(async () => {
      throw new OidcLoginError('tls_error', 'fixture-private-url-and-code', 'registration');
    }, () => assert.fail('failed sign-in must not refresh'), { version });
    for (const [value, kind] of [
      ['work', 'input'], ['identity-center', 'select'],
      ['https://example.awsapps.com/start/#/', 'input'], ['eu-west-1', 'input'],
    ]) {
      const step = await w.read();
      const fields = ['id', 'kind', 'label'];
      if (kind === 'select') fields.push('options');
      if (kind === 'input' && version === '2') fields.push('masked');
      assert.deepEqual(Object.keys(step).sort(), fields.sort());
      assert.equal(step.kind, kind);
      assert.equal(step.masked, kind === 'input' && version === '2' ? false : undefined);
      w.answer(step, value);
    }
    const result = await w.read();
    await w.running;
    assert.deepEqual(Object.keys(result).sort(), version === '2' ? ['id', 'kind', 'label', 'reason'] : ['id', 'kind', 'label']);
    assert.equal(result.kind, 'error');
    assert.equal(result.reason, version === '2' ? 'tls_error' : undefined);
    assert.match(result.label, /approved CA/);
    assert.doesNotMatch(JSON.stringify(result), /fixture-private|example\.awsapps\.com|eu-west-1/);
  });
}

test('correcting local account and issuer typos keeps the wizard ahead of consent', async () => {
  let requests = 0;
  const w = wizard(async opts => {
    assert.equal(++requests, 1);
    assert.equal(opts.account, 'work');
    assert.equal(opts.startUrl, 'https://example.awsapps.com/start');
    assert.equal(opts.region, 'eu-west-1');
    assert.equal(await opts.confirm({ replacing: false }), false);
    throw new DOMException('fixture-private-cancel-data', 'AbortError');
  }, () => assert.fail('declined sign-in must not refresh'), { version: '2' });
  w.answer(await w.read(), 'INVALID-PRIVATE-ENTRY');
  const account = await w.read();
  assert.match(account.label, /Invalid account name/);
  assert.doesNotMatch(account.label, /INVALID-PRIVATE-ENTRY/);
  w.answer(account, 'work');
  w.answer(await w.read(), 'identity-center');
  w.answer(await w.read(), 'https://example.awsapps.com/start/#/device');
  w.answer(await w.read(), 'eu-west-l');
  const region = await w.read();
  assert.equal(region.kind, 'input');
  assert.match(region.label, /Unsupported.*issuer region.*not the Kiro model region/);
  w.answer(region, 'eu-west-1');
  const portal = await w.read();
  assert.match(portal.label, /Invalid access portal URL/);
  assert.equal(requests, 0);
  w.answer(portal, 'https://example.awsapps.com/start/#/');
  w.answer(await w.read(), 'eu-west-1');
  const consent = await w.read();
  assert.equal(consent.kind, 'select');
  assert.match(consent.label, /Connect Kiro account work/);
  w.answer(consent, 'cancel');
  const result = await w.read();
  await w.running;
  assert.equal(result.kind, 'error');
  assert.equal(result.reason, undefined);
  assert.match(result.label, /cancelled/);
  assert.doesNotMatch(result.label, /fixture-private/);
});

test('unknown sign-in errors stay generic even if they resemble protocol errors', async () => {
  const w = wizard(async () => {
    throw Object.assign(Error('fixture-private-url-and-code'), { code: 'expired_token', stage: 'token' });
  }, () => assert.fail('failed sign-in must not refresh'), { version: '2' });
  w.answer(await w.read(), 'work');
  w.answer(await w.read(), 'github');
  const result = await w.read();
  await w.running;
  assert.equal(result.kind, 'error');
  assert.equal(result.reason, undefined);
  assert.match(result.label, /sign-in did not complete/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
});

test('the login boundary classifies invalid local inputs before consent or network', async () => {
  const defaults = {
    account: 'work',
    provider: 'identity-center',
    region: 'us-east-1',
    startUrl: 'https://example.awsapps.com/start',
    confirm: () => assert.fail('invalid input reached consent'),
    onVerification: () => assert.fail('invalid input reached verification'),
  };
  for (const [overrides, reason] of [
    [{ account: 'cli' }, 'invalid_account'],
    [{ region: 'fixture-secret-region' }, 'invalid_region'],
    [{ startUrl: 'https://fixture-secret@example.awsapps.com/start' }, 'invalid_start_url'],
  ]) {
    await assert.rejects(loginKiroAccount({ ...defaults, ...overrides }), error => {
      const failure = kiroLoginFailure(error);
      return failure.reason === reason && !failure.label.includes('fixture-secret');
    });
  }
});

for (const [status, reason, modelsCalls] of [
  ['no profiles', 'no_profiles', 0],
  ['profile request failed', 'refresh_failed', 0],
  ['one region unavailable', undefined, 1],
  ['multiple profiles without a default', undefined, 2],
  ['empty catalog', 'no_models', 1],
  ['model request failed', 'refresh_failed', 1],
  ['available models', undefined, 1],
]) {
  test(`device setup keeps the login and reports ${status}`, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'omp-kiro-setup-device-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const authFile = join(directory, 'accounts.sqlite3');
    let approved = false;
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(approved, true);
      const { hostname, pathname } = new URL(url);
      const operation = init.headers['x-amz-target']?.split('.').at(-1) ?? pathname;
      calls.push(operation);
      switch (operation) {
        case '/oauth/device/authorization': return Response.json({
          deviceCode: 'fixture-private-device', userCode: 'FIXTURE-CODE',
          verificationUri: 'https://app.kiro.dev/account/device',
          verificationUriComplete: 'https://app.kiro.dev/account/device?secret=fixture-private',
          expiresInMilliseconds: 30_000, intervalInMilliseconds: 1,
        });
        case '/oauth/device/poll': return Response.json({
          accessToken: 'fixture-private-access', refreshToken: 'fixture-private-refresh', expiresIn: 3600,
        });
        case 'ListAvailableProfiles':
          if (status === 'profile request failed') return new Response(null, { status: 403 });
          if (hostname === 'management.eu-central-1.kiro.dev') {
            if (status === 'one region unavailable') return new Response(null, { status: 403 });
            return Response.json({ profiles: status === 'multiple profiles without a default' ? [
              { arn: 'arn:aws:codewhisperer:eu-central-1:123456789012:profile/europe', profileName: 'Europe' },
            ] : [] });
          }
          assert.equal(hostname, 'management.us-east-1.kiro.dev');
          return Response.json({ profiles: status === 'no profiles' ? [] : [
            { arn: 'arn:aws:codewhisperer:us-east-1:123456789012:profile/assigned', profileName: 'Assigned' },
          ] });
        case 'ListAvailableModels':
          if (status === 'model request failed') return new Response('fixture-private-catalog-error', { status: 403 });
          return Response.json({ models: status === 'empty catalog' ? [] : [{ modelId: 'auto' }] });
        default: assert.fail(`Unexpected discovery operation: ${operation}`);
      }
    });

    const w = wizard(undefined, undefined, { version: '2', authFile });
    w.answer(await w.read(), 'work');
    w.answer(await w.read(), 'github');
    const consent = await w.read();
    assert.deepEqual(calls, []);
    approved = true;
    w.answer(consent, 'continue');
    const verify = await w.read();
    assert.deepEqual(Object.keys(verify).sort(), ['code', 'id', 'kind', 'label', 'url']);
    assert.equal(verify.kind, 'verify');
    assert.equal(verify.url, 'https://app.kiro.dev/account/device');
    if (status === 'multiple profiles without a default') {
      const choice = await w.read();
      assert.deepEqual(choice.options.map(o => o.label), ['No default (use all assigned profiles)', 'Assigned', 'Europe']);
      w.answer(choice, 'none');
    }
    const result = await w.read();
    await w.running;
    assert.equal(result.kind, 'done');
    assert.equal(result.reason, reason);
    assert.equal(result.refreshNeeded, reason === 'refresh_failed' ? true : undefined);
    assert.equal(/account models refreshed/.test(result.label), !reason);
    if (!reason) {
      const options = { authFile, account: 'work' };
      const catalog = await readProfileCatalog(options);
      assert.equal(catalog.complete, status !== 'one region unavailable');
      for (const { arn } of catalog.profiles) {
        const rows = await readCachedKiroModels({ ...options, profileArn: arn });
        assert.deepEqual(rows.map(row => row.id), ['auto']);
      }
    }
    assert.doesNotMatch(JSON.stringify(result), /fixture-private|FIXTURE-CODE|app\.kiro\.dev/);
    assert.deepEqual(calls, ['/oauth/device/authorization', '/oauth/device/poll',
      'ListAvailableProfiles', 'ListAvailableProfiles', ...Array(modelsCalls).fill('ListAvailableModels')]);
    const raw = await readAuthSnapshot({ authFile, account: 'work' });
    assert.equal(JSON.parse(raw).access_token, 'fixture-private-access');
    assert.equal(JSON.parse(raw).profile_arn, undefined);
  });
}
