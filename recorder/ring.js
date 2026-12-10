import { crc32 } from 'node:zlib';

const MAGIC = Buffer.from('BAYR');
const HEADER = 40;
const LEGACY_ABI = 1;
const EXTENDED_ABI = 2;
const SLOT = 40;
const MAX_CAPACITY = 4096;
const MAX_SEQUENCE = 0x7ffffffe;

export const flags = Object.freeze({
  present: 1,
  plugged: 2,
  enabled: 4,
  energized: 8,
  selfTest: 16,
  maintenance: 32,
});

const FLAG_MASK = Object.values(flags).reduce((mask, value) => mask | value, 0);

// ABI 2 keeps the forty-byte slot and reuses the former reserved word for a
// per-port layout tag and an upgrade phase tag.  A layout tag of zero is
// structurally valid but does not prove which layout the record belongs to.
export const layouts = Object.freeze({
  unspecified: 0,
  legacy: 1,
  extended: 2,
});

export const phases = Object.freeze({
  normal: 0,
  transition: 1,
});

export function ringHeader(bytes, file, boot) {
  if (bytes.length < HEADER || !bytes.subarray(0, 4).equals(MAGIC)) {
    throw new Error(`${file} 的共享环文件头无效`);
  }
  const version = bytes.readUInt16LE(4);
  const stride = bytes.readUInt16LE(6);
  if (![LEGACY_ABI, EXTENDED_ABI].includes(version) || stride !== SLOT) {
    throw new Error(`${file} 的控制器 ABI 不支持`);
  }
  const capacity = bytes.readUInt32LE(8);
  const actualBoot = bytes.readUInt32LE(12);
  const cursor = bytes.readUInt32LE(16);
  const captureTick = bytes.readUInt32LE(20);
  const begin = bytes.readUInt32LE(24);
  const end = bytes.readUInt32LE(28);
  const checksum = bytes.readUInt32LE(32);
  if (crc32(bytes.subarray(0, 32)) !== checksum || bytes.readUInt32LE(36) !== 0) {
    throw new Error(`${file} 的环头校验不符`);
  }
  if (!capacity || capacity > MAX_CAPACITY || bytes.length !== HEADER + SLOT * capacity) {
    throw new Error(`${file} 的环容量与文件长度不符`);
  }
  if (actualBoot !== boot || cursor > MAX_SEQUENCE) {
    throw new Error(`${file} 的启动代际或写入游标无效`);
  }
  if (begin !== end || begin % 2 || begin !== cursor * 2) {
    throw new Error(`${file} 的环头仍在写入或互相矛盾`);
  }
  return {
    abi: version,
    capacity,
    cursor,
    captureTick,
    first: Math.max(1, cursor - capacity + 1),
  };
}

function extendedTags(bytes, abi) {
  if (abi === LEGACY_ABI) {
    return bytes.readUInt32LE(28) === 0 ? { layout: 0, phase: 0 } : null;
  }
  const layout = bytes.readUInt16LE(28);
  const phase = bytes.readUInt16LE(30);
  if (layout > layouts.extended || phase > phases.transition) {
    return null;
  }
  if (layout !== layouts.extended && phase !== phases.normal) {
    return null;
  }
  return { layout, phase };
}

function slotBody(bytes, sequence, expectedTick, ports, abi) {
  const begin = bytes.readUInt32LE(0);
  const end = bytes.readUInt32LE(36);
  if (begin !== sequence * 2 || begin !== end) {
    return { problem: begin % 2 || end % 2 || begin !== end ? 'torn-slot' : 'wrong-generation' };
  }
  if (crc32(bytes.subarray(4, 32)) !== bytes.readUInt32LE(32)) {
    return { problem: 'slot-checksum' };
  }
  const observed = bytes.readUInt32LE(4);
  const tick = bytes.readUInt32LE(8);
  const port = bytes.readUInt16LE(12);
  const bits = bytes.readUInt16LE(14);
  const fault = bytes.readUInt16LE(16);
  const availableAmps = bytes.readUInt16LE(18);
  const session = bytes.readUInt32LE(20);
  const meterWatts = bytes.readInt32LE(24);
  const tags = extendedTags(bytes, abi);
  if (observed !== sequence || tick > expectedTick || !ports.has(port) || (bits & ~FLAG_MASK)
      || availableAmps > 1000 || meterWatts < 0 || meterWatts > 1000000
      || tags === null) {
    return { problem: 'slot-domain' };
  }
  const event = { sequence, tick, port, bits, fault, availableAmps, session, meterWatts };
  if (abi === EXTENDED_ABI) {
    event.layout = tags.layout;
    event.phase = tags.phase;
  }
  return { event };
}

export function readSnapshot(bytes, file, boot, ports) {
  const { abi, capacity, cursor, captureTick, first } = ringHeader(bytes, file, boot);
  const records = new Map();
  const diagnostics = [];
  for (let sequence = first; sequence <= cursor; sequence++) {
    const index = (sequence - 1) % capacity;
    const position = HEADER + SLOT * index;
    const slot = bytes.subarray(position, position + SLOT);
    const parsed = slotBody(slot, sequence, captureTick, ports, abi);
    if (parsed.event) {
      records.set(sequence, { ...parsed.event, file, shaPosition: position });
    } else {
      diagnostics.push({ sequence, position, reason: parsed.problem });
    }
  }
  return { abi, file, capacity, cursor, captureTick, first, records, diagnostics };
}
