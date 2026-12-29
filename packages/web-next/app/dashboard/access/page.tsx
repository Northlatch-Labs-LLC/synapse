"use client"

import { Suspense } from "react"
import { useSearchParams } from "next/navigation"
import AccessManagement from "@/app/dashboard/settings/access-management"
import { MODEL_GROUP_GRANT_SCOPE } from "@synapse/shared"

function DashboardAccessContent() {
  const searchParams = useSearchParams()
  const scope = searchParams.get("scope")
  const mode =
    scope === MODEL_GROUP_GRANT_SCOPE.WORKSPACE ||
    scope === MODEL_GROUP_GRANT_SCOPE.PLATFORM
      ? scope
      : "all"

  return <AccessManagement mode={mode} showIntro />
}

export default function DashboardAccessPage() {
  return (
    <Suspense
      fallback={
        <div className="py-16 text-center text-sm text-muted-foreground">
          Loading...
        </div>
      }
    >
      <DashboardAccessContent />
    </Suspense>
  )
}
