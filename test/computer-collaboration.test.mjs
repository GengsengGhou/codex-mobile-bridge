import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, appendFile, symlink, rm, readdir, open, truncate, link } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import TOML from '@iarna/toml';
import { HubStore } from '../hub/store.mjs';
import { createHubServer } from '../hub/server.mjs';
import { startConnector } from '../hub/connector.mjs';
import { createBridgeServer } from '../src/server.mjs';
import { createCollaborationGuard } from '../src/collaboration-guard.mjs';
import { CreationStore } from '../src/creation-store.mjs';
import { DeliveryStore } from '../src/delivery-store.mjs';
import { createCollaborationExecutor } from '../scripts/collaboration-executor.mjs';
import { createCollaborationClient, hubCollaboration } from '../scripts/collaboration-client.mjs';
import { serveMcp } from '../scripts/collaboration-mcp.mjs';
import { collaborationSettings } from '../scripts/collaboration-settings.mjs';
import { registerCollaboration, collaborationServerName } from '../scripts/collaboration-registration.mjs';
import { localBridge, readPrivate, writePrivate, withCollaborationLock, FILE_CHUNK_TYPE, parseFileChunk, encodeFileChunk } from '../scripts/collaboration-common.mjs';
import { disableCollaborationForUninstall } from '../scripts/collaboration-lifecycle.mjs';
const base = fileURLToPath(new URL('../work/computer-collaboration/', import.meta.url));
const checks = [];
const packageVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const evidence = async () => { await mkdir(base, { recursive: true }); await writePrivate(resolve(base, 'evidence.json'), { version: packageVersion, executedAt: new Date().toISOString(), mode: 'isolated local dual connectors with native desktop fixtures', checks, realPhysicalComputersTested: false, productionConfigTouched: false, published: false }); };
async function fixtureRoot(name) { await mkdir(base, { recursive: true }); return mkdtemp(resolve(base, name + '-')); }
async function listen(server) { await new Promise(yes => server.listen(0, '127.0.0.1', yes)); return server.address().port; }
async function close(server) { server.closeAllConnections?.(); await new Promise(yes => server.close(yes)); }
function desktop(root, label) {
  const projectId = randomUUID(), first = randomUUID(); const threads = new Map(); const counts = { creates: 0, sends: 0, stops: 0 };
  const project = { projectId, label, path: resolve(root, 'project'), hostId: 'local', isGitRepository: false };
  threads.set(first, { id: first, title: label, kind: 'codex', hostId: 'local', cwd: project.path, projectId, status: 'idle', archived: false });
  const bridge = {
    callerThreadId: first,
    capabilities: async () => ['list_threads', 'read_thread', 'create_thread', 'list_projects', 'send_message_to_thread'],
    projects: async () => [project], list: async () => ({ threads: [...threads.values()] }),
    read: async id => { if (!threads.has(id)) throw Object.assign(new Error('Missing task'), { code: 'NOT_FOUND', status: 404 }); return { thread: { ...threads.get(id) }, turns: [{ role: 'assistant', text: 'Result from ' + label }] }; },
    readMetadata: async id => ({ thread: { ...threads.get(id) } }),
    create: async (args, { beforeDispatch }) => { await beforeDispatch(); counts.creates++; const id = randomUUID(); threads.set(id, { ...threads.get(first), id, title: args.title || args.prompt }); return { threadId: id, hostId: 'local' }; },
    send: async (id, prompt) => { counts.sends++; threads.get(id).lastPrompt = prompt; },
  };
  const control = {
    snapshot: async id => {
      const task = threads.get(id);
      if (task.statusOnly) throw Object.assign(new Error('Control unavailable'), { code: 'CONTROL_UNAVAILABLE', controlDiagnostic: { reason: 'pipe-not-found' } });
      return { threadId: id, currentTurnId: task.turnId || null, pendingRequests: task.pending ? [{ type: 'approval', requestId: 'approval-1', attemptId: randomUUID(), fingerprint: 'a'.repeat(64), title: 'Approve?' }] : [] };
    },
    stop: async (id, turnId) => { assert.equal(threads.get(id).turnId, turnId); counts.stops++; delete threads.get(id).turnId; return { stopped: true }; },
  };
  return { bridge, control, counts, project, threads, first };
}
async function dual(t) {
  const root = await fixtureRoot('dual'); const store = new HubStore();
  const owner = store.createUser({ name: 'owner', salt: 'fake', hash: 'fake', role: 'admin', initialAdmin: true });
  const stranger = store.createUser({ name: 'stranger', salt: 'fake', hash: 'fake', invite: store.invite(owner.id).invite });
  const hub = createHubServer({ store, allowInsecureLocal: true }); const origin = `http://127.0.0.1:${await listen(hub)}`;
  const endpoints = [];
  for (const name of ['A', 'B']) {
    const localRoot = resolve(root, name); await mkdir(resolve(localRoot, '.local'), { recursive: true }); await mkdir(resolve(localRoot, 'project'));
    const d = desktop(localRoot, name); const server = createBridgeServer({ bridge: d.bridge, control: d.control, enableSend: true, sendScope: 'all-local', creationStore: new CreationStore({ path: resolve(localRoot, '.local/creations.json') }), deliveryStore: new DeliveryStore({ path: resolve(localRoot, '.local/deliveries.json') }), collaborationGuard: createCollaborationGuard({ root: localRoot }) });
    const config = { version: 1, ...store.consumePairing(store.pairing(owner.id, name).pairingCode), hubOrigin: origin, bridgePort: await listen(server), allowInsecureLocal: true };
    await writePrivate(resolve(localRoot, '.local/hub-connector.json'), config);
    const connector = startConnector({ ...config, collaborationExecutor: createCollaborationExecutor({ root: localRoot, config }) });
    endpoints.push({ root: localRoot, config, server, connector, ...d });
  }
  const [A, B] = endpoints;
  for (const [local, other] of [[A, B], [B, A]]) await writePrivate(resolve(local.root, '.local/computer-collaboration.json'), { version: 1, hubOrigin: origin, deviceId: local.config.deviceId, controlEnabled: true, receiveEnabled: true, allowedDeviceIds: [other.config.deviceId], allowedProjectRoots: [local.project.path] });
  const deadline = Date.now() + 5000;
  while (!endpoints.every(e => e.connector.status().connected)) { if (Date.now() > deadline) throw new Error('Connectors did not connect'); await new Promise(yes => setTimeout(yes, 25)); }
  t.after(async () => { endpoints.forEach(e => e.connector.stop()); hub.relay.close(); await Promise.all(endpoints.map(e => close(e.server))); await close(hub); store.close(); });
  return { A, B, origin, store, owner, stranger, root, hub };
}
test('real Hub + dual connectors + MCP stdio: authorized native tasks, durable receipts, revocation and files', async t => {
  const f = await dual(t), { A, B } = f; const clientA = createCollaborationClient({ root: A.root }), clientB = createCollaborationClient({ root: B.root });
  assert.deepEqual((await clientA.devices()).devices.map(d => d.id), [B.config.deviceId]);
  assert.deepEqual((await clientB.devices()).devices.map(d => d.id), [A.config.deviceId]);
  const projects = await clientA.call(B.config.deviceId, { operation: 'projects' }); assert.equal(projects.projects[0].projectId, B.project.projectId);
  const operationId = randomUUID(), request = { operation: 'create', operationId, projectId: B.project.projectId, prompt: 'Fixture task B', title: 'Fixture native task' };
  const created = await clientA.call(B.config.deviceId, request); assert.equal(created.state, 'created'); assert.equal(B.counts.creates, 1);
  const id = created.receipt.threadId;
  assert.equal((await clientA.call(B.config.deviceId, request)).receipt.threadId, id); assert.equal(B.counts.creates, 1);
  await assert.rejects(clientA.call(B.config.deviceId, { ...request, prompt: 'changed' }), e => e.code === 'OPERATION_CONFLICT');
  const send = { operation: 'send', operationId: randomUUID(), threadId: id, prompt: 'Continue fixture' };
  assert.equal((await clientA.call(B.config.deviceId, send)).state, 'accepted');
  await clientA.call(B.config.deviceId, send); assert.equal(B.counts.sends, 1);
  const chinese = await clientA.call(B.config.deviceId, { operation: 'create', operationId: randomUUID(), projectId: B.project.projectId, prompt: '中'.repeat(12000), title: 'Long Chinese prompt fixture' }); assert.equal(chinese.state, 'created');
  B.threads.get(id).turnId = 'turn-1'; B.threads.get(id).status = 'running';
  const timed = await clientA.wait(B.config.deviceId, id, { timeoutMs: 0 }); assert.equal(timed.timedOut, true);
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'stop', threadId: id, turnId: 'stale-run' }), e => e.code === 'RUN_CHANGED'); assert.equal(B.counts.stops, 0);
  assert.equal((await clientA.call(B.config.deviceId, { operation: 'stop', threadId: id, turnId: 'turn-1' })).stopped, true);
  assert.equal((await clientA.wait(B.config.deviceId, id, { timeoutMs: 0 })).timedOut, false);
  B.threads.get(id).pending = true;
  assert.equal((await clientA.call(B.config.deviceId, { operation: 'status', threadId: id })).needsAttention, true);
  B.threads.get(id).statusOnly = true;
  const readOnly = await clientA.wait(B.config.deviceId, id, { timeoutMs: 0 });
  assert.equal(readOnly.status, 'running');
  assert.equal(readOnly.statusOnly, true);
  assert.equal(readOnly.needsAttention, null);
  assert.equal(readOnly.timedOut, true);
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'stop', threadId: id, turnId: 'turn-1' }), e => e.code === 'CONTROL_UNAVAILABLE');
  B.threads.get(id).status = 'idle';
  assert.equal((await clientA.wait(B.config.deviceId, id, { timeoutMs: 0 })).timedOut, false);
  B.threads.get(id).statusOnly = false;
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'respond', threadId: id }), e => e.code === 'INVALID_COLLABORATION_REQUEST');
  await writeFile(resolve(B.project.path, 'result.txt'), 'fixture artifact');
  const download = await clientA.download(B.config.deviceId, id, 'result.txt'); assert.equal(await readFile(download.localPath, 'utf8'), 'fixture artifact'); assert.ok(download.localPath.startsWith(resolve(A.root, '.local/collaboration-downloads')));
  for (const path of ['../outside.txt', '/absolute.txt', 'C:/outside.txt', '.env', '..\\outside.txt']) await assert.rejects(clientA.call(B.config.deviceId, { operation: 'file', threadId: id, path }), e => e.code === 'FILE_NOT_AUTHORIZED');
  const elsewhere = resolve(f.root, 'elsewhere'); await mkdir(elsewhere); await writeFile(resolve(elsewhere, 'private.txt'), 'private'); await symlink(elsewhere, resolve(B.project.path, 'link'), 'junction');
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'file', threadId: id, path: 'link/private.txt' }), e => e.code === 'FILE_FORBIDDEN');
  const cross = f.store.consumePairing(f.store.pairing(f.stranger.id).pairingCode);
  await assert.rejects(hubCollaboration({ ...A.config, ...cross }, B.config.deviceId, { operation: 'projects' }), e => e.code === 'NOT_FOUND');
  const foreignList = await hubCollaboration({ ...A.config, ...cross }); assert.deepEqual(foreignList.devices, []);
  const session = f.store.issueSession(f.owner.id).token;
  const forged = await fetch(f.origin + '/devices/' + B.config.deviceId + '/api/collaboration', { method: 'POST', headers: { cookie: 'hub_session=' + session, origin: f.origin, 'x-bridge-client': 'mobile-v1', 'content-type': 'application/json' }, body: JSON.stringify({ sourceDeviceId: A.config.deviceId, operation: 'projects' }) }); assert.equal(forged.status, 404);
  const spoof = await fetch(f.origin + '/api/hub/collaboration/devices/' + B.config.deviceId, { method: 'POST', headers: { authorization: 'Bearer ' + A.config.deviceToken, 'x-bridge-client': 'computer-v1', 'content-type': 'application/json' }, body: JSON.stringify({ sourceDeviceId: cross.deviceId, operation: 'projects' }) }); assert.equal(spoof.status, 400);
  const mcpModule = new URL('../scripts/collaboration-mcp.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import {serveMcp} from ${JSON.stringify(mcpModule)};serveMcp({root:${JSON.stringify(A.root)}});`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
  let buffer = ''; const answers = new Map(), waiters = new Map();
  child.stdout.on('data', bytes => { buffer += bytes.toString(); while (buffer.includes('\n')) { const index = buffer.indexOf('\n'), item = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1); answers.set(item.id, item); waiters.get(item.id)?.(item); } });
  let nextId = 0;
  const rpc = (method, params) => { const rpcId = ++nextId; return new Promise((yes, no) => { const timer = setTimeout(() => no(new Error('MCP timeout')), 30000); waiters.set(rpcId, item => { clearTimeout(timer); waiters.delete(rpcId); yes(item); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }) + '\n'); }); };
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).result.serverInfo.version, packageVersion);
  const tools = (await rpc('tools/list', {})).result.tools; assert.equal(tools.length, 12); assert.ok(!tools.some(t => /approve|http|proxy/.test(t.name)));
  assert.match(tools.find(tool => tool.name === 'collaboration_download').description, /\.zip.*\.xlsx.*\.gdx.*\.parquet/);
  const transcript = await rpc('tools/call', { name: 'collaboration_read', arguments: { deviceId: B.config.deviceId, threadId: id } }); assert.equal(JSON.parse(transcript.result.content[0].text).thread.id, id);
  child.stdin.end(); await new Promise(yes => child.on('exit', yes));
  } finally { if (child.exitCode === null) child.kill(); }
  const policyPath = resolve(B.root, '.local/computer-collaboration.json'), policy = await readPrivate(policyPath);
  await writePrivate(policyPath, { ...policy, allowedDeviceIds: [] });
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'read', threadId: id }), e => e.code === 'COLLABORATION_NOT_AUTHORIZED');
  await writePrivate(policyPath, { ...policy, allowedProjectRoots: [] });
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'read', threadId: id }), e => ['THREAD_NOT_AUTHORIZED', 'COLLABORATION_NOT_AUTHORIZED'].includes(e.code));
  await writePrivate(policyPath, policy);
  const prior = B.threads.get(id).cwd; B.threads.get(id).cwd = elsewhere;
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'read', threadId: id }), e => ['THREAD_NOT_AUTHORIZED', 'COLLABORATION_NOT_AUTHORIZED'].includes(e.code)); B.threads.get(id).cwd = prior;
  const rePair = f.store.consumePairing(f.store.pairing(f.owner.id, 'B replacement').pairingCode);
  await writePrivate(resolve(B.root, '.local/hub-connector.json'), { ...B.config, ...rePair });
  await assert.rejects(clientA.call(B.config.deviceId, { operation: 'projects' }), e => e.code === 'COLLABORATION_BINDING_CHANGED');
  const beforeSends = B.counts.sends;
  const sourcePolicy = resolve(A.root, '.local/computer-collaboration.json'); await writePrivate(sourcePolicy, { ...(await readPrivate(sourcePolicy)), controlEnabled: false });
  await assert.rejects(clientA.call(B.config.deviceId, send), e => e.code === 'COLLABORATION_CONTROL_DISABLED'); assert.equal(B.counts.sends, beforeSends);
  checks.push({ name: 'dual Hub+connector+native fixture+MCP stdio', passed: true, artifactRoot: f.root, createsOnB: B.counts.creates, sendsOnB: B.counts.sends, stopsOnB: B.counts.stops, verified: ['bidirectional authorization', 'durable deduplication', 'run identity', 'bounded wait', 'needs-attention', 'no approval route', 'source spoof denial', 'cross-account denial', 'path/junction denial', 'fixed private downloads', 'immediate allowlist revoke', 'cwd ownership', 're-pair binding invalidation', 'off switch'] }); await evidence();
});
test('MCP downloads a multi-part file through the Hub, polls one transfer and verifies the complete file', async t => {
  const { A, B, hub, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const fullSize = process.env.BRIDGE_TEST_GIB_DOWNLOAD === '1';
  assert.equal(hub.relay.fileBandwidth.bytesPerSecond, 10 * 1024 * 1024);
  if (!fullSize) hub.relay.fileBandwidth.bytesPerSecond = 100 * 1024 * 1024;
  const block = Buffer.alloc(1024 * 1024, 0x41);
  const source = resolve(B.project.path, '统计结果.ZIP');
  const expected = createHash('sha256');
  const file = await open(source, 'wx');
  try {
    for (let index = 0; index < (fullSize ? 1024 : 3); index++) {
      block.writeUInt32LE(index);
      expected.update(block);
      await file.writeFile(block);
    }
    if (!fullSize) { expected.update('tail'); await file.writeFile('tail'); }
  } finally { await file.close(); }
  const args = { deviceId: B.config.deviceId, threadId: B.first, path: '统计结果.ZIP' };
  const downloadId = randomUUID();
  const cut = (fullSize ? 512 : 1) * block.length;
  const moduleUrl = new URL('../scripts/collaboration-client.mjs', import.meta.url).href;
  // Terminate while requesting the next part. Bypass cleanup and lose all JS
  // state including the open file and mutex owner, as in an abrupt MCP exit.
  const interrupted = await runChild(`
    import { createCollaborationClient } from ${JSON.stringify(moduleUrl)};
    const client = createCollaborationClient({ root: ${JSON.stringify(A.root)}, fetchImpl: async (url, options) => {
      const { cursor } = JSON.parse(options.body);
      if (cursor?.startsWith('${cut}:')) {
        process.stdout.write(JSON.stringify({ cursor }), () => process.exit(0));
        return new Promise(() => {});
      }
      return fetch(url, options);
    } });
    await client.download('${args.deviceId}', '${args.threadId}', ${JSON.stringify(args.path)}, { transferId: '${downloadId}' });
  `);
  t.diagnostic('Interrupted after ' + cut + ' bytes, restarting in a new MCP');
  const input = new PassThrough(), output = new PassThrough();
  const replies = createInterface({ input: output })[Symbol.asyncIterator]();
  const cursors = [];
  serveMcp({ root: A.root, input, output, downloadWaitMs: fullSize ? 15000 : 25,
    fetchImpl: async (url, options) => {
      cursors.push(JSON.parse(options.body).cursor);
      return fetch(url, options);
    },
  });
  t.after(() => { input.end(); output.end(); });
  let id = 0;
  const call = async parameters => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'collaboration_download', arguments: parameters } }) + '\n');
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    return JSON.parse(reply.result.content[0].text);
  };
  let result = await call({ ...args, downloadId });
  assert.equal(result.state, 'downloading', JSON.stringify(result));
  assert.equal((await call({ ...args, downloadId, path: 'other.csv' })).code, 'DOWNLOAD_NOT_FOUND');
  while (result.state === 'downloading') {
    assert.equal(result.downloadId, downloadId);
    if (fullSize) t.diagnostic(`downloaded ${result.received} bytes`);
    result = await call({ ...args, downloadId });
  }
  assert.equal(result.size, fullSize ? 1024 ** 3 : 3 * 1024 ** 2 + 4, JSON.stringify(result));
  assert.equal(cursors[0], interrupted.cursor);
  assert.equal(cursors.length, fullSize ? 512 : 3);
  assert.deepEqual(await readdir(resolve(A.root, '.local/collaboration-partial')), []);
  assert.equal(result.sha256, expected.digest('hex'));
  const actual = createHash('sha256');
  for await (const bytes of createReadStream(result.localPath)) actual.update(bytes);
  assert.equal(actual.digest('hex'), result.sha256);
  assert.equal((await readdir(resolve(A.root, '.local/collaboration-downloads'))).length, 1);
  if (fullSize) {
    await truncate(source, 1024 ** 3 + 1);
    await assert.rejects(createCollaborationClient({ root: A.root }).download(args.deviceId, args.threadId, args.path), { code: 'FILE_TOO_LARGE' });
    t.diagnostic('1 GiB SHA-256 verified on disk, 1 GiB + 1 byte rejected');
  }
});

test('archives, office files and scientific data transfer as opaque bytes without enabling previews', async t => {
  const { A, B, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const device = B.config.deviceId, threadId = B.first;
  const client = createCollaborationClient({ root: A.root });
  const allowed = ['ZIP', 'rar', '7z', 'tar', 'tar.gz', 'gz', 'tgz', 'doc', 'docx', 'xls', 'XLSX', 'ppt', 'pptx',
    'gdx', 'nc', 'nc4', 'h5', 'hdf5', 'rds', 'parquet'];
  const blocked = ['zip.exe', 'bin', 'xlsx.lnk', 'docm', 'xlsm', 'zipx'];
  const data = Buffer.from([0, 128, 255, 9, 10, 13, 0, 4]);
  for (const suffix of [...allowed, ...blocked]) await writeFile(resolve(B.project.path, 'results.' + suffix), data);
  await writeFile(resolve(B.project.path, 'credentials.zip'), data);
  const list = await client.call(device, { operation: 'files', threadId, path: '' });
  assert.ok(!list.entries.some(item => item.path === 'credentials.zip'));
  const capabilities = await client.call(device, { operation: 'capabilities' });
  for (const suffix of allowed) {
    const path = 'results.' + suffix;
    const item = list.entries.find(item => item.path === path);
    assert.equal(item.downloadable, true, path);
    assert.equal(item.previewKind, null, path);
    assert.ok(capabilities.downloadOnlyExtensions.includes('.' + suffix.toLowerCase().split('.').at(-1)));
    const part = await client.call(device, { operation: 'file', threadId, path, kind: 'file-chunks-v1' });
    assert.deepEqual(part.bytes, data, path);
  }
  for (const suffix of blocked) {
    const path = 'results.' + suffix;
    assert.equal(list.entries.find(item => item.path === path).downloadable, false);
    await assert.rejects(client.call(device, { operation: 'file', threadId, path, kind: 'file-chunks-v1' }), { code: 'FILE_NOT_AUTHORIZED' });
  }
  await assert.rejects(client.call(device, { operation: 'file', threadId, path: 'credentials.zip', kind: 'file-chunks-v1' }), { code: 'FILE_FORBIDDEN' });
  await assert.rejects(localBridge(B.config, `/api/threads/${threadId}/file?path=results.ZIP&mode=preview`), { code: 'PREVIEW_UNSUPPORTED' });
  const small = await client.call(device, { operation: 'file', threadId, path: 'results.ZIP' });
  assert.deepEqual(Buffer.from(small.bytes, 'base64'), data);
  const result = await client.download(device, threadId, 'results.tar.gz');
  assert.deepEqual(await readFile(result.localPath), data);
  assert.ok(result.localPath.endsWith('results.tar.gz'));
  assert.equal((await readdir(resolve(A.root, '.local/collaboration-downloads'))).length, 1);
});

test('a peer with the original file allowlist prompts an upgrade on the computer holding the archive', async t => {
  const { A, B, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
    if (JSON.parse(options.body).operation === 'capabilities') return Response.json({ fileTransfer: 'file-chunks-v1' });
    return Response.json({ code: 'FILE_NOT_AUTHORIZED', error: 'old file policy' }, { status: 403 });
  } });
  await assert.rejects(client.download(B.config.deviceId, B.first, 'report.zip'), { code: 'FILE_NOT_AUTHORIZED', message: /存放.*5\.1\.0/ });
  await assert.rejects(client.download(B.config.deviceId, B.first, 'report.exe'), { code: 'FILE_NOT_AUTHORIZED', message: 'old file policy' });
});

test('file parts reject changed files, lost permissions, invalid offsets and corrupt checksums without publishing partial downloads', async t => {
  const { A, B, hub, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  hub.relay.fileBandwidth.bytesPerSecond = 100 * 1024 * 1024;
  const device = B.config.deviceId, id = B.first, path = 'report.pdf';
  const source = resolve(B.project.path, path);
  const directory = resolve(A.root, '.local/collaboration-downloads');
  const data = Buffer.alloc(1024 * 1024 + 17, 42);
  await writeFile(source, data);
  const client = createCollaborationClient({ root: A.root });
  await assert.rejects(client.call(device, { operation: 'file', threadId: id, path }), { code: 'FILE_TOO_LARGE' });
  await assert.rejects(client.call(device, { operation: 'file', kind: 'file-chunks-v1', threadId: id, path, cursor: '1:' + '0'.repeat(64) }), { code: 'INVALID_CURSOR' });
  await assert.rejects(localBridge(B.config, `/api/threads/${id}/file?path=report.pdf&mode=collaboration-chunk`), { code: 'COLLABORATION_NOT_AUTHORIZED' });
  await writeFile(resolve(B.project.path, 'private.key'), 'secret');
  await assert.rejects(client.download(device, id, 'private.key'), { code: 'FILE_FORBIDDEN' });
  await writeFile(resolve(B.project.path, 'archive.zip.exe'), data);
  await assert.rejects(client.download(device, id, 'archive.zip.exe'), { code: 'FILE_NOT_AUTHORIZED' });
  const policyPath = resolve(B.root, '.local/computer-collaboration.json');
  const policy = await readPrivate(policyPath);
  for (const [error, change] of [
    ['FILE_CHANGED', () => writeFile(source, Buffer.alloc(data.length, 23))],
    ['COLLABORATION_NOT_AUTHORIZED', () => writePrivate(policyPath, { ...policy, allowedDeviceIds: [] })],
  ]) {
    const interrupted = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
      if (JSON.parse(options.body).cursor) await change();
      return fetch(url, options);
    } });
    await assert.rejects(interrupted.download(device, id, path), { code: error });
    assert.deepEqual(await readdir(directory), []);
  }
  await writePrivate(policyPath, policy);
  for (const field of ['offset', 'version', 'chunkSha256', 'sha256']) {
    const corrupt = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
      const response = await fetch(url, options);
      if (!JSON.parse(options.body).cursor) return response;
      assert.equal(response.headers.get('content-type'), FILE_CHUNK_TYPE);
      const part = parseFileChunk(Buffer.from(await response.arrayBuffer()));
      const body = encodeFileChunk({ ...part, bytes: part.bytes.toString('base64'), [field]: field === 'offset' ? 0 : '0'.repeat(64) });
      return new Response(body, { headers: { 'content-type': FILE_CHUNK_TYPE } });
    } });
    await assert.rejects(corrupt.download(device, id, path), { code: 'FILE_PROTOCOL_ERROR' });
    assert.deepEqual(await readdir(directory), []);
  }
  const controller = new AbortController();
  await assert.rejects(client.download(device, id, path, {
    signal: controller.signal, onProgress: () => controller.abort(),
  }));
  assert.deepEqual(await readdir(directory), []);
  const positions = [];
  const reconnect = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
    const { cursor } = JSON.parse(options.body);
    positions.push(cursor);
    if (positions.length === 1) throw Object.assign(new Error('connection interrupted'), { code: 'ECONNRESET' });
    return fetch(url, options);
  } });
  const file = await reconnect.download(device, id, path);
  assert.equal(positions.length, 2);
  assert.match(positions[0], /^1048576:/);
  assert.equal(positions[1], positions[0]);
  assert.deepEqual(await readFile(file.localPath), await readFile(source));
});

test('interrupted downloads resume only verified local data with the original identity and live grants', async t => {
  const { A, B, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const device = B.config.deviceId, thread = B.first, path = 'progress.txt';
  const partial = resolve(A.root, '.local/collaboration-partial');
  const directory = resolve(A.root, '.local/collaboration-downloads');
  const source = resolve(B.project.path, path);
  const data = Buffer.alloc(1024 * 1024 + 100, 7);
  await writeFile(source, data);
  const config = resolve(A.root, '.local/hub-connector.json');
  const policy = resolve(B.root, '.local/computer-collaboration.json');
  const client = createCollaborationClient({ root: A.root });
  const downloadId = randomUUID();
  async function interrupt() {
    const interrupted = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
      if (JSON.parse(options.body).cursor) throw Object.assign(new Error('offline'), { code: 'ENETUNREACH' });
      return fetch(url, options);
    } });
    await assert.rejects(interrupted.download(device, thread, path, { transferId: downloadId }), { code: 'COLLABORATION_NETWORK_UNREACHABLE' });
    assert.deepEqual(await readdir(directory), []);
    const files = await readdir(partial);
    const record = await readPrivate(resolve(partial, files.find(name => name.endsWith('.json'))));
    assert.equal(record.received, 1024 * 1024);
    assert.equal(record.id, downloadId);
    assert.ok(!JSON.stringify(record).includes(A.config.deviceToken));
    return resolve(partial, files.find(name => name.endsWith('.part')));
  }

  let part = await interrupt();
  await assert.rejects(client.download(device, thread, path, { downloadId: randomUUID() }), { code: 'DOWNLOAD_NOT_FOUND' });
  await assert.rejects(client.download(device, randomUUID(), path, { downloadId }), { code: 'DOWNLOAD_NOT_FOUND' });
  await writePrivate(config, { ...A.config, deviceToken: 'z'.repeat(43) });
  await assert.rejects(client.download(device, thread, path, { downloadId }), { code: 'DOWNLOAD_NOT_FOUND' });
  await writePrivate(config, A.config);
  // A hard link must never let a partial write modify an unrelated file.
  const other = resolve(root, 'protected');
  await link(part, other);
  await assert.rejects(client.download(device, thread, path), { code: 'DOWNLOAD_DIRECTORY_UNSAFE' });
  assert.deepEqual(await readFile(other), data.subarray(0, 1024 * 1024));
  await rm(other);
  await writeFile(part, Buffer.alloc(1024 * 1024, 3));
  await assert.rejects(client.download(device, thread, path), { code: 'DOWNLOAD_CHECKPOINT_INVALID' });
  assert.deepEqual(await readdir(partial), []);

  await interrupt();
  await writeFile(source, Buffer.alloc(data.length, 5));
  await assert.rejects(client.download(device, thread, path, { downloadId }), { code: 'FILE_CHANGED' });
  assert.deepEqual(await readdir(partial), []);
  await writeFile(source, data);
  await interrupt();
  const granted = await readPrivate(policy);
  await writePrivate(policy, { ...granted, allowedDeviceIds: [] });
  await assert.rejects(client.download(device, thread, path), { code: 'COLLABORATION_NOT_AUTHORIZED' });
  assert.deepEqual(await readdir(partial), []);
  await writePrivate(policy, granted);

  const control = resolve(A.root, '.local/connector-control.json');
  const pausing = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
    if (JSON.parse(options.body).cursor) {
      await writePrivate(control, { version: 2, paused: true, pauseScope: 'persistent', pausedSession: null, autoStart: false,
        autoStartSelected: true, startupPending: false, bootstrapPending: false, revision: 'fixture', settingsRevision: 'fixture', disconnectVerified: true });
    }
    return fetch(url, options);
  } });
  await assert.rejects(pausing.download(device, thread, path), { code: 'COLLABORATION_CONNECTOR_PAUSED' });
  await rm(control);
  part = resolve(partial, (await readdir(partial)).find(name => name.endsWith('.part')));
  await appendFile(part, 'uncommitted');
  const positions = [];
  const restored = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
    positions.push(JSON.parse(options.body).cursor);
    return fetch(url, options);
  } });
  const result = await restored.download(device, thread, path);
  assert.equal(positions.length, 1);
  assert.match(positions[0], /^1048576:/);
  assert.deepEqual(await readFile(result.localPath), data);
  assert.deepEqual(await readdir(partial), []);
  // Simulate an exit after the final rename but before metadata cleanup.
  await writePrivate(part.replace(/\.part$/, '.json'), { id: downloadId });
  await assert.rejects(client.download(device, thread, path, { downloadId }), { code: 'DOWNLOAD_NOT_FOUND' });
  assert.deepEqual(await readdir(partial), []);
  assert.deepEqual(await readFile(result.localPath), data);
});

test('concurrent MCP processes cannot both write the same partial file', async t => {
  const { A, B, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const device = B.config.deviceId, thread = B.first, path = 'concurrent.csv';
  await writeFile(resolve(B.project.path, path), Buffer.alloc(1024 * 1024 + 2, 1));
  const moduleUrl = new URL('../scripts/collaboration-client.mjs', import.meta.url).href;
  const second = `import {createCollaborationClient} from ${JSON.stringify(moduleUrl)};
    const client = createCollaborationClient({root: ${JSON.stringify(A.root)}});
    try { await client.download('${device}', '${thread}', '${path}'); }
    catch (error) { console.log(JSON.stringify(error.code)); }`;
  let other;
  const client = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
    if (JSON.parse(options.body).cursor) other = await runChild(second);
    return fetch(url, options);
  } });
  const result = await client.download(device, thread, path);
  assert.equal(other, 'DOWNLOAD_BUSY');
  assert.equal(result.size, 1024 * 1024 + 2);
  assert.deepEqual(await readdir(resolve(A.root, '.local/collaboration-partial')), []);
});

test('file download interoperates with legacy single-file requests and replies, including empty files', async t => {
  const { A, B, root } = await dual(t);
  t.after(() => rm(root, { recursive: true, force: true }));
  const device = B.config.deviceId, id = B.first;
  const client = createCollaborationClient({ root: A.root });
  const legacyPeer = createCollaborationClient({ root: A.root, fetchImpl: async (url, options) => {
    const query = JSON.parse(options.body);
    delete query.kind;
    return fetch(url, { ...options, body: JSON.stringify(query) });
  } });
  for (const data of [Buffer.alloc(0), Buffer.alloc(1024 * 1024, 17)]) {
    await writeFile(resolve(B.project.path, 'file.txt'), data);
    for (const caller of [client, legacyPeer]) {
      const result = await caller.download(device, id, 'file.txt');
      assert.deepEqual(await readFile(result.localPath), data);
    }
  }
});

test('many chats use bounded metadata without hydrating huge histories; stale entries are skipped', async t => {
  const { A, B } = await dual(t), client = createCollaborationClient({ root: A.root });
  for (let i = 0; i < 100; i++) { const id = randomUUID(); B.threads.set(id, { ...B.threads.get(B.first), id }); }
  B.threads.set(randomUUID(), { id: 'stale-id', cwd: B.project.path });
  let hydrated = 0; const read = B.bridge.read; B.bridge.read = async (...args) => { hydrated++; return { ...(await read(...args)), turns: [{ text: 'H'.repeat(3 * 1024 * 1024) }] }; };
  const started = Date.now(), listed = await client.call(B.config.deviceId, { operation: 'threads' });
  assert.equal(listed.threads.length, 100); assert.equal(hydrated, 0); assert.ok(Date.now() - started < 5000);
  await client.call(B.config.deviceId, { operation: 'status', threadId: B.first }); assert.equal(hydrated, 0);
  await assert.rejects(client.call(B.config.deviceId, { operation: 'read', threadId: B.first, turnLimit: 1 }), e => e.code === 'RESULT_TOO_LARGE');
  checks.push({ name: 'many-chat metadata scalability', passed: true, eligibleChats: listed.threads.length, hydratedForListAndStatus: 0, oversizedRead: 'RESULT_TOO_LARGE' }); await evidence();
});
test('post-dispatch revocation or source re-pair returns unknown, never a definitive rejection', async t => {
  const { A, B } = await dual(t), client = createCollaborationClient({ root: A.root });
  const send = B.bridge.send;
  B.bridge.send = async (...args) => { await send(...args); const path = resolve(B.root, '.local/computer-collaboration.json'); const p = await readPrivate(path); await writePrivate(path, { ...p, allowedDeviceIds: [] }); };
  const operationId = randomUUID(); const result = await client.call(B.config.deviceId, { operation: 'send', operationId, threadId: B.first, prompt: 'accepted before revoke' });
  assert.equal(result.state, 'unknown'); assert.equal(result.operationId, operationId); assert.equal(result.code, 'DELIVERY_UNKNOWN'); assert.equal(B.counts.sends, 1);
  const root = await fixtureRoot('source-repair'), config = { deviceId: randomUUID(), deviceToken: 'a'.repeat(43), hubOrigin: 'https://fixture.invalid' };
  await writePrivate(resolve(root, '.local/hub-connector.json'), config); await writePrivate(resolve(root, '.local/computer-collaboration.json'), { version: 1, deviceId: config.deviceId, hubOrigin: config.hubOrigin, controlEnabled: true, receiveEnabled: false, allowedDeviceIds: [], allowedProjectRoots: [] });
  const source = createCollaborationClient({ root, fetchImpl: async () => { await writePrivate(resolve(root, '.local/hub-connector.json'), { ...config, deviceId: randomUUID() }); return new Response(JSON.stringify({ state: 'accepted' }), { headers: { 'content-type': 'application/json' } }); } });
  const sourceResult = await source.call(randomUUID(), { operation: 'send', operationId: randomUUID(), threadId: randomUUID(), prompt: 'fixture' }); assert.equal(sourceResult.state, 'unknown'); assert.equal(sourceResult.code, 'DELIVERY_UNKNOWN');
  checks.push({ name: 'post-dispatch authorization races', passed: true, targetActedExactlyOnce: B.counts.sends, targetRevokeState: result.state, sourceRepairState: sourceResult.state }); await evidence();
});
test('unknown create/send never resend and use receipt query after transport loss', async () => {
  const root = await fixtureRoot('unknown'); const config = { deviceId: randomUUID(), deviceToken: 'a'.repeat(43), hubOrigin: 'https://fixture.invalid' };
  await writePrivate(resolve(root, '.local/hub-connector.json'), config); await writePrivate(resolve(root, '.local/computer-collaboration.json'), { version: 1, deviceId: config.deviceId, hubOrigin: config.hubOrigin, controlEnabled: true, receiveEnabled: false, allowedDeviceIds: [], allowedProjectRoots: [] });
  let mutations = 0, queries = 0;
  const client = createCollaborationClient({ root, fetchImpl: async (url, options) => { const body = JSON.parse(options.body); if (body.operation === 'receipt') { queries++; return new Response(JSON.stringify({ state: 'accepted', operationId: body.operationId }), { headers: { 'content-type': 'application/json' } }); } mutations++; throw new Error('Connection lost after target dispatch'); } });
  const deviceId = randomUUID(), request = { operation: 'send', threadId: randomUUID(), prompt: 'fixture', operationId: randomUUID() };
  const result = await client.call(deviceId, request); assert.equal(result.state, 'unknown'); assert.equal(result.operationId, request.operationId);
  assert.equal((await client.call(deviceId, request)).state, 'accepted'); assert.equal(mutations, 1); assert.equal(queries, 1);
  checks.push({ name: 'transport unknown no replay', passed: true, mutations, receiptQueries: queries }); await evidence();
});
test('TOML registration preserves providers and foreign servers; refuses quoted/inline/edited conflicts and junctions', async () => {
  const root = await fixtureRoot('registration'), codexHome = resolve(root, 'codex-home'); await mkdir(codexHome);
  const config = resolve(codexHome, 'config.toml');
  const original = '# user fixture\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture provider"\nbase_url="https://fixture.invalid/v1"\nexperimental_bearer_token="isolated-secret-fixture"\n[mcp_servers.external]\ncommand="fixture-command"\n';
  await writeFile(config, original);
  await registerCollaboration({ root, codexHome, enabled: true });
  const registered = await readFile(config, 'utf8'); assert.ok(registered.startsWith(original)); assert.equal(TOML.parse(registered).mcp_servers.external.command, 'fixture-command');
  await registerCollaboration({ root, codexHome, enabled: false }); assert.equal(await readFile(config, 'utf8'), original);
  const noNewline = 'model="fixture"'; await writeFile(config, noNewline);
  await Promise.all([registerCollaboration({ root, codexHome, enabled: true }), registerCollaboration({ root, codexHome, enabled: true })]);
  const concurrent = await readFile(config, 'utf8'); assert.equal(concurrent.split('[mcp_servers.' + collaborationServerName + ']').length, 2);
  await registerCollaboration({ root, codexHome, enabled: false }); assert.equal(await readFile(config, 'utf8'), noNewline);
  const raceRoot = await fixtureRoot('registration-race'), raceHome = resolve(raceRoot, 'codex-home'); await mkdir(raceHome); const raceConfig = resolve(raceHome, 'config.toml'); await writeFile(raceConfig, 'model="before"\n');
  await assert.rejects(registerCollaboration({ root: raceRoot, codexHome: raceHome, enabled: true, beforeReplace: () => writeFile(raceConfig, 'model="concurrent-editor"\n') }), e => e.code === 'MCP_CONFIG_CHANGED');
  assert.equal(await readFile(raceConfig, 'utf8'), 'model="concurrent-editor"\n');
  await assert.rejects(registerCollaboration({ root: raceRoot, codexHome: raceHome, enabled: true }), e => e.code === 'MCP_REGISTRATION_RECOVERY_REQUIRED');
  assert.equal(await readFile(resolve(raceRoot, '.local/collaboration-config-backup.toml'), 'utf8'), 'model="before"\n');
  for (const text of [`[mcp_servers."${collaborationServerName}"]\ncommand="foreign"\n`, `[mcp_servers.'${collaborationServerName}']\ncommand='foreign'\n`, `mcp_servers = { ${collaborationServerName} = { command = "foreign" } }\n`]) {
    await writeFile(config, text); await assert.rejects(registerCollaboration({ root, codexHome, enabled: true }), e => e.code === 'MCP_REGISTRATION_CONFLICT'); assert.equal(await readFile(config, 'utf8'), text);
  }
  await writeFile(config, original); await registerCollaboration({ root, codexHome, enabled: true });
  const edit = (await readFile(config, 'utf8')).replace('command = ', 'command = "user-edit" # '); await writeFile(config, edit);
  await assert.rejects(registerCollaboration({ root, codexHome, enabled: false }), e => e.code === 'MCP_REGISTRATION_CONFLICT'); assert.equal(await readFile(config, 'utf8'), edit);
  const linkRoot = await fixtureRoot('config-link'), link = resolve(linkRoot, 'linked-home'); await symlink(codexHome, link, 'junction');
  await assert.rejects(registerCollaboration({ root: linkRoot, codexHome: link, enabled: true }), e => e.code === 'MCP_CONFIG_UNSAFE');
  const backupRoot = await fixtureRoot('backup-link'); await mkdir(resolve(backupRoot, '.local')); await mkdir(resolve(backupRoot, '.local/collaboration-config-backup.toml'));
  await rm(resolve(backupRoot, '.local/collaboration-config-backup.toml'), { recursive: true });
  await symlink(codexHome, resolve(backupRoot, '.local/collaboration-config-backup.toml'), 'junction');
  await assert.rejects(registerCollaboration({ root: backupRoot, codexHome, enabled: true }), e => e.code === 'MCP_CONFIG_UNSAFE');
  checks.push({ name: 'isolated TOML registration', passed: true, artifactRoot: root, verified: ['preserved provider/key fixture', 'owned remove only', 'quoted equivalents', 'inline conflict', 'edited block preserved', 'junction refused'] }); await evidence();
});
test('settings default off, old Hub unavailable, disabled changes preserve connection and avoid real registration', async () => {
  const root = await fixtureRoot('settings');
  const first = await collaborationSettings({ action: 'get-collaboration-state' }, { root }); assert.equal(first.collaboration.controlEnabled, false); assert.equal(first.collaboration.receiveEnabled, false);
  const config = { deviceId: randomUUID(), deviceToken: 'a'.repeat(43), hubOrigin: 'https://old.invalid', bridgePort: 4317 };
  await writePrivate(resolve(root, '.local/hub-connector.json'), config);
  const before = await readFile(resolve(root, '.local/hub-connector.json'), 'utf8');
  const deps = { root, fetchImpl: async () => new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403, headers: { 'content-type': 'application/json' } }), bridge: async () => ({ projects: [] }), register: async () => ({ status: 'disabled' }) };
  const state = await collaborationSettings({ action: 'get-collaboration-state' }, deps); assert.equal(state.collaboration.featureAvailable, false); assert.match(state.collaboration.error, /服务器尚未支持/);
  await assert.rejects(hubCollaboration(config, null, null, { fetchImpl: deps.fetchImpl }), e => e.code === 'FEATURE_UNAVAILABLE');
  await assert.rejects(collaborationSettings({ action: 'save-collaboration', controlEnabled: true, receiveEnabled: false, allowedDeviceIds: [], allowedProjectRoots: [] }, deps), e => e.code === 'FEATURE_UNAVAILABLE');
  assert.equal(await readFile(resolve(root, '.local/hub-connector.json'), 'utf8'), before);
  await writePrivate(resolve(root, '.local/computer-collaboration.json'), { version: 1, deviceId: config.deviceId, hubOrigin: config.hubOrigin, controlEnabled: true, receiveEnabled: true, allowedDeviceIds: [randomUUID()], allowedProjectRoots: [resolve(root, 'missing-old-project')] });
  const p = await readPrivate(resolve(root, '.local/computer-collaboration.json'));
  const revoked = await collaborationSettings({ action: 'save-collaboration', controlEnabled: false, receiveEnabled: true, allowedDeviceIds: p.allowedDeviceIds, allowedProjectRoots: p.allowedProjectRoots }, { ...deps, fetchImpl: async () => { throw new Error('Must not contact offline Hub for revocation'); } });
  assert.equal(revoked.collaboration.controlEnabled, false); assert.equal(revoked.collaboration.receiveEnabled, true);
  checks.push({ name: 'default off and old Hub', passed: true, verified: ['both default off', 'feature unavailable', 'existing pairing untouched'] }); await evidence();
});
async function runChild(source) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const code = await new Promise(yes => child.on('exit', yes)); assert.equal(code, 0, stderr); return JSON.parse(stdout.trim());
}
test('multiple MCP processes preserve distinct IDs and dispatch a shared ID once', async () => {
  const root = await fixtureRoot('multiprocess'), config = { deviceId: randomUUID(), deviceToken: 'a'.repeat(43), hubOrigin: 'https://fixture.invalid' };
  await writePrivate(resolve(root, '.local/hub-connector.json'), config); await writePrivate(resolve(root, '.local/computer-collaboration.json'), { version: 1, deviceId: config.deviceId, hubOrigin: config.hubOrigin, controlEnabled: true, receiveEnabled: false, allowedDeviceIds: [], allowedProjectRoots: [] });
  const deviceId = randomUUID(), threadId = randomUUID(), sharedId = randomUUID();
  const moduleUrl = new URL('../scripts/collaboration-client.mjs', import.meta.url).href;
  const sources = [sharedId, sharedId, randomUUID(), randomUUID(), randomUUID(), randomUUID()].map(operationId => `import {appendFile} from 'node:fs/promises';import {createCollaborationClient} from ${JSON.stringify(moduleUrl)};const root=${JSON.stringify(root)};const client=createCollaborationClient({root,fetchImpl:async (url,options)=>{const q=JSON.parse(options.body);if(q.operation!=='receipt')await appendFile(root+'/mutations.txt',q.operationId+'\\n');return new Response(JSON.stringify({state:q.operation==='receipt'?'unknown':'accepted',operationId:q.operationId}),{headers:{'content-type':'application/json'}})}});console.log(JSON.stringify(await client.call(${JSON.stringify(deviceId)},{operation:'send',operationId:${JSON.stringify(operationId)},threadId:${JSON.stringify(threadId)},prompt:'fixture'})));`);
  const results = await Promise.all(sources.map(runChild)); assert.equal(results.length, 6);
  const rows = (await readFile(resolve(root, 'mutations.txt'), 'utf8')).trim().split('\n'); assert.equal(rows.length, 5); assert.equal(rows.filter(id => id === sharedId).length, 1);
  assert.equal((await readdir(resolve(root, '.local/collaboration-outbox'))).filter(name => name.endsWith('.json')).length, 5);
  checks.push({ name: 'cross-process durable operation reservation', passed: true, processes: 6, uniqueRecords: 5, actualDispatches: 5, sharedIdDispatches: 1 }); await evidence();
});
test('abandoned native settings mutex releases and isolated uninstall preserves foreign/edited config', async () => {
  const root = await fixtureRoot('lifecycle'), codexHome = resolve(root, 'codex-home'); await mkdir(codexHome); const config = resolve(codexHome, 'config.toml'); await writeFile(config, 'model="fixture"\n');
  await registerCollaboration({ root, codexHome, enabled: true });
  await writePrivate(resolve(root, '.local/computer-collaboration.json'), { controlEnabled: true, receiveEnabled: true });
  const cleaned = await disableCollaborationForUninstall({ root }); assert.equal(cleaned.ownedRegistrationRemoved, true); assert.equal(await readFile(config, 'utf8'), 'model="fixture"\n');
  await registerCollaboration({ root, codexHome, enabled: true }); const edited = (await readFile(config, 'utf8')).replace('command = ', 'command = "edited" # '); await writeFile(config, edited);
  const preserved = await disableCollaborationForUninstall({ root }); assert.equal(preserved.disabled, true); assert.equal(preserved.configurationPreserved, true); assert.equal(preserved.ownedRegistrationRemoved, false); assert.equal(await readFile(config, 'utf8'), edited); assert.equal((await readPrivate(resolve(root, '.local/computer-collaboration.json'))).controlEnabled, false);
  const moduleUrl = new URL('../scripts/collaboration-common.mjs', import.meta.url).href;
  const lockPath = resolve(root, '.local/abandoned-mutex');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import {withCollaborationLock} from ${JSON.stringify(moduleUrl)};await withCollaborationLock(${JSON.stringify(lockPath)},async()=>{console.log('held');await new Promise(()=>{});});`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise(yes => child.stdout.once('data', yes)); child.kill(); await new Promise(yes => child.once('exit', yes));
  assert.equal(await withCollaborationLock(lockPath, async () => 'recovered'), 'recovered');
  checks.push({ name: 'isolated lifecycle and abandoned mutex', passed: true, verified: ['owned registration removed', 'edited foreign config preserved', 'policy disabled first', 'killed lock owner releases mutex'] }); await evidence();
});
test('entry root trailing separator resolves the sibling upgrade journal and explicit connector pause blocks source tools', async () => {
  const root = await fixtureRoot('pause-upgrade'), config = { deviceId: randomUUID(), deviceToken: 'a'.repeat(43), hubOrigin: 'https://fixture.invalid' };
  await writePrivate(resolve(root, '.local/hub-connector.json'), config); await writePrivate(resolve(root, '.local/computer-collaboration.json'), { version: 1, deviceId: config.deviceId, hubOrigin: config.hubOrigin, controlEnabled: true, receiveEnabled: false, allowedDeviceIds: [], allowedProjectRoots: [] });
  let calls = 0; const client = createCollaborationClient({ root: root + '/', fetchImpl: async () => { calls++; throw new Error('No real network should be called'); } });
  await writePrivate(root + '.upgrade-journal.json', { fixture: true });
  await assert.rejects(client.devices(), e => e.code === 'COLLABORATION_UPGRADING'); assert.equal(calls, 0);
  await rm(root + '.upgrade-journal.json');
  await writePrivate(resolve(root, '.local/connector-control.json'), { version: 2, paused: true, pauseScope: 'persistent', pausedSession: null, autoStart: false, autoStartSelected: true, startupPending: false, bootstrapPending: false, revision: 'fixture', settingsRevision: 'fixture', disconnectVerified: true });
  await assert.rejects(client.devices(), e => e.code === 'COLLABORATION_CONNECTOR_PAUSED'); assert.equal(calls, 0);
  checks.push({ name: 'entry trailing separator and pause gate', passed: true, networkRequests: calls }); await evidence();
});
