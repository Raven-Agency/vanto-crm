import type { Company } from "./types"
import { exportGroups, type ExportLink } from "./company-export"

type Result = {
  link: ExportLink
  issue?: string
  saved?: { path: string; raw?: string; text: string; resolved: string }
}

export const companyLabel = (company: Company) => String(company.number) + " — " + company.name

export type Download = { filename: string; count: number; total: number; issues: string[]; blob?: Blob }

const html = (value: string) => value.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

function report(company: Company, results: Result[]) {
  const name = html(company.name)
  const sections = results.map(({ link, saved, issue }) => {
    const status = !saved ? "Ошибка" : issue ? "Частично" : "Получено"
    const destination = saved?.resolved && saved.resolved !== link.href ? " → " + saved.resolved : ""
    const snapshot = saved ? '<p><a href="' + saved.path + '">Снимок HTML</a>' +
      (saved.raw ? ' · <a href="' + saved.raw + '">Исходный HTML (текст)</a>' : "") + "</p>" : ""
    return '<section><h2>' + html(link.name) + '</h2><strong>' + status + "</strong><p>" +
      html(link.href + destination) + "</p>" + (issue ? '<p class="issue">' + html(issue) + "</p>" : "") +
      snapshot + (saved ? "<pre>" + html(saved.text) + "</pre>" : "") + "</section>"
  })
  return '<!doctype html><html lang="ru"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + name + '</title><style>' +
    'body{font:16px/1.55 system-ui,sans-serif;max-width:860px;margin:auto;padding:20px;color:#19283b;background:#f3f6fa;overflow-wrap:anywhere}' +
    'section{padding:20px;background:white;border-radius:12px;margin:16px 0}h2{margin:0}pre{white-space:pre-wrap;font:inherit}' +
    'a{color:#1454a5}.issue{color:#904200}</style></head><body><main><h1>' + name + "</h1><p>CRM №" +
    html(String(company.number)) + " · " + html(company.niche?.trim() || "Без ниши") + " · " +
    html(company.city?.trim() || "Без города") + "</p><p>Выгрузка: " + new Date().toISOString() + " · Получено источников: " +
    results.filter(r => r.saved).length + " из " + results.length + "</p>" +
    (results.some(r => r.link.source === "website") ?
      "<p>Ниже — извлечённые сведения и ссылки на сохранённые снимки. Интерактивность сайтов офлайн отключена.</p>" : "") +
    (sections.join("") || '<p class="issue">В CRM нет ссылок на карты, VK или сайт.</p>') + "</main></body></html>"
}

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
  return field.trim()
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

const LANE_LIMITS: Record<ExportLink["source"], number> = {
  yandex: 1,
  "2gis": 1,
  google: 1,
  vk: 2,
  website: 4,
}

type CompanyJob = {
  folder: string
  company: Company
  rows: Result[]
}

type SourceTask = {
  job: CompanyJob
  row: Result
  index: number
}

async function fetchTask(
  endpoint: string,
  task: SourceTask,
  enqueueWrite: (path: string, data: Blob) => Promise<void>,
) {
  const { row, index } = task
  try {
    if (row.issue) return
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
    const stem = String(index + 1).padStart(2, "0") + "-" + row.link.source
    const path = pack ? stem + "/index.html" : stem + ".html"
    const raw = original instanceof Blob && original.size ? stem + ".raw.html.txt" : undefined
    const files: { path: string; data: Blob }[] = [{ path, data: snapshot }]
    if (raw && original instanceof Blob) files.push({ path: raw, data: original })
    else if (pack) for (const asset of pack.assets) files.push({ path: stem + "/" + asset.path, data: asset.data })
    for (const file of files) await enqueueWrite(task.job.folder + "/" + file.path, file.data)
    row.saved = { path, text, resolved: String(form.get("resolved") || ""), ...(raw ? { raw } : {}) }
    row.issue = String(form.get("warning") || "") || (!raw && !pack && website ? "Не получен исходный HTML." : undefined)
  } catch (error) {
    row.issue = failure(error)
  }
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
    let writeTail = Promise.resolve()
    const enqueueWrite = (path: string, data: Blob) => {
      const next = writeTail.then(async () => {
        writer ??= new zip.ZipWriter(new zip.BlobWriter("application/zip"), { level: 0, useWebWorkers: false })
        await writer.add(path, new zip.BlobReader(data))
      })
      writeTail = next.catch(() => undefined)
      return next
    }
    let count = 0
    try {
      const jobs: CompanyJob[] = entries.map(({ folder, company, links }) => {
        const selectedLinks = only ? [only] : mode === "vk" ? links.filter(link => link.source === "vk") : links
        return {
          folder,
          company,
          rows: selectedLinks.map(link => ({ link, issue: link.error })),
        }
      })

      const queues: Record<ExportLink["source"], SourceTask[]> = {
        yandex: [],
        "2gis": [],
        google: [],
        vk: [],
        website: [],
      }
      let totalTasks = 0
      for (const job of jobs) {
        for (const [index, row] of job.rows.entries()) {
          queues[row.link.source].push({ job, row, index })
          totalTasks++
        }
      }

      let finished = 0
      if (totalTasks > 0) progress(group + " · источники 0/" + totalTasks)
      else progress(group)

      const runLane = async (queue: SourceTask[]) => {
        for (let task = queue.shift(); task; task = queue.shift()) {
          await fetchTask(endpoint, task, enqueueWrite)
          progress(group + " · источники " + (++finished) + "/" + totalTasks)
        }
      }

      const workers = (Object.keys(LANE_LIMITS) as ExportLink["source"][]).flatMap(source => {
        const queue = queues[source]
        const workerCount = Math.min(LANE_LIMITS[source], queue.length)
        return Array.from({ length: workerCount }, () => runLane(queue))
      })
      await Promise.all(workers)

      for (const job of jobs) {
        if (!job.rows.length) issues.push(companyLabel(job.company) + (mode === "vk" ? ": нет ссылок на ВКонтакте." : ": нет ссылок на карты, VK или сайт."))
        for (const { link, issue } of job.rows) if (issue) issues.push(companyLabel(job.company) + " · " + link.name + ": " + issue)
        if (!job.rows.some(row => row.saved)) continue
        await writer!.add(job.folder + "/Отчёт.html", new zip.TextReader(report(job.company, job.rows)))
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
