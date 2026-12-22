import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { credentialPath, save, access, login, rpc, tools } from '../mcp/bestfunc-crm/crm.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'felag-crm-'));
  const dir = join(root, 'connector-auth', 'bestfunc-crm');
  const server = 'https://felag.invalid';
  const previous = { ...process.env };
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
    for (const key of ['FELAG_CRM_AUTH_DIR', 'FELAG_SERVER_BASE']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.FELAG_CRM_AUTH_DIR = dir;
  process.env.FELAG_SERVER_BASE = server;
  const change = username => writeFileSync(join(root, 'login.json'), JSON.stringify({ server, username }));
  change('alice');
  return { dir, change };
}

test('Windows 保留原 DPAPI 文件并隔离账号', { skip: process.platform !== 'win32' }, async t => {
  const { change } = setup(t);
  const file = credentialPath();
  assert.match(file, /\.dpapi$/);
  save(file, { expires: Date.now() + 3600000, access_token: 'test-only-token' });
  assert.equal(readFileSync(file).includes('test-only-token'), false);
  assert.equal(await access(file), 'test-only-token');
  change('bob');
  await assert.rejects(access(file), /重新登录/);
});

for (const os of ['darwin', 'linux']) {
  test(os + ' 通过浏览器登录、凭据服务、续期、调用及账号隔离', async t => {
    const { dir, change } = setup(t);
    Object.defineProperty(process, 'platform', { value: os });
    const mac = os === 'darwin';
    const secrets = new Map();
    let denied = false, refreshes = 0, callback;
    t.mock.method(childProcess, 'spawnSync', (cmd, args, opts) => {
      assert.equal(cmd, mac ? '/usr/bin/security' : 'secret-tool');
      assert.doesNotMatch(args.join(' '), /private-|eyJ/);
      if (denied) return { status: 2 };
      const writing = args[0] === (mac ? '-i' : 'store');
      if (writing) {
        const match = mac && opts.input.match(/^add-generic-password -U -s com\.bestfunc\.felag\.crm -a (felag-[\w-]+) -w ([\w+/=]+)\n$/);
        if (mac) assert.ok(match);
        secrets.set(mac ? match[1] : args.at(-1), mac ? match[2] : opts.input);
        return { status: 0, stdout: '' };
      }
      const account = mac ? args[args.indexOf('-a') + 1] : args.at(-1);
      return secrets.has(account) ? { status: 0, stdout: secrets.get(account) + '\n' } : { status: mac ? 44 : 1 };
    });
    t.mock.method(childProcess, 'spawn', (cmd, args) => {
      assert.equal(cmd, mac ? '/usr/bin/open' : 'xdg-open');
      assert.equal(args.length, 1);
      const url = new URL(args[0]);
      assert.equal(url.origin, 'https://crm.bestfunc.com');
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      const cb = new URL(url.searchParams.get('redirect_uri'));
      cb.searchParams.set('code', 'test-code');
      cb.searchParams.set('state', url.searchParams.get('state'));
      callback = fetch(cb).then(res => res.text());
      const proc = new EventEmitter();
      proc.unref = () => {};
      queueMicrotask(() => proc.emit('exit', 0));
      return proc;
    });
    t.mock.method(https, 'request', (url, opts, onResponse) => {
      assert.equal(new URL(url).origin, 'https://crm.bestfunc.com');
      const req = new EventEmitter();
      req.end = body => {
        const res = new PassThrough();
        res.statusCode = 200;
        onResponse(res);
        let data;
        if (url.endsWith('register_client')) data = { client_id: 'test-id' };
        else if (url.endsWith('get_token')) {
          const refresh = new URLSearchParams(body).get('grant_type') === 'refresh_token';
          if (refresh) refreshes++;
          data = { access_token: refresh ? 'private-new' : 'private-old', refresh_token: 'private-refresh', expires_in: refresh ? 3600 : 1 };
        } else {
          assert.equal(opts.headers.Authorization, 'Bearer private-new');
          data = { id: JSON.parse(body).id, jsonrpc: '2.0', result: { tools: [{name:'get_document'}, {name:'unknown'}] } };
        }
        res.end(JSON.stringify(data));
      };
      return req;
    });
    syncBuiltinESMExports();
    await login();
    assert.match(await callback, /已连接/);
    const file = credentialPath();
    assert.equal(await access(file), 'private-new');
    assert.equal(refreshes, 1);
    assert.deepEqual((await rpc(file, { id:1, method:'tools/list' })).result.tools, [{name:'get_document'}]);
    assert.equal(tools.size, 13);
    assert.deepEqual(readdirSync(dir), []);
    change('bob');
    await assert.rejects(access(file), /重新登录/);
    await assert.rejects(access(credentialPath()), /重新登录/);
    change('alice');
    denied = true;
    await assert.rejects(access(file), /凭据服务/);
    assert.throws(() => save(file, {}), /凭据服务/);
    assert.deepEqual(readdirSync(dir), []);
  });
}
