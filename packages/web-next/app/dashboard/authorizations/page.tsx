"use client"

import { Suspense, useEffect } from "react"
import { useRouter, useSearchParams } from "next/navigation"

function AuthorizationsRedirectContent() {
  const router = useRouter()
  const searchParams = useSearchParams()

  useEffect(() => {
    const instanceId = searchParams.get("instanceId")
    if (instanceId) {
      router.replace(`/dashboard/plugins/installations/${instanceId}`)
      return
    }

    router.replace("/dashboard/access")
  }, [router, searchParams])

  return (
    <div className="py-16 text-center text-sm text-muted-foreground">
      Redirecting...
    </div>
  )
}

export default function AuthorizationsRedirectPage() {
  return (
    <Suspense
      fallback={
        <div className="py-16 text-center text-sm text-muted-foreground">
          Redirecting...
        </div>
      }
    >
      <AuthorizationsRedirectContent />
    </Suspense>
  )
}
