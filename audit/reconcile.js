const DISPLAYED = new Map([
  ['available', 'free'],
  ['occupied', 'busy'],
  ['blocked', 'offline'],
]);

export const baseClassifications = Object.freeze([
  'matched',
  'false-free',
  'hidden-free',
  'wrong-restriction',
  'unconfirmed-free',
  'platform-unknown',
  'site-unknown',
  'both-unknown',
]);

export const layoutClassifications = Object.freeze([
  'matched',
  'false-free',
  'hidden-free',
  'wrong-restriction',
  'unconfirmed-free',
  'transition-misguidance',
  'layout-unproven',
  'platform-unknown',
  'site-unknown',
  'both-unknown',
]);

export function classificationSet(extended) {
  return extended ? layoutClassifications : baseClassifications;
}

function proven(layout) {
  return layout.layout !== 'unknown' && layout.proven !== false;
}

function transitional(layout) {
  return layout.phase === 'transition';
}

// The comparison keeps the legacy verdict whenever the layout is proven and
// outside a transition.  A record that is structurally valid but cannot prove
// which layout produced it leaves a boundary to verify instead of a verdict.
// During a transition the port may let an existing session finish while it
// must not take a new vehicle, so a visible `free` there is misguidance even
// when the port is physically idle.
export function comparison(site, publicStatus, layout) {
  const expected = DISPLAYED.get(site);
  if (!expected) {
    return publicStatus === 'unknown' ? 'both-unknown'
      : publicStatus === 'free' ? 'unconfirmed-free' : 'site-unknown';
  }
  if (layout && !proven(layout)) {
    return publicStatus === 'unknown' ? 'both-unknown' : 'layout-unproven';
  }
  if (publicStatus === 'unknown') return 'platform-unknown';
  if (layout && transitional(layout) && publicStatus === 'free' && expected === 'free') {
    return 'transition-misguidance';
  }
  if (publicStatus === expected) return 'matched';
  if (publicStatus === 'free') return 'false-free';
  if (expected === 'free') return 'hidden-free';
  return 'wrong-restriction';
}

export function compare(site, publicStatus) {
  return comparison(site, publicStatus, null);
}

export function handsetImpact(label) {
  if (label === 'false-free' || label === 'transition-misguidance') return 'misdirected';
  if (label === 'hidden-free') return 'unlisted-capacity';
  if (label === 'unconfirmed-free') return 'unproven-offer';
  return null;
}

export function seek(intervals, tick) {
  let left = 0;
  let right = intervals.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (intervals[middle].to <= tick) left = middle + 1;
    else right = middle;
  }
  const interval = intervals[left];
  return interval && interval.from <= tick ? interval : null;
}

export function reconcile(siteSegments, platformSegments, period) {
  let siteIndex = 0;
  let publicIndex = 0;
  let cursor = period.from;
  const intervals = [];
  while (cursor < period.to) {
    const site = siteSegments[siteIndex];
    const publicState = platformSegments[publicIndex];
    if (!site || !publicState || site.from > cursor || publicState.from > cursor
        || site.to <= cursor || publicState.to <= cursor) {
      throw new Error('物理状态与公开状态未覆盖完整复盘范围');
    }
    const end = Math.min(site.to, publicState.to, period.to);
    const label = comparison(site.state, publicState.status, site.layout);
    const publication = publicState.publication;
    const row = {
      from: cursor,
      to: end,
      classification: label,
      effect: handsetImpact(label),
      site: {
        state: site.state,
        reason: site.reason,
        evidence: site.evidence,
        ...(site.sinceEvidence ? { sinceEvidence: site.sinceEvidence } : {}),
        ...(site.fault !== undefined ? { fault: site.fault } : {}),
      },
      platform: {
        status: publicState.status,
        receipt: publication ? {
          id: publication.id,
          version: publication.version,
          applied: publication.applied,
          issued: publication.issued,
          expires: publication.expires,
          sourceSequence: publication.sourceSequence,
          sourceAssessment: publication.sourceAssessment,
        } : null,
      },
    };
    if (site.layout) {
      row.layout = site.layout;
      row.service = site.service;
    }
    intervals.push(row);
    cursor = end;
    if (site.to === end) siteIndex++;
    if (publicState.to === end) publicIndex++;
  }
  return intervals;
}

export function durations(intervals, extended = false) {
  const totals = Object.fromEntries(classificationSet(extended).map((label) => [label, 0]));
  for (const row of intervals) {
    totals[row.classification] += row.to - row.from;
  }
  return totals;
}

export function connectorTotals(ports, extended = false) {
  const groups = new Map();
  for (const port of ports) {
    const totals = groups.get(port.connector) ?? {
      connector: port.connector,
      ports: 0,
      durations: durations([], extended),
    };
    totals.ports++;
    for (const label of classificationSet(extended)) {
      totals.durations[label] += port.durations[label];
    }
    groups.set(port.connector, totals);
  }
  return [...groups.values()].sort((left, right) => left.connector.localeCompare(right.connector, 'en'));
}

export function mismatchEpisodes(intervals) {
  const episodes = [];
  for (const row of intervals) {
    if (!row.effect) {
      continue;
    }
    const previous = episodes.at(-1);
    if (previous?.to === row.from && previous.effect === row.effect
        && previous.receipt === row.platform.receipt?.id
        && previous.layout === (row.layout?.layout ?? null)) {
      previous.to = row.to;
      previous.reasons = [...new Set([...previous.reasons, row.site.reason])];
      continue;
    }
    episodes.push({
      from: row.from,
      to: row.to,
      effect: row.effect,
      receipt: row.platform.receipt?.id ?? null,
      reasons: [row.site.reason],
      ...(row.layout ? { layout: row.layout.layout, phase: row.layout.phase } : {}),
    });
  }
  return episodes;
}

// Group consecutive identical service qualifications.  Each group names the
// layout and phase that produced it, so a crew can see exactly when an
// existing session could finish but a new vehicle could not be taken.
export function serviceSegments(intervals) {
  const groups = [];
  for (const row of intervals) {
    if (!row.layout || !row.service) continue;
    const previous = groups.at(-1);
    const same = previous?.to === row.from && previous.layout === row.layout.layout
      && previous.phase === row.layout.phase
      && previous.proven === row.layout.proven
      && previous.existingSession === row.service.existingSession
      && previous.newSession === row.service.newSession;
    if (same) {
      previous.to = row.to;
      continue;
    }
    groups.push({
      from: row.from,
      to: row.to,
      layout: row.layout.layout,
      phase: row.layout.phase,
      proven: row.layout.proven,
      existingSession: row.service.existingSession,
      newSession: row.service.newSession,
      evidence: row.site.evidence,
    });
  }
  return groups;
}

export function layoutDurations(intervals) {
  const groups = new Map();
  for (const row of intervals) {
    if (!row.layout) continue;
    const key = `${row.layout.layout}:${row.layout.phase}`;
    const found = groups.get(key) ?? {
      layout: row.layout.layout,
      phase: row.layout.phase,
      proven: row.layout.proven,
      duration: 0,
      durations: durations([], true),
    };
    found.duration += row.to - row.from;
    found.durations[row.classification] += row.to - row.from;
    groups.set(key, found);
  }
  return [...groups.values()].sort((left, right) =>
    left.layout.localeCompare(right.layout, 'en') || left.phase.localeCompare(right.phase, 'en'));
}

// Every interval whose layout cannot be attributed is a pending boundary.
// Boundaries are merged across consecutive verdicts with the same source.
export function unprovenBoundaries(intervals) {
  const boundaries = [];
  for (const row of intervals) {
    if (!row.layout || row.layout.layout !== 'unknown') continue;
    const previous = boundaries.at(-1);
    if (previous?.to === row.from) {
      previous.to = row.to;
      continue;
    }
    boundaries.push({
      from: row.from,
      to: row.to,
      reason: row.site.reason,
      evidence: row.site.evidence,
    });
  }
  return boundaries;
}

// Only evidence-backed misguidance for a new arrival is listed.  An unknown
// layout stays a boundary; it is not promoted to an error.
export function guidanceErrors(intervals) {
  const errors = [];
  for (const row of intervals) {
    if (row.classification !== 'transition-misguidance') continue;
    const previous = errors.at(-1);
    if (previous?.to === row.from && previous.receipt === (row.platform.receipt?.id ?? null)) {
      previous.to = row.to;
      continue;
    }
    errors.push({
      from: row.from,
      to: row.to,
      effect: 'misdirected',
      reason: row.site.reason,
      layout: row.layout.layout,
      phase: row.layout.phase,
      evidence: row.site.evidence,
      receipt: row.platform.receipt?.id ?? null,
    });
  }
  return errors;
}
