/** Hibiki mark: a snow gate over an echo. Colours are part of the brand, not of a theme. */
export function Logo({ size = 32 }: { size?: number }) {
  return <svg className="logo" width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <rect className="logo-ice" x="1" y="1" width="30" height="30" rx="10" />
    <path className="logo-gate" d="M7 10.4q9 2.6 18 0M9 14.6h14M11.6 11.4V24M20.4 11.4V24" />
    <path className="logo-echo" d="M13.6 19.4q2.4-2.4 4.8 0M14.6 22.6q1.4-1.4 2.8 0" />
  </svg>;
}
