"use client"

import { Suspense, useEffect, useState } from "react"
import { useParams, useRouter, useSearchParams } from "next/navigation"
import { ArrowLeft } from "lucide-react"
import type {
  MarketplacePluginView,
  PluginInstallationDetailView,
} from "@synapse/shared"
import { Button } from "@/components/ui/button"
import { useWorkspace } from "@/app/dashboard/workspace-provider"
import { api } from "@/lib/api"
import PluginInstallationWorkbench from "../plugin-installation-workbench"
import PluginHeroCard from "../plugin-hero-card"

function PluginDetailContent() {
  const params = useParams<{ pluginId: string }>()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { workspaceId } = useWorkspace()
  const [plugin, setPlugin] = useState<MarketplacePluginView | null>(null)
  const [installations, setInstallations] = useState<
    PluginInstallationDetailView[]
  >([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const pluginId = params.pluginId
  const selectedInstallationId = searchParams.get("installationId")

  useEffect(() => {
    if (!workspaceId || !pluginId) return
    let cancelled = false

    const load = async () => {
      try {
        setLoading(true)
        setError(null)
        const [pluginData, installData] = await Promise.all([
          api.getMarketplacePlugin(pluginId),
          api.getInstallations(workspaceId, { pluginId }),
        ])
        if (cancelled) return
        setPlugin(pluginData)
        setInstallations(installData)
      } catch (err) {
        if (cancelled) return
        setError(
          err instanceof Error ? err.message : "Failed to load plugin details."
        )
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [pluginId, workspaceId])

  if (loading) {
    return (
      <div className="py-16 text-center text-sm text-muted-foreground">
        Loading plugin details...
      </div>
    )
  }

  if (error) {
    return (
      <div className="space-y-4">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => router.push("/dashboard/plugins")}
        >
          <ArrowLeft data-icon="inline-start" />
          Back
        </Button>
        <div className="rounded-3xl border border-destructive/30 bg-destructive/5 p-10 text-center text-sm text-destructive">
          {error}
        </div>
      </div>
    )
  }

  if (!plugin) {
    return (
      <div className="space-y-4">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => router.push("/dashboard/plugins")}
        >
          <ArrowLeft data-icon="inline-start" />
          Back
        </Button>
        <div className="rounded-3xl border border-dashed border-gray-300 p-10 text-center text-sm text-muted-foreground dark:border-white/10">
          Plugin not found.
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6 px-4 pt-6 pb-6 lg:px-6">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => router.push("/dashboard/plugins")}
        >
          <ArrowLeft data-icon="inline-start" />
          Back
        </Button>
      </div>

      <PluginHeroCard plugin={plugin} />

      <div>
        <PluginInstallationWorkbench
          plugin={plugin}
          installations={installations}
          selectedInstallationId={selectedInstallationId}
          onSelectInstallation={(installationId) => {
            const nextParams = new URLSearchParams(searchParams.toString())
            nextParams.set("installationId", installationId)
            router.replace(
              `/dashboard/plugins/${plugin.id}?${nextParams.toString()}`,
              { scroll: false }
            )
          }}
          onCreateInstallation={() =>
            router.push(`/dashboard/plugins/${plugin.id}/install`)
          }
          onInstallationsChanged={async () => {
            if (!workspaceId) return
            const installData = await api.getInstallations(workspaceId, {
              pluginId,
            })
            setInstallations(installData)
          }}
        />
      </div>
    </div>
  )
}

export default function PluginDetailPage() {
  return (
    <Suspense
      fallback={
        <div className="py-16 text-center text-sm text-muted-foreground">
          Loading plugin details...
        </div>
      }
    >
      <PluginDetailContent />
    </Suspense>
  )
}
