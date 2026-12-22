// FELAG 内置 Node 24。Frappe 返回的 OAuth 元数据可能使用 http，远端只走固定 HTTPS 站点。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = 'https://crm.bestfunc.com';
const oauth = '/api/method/frappe.integrations.oauth2.';
const windows = join(process.env.SystemRoot || 'C:/Windows', 'System32');
const hash = text => createHash('sha256').update(text).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');
const relogin = '请在 FELAG 连接器中重新登录 CRM，再新建对话。';

class CRMError extends Error {}
function safe(e) {
  return e instanceof CRMError ? e.message : 'CRM 连接失败，请检查网络和本机登录状态。';
}

function post(path, body, bearer) {
  const form = body instanceof URLSearchParams;
  const headers = { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json',
                    Accept: 'application/json, text/event-stream' };
  if (bearer) headers.Authorization = 'Bearer ' + bearer;
  return new Promise((resolve, reject) => {
    const req = request(origin + path, {
      method: 'POST', headers, rejectUnauthorized: true, signal: AbortSignal.timeout(30000),
    }, res => {
      let size = 0;
      const chunks = [];
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) res.destroy(new CRMError('CRM 响应过大，请分页查询。'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode === 401 || (path === oauth + 'get_token' && res.statusCode === 400))
          return reject(new CRMError(relogin));
        if (res.statusCode < 200 || res.statusCode >= 300)
          return reject(new CRMError('CRM 请求失败，HTTP ' + res.statusCode));
        try { resolve(size ? JSON.parse(Buffer.concat(chunks).toString()) : null); }
        catch { reject(new CRMError('CRM 返回了无效响应。')); }
      });
    });
    req.on('error', reject);
    req.end(form ? body.toString() : JSON.stringify(body));
  });
}

// 旧客户端的插件缓存目录按插件划分。再按 FELAG 登录站点和账号分开，换号时拒绝旧进程继续调用。
export function credentialPath() {
  const dir = process.env.FELAG_CRM_AUTH_DIR;
  if (!dir) throw new CRMError('未找到登录目录，请从 FELAG 连接器启动 CRM。');
  const { server, username } = JSON.parse(readFileSync(join(dir, '../../login.json'), 'utf8'));
  if (!server || !username || server !== process.env.FELAG_SERVER_BASE) throw new CRMError(relogin);
  const account = hash(JSON.stringify([server, username]));
  // 保留已有 Windows 凭据名。其他系统仅用此路径定位刷新锁。
  return join(dir, account + (process.platform === 'win32' ? '.dpapi' : '.keyring'));
}

// DPAPI 绑定当前 Windows 用户。凭据只经匿名管道传递，落盘前先加密。
function dpapi(operation, bytes) {
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "$v=[Security.Cryptography.ProtectedData]::" + operation + "($b,$null,'CurrentUser'); " +
    "[Console]::Write([Convert]::ToBase64String($v))";
  const p = spawnSync(join(windows, 'WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { input: bytes.toString('base64'), encoding: 'ascii', windowsHide: true, timeout: 5500 });
  if (p.status !== 0 || !p.stdout) throw new CRMError('无法使用 Windows 凭据保护，请检查当前系统账号。');
  return Buffer.from(p.stdout, 'base64');
}

// macOS 钥匙串和 Secret Service 直接持有凭据。仅通过标准输入写入，不放进参数、日志或明文文件。
function keyring(file, value) {
  const service = 'com.bestfunc.felag.crm';
  const account = 'felag-' + basename(file, '.keyring');
  const write = value !== undefined;
  const mac = process.platform === 'darwin';
  const command = mac ? '/usr/bin/security' : 'secret-tool';
  let args, input;
  if (mac) {
    // 交互命令只使用固定标识、账号摘要和单行 base64，避免解释用户输入。
    args = write ? ['-i'] : ['find-generic-password', '-s', service, '-a', account, '-w'];
    if (write) input = 'add-generic-password -U -s ' + service + ' -a ' + account + ' -w ' + value + '\n';
  } else {
    args = [...(write ? ['store', '--label=FELAG CRM'] : ['lookup']), 'service', service, 'account', account];
    input = value;
  }
  const result = spawnSync(command, args, { input, encoding: 'utf8', timeout: 5500 });
  if (result.status !== 0) {
    if (result.error?.code === 'ENOENT') throw new CRMError('无法使用系统凭据服务，请检查钥匙串或安装 libsecret 的 secret-tool。');
    if (!write && result.status === (mac ? 44 : 1)) throw new CRMError(relogin);
    throw new CRMError('无法访问系统凭据服务，请解锁登录钥匙串后重试。');
  }
  return result.stdout.trim();
}

let cached;
function load(file) {
  if (credentialPath() !== file) throw new CRMError(relogin);
  const windowsStore = process.platform === 'win32';
  const raw = windowsStore ? readFileSync(file).toString('base64') : keyring(file);
  if (cached?.file !== file || cached.raw !== raw) {
    const token = windowsStore ? dpapi('Unprotect', Buffer.from(raw, 'base64')).toString()
      : Buffer.from(raw, 'base64').toString();
    cached = { file, raw, token: JSON.parse(token) };
  }
  return cached.token;
}

export function save(file, token) {
  if (credentialPath() !== file) throw new CRMError(relogin);
  const data = Buffer.from(JSON.stringify(token));
  mkdirSync(process.env.FELAG_CRM_AUTH_DIR, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    const encrypted = dpapi('Protect', data);
    const tmp = file + '.' + randomUUID();
    try {
      writeFileSync(tmp, encrypted, { flag: 'wx' });
      renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
    cached = { file, raw: encrypted.toString('base64'), token };
  } else {
    const raw = data.toString('base64');
    keyring(file, raw);
    if (keyring(file) !== raw) throw new CRMError('CRM 授权未保存，请检查系统凭据服务。');
    cached = { file, raw, token };
  }
}

async function exchange(client_id, params) {
  const t = await post(oauth + 'get_token', new URLSearchParams({ client_id, ...params }));
  if (!t?.access_token || !(t.expires_in > 0)) throw new CRMError(relogin);
  return { client_id, access_token: t.access_token, refresh_token: t.refresh_token || params.refresh_token,
           expires: Date.now() + Number(t.expires_in) * 1000 };
}

export async function access(file) {
  // 多个对话可能同时刷新同一份会轮换的 refresh_token。
  const lock = file + '.refresh';
  for (let n = 0; n < 160; n++) {
    const t = load(file);
    if (t.expires > Date.now() + 60000) return t.access_token;
    if (!t.refresh_token) throw new CRMError(relogin);
    try { writeFileSync(lock, '', { flag: 'wx' }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const stat = statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 60000) rmSync(lock, { force: true });
      await sleep(250);
      continue;
    }
    try {
      if (load(file) !== t) continue;
      const next = await exchange(t.client_id, { grant_type: 'refresh_token', refresh_token: t.refresh_token });
      if (load(file) !== t) continue;
      save(file, next);
      return next.access_token;
    } finally { rmSync(lock, { force: true }); }
  }
  throw new CRMError(relogin);
}

async function openBrowser(url) {
  const win = process.platform === 'win32';
  const command = win ? join(windows, 'rundll32.exe') : process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  const args = win ? ['url.dll,FileProtocolHandler', url] : [url];
  try {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    child.unref();
    if (win) await once(child, 'spawn');
    else if ((await once(child, 'exit'))[0] !== 0) throw new Error();
  } catch {
    throw new CRMError('无法打开 CRM 授权页，请检查系统默认浏览器。');
  }
}

export async function login(open = openBrowser) {
  const file = credentialPath();
  const state = secret(), verifier = secret();
  const server = createServer();
  const host = '127.0.0.1';
  let timer;
  try {
    server.listen(0, host);
    await once(server, 'listening');
    const address = host + ':' + server.address().port;
    const redirect_uri = 'http://' + address + '/callback';
    const { client_id } = await post(oauth + 'register_client', {
      client_name: 'FELAG CRM', redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none',
      response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'], scope: 'mcp',
    });
    if (!client_id) throw new CRMError('CRM 客户端注册失败。');
    const query = new URLSearchParams({ client_id, redirect_uri, response_type: 'code', state,
      scope: 'mcp', code_challenge: hash(verifier), code_challenge_method: 'S256' });
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new CRMError('CRM 授权超时，请重新登录。')), 100000);
      let used = false;
      server.on('request', async (req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const url = URL.parse(req.url, redirect_uri);
        if (!url) return res.writeHead(400).end('无效的授权回调。');
        if (used || req.method !== 'GET' || req.headers.host !== address || url.pathname !== '/callback' ||
            url.searchParams.get('state') !== state) return res.writeHead(400).end('无效的授权回调。');
        used = true;
        try {
          const code = url.searchParams.get('code');
          if (!code) throw new CRMError('CRM 授权已取消。');
          save(file, await exchange(client_id, { grant_type: 'authorization_code', code, redirect_uri, code_verifier: verifier }));
          res.end('CRM 已连接。请返回 FELAG，新建对话后使用。');
          resolve();
        } catch (e) { res.end(safe(e)); reject(e); }
      });
      open(origin + oauth + 'authorize?' + query).catch(reject);
    });
  } finally { clearTimeout(timer); server.close(); }
}

// Frappe MCP 为无会话 JSON 请求。只转发工具接口，不重试业务写操作。
export const tools = new Set([
  'search_doctypes', 'get_doctype_schema', 'search_methods', 'get_method_schema', 'list_document_methods',
  'list_documents', 'get_document', 'count_documents', 'create_document', 'update_document',
  'delete_document', 'call_method', 'call_document_method',
]);
export async function rpc(file, msg) {
  const { id, method, params } = msg;
  const result = data => ({ jsonrpc: '2.0', id, result: data });
  if (method === 'ping') return result({});
  if (!['initialize', 'tools/list', 'tools/call'].includes(method) ||
      (method === 'tools/call' && !tools.has(params?.name)))
    return { jsonrpc: '2.0', id, error: { code: -32601, message: '未开放此 CRM 方法。' } };
  const reply = await post('/api/v2/mcp', { jsonrpc: '2.0', id, method, params }, await access(file));
  if (!reply || reply.id !== id || reply.jsonrpc !== '2.0') throw new CRMError('CRM 响应与请求不匹配。');
  if (reply.result && method === 'initialize') reply.result.capabilities = { tools: { listChanged: false } };
  if (reply.result && method === 'tools/list') reply.result.tools = reply.result.tools.filter(t => tools.has(t.name));
  return reply;
}

async function main(mode) {
  if (mode === 'login') return login();
  if (mode === 'status') {
    let loggedIn = false;
    try { loggedIn = !!(await access(credentialPath())); } catch {}
    return console.log(JSON.stringify({ loggedIn }));
  }
  if (mode !== 'serve') throw new CRMError('请通过 FELAG 连接器启动。');
  const file = credentialPath();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let msg;
    try {
      msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      console.log(JSON.stringify(await rpc(file, msg)));
    } catch (e) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32000, message: safe(e) } }));
    }
  }
}

if (import.meta.main) main(process.argv[2]).catch(e => { console.error(safe(e)); process.exitCode = 1; });
