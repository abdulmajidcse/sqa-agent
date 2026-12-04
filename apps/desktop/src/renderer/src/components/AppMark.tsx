/** The app's mark (same drawing as build/icon.png): a magnifier with a check mark on an indigo square. */
export function AppMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="100 100 824 824" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="app-mark-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6366f1" />
          <stop offset="1" stopColor="#4338ca" />
        </linearGradient>
      </defs>
      <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#app-mark-bg)" />
      <g fill="none" stroke="#fff" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="448" cy="448" r="202" strokeWidth="52" />
        <path d="M610 610 L790 790" strokeWidth="104" />
        <path d="M356 452 L424 520 L552 384" strokeWidth="60" />
      </g>
    </svg>
  );
}
