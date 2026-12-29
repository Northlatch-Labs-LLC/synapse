"use client"

// Spreadsheet preview (xlsx/xls/csv) via SheetJS: parse → first sheet → HTML
// table rendered inside a sandboxed iframe. Its own chunk, loaded only when a
// sheet is previewed.
import { useEffect, useMemo, useRef, useState } from "react"
import { read, utils } from "xlsx"
import { Loader2 } from "lucide-react"

export default function SheetView({ url }: { url: string }) {
  const [state, setState] = useState<"loading" | "done" | "error">("loading")
  const [sheets, setSheets] = useState<string[]>([])
  const [active, setActive] = useState(0)
  const wbRef = useRef<ReturnType<typeof read> | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.arrayBuffer()
      })
      .then((buf) => {
        if (cancelled) return
        const wb = read(buf)
        wbRef.current = wb
        setSheets(wb.SheetNames)
        setState("done")
      })
      .catch(() => !cancelled && setState("error"))
    return () => {
      cancelled = true
    }
  }, [url])

  const srcDoc = useMemo(() => {
    const wb = wbRef.current
    if (state !== "done" || !wb) return ""
    const ws = wb.Sheets[wb.SheetNames[active]]
    const tableHtml = ws ? utils.sheet_to_html(ws) : ""
    return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;padding:12px;background:#fff;color:#000;font:14px/1.4 system-ui,-apple-system,sans-serif;}table{border-collapse:collapse;}td,th{border:1px solid #e5e7eb;padding:4px 8px;white-space:nowrap;}</style></head><body>${tableHtml}</body></html>`
  }, [state, active, sheets])

  if (state === "loading")
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    )
  if (state === "error")
    return (
      <div className="py-16 text-center text-sm text-muted-foreground">
        无法预览此表格
      </div>
    )

  return (
    <div className="flex h-full flex-col">
      {sheets.length > 1 && (
        <div className="flex shrink-0 gap-1 border-b bg-background px-3 py-2">
          {sheets.map((s, i) => (
            <button
              key={s}
              type="button"
              onClick={() => setActive(i)}
              className={
                i === active
                  ? "rounded bg-primary/10 px-2 py-1 text-xs font-medium text-primary"
                  : "rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
              }
            >
              {s}
            </button>
          ))}
        </div>
      )}
      <iframe
        title="Spreadsheet preview"
        sandbox=""
        srcDoc={srcDoc}
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    </div>
  )
}
