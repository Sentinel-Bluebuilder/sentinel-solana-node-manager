// ─── Start-up wait ───
// `loading-region` marks every announced wait (role=status + aria-busy) in the app, so a page audit can tell a
// designed loading state from a silent one.
// Shown while the app starts or a refresh reloads it (language file, lock state, wallet). An empty window
// reads as finished to people and to the screen audit; this says "still loading" in every language.
// index.html carries the same markup statically, so it is there from the first paint, before any script.

export function BootPending({ label }: { label?: string }) {
  return (
    <div className="boot-pending loading-region" role="status" aria-busy="true" aria-label={label ?? 'Loading'}>
      <span className="boot-pending-ring" aria-hidden="true" />
      {label && <span className="boot-pending-label">{label}</span>}
    </div>
  );
}
