import { basename, resolve } from 'node:path';
import { open, mkdir, lstat, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import {
  COLLABORATION_FILE_LIMIT, FILE_CHUNK_BYTES, UUID, fail, readPrivate, writePrivate, withCollaborationLock,
} from './collaboration-common.mjs';

function decodeFilePart(part, request, offset, previous) {
  const invalid = () => fail('FILE_PROTOCOL_ERROR', 502, '文件分块或校验值不匹配，下载已停止。');
  if (!part || part.threadId !== request.threadId || part.path !== request.path ||
      !Number.isSafeInteger(part.size) || part.size < 0 || part.size > COLLABORATION_FILE_LIMIT ||
      !(Buffer.isBuffer(part.bytes) || typeof part.bytes === 'string')) invalid();
  // A 4.0.0 peer ignores the new kind and returns a single bounded file.
  const legacy = part.offset === undefined && part.version === undefined && part.chunkSha256 === undefined;
  if (legacy) {
    if (offset !== 0 || part.size > FILE_CHUNK_BYTES) invalid();
  } else if (part.offset !== offset || typeof part.version !== 'string' || !/^[a-f0-9]{64}$/.test(part.version) ||
      (previous && (part.version !== previous.version || part.size !== previous.size))) invalid();
  const length = Math.min(part.size - offset, FILE_CHUNK_BYTES);
  if (length < 0) invalid();
  let bytes = part.bytes;
  if (typeof bytes === 'string') {
    if (bytes.length !== 4 * Math.ceil(length / 3)) invalid();
    bytes = Buffer.from(part.bytes, 'base64');
    if (bytes.toString('base64') !== part.bytes) invalid();
  }
  if (bytes.length !== length ||
      createHash('sha256').update(bytes).digest('hex') !== (legacy ? part.sha256 : part.chunkSha256)) invalid();
  if (offset + length === part.size && (typeof part.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(part.sha256))) invalid();
  return bytes;
}

const invalidCheckpoint = () => fail('DOWNLOAD_CHECKPOINT_INVALID', 409, '本机未完成的文件校验失败，请重新发起下载。');
const notFound = () => fail('DOWNLOAD_NOT_FOUND', 404, '未找到对应的下载断点。请核对电脑、任务和文件路径，去掉 downloadId 重新发起下载。');
const unsafe = () => fail('DOWNLOAD_DIRECTORY_UNSAFE', 403, '本机下载目录或临时文件不安全，请检查链接。');

async function privateDirectory(local, name) {
  const path = resolve(local, name);
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) unsafe();
  return path;
}

async function privateStat(path) {
  let stat;
  try { stat = await lstat(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.nlink !== 1n) unsafe();
  return stat;
}

async function hashPrefix(handle, length, signal) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(length, FILE_CHUNK_BYTES));
  for (let position = 0; position < length;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(length - position, buffer.length), position);
    if (!bytesRead) invalidCheckpoint();
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash;
}

async function openPartial(file, stat) {
  if (!stat) return open(file, 'wx+', 0o600);
  const handle = await open(file, 'r+');
  const opened = await handle.stat({ bigint: true });
  if (!opened.isFile() || opened.ino !== stat.ino || opened.nlink !== 1n ||
      (process.platform !== 'win32' && opened.dev !== stat.dev)) {
    await handle.close();
    unsafe();
  }
  return handle;
}

async function loadCheckpoint(record, stat, downloadId) {
  const info = await privateStat(record);
  if (!info || !stat) {
    // A completed rename may have been interrupted before checkpoint cleanup.
    if (info) await rm(record, { force: true });
    if (downloadId !== undefined) notFound();
    return null;
  }
  if (info.size > 4096n) invalidCheckpoint();
  let saved;
  try { saved = await readPrivate(record); }
  catch (error) { if (error instanceof SyntaxError) invalidCheckpoint(); throw error; }
  if (downloadId !== undefined && downloadId !== saved?.id) notFound();
  if (typeof saved?.id !== 'string' || !UUID.test(saved.id) || typeof saved.version !== 'string' || !/^[a-f0-9]{64}$/.test(saved.version) ||
      !Number.isSafeInteger(saved.size) || saved.size > COLLABORATION_FILE_LIMIT ||
      !Number.isSafeInteger(saved.received) || saved.received <= 0 || saved.received >= saved.size ||
      saved.received % FILE_CHUNK_BYTES || stat.size < saved.received || stat.size > saved.size ||
      typeof saved.prefixSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(saved.prefixSha256)) invalidCheckpoint();
  return saved;
}

// Only local, verified prefixes survive interruptions. The server and sender do
// not need to remember a transfer. Neither the MCP caller nor the record selects
// a local filesystem path. A new pairing cannot inherit another identity's data.
export async function downloadFile({ root, binding, deviceId, request, readPart, checkBinding,
  signal, onProgress, downloadId, transferId = downloadId ?? randomUUID() }) {
  if (!UUID.test(transferId) || downloadId !== undefined && downloadId !== transferId) notFound();
  const local = resolve(root, '.local');
  if (!(await lstat(local)).isDirectory()) unsafe();
  const directory = await privateDirectory(local, 'collaboration-downloads');
  const resume = await privateDirectory(local, 'collaboration-partial');
  const { threadId, path } = request;
  const key = createHash('sha256').update(JSON.stringify([
    binding.hubOrigin, binding.deviceId, binding.deviceToken, deviceId, threadId, path,
  ])).digest('hex');
  const temporary = resolve(resume, key + '.part'), record = resolve(resume, key + '.json');
  const name = basename(path).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'result';
  const destination = resolve(directory, randomUUID() + '-' + name);
  const clear = async () => {
    await rm(record, { force: true });
    await rm(temporary, { force: true });
  };
  async function transfer() {
    let handle, saved, discard = false;
    try {
      signal?.throwIfAborted();
      const stat = await privateStat(temporary);
      saved = await loadCheckpoint(record, stat, downloadId);
      let received = saved?.received ?? 0;
      handle = await openPartial(temporary, stat);
      // A crash can leave a trailing uncommitted write. Never send a cursor for it.
      await handle.truncate(received);
      const hash = await hashPrefix(handle, received, signal);
      if (saved) {
        if (hash.copy().digest('hex') !== saved.prefixSha256) invalidCheckpoint();
        if (saved.id !== transferId) await writePrivate(record, { ...saved, id: transferId });
        onProgress?.({ received, size: saved.size });
      }
      for (;;) {
        signal?.throwIfAborted();
        const part = await readPart(received ? received + ':' + saved.version : undefined);
        const bytes = decodeFilePart(part, request, received, saved);
        signal?.throwIfAborted();
        for (let written = 0; written < bytes.length;) {
          const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, received + written);
          if (!bytesWritten) fail('DOWNLOAD_WRITE_FAILED', 500);
          written += bytesWritten;
        }
        hash.update(bytes);
        received += bytes.length;
        await handle.sync();
        if (received < part.size) {
          const next = { id: transferId, version: part.version, size: part.size, received, prefixSha256: hash.copy().digest('hex') };
          await writePrivate(record, next);
          saved = next;
          onProgress?.({ received, size: part.size });
          continue;
        }
        // The last part always comes from an authorized live request, even when
        // the previous process died between its final write and publication.
        if (hash.digest('hex') !== part.sha256 || (await handle.stat()).size !== received ||
            (await hashPrefix(handle, received, signal)).digest('hex') !== part.sha256) {
          fail('FILE_PROTOCOL_ERROR', 502, '文件大小或完整性校验失败，请重新下载。');
        }
        await checkBinding();
        signal?.throwIfAborted();
        const present = await privateStat(temporary);
        if (!present || present.ino !== (await handle.stat({ bigint: true })).ino || present.size !== BigInt(received)) unsafe();
        await handle.close();
        // The random destination stays private until publication. Rename within
        // .local so filesystems without hard links can also publish atomically.
        if (!(await lstat(directory)).isDirectory() || await privateStat(destination)) unsafe();
        await rename(temporary, destination);
        discard = true;
        return { deviceId, threadId, path, localPath: destination, size: received, sha256: part.sha256 };
      }
    } catch (error) {
      // A paused local connector also returns 403. It can reconnect with
      // unchanged credentials, so keep its checkpoint like an offline peer.
      const revoked = error.status === 403 && error.code !== 'COLLABORATION_CONNECTOR_PAUSED';
      discard = error.code === 'DOWNLOAD_CHECKPOINT_INVALID' ||
        (handle && (!saved || revoked || /^(FILE_|INVALID_CURSOR|COLLABORATION_BINDING_CHANGED|DEVICE_REVOKED)/.test(error.code)));
      if (saved && !discard && !signal?.aborted) error.message += ' 已在本机保留下载断点，恢复连接后请用相同的电脑、任务和文件路径重试。';
      throw error;
    } finally {
      await handle?.close().catch(() => {});
      if (discard) await clear();
    }
  }
  // Keep a separate mutex per binding + file. Do not hold the settings lock
  // during transfers, and do not let another MCP process write the same prefix.
  try { return await withCollaborationLock(temporary, transfer, { tryOnly: true }); }
  catch (error) {
    if (['COLLABORATION_SETTINGS_BUSY', 'EEXIST'].includes(error.code)) fail('DOWNLOAD_BUSY', 409, '该文件正在另一协作连接中下载，请稍后重试。');
    throw error;
  }
}
