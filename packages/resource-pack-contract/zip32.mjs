import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';

/** Read bounded ZIP32 without extracting paths. The caller owns filename and domain limits. */
export function readBoundedZip(archive, policy) {
  const require = (condition) => {
    if (!condition) throw new Error(policy.error);
  };
  require(
    Buffer.isBuffer(archive) && archive.length >= 22 && archive.length <= policy.archiveBytes,
  );
  let end = archive.length - 22;
  const lowest = Math.max(0, end - 65535);
  while (
    end >= lowest &&
    (archive.readUInt32LE(end) !== 0x06054b50 ||
      end + 22 + archive.readUInt16LE(end + 20) !== archive.length)
  )
    end--;
  require(end >= lowest && archive.readUInt32LE(end + 4) === 0);
  const count = archive.readUInt16LE(end + 10);
  const start = archive.readUInt32LE(end + 16);
  require(count > 0 && count <= policy.files && count === archive.readUInt16LE(end + 8));
  require(start + archive.readUInt32LE(end + 12) === end);
  if (policy.canonical) require(end === archive.length - 22);
  const entries = new Map();
  const members = [];
  const folded = new Set();
  const ranges = [];
  let cursor = start;
  let total = 0;
  const extraValid = (bytes) => {
    for (let offset = 0; offset < bytes.length;) {
      require(offset + 4 <= bytes.length);
      const id = bytes.readUInt16LE(offset);
      const size = bytes.readUInt16LE(offset + 2);
      require((id !== 0x0001 || size === 0) && id !== 0x7075 && offset + 4 + size <= bytes.length);
      offset += 4 + size;
    }
  };
  for (let i = 0; i < count; i++) {
    require(cursor + 46 <= end && archive.readUInt32LE(cursor) === 0x02014b50);
    const r = archive.subarray(cursor, cursor + 46);
    const flags = r.readUInt16LE(8),
      method = r.readUInt16LE(10),
      checksum = r.readUInt32LE(16);
    const compressed = r.readUInt32LE(20),
      size = r.readUInt32LE(24),
      nameBytes = r.readUInt16LE(28);
    const extra = r.readUInt16LE(30),
      comment = r.readUInt16LE(32),
      offset = r.readUInt32LE(42);
    const attr = r.readUInt32LE(38),
      type = (attr >>> 16) & 0xf000;
    const next = cursor + 46 + nameBytes + extra + comment;
    require(
      !(flags & ~0x808) &&
        [0, 8].includes(method) &&
        r.readUInt16LE(34) === 0 &&
        [0, 0x4000, 0x8000].includes(type) &&
        next <= end &&
        offset + 30 <= start,
    );
    const rawName = archive.subarray(cursor + 46, cursor + 46 + nameBytes);
    const name = rawName.toString('utf8');
    const directory = name.endsWith('/');
    const previousEnd = ranges.at(-1)?.[1] ?? 0;
    require(
      Buffer.from(name).equals(rawName) &&
        !folded.has(name.toLowerCase()) &&
        ((flags & 0x800) !== 0 || rawName.every((byte) => byte < 0x80)) &&
        (directory ? policy.allowDirectory && size === 0 && type !== 0x8000 : type !== 0x4000),
    );
    policy.path(directory ? name.slice(0, -1) : name);
    folded.add(name.toLowerCase());
    const l = archive.subarray(offset, offset + 30);
    const localExtra = l.readUInt16LE(28);
    const data = offset + 30 + nameBytes + localExtra;
    const dataEnd = data + compressed;
    require(
      l.readUInt32LE(0) === 0x04034b50 &&
        l.readUInt16LE(6) === flags &&
        l.readUInt16LE(8) === method &&
        l.readUInt16LE(26) === nameBytes &&
        archive.subarray(offset + 30, offset + 30 + nameBytes).equals(rawName) &&
        dataEnd <= start,
    );
    extraValid(archive.subarray(cursor + 46 + nameBytes, cursor + 46 + nameBytes + extra));
    extraValid(archive.subarray(offset + 30 + nameBytes, data));
    let entryEnd = dataEnd;
    if (flags & 8) {
      const d =
        dataEnd + (dataEnd + 4 <= start && archive.readUInt32LE(dataEnd) === 0x08074b50 ? 4 : 0);
      require(
        d + 12 <= start &&
          archive.readUInt32LE(d) === checksum &&
          archive.readUInt32LE(d + 4) === compressed &&
          archive.readUInt32LE(d + 8) === size,
      );
      entryEnd = d + 12;
    } else {
      require(
        l.readUInt32LE(14) === checksum &&
          l.readUInt32LE(18) === compressed &&
          l.readUInt32LE(22) === size,
      );
    }
    if (policy.canonical)
      require(
        !directory &&
          offset === previousEnd &&
          r.readUInt16LE(4) === 20 &&
          r.readUInt16LE(6) === 20 &&
          flags === 0x800 &&
          r.readUInt16LE(12) === 0 &&
          r.readUInt16LE(14) === 33 &&
          extra === 0 &&
          comment === 0 &&
          attr === 0x20 &&
          l.subarray(4).equals(r.subarray(6, 32)),
      );
    total += size;
    require(
      size <= policy.entryBytes(name) &&
        total <= policy.totalBytes &&
        (policy.canonical || size <= Math.max(1024 * 1024, compressed * 100)),
    );
    ranges.push([offset, entryEnd]);
    members.push({ name, directory, data, dataEnd, size, method, checksum });
    cursor = next;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  require(
    cursor === end &&
      (!policy.canonical || ranges.at(-1)?.[1] === start) &&
      ranges.every((r, i) => i === 0 || r[0] >= ranges[i - 1][1]),
  );
  // Validate the entire directory, including the format discriminator, before allocating
  // any expanded data. A malformed or mislabeled archive cannot reach the larger decoder.
  const required = members.find((entry) => !entry.directory && entry.name === policy.requiredEntry);
  require(!policy.requiredEntry || required);
  const decode = ({ data, dataEnd, size, method, checksum }) => {
    const bytes = archive.subarray(data, dataEnd);
    const output =
      method === 8 ? inflateRawSync(bytes, { maxOutputLength: Math.max(1, size) }) : bytes;
    require(output.length === size && crc32(output) === checksum);
    return output;
  };
  if (required) {
    const output = decode(required);
    policy.validateRequiredEntry?.(output);
    entries.set(required.name, output);
  }
  for (const entry of members) {
    if (entry === required) continue;
    const output = decode(entry);
    if (!entry.directory) entries.set(entry.name, output);
  }
  return entries;
}
