import type { Company } from "./types"
import { exportGroups, type ExportLink } from "./company-export"

type Result = {
  link: ExportLink
  issue?: string
  saved?: boolean
}

export const companyLabel = (company: Company) => String(company.number) + " — " + company.name

export type Download = { filename: string; count: number; total: number; issues: string[]; blob?: Blob }

const html = (value: string) => value.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

const connection = "Нет связи с парсером. Проверьте запуск, адрес в «Настройки → Подключения» и разрешение локальной сети для CRM."

const emptyError = "Источник не вернул данные компании."
const errorPage = /^(?:(?:http(?: error)?\s+|ошибка\s+)?[45]\d{2}(?:\s*[:\-–—]?\s*(?:not found|forbidden|unauthorized|access denied|bad gateway|service unavailable|internal server error|gateway time[- ]?out|страница не найдена|ошибка сервера))?|not found|access denied|forbidden|service unavailable|just a moment[.…]*|captcha|проверка безопасности|доступ (?:запрещ[её]н|ограничен)|страница (?:не найдена|недоступна))[.!…]*$/i
const jsPlaceholder = /^(?:you need to enable javascript to run this app\.?|(?:please )?enable javascript(?: and cookies)? to continue\.?|включите javascript(?: для продолжения)?\.?|(?:загрузка|loading)[.…]*)$/i

type WebsitePackage = { visual: boolean; assets: { path: string; data: Blob }[] }

function websitePackage(form: FormData): WebsitePackage | null {
  const field = form.get("websiteFiles")
  if (field == null) return null // v2.x parsers send one HTML and optionally a .txt
  if (typeof field !== "string" || field.length > 10_000) throw new Error("Повреждён список файлов сайта.")
  const data = JSON.parse(field) as { names?: unknown; visual?: boolean }
  if (!Array.isArray(data?.names) || data.names.length > 180) throw new Error("Повреждён список файлов сайта.")
  let size = 0
  const names = new Set<string>()
  const assets = data.names.map(name => {
    if (typeof name !== "string" || !/^\d{3}\.(css|png|jpg|gif|webp|avif|bmp|svg|ico|woff2?|ttf|otf)$/.test(name) || names.has(name)) {
      throw new Error("Недопустимое имя файла сайта.")
    }
    names.add(name)
    const blob = form.get("asset-" + name)
    if (!(blob instanceof Blob) || (size += blob.size) > 68 * 1024 * 1024) throw new Error("Отсутствует файл сайта или превышен лимит архивирования.")
    return { path: "index_files/" + name, data: blob }
  })
  return { visual: data.visual === true, assets }
}

async function sourceText(form: FormData, snapshot: Blob, website: boolean, pack: WebsitePackage | null) {
  const field = form.get("text")
  if (typeof field !== "string" || !field.trim()) {
    if (pack?.visual) return ""
    throw new Error(emptyError)
  }
  const lines = field.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const first = lines[0]
  if (errorPage.test(first)) throw new Error("Вместо данных источник вернул страницу ошибки или проверки доступа.")
  if (website && !pack) {
    const visible = lines.filter(line => !jsPlaceholder.test(line))
    // The existing parser's safe website snapshot always starts with this
    // generated title. Title-only shells are not a successful data export.
    if (!visible.length || (visible.length === 1 && (await snapshot.text()).includes("<h1>" + html(visible[0]) + "</h1>"))) {
      throw new Error("В HTML сайта нет данных компании (только заголовок или оболочка страницы).")
    }
  }
  return field
}

export async function fetchSource(endpoint: string, link: ExportLink) {
  const time = link.source === "vk" ? 315_000 : link.source === "website" ? 68_000 : 100_000
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source: link.source, url: link.href }),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(time),
  })
  if (response.status === 404) throw new Error("Обновите локальный парсер и проверьте его адрес.")
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(typeof result?.error === "string" ? result.error : "Парсер ответил HTTP " + response.status)
  }
  return response
}

export function failure(error: unknown) {
  if (error instanceof DOMException && error.name === "TimeoutError") return "Истекло время ожидания источника."
  if (error instanceof TypeError) return connection
  return error instanceof Error ? error.message : "Не удалось получить данные."
}

// One browser tab per family (VK and maps have independent budgets), two static
// website requests. Only the URL and provider cross the local parser boundary.
async function collect(endpoint: string, links: ExportLink[], save: (path: string, data: Blob) => Promise<void>, advance: () => void) {
  const rows: Result[] = links.map(link => ({ link, issue: link.error }))
  const websites = rows.filter(r => r.link.source === "website")
  const maps = rows.filter(r => !["website", "vk"].includes(r.link.source))
  const vk = rows.filter(r => r.link.source === "vk")
  async function lane(queue: Result[]) {
    for (let row = queue.shift(); row; row = queue.shift()) {
      try {
        if (row.issue) continue
        const response = await fetchSource(endpoint, row.link)
        if (!response.headers.get("content-type")?.startsWith("multipart/form-data")) {
          throw new Error("Неизвестный формат ответа. Обновите локальный парсер.")
        }
        const form = await response.formData()
        const snapshot = form.get("snapshot"), original = form.get("original")
        if (!(snapshot instanceof Blob) || !snapshot.size || !/^text\/html(?:;|$)/i.test(snapshot.type)) {
          throw new Error("Парсер не вернул снимок HTML.")
        }
        const website = row.link.source === "website"
        const pack = website ? websitePackage(form) : null
        const text = await sourceText(form, snapshot, website, pack)
        const stem = String(rows.indexOf(row) + 1).padStart(2, "0") + "-" + row.link.source
        const path = pack ? stem + "/index.html" : stem + ".html"
        const raw = original instanceof Blob && original.size ? stem + ".raw.html.txt" : undefined
        await save(path, snapshot)
        row.saved = true
        row.issue = String(form.get("warning") || "") || undefined
        if (text.trim()) await save(stem + ".txt", new Blob([text], { type: "text/plain;charset=utf-8" }))
        if (raw && original instanceof Blob) {
          await save(raw, original)
        }
        if (pack) {
          for (const asset of pack.assets) await save(stem + "/" + asset.path, asset.data)
        } else if (website && !raw) row.issue = "Не получен исходный HTML."
      } catch (error) {
        row.issue = failure(error)
      } finally {
        advance()
      }
    }
  }
  await Promise.all([lane(maps), lane(vk), lane(websites), lane(websites)])
  return rows
}

export async function downloadGroups(
  companies: Company[], endpoint: string, progress: (value: string) => void, receive: (result: Download) => void,
  only?: ExportLink, mode: "all" | "vk" = "all",
) {
  const groups = exportGroups(companies)
  const zip = await import("@zip.js/zip.js")
  for (const [i, { filename, entries }] of groups.entries()) {
    const issues: string[] = []
    const group = "Группа " + (i + 1) + "/" + groups.length
    const total = entries.length
    let writer: import("@zip.js/zip.js").ZipWriter<Blob> | undefined
    let count = 0
    try {
      for (const [j, { folder, company, links }] of entries.entries()) {
        const label = group + " · компания " + (j + 1) + "/" + total
        let finished = 0
        progress(label)
        const selectedLinks = only ? [only] : mode === "vk" ? links.filter(link => link.source === "vk") : links
        const rows = await collect(endpoint, selectedLinks, async (path, data) => {
          writer ??= new zip.ZipWriter(new zip.BlobWriter("application/zip"), { level: 0, useWebWorkers: false })
          await writer.add(folder + "/" + path, new zip.BlobReader(data))
        }, () => progress(label + " · источники " + (++finished) + "/" + selectedLinks.length))
        if (!rows.length) issues.push(companyLabel(company) + (mode === "vk" ? ": нет ссылок на ВКонтакте." : ": нет ссылок на карты, VK или сайт."))
        for (const { link, issue } of rows) if (issue) issues.push(companyLabel(company) + " · " + link.name + ": " + issue)
        if (!rows.some(row => row.saved)) continue
        count++
      }
      if (!count || !writer) {
        // A writer can exist if writing a file threw, but don't download it.
        await writer?.close().catch(() => undefined)
        receive({ filename, count: 0, total, issues })
        continue
      }
      progress(group + " · упаковка")
      receive({ filename, count, total, issues, blob: await writer.close() })
    } catch {
      receive({ filename, count: 0, total, issues: [
        ...entries.map(({company}) => companyLabel(company) + ": не удалось собрать архив."),
        ...issues,
      ] })
    }
  }
}
