"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

/**
 * The phone Menu: a native <details> (so it opens without JavaScript) that closes itself after navigating, on Escape,
 * and when tapping outside it. The layout is kept across navigations, so without this it would stay open on the next page.
 */
export function MobileMenu({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const pathname = usePathname();

  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [pathname]);

  useEffect(() => {
    const close = (e: Event) => {
      const el = ref.current;
      if (!el?.open) return;
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !el.contains(e.target as Node)) {
        el.open = false;
        if (e instanceof KeyboardEvent) el.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("keydown", close);
    document.addEventListener("click", close);
    return () => {
      document.removeEventListener("keydown", close);
      document.removeEventListener("click", close);
    };
  }, []);

  return (
    <nav aria-label="Quick links" className="mist-dock xl:hidden print:hidden">
      {[
        ["/", "Map", "M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z M9 3v15 M15 6v15"],
        ["/contacts", "Resources", "M5 3h15v18H5z M3 7h4 M3 12h4 M3 17h4 M10 8h7 M10 12h5"],
        ["/volunteer", "Volunteer", "M12 21 3 12C-2 5 7 0 12 6 17 0 26 5 21 12Z"],
        ["/events", "Events", "M3 5h18v16H3z M7 3v4 M17 3v4 M3 10h18 M8 15h2 M14 15h2"],
      ].map(([href, label, path]) => (
        <Link key={href} href={href} aria-current={pathname === href || pathname.startsWith(href + "/") ? "page" : undefined}>
          <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round">
            <path d={path} />
          </svg>
          {label}
        </Link>
      ))}
      <details ref={ref}>
        <summary>
          <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="currentColor">
            {[5, 12, 19].map(x => <circle key={x} cx={x} cy="12" r="2" />)}
          </svg>
          More
        </summary>
        <div>{children}</div>
      </details>
    </nav>
  );
}
