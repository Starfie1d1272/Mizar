import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
import { readBoundedZip } from './zip32.mjs';
import { LIMITS, assertResourcePath, requireValue } from './index.mjs';

// 确定性 ZIP32：固定时间、普通文件、无 extra/comment/data descriptor；拒绝其它 ZIP 变体。
export function encodeArchive(entries) {
  requireValue(entries.size > 0 && entries.size <= LIMITS.files + 1, 'ZIP 文件数量超限');
  const locals = [],
    central = [];
  let offset = 0;
  for (const [path, bytes] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    assertResourcePath(path);
    const name = Buffer.from(path);
    const method = /\.(json|jsonl|txt)$/.test(path) ? 8 : 0;
    const data = method === 8 ? deflateRawSync(bytes, { level: 9 }) : bytes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4, 30);
    record.writeUInt32LE(0x20, 38);
    record.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(record, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const archive = Buffer.concat([...locals, directory, end]);
  requireValue(archive.length <= LIMITS.archiveBytes, '归档大小超限');
  return archive;
}
export function decodeArchive(archive) {
  return readBoundedZip(archive, {
    canonical: true,
    archiveBytes: LIMITS.archiveBytes,
    files: LIMITS.files + 1,
    totalBytes: LIMITS.totalBytes + LIMITS.manifestBytes,
    entryBytes: (name) => (name === 'pack-manifest.json' ? LIMITS.manifestBytes : LIMITS.fileBytes),
    path: assertResourcePath,
    error: 'ZIP 本地头与目录或限制不一致',
  });
}
