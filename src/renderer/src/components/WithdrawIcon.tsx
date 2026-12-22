export function WithdrawIcon({ size }: { size: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10 2.5v8m-3-3 3 3 3-3" />
      <path d="M5.5 7H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3" />
      <path d="M21 12h-4a2.5 2.5 0 0 0 0 5h4" />
      <circle cx="17.5" cy="14.5" r=".8" fill="currentColor" stroke="none" />
    </svg>
  );
}
