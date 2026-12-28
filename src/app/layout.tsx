import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { Cormorant_Garamond, Inter } from "next/font/google";
import "./globals.css";
import { brandCss, getBrand, DEFAULT_LOGO } from "@/config/brand";
import { getCurrentUser, getViewAsAdmin, isPrivileged } from "@/server/session";
import { privilegedMfaRequired } from "@/server/modules/organizations";
import { signOutAction, stopViewAsAction, viewAsAction } from "./auth/actions";
import { BrandLogo, BrandMark, CompassWordmark } from "@/components/brand";
import { MobileMenu } from "@/components/mobile-menu";
import { ForgetCounter, SignOutForm } from "@/components/sign-out";
import { ViewAsBar } from "@/components/view-as-bar";
import { MessagingProvider } from "@/components/messaging/provider";
import { MessagesLink } from "@/components/messaging/messages-link";
import { ChatDock } from "@/components/messaging/chat-dock";
import { HopeDock } from "@/components/hope";
import { listMyOrganizations } from "@/server/modules/organizations";
import { getDriver } from "@/server/db";
import { canUseMessaging } from "@/server/modules/messaging";

const serif = Cormorant_Garamond({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-serif-face", display: "swap" });
const sans = Inter({ subsets: ["latin"], variable: "--font-sans-face", display: "swap" });

const brand = getBrand();

export const metadata: Metadata = {
  title: { default: `${brand.name} — ${brand.tagline}`, template: `%s · ${brand.name}` },
  description: `${brand.name} shows where disaster-recovery help is available near you, who provides it, and when it was last confirmed.`,
  manifest: "/manifest.webmanifest",
  applicationName: brand.name,
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: brand.colors.primary };

const navLink = "rounded-md px-2 py-2 text-sm font-semibold text-white hover:bg-white/10";

/** Where to find and give help, on the desktop bar. Help comes first, then giving. */
function SiteLinks({ className }: { className: string }) {
  return (
    <>
      <Link href="/" className={className}>Find help</Link>
      <Link href="/assistance" className={className}>Request help</Link>
      <Link href="/volunteer" className={className}>Volunteer &amp; donate</Link>
      <Link href="/events" className={className}>Events</Link>
      <Link href="/contacts" className={className}>Organizations</Link>
      <Link href="/learn" className={className}>Learn</Link>
      <Link href="/safety" className={className}>Safety</Link>
    </>
  );
}

/** Account links: sign in and register when signed out; dashboard, security, admin and sign out when signed in. */
function AccountLinks({ userId, isAdmin, messaging, className }: { userId: string | null; isAdmin: boolean; messaging: boolean; className: string }) {
  return userId ? (
    <>
      <Link href="/dashboard" className={className}>Dashboard</Link>
      {messaging && <MessagesLink className={`${className} xl:hidden`} />}
      <Link href="/account/security" className={className}>Security</Link>
      {isAdmin && <Link href="/admin" className={className}>Admin</Link>}
      <SignOutForm action={signOutAction} userId={userId} className={`${className} w-full text-left underline`}>Sign out</SignOutForm>
    </>
  ) : (
    <>
      <Link href="/signin" className={className}>Sign in</Link>
      <Link href="/signin?tab=register" className="btn btn-attention px-3 py-1.5 text-sm">
        Register Your Organization
      </Link>
    </>
  );
}

function MaybeMessaging({ enabled, me, children }: { enabled: boolean; me: { userId: string; name: string } | null; children: React.ReactNode }) {
  return enabled && me ? <MessagingProvider me={me}>{children}</MessagingProvider> : <>{children}</>;
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  const viewAsAdmin = await getViewAsAdmin();
  const needsMfa = Boolean(user && isPrivileged(user) && !user.mfaEnrolled && privilegedMfaRequired());
  const isAdmin = user?.platformRoles.includes("PLATFORM_ADMIN") || user?.countyAdmin;
  const messaging = user ? await canUseMessaging(await getDriver(), user.id) : false;
  // HOPE: members of at least one organization.
  const hopeOrgs = user
    ? (await listMyOrganizations(await getDriver(), user.id)).filter((o) => o.membershipStatus === "ACTIVE").map((o) => ({ id: o.id, name: o.displayName }))
    : [];
  return (
    <html lang="en" className={`${serif.variable} ${sans.variable}`}>
      <head>
        {/* Theme variables come from validated config only (see src/config/brand.ts). */}
        <style id="brand-theme" dangerouslySetInnerHTML={{ __html: brandCss(brand) }} />
      </head>
      <body className="flex min-h-screen flex-col">
        <MaybeMessaging enabled={messaging} me={user ? { userId: user.id, name: user.displayName } : null}>
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-surface focus:p-2">
          Skip to content
        </a>
        <div className="bg-bad-bg">
          <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-center gap-x-6 px-4 sm:px-6">
            {(viewAsAdmin || user?.platformRoles.includes("PLATFORM_ADMIN")) && (
              <ViewAsBar
                viewing={viewAsAdmin ? { name: user?.displayName ?? "a demo account", adminEmail: viewAsAdmin.email } : null}
                viewAs={viewAsAction}
                stop={stopViewAsAction}
              />
            )}
          </div>
        </div>
        {needsMfa && (
          <aside aria-label="Security notice" className="bg-warn-bg px-3 py-1 text-center text-sm text-warn">
            <strong>Action needed:</strong> your role requires multi-factor authentication.{" "}
            <Link className="underline" href="/account/security?required=1">Set it up now</Link>
          </aside>
        )}
        <header className="mist-header text-white">
          <nav aria-label="Main" className="mx-auto flex w-full max-w-7xl items-center justify-between gap-x-4 px-4 py-2 sm:px-6">
            <div className="shrink-0">
              {brand.logoPath === DEFAULT_LOGO.path && brand.name === "Crisis Compass Carolinas" ? (
                <Link href="/" aria-label={`${brand.name} home`} title={brand.tagline}>
                  <CompassWordmark />
                </Link>
              ) : brand.logoPath ? (
                <Link href="/" className="block rounded-lg bg-white px-3 py-1.5" aria-label={`${brand.name} home`}>
                  <BrandLogo src={brand.logoPath} size={brand.logoSize} name={brand.name} tagline={brand.tagline} className="h-9 lg:h-11" />
                </Link>
              ) : (
                <Link href="/" className="flex items-center gap-2 text-xl font-bold tracking-tight text-white" aria-label={`${brand.name} home`}>
                  <BrandMark />
                  <span>{brand.name}</span>
                </Link>
              )}
            </div>
            {/* Wide screens: site links in the middle, account actions on the right. */}
            <div className="hidden items-center gap-x-1 xl:flex">
              <SiteLinks className={navLink} />
            </div>
            <div className="hidden items-center gap-x-1 xl:flex">
              <AccountLinks userId={user?.id ?? null} isAdmin={Boolean(isAdmin)} messaging={messaging} className={navLink} />
            </div>
          </nav>
        </header>
        <aside aria-label="Emergency information" className="bg-bad-bg text-bad">
          <div className="emergency-strip mx-auto flex max-w-7xl items-center gap-3 px-3 text-sm">
            <a href="tel:911" className="shrink-0 py-3 font-bold underline underline-offset-4">Call 911</a>
            <div className="min-w-0 flex-1 overflow-hidden">
              <div className="emergency-track">
                {[0, 1, 2, 3].map(index => (
                  <span key={index} aria-hidden={index !== 0}>
                    <strong>Life-threatening emergency? Call 911.</strong>{" "}
                    {brand.name} coordinates resources and does not dispatch help.
                  </span>
                ))}
              </div>
            </div>
            <label className="emergency-pause">
              <input type="checkbox" className="sr-only" aria-label="Pause emergency notice scrolling" />
              <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="currentColor">
                <path d="M4 3h4v14H4zm8 0h4v14h-4z" />
                <path d="M5 3l12 7-12 7z" />
              </svg>
            </label>
          </div>
        </aside>
        <MobileMenu>
          <Link href="/assistance" className={navLink}>Request help</Link>
          <Link href="/learn" className={navLink}>Learn</Link>
          <Link href="/safety" className={navLink}>Safety</Link>
          <AccountLinks userId={user?.id ?? null} isAdmin={Boolean(isAdmin)} messaging={messaging} className={navLink} />
        </MobileMenu>
        <main id="main" className="flex flex-1 flex-col">{children}</main>
        {!user && <ForgetCounter />}
        {/* Sticky, in the page flow above the footer: the buttons float while scrolling and can never cover the footer,
            however tall it wraps. The offset clears the phone navigation. Panels overflow upward. */}
        <div className="pointer-events-none sticky bottom-[calc(5.5rem+env(safe-area-inset-bottom))] xl:bottom-16 z-40 mt-8 mb-3 h-11 shrink-0 empty:hidden print:hidden">
          {messaging && <ChatDock />}
          {hopeOrgs.length > 0 && <HopeDock orgs={hopeOrgs} />}
        </div>
        <footer className="border-t border-line bg-surface px-3 py-2 text-center text-xs text-muted">
          <strong className="text-ink">{brand.name}</strong> is a nonprofit. Information is provided by
          participating organizations — always check timestamps. Road and resource reports are not official government
          notices. <Link className="text-brand underline" href="/safety">Safety &amp; corrections</Link>
        </footer>
        </MaybeMessaging>
      </body>
    </html>
  );
}
