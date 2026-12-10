// A service qualification depends on which vehicle asks for service.
export function subjectLayout(row) {
  const layout = row?.layout ?? { layout: 'unknown', phase: 'unknown', proven: false };
  return {
    layout: layout.layout,
    phase: layout.phase,
    proven: layout.proven,
    existingSession: row?.service?.existingSession ?? 'unknown',
    newSession: row?.service?.newSession ?? 'unknown',
  };
}
