import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setupDevice } from '../setup-device.mjs';

function wizard(login, refresh) {
  const input = new PassThrough();
  const output = new PassThrough();
  const steps = createInterface({ input: output })[Symbol.asyncIterator]();
  const running = setupDevice({ input, output, signal: new AbortController().signal, authFile: '/fixture/auth.json', login, refresh });
  return { running, async read() { return JSON.parse((await steps.next()).value); }, answer(step, value) { input.write(`${JSON.stringify({ id: step.id, value })}\n`); } };
}

test('setup sends only the public verification fields; a saved login survives discovery failure', async () => {
  let approved, refreshed, chosen, request;
  const w = wizard(async opts => {
    request = [opts.account, opts.provider, opts.startUrl, opts.region];
    approved = await opts.confirm({ account: opts.account, replacing: true });
    if (!approved) throw Error('not confirmed');
    await opts.onVerification({ verificationUri: 'https://device.sso.us-east-1.amazonaws.com/', userCode: 'WXYZ-1234', deviceCode: 'private-device-secret' });
    chosen = await opts.selectProfile({ profiles: Array.from({ length: 33 }, (_, i) => ({ name: `Profile ${i}`, arn: `arn:example:${i}` })) });
    return { profileLookupIncomplete: false };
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
