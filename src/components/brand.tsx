/* eslint-disable @next/next/no-img-element -- same-origin brand logo from /public; no optimizer needed */

/**
 * Brand mark. Renders the configured logo (BRAND_LOGO_PATH, a same-origin file under /public) or,
 * when none is configured, a neutral placeholder compass drawn with the theme variables.
 * Decorative: the wordmark next to it carries the name.
 */
export function BrandMark({ size = 28, logoPath }: { size?: number; logoPath?: string | null }) {
  if (logoPath) {
    return <img src={logoPath} alt="" width={size} height={size} className="object-contain" style={{ width: size, height: size }} />;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden focusable="false">
      <rect x="1" y="1" width="30" height="30" rx="8" fill="var(--cc-soft)" />
      <circle cx="16" cy="16" r="10" fill="none" stroke="var(--cc-primary)" strokeWidth="2" />
      <path d="M16 7l3.2 9L16 25l-3.2-9z" fill="var(--cc-primary)" />
      <path d="M16 7l3.2 9h-6.4z" fill="var(--cc-accent)" />
      <circle cx="16" cy="16" r="1.4" fill="var(--cc-background)" />
    </svg>
  );
}

/**
 * The official full logo (compass, name, region and tagline in one lockup). Never recolored or redrawn:
 * it is shown only as the supplied artwork, scaled proportionally by height, on a light background.
 */
export function BrandLogo({ src, size, name, tagline, className = "" }: { src: string; size: { width: number; height: number } | null; name: string; tagline: string; className?: string }) {
  return (
    <img
      src={src}
      alt={`${name} — ${tagline}`}
      width={size?.width}
      height={size?.height}
      className={`w-auto ${className}`}
    />
  );
}

/** Compact navigation lockup for the default Carolinas identity. */
export function CompassWordmark() {
  return (
    <span className="compass-wordmark">
      <svg width="50" height="50" viewBox="-32 -32 64 64" aria-hidden="true">
        <g fill="none" stroke="currentColor">
          <circle r="25" />
          <circle r="21" strokeDasharray="1 2.1416" />
        </g>
        {[0, 90, 180, 270].map(angle => (
          <g key={angle} transform={`rotate(${angle})`}>
            <path fill="white" d="M0 0 10 -14 6 -4Z" />
            <path fill="currentColor" d="M-6 -6 0 -32 6 -6 0 0Z" />
            <path fill="#fff" fillOpacity=".6" d="M0 0 0 -32 6 -6Z" />
          </g>
        ))}
        <circle r="5" fill="var(--cc-primary)" />
        <circle r="2.5" fill="currentColor" />
      </svg>
      <span>Crisis Compass<small>Carolinas</small></span>
    </span>
  );
}
