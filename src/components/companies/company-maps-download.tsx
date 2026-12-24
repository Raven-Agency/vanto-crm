"use client"

import { useRef, useState } from "react"
import { ChevronDown, Download, Loader2 } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { companyExportLinks, exportGroups, part, type ExportLink } from "@/lib/company-export"
import { companyLabel, downloadGroups, failure, fetchSource, type Download as Archive } from "@/lib/company-archive"
import { DEFAULT_PARSER_ADDRESS, PARSER_ADDRESS_KEY, parserEndpoint } from "@/lib/parser-endpoint"
import type { Company } from "@/lib/types"
import { useLocalStorage } from "@/lib/use-local-storage"

const notice = { position: "top-left" } as const
type Ready = Omit<Archive, "blob"> & { url?: string }

function save(filename: string, url: string) {
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

function showDownloads(files: Ready[]) {
  const warning = files.some(file => file.issues.length)
  const total = files.filter(file => file.url).length
  const report = !total ? toast.error : warning ? toast.warning : toast.success
  // Browsers may block the second automatic download. Keep a user-initiated
  // download link for every finished group so parsing never has to be repeated.
  const release = () => window.setTimeout(() => {
    for (const file of files) if (file.url) URL.revokeObjectURL(file.url)
  }, 30_000)
  const title = total ? "Архивы: " + total + " из " + files.length + (warning ? " · есть замечания" : "") : "Нет данных для выгрузки"
  report(title, {
    ...notice,
    description: (
      <div className="mt-1 max-h-60 overflow-auto break-words">
        {total > 0 && <p>Если браузер не скачал файл, нажмите на его название.</p>}
        {files.map(file => (
          <div className="mt-2" key={file.filename}>
            {file.url ? <a className="font-medium underline" href={file.url} download={file.filename}>{file.filename}</a> : file.filename}
            {file.url ? " · компаний в архиве: " + file.count + " из " + file.total : " · архив не создан"}
            {file.issues.length > 0 && <details open>
              <summary className="cursor-pointer">Замечания: {file.issues.length}</summary>
              <ul className="mt-1 list-disc pl-4">{file.issues.map((message, i) => <li key={i}>{message}</li>)}</ul>
            </details>}
          </div>
        ))}
      </div>
    ),
    duration: files.length > 1 || warning ? Infinity : 15_000,
    onDismiss: release,
    onAutoClose: release,
  })
}

function showCannotDownload(companies: Company[], issue: string) {
  showDownloads(exportGroups(companies).map(({ filename, entries }) => ({
    filename, count: 0, total: entries.length,
    issues: entries.map(({company}) => companyLabel(company) + ": " + issue),
  })))
}

function useDownload() {
  const [address] = useLocalStorage(PARSER_ADDRESS_KEY, DEFAULT_PARSER_ADDRESS)
  const [progress, setProgress] = useState("")
  const running = useRef(false)

  async function download(companies: Company[], single?: ExportLink, mode: "all" | "vk" = "all") {
    if (running.current || !companies.length) return
    const oldHtml = single && single.source !== "website" ? single : undefined
    const endpoint = parserEndpoint(address, oldHtml ? "export-card" : "export-source")
    if (!endpoint) {
      showCannotDownload(companies, "Проверьте адрес парсера в «Настройки → Подключения».")
      return
    }

    running.current = true
    setProgress("Подготовка…")
    const ready: Ready[] = []
    try {
      if (oldHtml) {
        const response = await fetchSource(endpoint, oldHtml)
        if (!response.headers.get("content-type")?.startsWith("text/html")) throw new Error("Парсер не вернул HTML.")
        const url = URL.createObjectURL(await response.blob())
        const company = companies[0]
        save(part(company.name, "Компания") + "-" + company.number + "-" + oldHtml.source + ".html", url)
        window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
        toast.success("HTML передан браузеру", notice)
      } else {
        await downloadGroups(companies, endpoint, setProgress, ({ filename, count, total, issues, blob }) => {
          const url = blob ? URL.createObjectURL(blob) : undefined
          ready.push({ filename, count, total, issues, url })
          if (url) save(filename, url)
        }, single, mode)
      }
    } catch (error) {
      showCannotDownload(companies, failure(error))
    } finally {
      if (ready.length) showDownloads(ready)
      running.current = false
      setProgress("")
    }
  }

  return { download, progress }
}

export function CompanyMapsDownload({ company }: { company: Company }) {
  const { download, progress } = useDownload()
  const links = companyExportLinks(company).filter(link => !link.error)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" className="bg-card" disabled={Boolean(progress)} />}>
        {progress ? <Loader2 className="animate-spin" /> : <Download />} {progress || "Скачать данные"}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="min-w-60">
        <DropdownMenuItem onClick={() => void download([company])}>Все источники (ZIP)</DropdownMenuItem>
        {links.map((link, index) => (
          <DropdownMenuItem key={link.href} title={link.href} onClick={() => void download([company], link)}>
            {index + 1}. {link.name} {link.source === "website" ? "(HTML и ресурсы, ZIP)" : "(HTML)"}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function BulkCompanyMapsDownload({ companies }: { companies: Company[] }) {
  const { download, progress } = useDownload()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" variant="outline" className="bg-card" disabled={Boolean(progress)} />}>
        {progress ? <Loader2 className="animate-spin" /> : <Download />}
        {progress || "Скачать данные"}
        {!progress && <ChevronDown />}
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onClick={() => void download(companies)}>Все данные</DropdownMenuItem>
        <DropdownMenuItem onClick={() => void download(companies, undefined, "vk")}>ВК</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
