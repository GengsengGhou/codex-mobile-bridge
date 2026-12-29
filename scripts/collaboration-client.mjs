import { resolve, extname } from 'node:path';
import { access } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { effectivePolicy, readPrivate, reservePrivate, UUID, fail, definitiveRejection, collaborationAuthorizationMessage,
  FILE_CHUNK_KIND, FILE_CHUNK_TYPE, parseFileChunk, isDownloadOnlyFile } from './collaboration-common.mjs';
import { downloadFile } from './collaboration-download.mjs';
import { connectorMayRun } from './connector-control.mjs';
import { collaborationNetworkError, certificateDateMessage } from './network-error.mjs';
import { clockAwareHubFetch } from './hub-clock.mjs';
import { performance } from 'node:perf_hooks';

const dateGuidance = error => error.network?.category === 'TLS_DATE' ? ` ${certificateDateMessage}` : error.network?.category === 'CLOCK' ? ` ${error.message}` : '';

export async function hubCollaboration(config, targetDeviceId, request, { fetchImpl, timeoutMs = 25000, signal } = {}) {
  const url = new URL(config.hubOrigin);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !(url.protocol === 'https:' || config.allowInsecureLocal && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) fail('INVALID_HUB', 400);
  if (!UUID.test(config.deviceId || '') || !/^[A-Za-z0-9_-]{43}$/.test(config.deviceToken || '')) fail('INVALID_DEVICE', 400);
  let response;
  const timeout = AbortSignal.timeout(timeoutMs);
  try { response = await (fetchImpl || ((endpoint, options) => clockAwareHubFetch(config, endpoint, options)))(url.origin + '/api/hub/collaboration/devices' + (targetDeviceId ? '/' + targetDeviceId : ''), { method: targetDeviceId ? 'POST' : 'GET', redirect: 'error', headers: { authorization: `Bearer ${config.deviceToken}`, 'x-bridge-client': 'computer-v1', ...(targetDeviceId ? { 'content-type': 'application/json' } : {}) }, body: targetDeviceId ? JSON.stringify(request) : undefined, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }); }
  catch (error) { throw collaborationNetworkError(error); }
  if ([404, 405].includes(response.status) && !targetDeviceId || response.status === 401 && !response.headers.get('content-type')?.includes('json')) fail('FEATURE_UNAVAILABLE', 503, '服务器尚未支持电脑协作，请由管理员更新服务器后重试。');
  let size = 0; const parts = [];
  try { for await (const part of response.body) { size += part.length; if (size > 2 * 1024 * 1024) fail('RESULT_TOO_LARGE', 413); parts.push(part); } }
  catch (error) { if (error.code === 'RESULT_TOO_LARGE') throw error; throw collaborationNetworkError(error); }
  if (response.ok && request?.operation === 'file' && request.kind === FILE_CHUNK_KIND && response.headers.get('content-type') === FILE_CHUNK_TYPE) {
    return parseFileChunk(Buffer.concat(parts));
  }
  let result; try { result = JSON.parse(Buffer.concat(parts).toString()); } catch { fail('FEATURE_UNAVAILABLE', 503, '服务器尚未支持电脑协作，请由管理员更新服务器后重试。'); }
  if (!targetDeviceId && !response.ok && ['FORBIDDEN', 'LOGIN_REQUIRED', 'NOT_FOUND'].includes(result.code)) fail('FEATURE_UNAVAILABLE', 503, '服务器尚未支持电脑协作，请由管理员更新服务器后重试。');
  if (!response.ok) fail(result.code || 'FEATURE_UNAVAILABLE', response.status, result.code === 'DEVICE_REVOKED' ? '服务器未接受当前设备凭据。请核对当前服务器和配对身份；必要时重新配对，再明确保存电脑协作授权。' : result.error);
  if (!targetDeviceId && (result.version !== 1 || result.sourceDeviceId !== config.deviceId || !Array.isArray(result.devices))) fail('FEATURE_UNAVAILABLE', 503);
  return result;
}
function checkDownloadBinding(current, original) {
  if (current.deviceId !== original.deviceId || current.deviceToken !== original.deviceToken || current.hubOrigin !== original.hubOrigin) {
    fail('COLLABORATION_BINDING_CHANGED', 403, collaborationAuthorizationMessage);
  }
}

export function createCollaborationClient({ root, fetchImpl } = {}) {
  root = resolve(root);
  const configPath = resolve(root, '.local/hub-connector.json'), policyPath = resolve(root, '.local/computer-collaboration.json'), journalPath = resolve(root, '.local/collaboration-outbox');
  let queue = Promise.resolve();
  const serialize = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
  async function enabled() {
    if (!await connectorMayRun(root)) fail('COLLABORATION_CONNECTOR_PAUSED', 403, '连接器已断开。请先连接，再使用电脑协作。');
    try { await access(root + '.upgrade-journal.json'); fail('COLLABORATION_UPGRADING', 503, '连接器正在升级，请完成升级后重新加载 Codex 连接。'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const config = await readPrivate(configPath); const policy = effectivePolicy(await readPrivate(policyPath), config);
    if (policy.requiresAuthorization) fail('COLLABORATION_BINDING_CHANGED', 403, collaborationAuthorizationMessage);
    if (policy.controlPending) fail('COLLABORATION_SETTINGS_PENDING', 503, '电脑协作设置正在保存，请稍后重试。');
    if (!config || !policy.controlEnabled) {
      const registration = await readPrivate(resolve(root, '.local/collaboration-registration-state.json'));
      if (registration?.status === 'error') fail(registration.code || 'COLLABORATION_REGISTRATION_FAILED', 409, registration.message || '电脑协作注册未完成。请在连接器设置中检查错误后重试。');
      fail('COLLABORATION_CONTROL_DISABLED', 403, '请在连接器设置中开启“本机 Codex 指挥其他电脑”。');
    }
    return config;
  }
  async function remote(deviceId, request, { binding, ...options } = {}) {
    const config = await enabled();
    if (binding) checkDownloadBinding(config, binding);
    if (!UUID.test(deviceId || '') || deviceId === config.deviceId) fail('INVALID_DEVICE', 400);
    const result = await hubCollaboration(config, deviceId, request, { fetchImpl, ...options });
    try {
      const current = await enabled();
      if (binding) checkDownloadBinding(current, binding);
      if (current.deviceId !== config.deviceId || current.hubOrigin !== config.hubOrigin) fail('COLLABORATION_BINDING_CHANGED');
    }
    catch (e) { e.collaborationDispatched = ['accepted', 'created', 'unknown'].includes(result?.state); throw e; }
    return result;
  }
  return {
    async devices() {
      const config = await enabled(); const data = await hubCollaboration(config, null, null, { fetchImpl }); const devices = [];
      const probes = await Promise.all(data.devices.slice(0, 10).map(async item => {
        if (!UUID.test(item.id || '') || !item.online) return null;
        try { const capability = await remote(item.id, { operation: 'capabilities' }, { timeoutMs: 5000 }); if (capability.deviceId !== item.id || capability.version !== 1) fail('DESKTOP_PROTOCOL_ERROR', 502); return { id: item.id, name: item.name, online: true }; }
        catch (error) { if (['TLS_DATE', 'CLOCK'].includes(error.network?.category)) throw error; return null; }
      }));
      await enabled(); return { devices: probes.filter(Boolean), authorizedOnly: true, discoveryTimeoutMs: 5000 };
    },
    async call(deviceId, request) {
      if (request.operation === 'create' || request.operation === 'send') return serialize(async () => {
        const config = await enabled();
        if (!UUID.test(deviceId || '') || deviceId === config.deviceId || typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 12000 || request.operation === 'send' && !UUID.test(request.threadId || '') || request.operation === 'create' && (typeof request.projectId !== 'string' || !request.projectId || request.projectId.length > 256) || request.title !== undefined && (typeof request.title !== 'string' || request.title.length > 200)) fail('INVALID_OPERATION', 400);
        const operationId = request.operationId || randomUUID(); if (!UUID.test(operationId)) fail('INVALID_OPERATION_ID', 400);
        const payload = { ...request, operationId }, payloadHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
        const recordPath = resolve(journalPath, operationId + '.json'); const existing = await readPrivate(recordPath);
        if (existing) {
          if (existing.deviceId !== deviceId || existing.sourceDeviceId !== config.deviceId || existing.hubOrigin !== config.hubOrigin || existing.payloadHash !== payloadHash) fail('OPERATION_CONFLICT', 409);
          try { return await remote(deviceId, { operation: 'receipt', operationId }); }
          catch (e) { return { state: 'unknown', operationId, code: e.code || 'TRANSPORT_UNAVAILABLE', message: 'Receipt query failed. Do not resend this operation or create a replacement ID.' + dateGuidance(e) }; }
        }
        const entry = { deviceId, sourceDeviceId: config.deviceId, hubOrigin: config.hubOrigin, payloadHash, operation: payload.operation };
        if (!await reservePrivate(recordPath, entry)) {
          const concurrent = await readPrivate(recordPath);
          if (JSON.stringify(concurrent) !== JSON.stringify(entry)) fail('OPERATION_CONFLICT', 409);
          try { return await remote(deviceId, { operation: 'receipt', operationId }); }
          catch (e) { return { state: 'unknown', operationId, code: e.code || 'TRANSPORT_UNAVAILABLE', message: 'Receipt query failed. Do not resend this operation.' + dateGuidance(e) }; }
        }
        try { return await remote(deviceId, payload); }
        catch (e) { const rejected = !e.collaborationDispatched && definitiveRejection(e.code); return { state: rejected ? 'rejected' : 'unknown', operationId, code: e.collaborationDispatched ? 'DELIVERY_UNKNOWN' : e.code || 'TRANSPORT_UNAVAILABLE', message: (rejected ? 'The request was rejected before target acceptance.' : 'Query this operation receipt. Do not resend or create a replacement ID.') + dateGuidance(e) }; }
      });
      return remote(deviceId, request);
    },
    async wait(deviceId, threadId, { timeoutMs = 15000, turnId } = {}) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 20000) fail('INVALID_WAIT', 400);
      const deadline = performance.now() + timeoutMs;
      let status;
      do {
        try { status = await remote(deviceId, { operation: 'status', threadId }, { timeoutMs: Math.max(1, Math.ceil(Math.min(5000, timeoutMs === 0 ? 5000 : deadline - performance.now()))) }); }
        catch (e) { return { threadId, available: false, timedOut: performance.now() >= deadline, code: e.code || 'STATUS_UNAVAILABLE', ...(e.network?.category === 'TLS_DATE' ? { message: certificateDateMessage } : e.network?.category === 'CLOCK' ? { message: e.message } : {}) }; }
        if (status.statusOnly === true) {
          if (turnId || !/^(active|running|in_progress|inprogress)$/i.test(status.status)) return { ...status, timedOut: false };
        } else if (!status.available || status.needsAttention || !status.turnId || turnId && status.turnId !== turnId) {
          return { ...status, timedOut: false };
        }
        if (performance.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - performance.now())));
      } while (performance.now() <= deadline);
      return { ...status, timedOut: true };
    },
    async download(deviceId, threadId, path, { signal, onProgress, downloadId, transferId } = {}) {
      const binding = await enabled();
      const request = { operation: 'file', kind: FILE_CHUNK_KIND, threadId, path };
      const readPart = async cursor => {
        const query = cursor ? { ...request, cursor } : request;
        const options = { binding, signal, timeoutMs: 100000 };
        try { return await remote(deviceId, query, options); }
        catch (error) {
          // File reads are idempotent. Retry only this part after a transient disconnect.
          if (!signal?.aborted && ['RESET', 'TIMEOUT'].includes(error.network?.category)) return remote(deviceId, query, options);
          if (!cursor && error.code === 'FILE_NOT_AUTHORIZED') {
            const capabilities = await remote(deviceId, { operation: 'capabilities' }, { binding, signal });
            if (isDownloadOnlyFile(path) && (!Array.isArray(capabilities.downloadOnlyExtensions) ||
                !capabilities.downloadOnlyExtensions.includes(extname(path).toLowerCase()))) {
              fail('FILE_NOT_AUTHORIZED', 403, '请将存放该文件的电脑上的连接器升级到 5.1.0 或更高版本，再重试下载。');
            }
            if (capabilities.fileTransfer !== FILE_CHUNK_KIND) {
              fail('FILE_NOT_AUTHORIZED', 403, '对方连接器只支持 1 MiB 以内的授权文本、图片和 PDF。下载更大的文件请更新对方连接器。');
            }
          }
          throw error;
        }
      };
      return downloadFile({ root, binding, deviceId, request, readPart, signal, onProgress, downloadId, transferId,
        checkBinding: async () => checkDownloadBinding(await enabled(), binding),
      });
    }
  };
}
