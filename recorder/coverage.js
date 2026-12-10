import { MAX_FILE, readDeclared } from './contract.js';
import { layouts, readSnapshot } from './ring.js';

const PHYSICAL = ['tick', 'port', 'bits', 'fault', 'availableAmps', 'session', 'meterWatts'];

function equivalent(left, right) {
  return PHYSICAL.every((key) => left[key] === right[key]);
}

// Attribution is stronger when a record carries a definitive layout tag or
// comes from a legacy-ABI snapshot, whose whole ring is legacy by definition.
function attribution(event, abis) {
  if (event.layout !== undefined) {
    if (event.layout === layouts.legacy) {
      return { layout: 'legacy', phase: 'normal', ranked: true };
    }
    if (event.layout === layouts.extended) {
      return { layout: 'extended', phase: event.phase ? 'transition' : 'normal', ranked: true };
    }
    return { layout: 'unknown', phase: 'unknown', ranked: false };
  }
  if (abis.get(event.file) === 1) {
    return { layout: 'legacy', phase: 'normal', ranked: true };
  }
  return { layout: 'unknown', phase: 'unknown', ranked: false };
}

export function assembleSnapshots(snapshots) {
  const records = new Map();
  const diagnostics = [];
  const abis = new Map(snapshots.map(({ file, abi }) => [file, abi]));
  let duplicates = 0;
  let previous = { cursor: 0, captureTick: 0 };
  for (const snapshot of snapshots) {
    if (snapshot.captureTick < previous.captureTick || snapshot.cursor < previous.cursor) {
      throw new Error('快照时间与写入游标顺序互相矛盾');
    }
    for (const issue of snapshot.diagnostics) {
      diagnostics.push({ ...issue, file: snapshot.file });
    }
    for (const event of snapshot.records.values()) {
      const found = records.get(event.sequence);
      if (!found) {
        records.set(event.sequence, event);
        continue;
      }
      if (!equivalent(found, event)) {
        throw new Error(`有两份内容不同的已提交环槽，序号 ${event.sequence}`);
      }
      const kept = attribution(found, abis);
      const seen = attribution(event, abis);
      if (kept.ranked && seen.ranked
          && (kept.layout !== seen.layout || kept.phase !== seen.phase)) {
        throw new Error(`同一环槽的布局归属互相矛盾，序号 ${event.sequence}`);
      }
      duplicates++;
      if (seen.ranked && !kept.ranked) {
        records.set(event.sequence, event);
      }
    }
    previous = snapshot;
  }
  const order = [...records.values()]
    .map((event) => ({ ...event, ...attribution(event, abis) }))
    .sort((a, b) => a.sequence - b.sequence);
  const resolved = new Map(order.map((event) => [event.sequence, event]));
  return { records: resolved, order, diagnostics, duplicates };
}

function gapsAndReplay(order, cursor) {
  const events = [];
  const gaps = [];
  let sequence = 1;
  let previousTick = 0;
  let prior = null;
  function addGap(last, until) {
    const gap = {
      kind: 'gap',
      first: sequence,
      last,
      from: previousTick,
      until,
      previous: prior,
    };
    gaps.push(gap);
    events.push(gap);
  }
  for (const event of order) {
    if (event.tick < previousTick) {
      throw new Error(`已提交控制器帧出现时钟倒退，序号 ${event.sequence}`);
    }
    if (event.sequence > sequence) {
      addGap(event.sequence - 1, event.tick);
    }
    events.push({ kind: 'slot', ...event });
    sequence = event.sequence + 1;
    previousTick = event.tick;
    prior = event.sequence;
  }
  if (sequence <= cursor) {
    addGap(cursor, null);
  }
  return { events, gaps };
}

export async function readRecorder(root, manifest) {
  const ports = new Set(manifest.ports.map(({ index }) => index));
  const snapshots = [];
  let capacity;
  for (const descriptor of manifest.snapshots) {
    const bytes = await readDeclared(root, descriptor, MAX_FILE);
    const snapshot = readSnapshot(bytes, descriptor.file, manifest.boot, ports);
    capacity ??= snapshot.capacity;
    if (snapshot.capacity !== capacity) {
      throw new Error('同一次控制器启动的环容量发生变化');
    }
    snapshots.push({ ...snapshot, sha256: descriptor.sha256 });
  }
  const last = snapshots.at(-1);
  const { records, order, diagnostics, duplicates } = assembleSnapshots(snapshots);
  if (last.captureTick < manifest.period.to) {
    throw new Error('最后一次环快照早于复盘时段终点');
  }
  const { events, gaps } = gapsAndReplay(order, last.cursor);
  // A schema-2 bundle declares the format change; an ABI-2 snapshot proves one
  // occurred even when the bundle was declared under the older schema.
  const layoutAware = manifest.schema >= 2 || snapshots.some(({ abi }) => abi >= 2);
  return {
    events,
    records,
    layoutAware,
    coverage: {
      cursor: last.cursor,
      captureTick: last.captureTick,
      committed: records.size,
      duplicates,
      missing: last.cursor - records.size,
      gaps: gaps.map(({ kind, ...gap }) => gap),
      snapshots: snapshots.map(({ abi, file, cursor, captureTick, sha256 }) => (layoutAware
        ? { abi, file, cursor, captureTick, sha256 }
        : { file, cursor, captureTick, sha256 })),
      unusableCopies: diagnostics,
    },
  };
}
