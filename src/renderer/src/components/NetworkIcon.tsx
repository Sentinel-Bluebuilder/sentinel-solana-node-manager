/** Network, drawn like the Windows wired-network mark: a screen with a cable plug at its lower corner. */
export function NetworkIcon({ size }: { size: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.6 15h9.6a1.8 1.8 0 0 0 1.8-1.8V5.3a1.8 1.8 0 0 0-1.8-1.8H6.8A1.8 1.8 0 0 0 5 5.3v4.2" />
      <path d="M14.6 15v3.5m-3 0h6" />
      <path d="M2.5 12.5H8v3.2a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1z" />
      <path d="M4.2 12.5v-1.4h2.1v1.4M5.25 16.7v3.8" />
    </svg>
  );
}
