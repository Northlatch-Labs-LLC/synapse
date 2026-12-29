"use client"

import { useEffect, type ReactNode } from "react"
import { usePathname, useRouter } from "next/navigation"
import { buildLoginRedirect } from "@/lib/auth"
import { WorkspaceLoadingScreen } from "@/components/workspace-loading-screen"
import { ChatSyncClient } from "@/components/chat-sync-client"
import { useAuthStore } from "@/stores/auth-store"
import { useLogout } from "@/hooks/use-logout"
import { WorkspaceProvider, useWorkspace } from "./workspace-provider"
import { AppSidebar } from "@/components/app-sidebar"
import { SiteHeader } from "@/components/site-header"
import { Button } from "@/components/ui/button"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"

const routeTitles = [
  { href: "/dashboard", label: "Home" },
  { href: "/dashboard/overview", label: "Overview" },
  { href: "/dashboard/chat", label: "Chat" },
  { href: "/dashboard/inbox", label: "Inbox" },
  { href: "/dashboard/contacts", label: "Contacts" },
  { href: "/dashboard/actors", label: "Actors" },
  { href: "/dashboard/remote-agents", label: "Remote Agents" },
  { href: "/dashboard/memories", label: "Memories" },
  { href: "/dashboard/skills", label: "Skills" },
  { href: "/dashboard/plugins", label: "Plugins" },
  { href: "/dashboard/event-sources", label: "Event Sources" },
  { href: "/dashboard/triggers", label: "Triggers" },
  { href: "/dashboard/im", label: "IM Channels" },
  { href: "/dashboard/devices", label: "Devices" },
  { href: "/dashboard/authorizations", label: "Authorizations" },
  { href: "/dashboard/organization", label: "Organization" },
  { href: "/settings", label: "Settings" },
  { href: "/settings/models", label: "Model Groups" },
  { href: "/settings/models/actors", label: "Actor Assignment" },
  { href: "/dashboard/access", label: "Access" },
  { href: "/dashboard/users", label: "Users" },
  { href: "/dashboard/settings", label: "Settings" },
  { href: "/dashboard/settings/billing", label: "Billing" },
  { href: "/dashboard/settings/roles", label: "Roles" },
  {
    href: "/dashboard/settings/runtime-authorizations",
    label: "Runtime Authorizations",
  },
]

function OnboardingGuard({ children }: { children: ReactNode }) {
  const router = useRouter()
  const { needsOnboarding, loading, loadError, refreshWorkspaces } =
    useWorkspace()

  useEffect(() => {
    if (!loading && !loadError && needsOnboarding) {
      router.replace("/welcome")
    }
  }, [loading, loadError, needsOnboarding, router])

  if (loading) {
    return <WorkspaceLoadingScreen />
  }

  if (loadError) {
    return (
      <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="space-y-1.5">
          <h2 className="text-lg font-semibold text-foreground">
            Failed to load workspace
          </h2>
          <p className="max-w-md text-sm text-muted-foreground">{loadError}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => void refreshWorkspaces()}
        >
          Retry
        </Button>
      </div>
    )
  }

  if (needsOnboarding) return null

  return <>{children}</>
}

function DashboardInner({ children }: { children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const user = useAuthStore((state) => state.user)
  const logout = useLogout()
  const isFullPaneRoute =
    pathname.startsWith("/dashboard/chat") ||
    pathname.startsWith("/dashboard/contacts") ||
    pathname.startsWith("/dashboard/remote-agents") ||
    pathname.startsWith("/dashboard/memories") ||
    pathname.startsWith("/dashboard/skills") ||
    pathname.startsWith("/dashboard/actors") ||
    pathname.startsWith("/dashboard/plugins/") ||
    pathname.startsWith("/settings/models")
  const matchedRoute = routeTitles
    .filter(
      (item) => pathname === item.href || pathname.startsWith(`${item.href}/`)
    )
    .sort((left, right) => right.href.length - left.href.length)[0]
  const pageTitle = matchedRoute?.label || "Home"

  const handleLogout = () => {
    void logout().finally(() => {
      router.push("/login")
    })
  }

  return (
    <OnboardingGuard>
      <SidebarProvider className="h-svh overflow-hidden">
        <AppSidebar user={user} onLogout={handleLogout} />
        <SidebarInset className="min-h-0 bg-background">
          <SiteHeader title={pageTitle} />
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="@container/main flex min-h-0 flex-1 flex-col">
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto md:gap-6">
                <div
                  className={
                    isFullPaneRoute ? "min-h-0 flex-1" : "flex-1 px-4 lg:px-6"
                  }
                >
                  {children}
                </div>
              </div>
            </div>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </OnboardingGuard>
  )
}

export default function DashboardLayoutClient({
  children,
}: {
  children: ReactNode
}) {
  const router = useRouter()
  const pathname = usePathname()
  const user = useAuthStore((state) => state.user)

  useEffect(() => {
    if (!user) {
      const currentTarget =
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : pathname
      router.replace(buildLoginRedirect(currentTarget))
    }
  }, [user, pathname, router])

  if (!user) return null

  return (
    <WorkspaceProvider>
      <ChatSyncClient />
      <DashboardInner>{children}</DashboardInner>
    </WorkspaceProvider>
  )
}
