import { loadManifest, uint } from '../recorder/contract.js';
import { readRecorder } from '../recorder/coverage.js';
import { readGateway } from '../gateway/receipts.js';
import { publicTimelines } from '../gateway/visibility.js';
import { replayStation } from '../station/service-state.js';
import {
  connectorTotals, durations, guidanceErrors, layoutDurations, mismatchEpisodes, reconcile,
  seek, serviceSegments, unprovenBoundaries,
} from './reconcile.js';
import { subjectLayout } from './layout.js';

export async function inspectBundle(directory) {
  const { root, manifest, manifestHash } = await loadManifest(directory);
  const { events, coverage, layoutAware } = await readRecorder(root, manifest);
  const { origins, ports: observed } = replayStation(events, manifest, layoutAware);
  const gateway = await readGateway(root, manifest, origins);
  const visible = publicTimelines(gateway.publications, manifest.ports, manifest.period);
  const ports = [...manifest.ports].sort((a, b) => a.index - b.index).map((port) => {
    const timeline = reconcile(observed.get(port.index), visible.get(port.index), manifest.period);
    const row = {
      ...port,
      durations: durations(timeline, layoutAware),
      episodes: mismatchEpisodes(timeline),
      timeline,
    };
    if (layoutAware) {
      row.layouts = layoutDurations(timeline);
      row.layoutBoundaries = unprovenBoundaries(timeline);
      row.serviceIntervals = serviceSegments(timeline);
      row.misguidance = guidanceErrors(timeline);
    }
    return row;
  });
  const report = {
    schema: layoutAware ? 2 : 1,
    station: manifest.station,
    boot: manifest.boot,
    period: manifest.period,
    policy: manifest.policy,
    manifestSha256: manifestHash,
    coverage,
    gateway: { sha256: gateway.sha256, ...gateway.diagnostics },
    connectorSummary: connectorTotals(ports, layoutAware),
    ports,
  };
  if (layoutAware) {
    report.layouts = {
      ports: Object.fromEntries(ports.map((port) => [port.id, {
        durations: layoutDurations(port.timeline),
        boundaries: port.layoutBoundaries,
      }])),
      misguidance: ports.flatMap((port) => port.misguidance
        .map((entry) => ({ port: port.id, ...entry }))),
      boundaries: ports.flatMap((port) => port.layoutBoundaries
        .map((entry) => ({ port: port.id, ...entry }))),
    };
  }
  return report;
}

export function explain(report, portId, tick) {
  uint(tick, report.period.from, report.period.to - 1, '调查时点');
  const port = report.ports.find((candidate) => candidate.id === portId);
  if (!port) {
    throw new Error('调查枪口不属于这份报告');
  }
  const interval = seek(port.timeline, tick);
  if (!interval) {
    throw new Error('报告未覆盖该调查时点');
  }
  const result = {
    station: report.station,
    port: port.id,
    connector: port.connector,
    tick,
    ...interval,
  };
  if (report.schema >= 2) {
    result.service = subjectLayout(interval);
  }
  return result;
}
