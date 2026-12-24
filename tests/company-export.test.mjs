import test from "node:test"
import assert from "node:assert/strict"
import { ZipReader, BlobReader, TextWriter } from "@zip.js/zip.js"
import { exportGroups, companyExportLinks } from "../.next/export-tests/company-export.js"
import { parserEndpoint, PARSER_ADDRESS_KEY, DEFAULT_PARSER_ADDRESS } from "../.next/export-tests/parser-endpoint.js"
import { downloadGroups, fetchSource } from "../.next/export-tests/company-archive.js"

function company(number, overrides = {}) {
  return { id: "org-" + number, number, name: "Мастерская", niche: "Детейлинг", city: "Казань", ...overrides }
}

test("Ниша × город: 10 + 10, затем тот же профиль в другом городе, пропуски и повторы", () => {
  const businesses = Array.from({ length: 20 }, (_, i) => company(i, i < 10 ? {} : { niche: "Ветеринария" }))
  const groups = exportGroups(businesses)
  assert.equal(groups.length, 2)
  assert.deepEqual(groups.map(g => g.entries.length), [10, 10])
  const mixed = exportGroups([...businesses, businesses[0],
    company(21, { city: "  казань ", niche: " ДЕТЕЙЛИНГ  " }),
    company(22, { city: "Нижний   Новгород", niche: "Ветеринария" }),
    company(23, { city: null, niche: "" })])
  assert.equal(mixed.length, 4)
  assert.equal(mixed.find(g => g.filename === "Детейлинг — Казань.zip").entries.length, 11)
  assert.ok(mixed.some(g => g.filename === "Ветеринария — Нижний Новгород.zip"))
  assert.ok(mixed.some(g => g.filename === "Без ниши — Без города.zip"))
})

test("Независимые безопасные имена даже при одинаковых названиях, символах Windows и обрезке", () => {
  const groups = exportGroups(["A/B", "A:B", "CON", "я".repeat(90) + "х", "я".repeat(90) + "ы", null, "Без ниши"]
    .map((niche, i) => company(i, { niche, name: "../a\\" })))
  assert.equal(new Set(groups.map(g => g.filename)).size, 7)
  for (const { filename, entries } of groups) {
    assert.ok(Buffer.byteLength(filename) < 255)
    assert.doesNotMatch(filename + entries[0].folder, /[\\/:<>?"*|]/)
    assert.doesNotMatch(filename, /^CON/i)
  }
  const [g] = exportGroups([company(1), company(1, { id: "different" })])
  assert.notEqual(g.entries[0].folder, g.entries[1].folder)
})

test("Карты всех платформ, VK вместе с картами, сайты через ;, старые импорты и IDN", () => {
  const links = companyExportLinks(company(1, {
    yandex_url: "yandex.ru/maps/org/10/",
    gis_url: "https://2gis.ru/kazan/firm/42",
    observations: "Доп. информация\nGoogle Maps: https://maps.app.goo.gl/example\n",
    website: " studio.example ; ; https://STUDIO.example/#home ; https://studio.example/catalog ;" +
      " пример.рф ; 2gis.ru/kazan/firm/42/ ; yandex.ru/maps/org/org/10/ ; vk.com/CLUBTEST ",
    vk: "https://vk.ru/clubtest/; m.vk.com/clubtest?utm_source=x; https://vk.ru/example2",
  }))
  assert.deepEqual(links.map(l => l.source), ["yandex", "2gis", "google", "vk", "vk", "website", "website", "website"])
  assert.equal(links.at(-1).href, "https://xn--e1afmkfd.xn--p1ai/")
  assert.equal(companyExportLinks(company(2, { vk: "vk.com/test" }))[0].source, "vk")
  assert.equal(companyExportLinks(company(3, { website: "https://bad:pw@test.invalid/" }))[0].href, "")
})

test("Архивы читаются, источники не исключают друг друга, сбой или отсутствие ссылок не теряет компанию", async t => {
  const calls = []
  t.mock.method(globalThis, "fetch", async (_endpoint, options) => {
    const { source, url } = JSON.parse(options.body)
    calls.push(url)
    if (url.includes("bad.example")) return Response.json({ error: "Нет доступа <script>" }, { status: 403 })
    if (url.includes("timeout.example")) throw new DOMException("timeout", "TimeoutError")
    const form = new FormData()
    form.set("snapshot", new Blob(["<h1>Снимок</h1>"], { type: "text/html;charset=utf-8" }), "snapshot.html")
    if (source === "website") form.set("original", new Blob(["исходник"]), "original.html.txt")
    form.set("text", source + " " + url + "<script>alert(1)</script>")
    form.set("resolved", url)
    form.set("warning", "")
    return new Response(form)
  })
  const results = []
  await downloadGroups([
    company(1, { name: "../Фирма<script>", vk: "vk.com/clubtest", yandex_url: "https://yandex.ru/maps/org/10/",
      website: "alpha.example;bad.example;beta.example;ALPHA.example#top;timeout.example;file:///tmp/x" }),
    company(2), company(3, { niche: "Сервис", website: "example.com" }),
  ], "https://local.invalid", () => {}, result => results.push(result))
  assert.equal(results.length, 2)
  assert.equal(calls.length, 7)
  const detail = results.find(item => item.filename.startsWith("Детейлинг"))
  assert.equal(detail.issues.length, 4)
  assert.deepEqual([detail.count, detail.total], [1, 2])
  const reader = new ZipReader(new BlobReader(detail.blob))
  const files = await reader.getEntries()
  assert.equal(files.filter(e => e.filename.endsWith("/Отчёт.html")).length, 0)
  assert.equal(files.filter(e => e.filename.endsWith(".raw.html.txt")).length, 2)
  assert.ok(files.every(e => e.filename.split("/").length === 2))
  const text = await files.find(e => e.filename.endsWith("-vk.txt")).getData(new TextWriter())
  assert.equal(text, "vk https://vk.ru/clubtest<script>alert(1)</script>")
  assert.equal(files.length, 10)
  await reader.close()
})

test("Выгрузка ВК запрашивает только ВКонтакте и сообщает о компаниях без ссылок", async t => {
  const calls = []
  t.mock.method(globalThis, "fetch", async (_endpoint, options) => {
    calls.push(JSON.parse(options.body))
    const form = new FormData()
    form.set("snapshot", new Blob(["<h1>Снимок</h1>"], { type: "text/html" }), "snapshot.html")
    form.set("text", "Данные ВКонтакте")
    return new Response(form)
  })
  const results = []
  await downloadGroups([
    company(1, { vk: "vk.com/clubtest", yandex_url: "yandex.ru/maps/org/10/", website: "example.com" }),
    company(2, { website: "example.org" }),
  ], "https://local.invalid", () => {}, result => results.push(result), undefined, "vk")
  assert.deepEqual(calls, [{ source: "vk", url: "https://vk.ru/clubtest" }])
  assert.deepEqual([results[0].count, results[0].total], [1, 2])
  assert.match(results[0].issues[0], /нет ссылок на ВКонтакте/)
  const reader = new ZipReader(new BlobReader(results[0].blob))
  const files = await reader.getEntries()
  assert.equal(files.length, 2)
  assert.ok(files.some(file => file.filename.endsWith("-vk.html")))
  assert.ok(files.some(file => file.filename.endsWith("-vk.txt")))
  await reader.close()
})

test("Массовая выгрузка параллельно обрабатывает компании с ограничением по источнику", async t => {
  const active = new Map()
  const peak = new Map()
  let total = 0
  let maxTotal = 0
  t.mock.method(globalThis, "fetch", async (_endpoint, options) => {
    const { source } = JSON.parse(options.body)
    active.set(source, (active.get(source) || 0) + 1)
    peak.set(source, Math.max(peak.get(source) || 0, active.get(source)))
    maxTotal = Math.max(maxTotal, ++total)
    await new Promise(resolve => setTimeout(resolve, 20))
    total--
    active.set(source, active.get(source) - 1)
    const form = new FormData()
    form.set("snapshot", new Blob(["<h1>Данные</h1>"], { type: "text/html" }), "snapshot.html")
    form.set("text", "Данные компании")
    return new Response(form)
  })
  const results = []
  await downloadGroups(Array.from({ length: 5 }, (_, i) => company(i + 1, {
    vk: "vk.com/club" + i, yandex_url: "yandex.ru/maps/org/" + (i + 1) + "/",
    gis_url: "2gis.ru/kazan/firm/" + (i + 1),
  })), "https://local.invalid", () => {}, result => results.push(result))
  assert.equal(peak.get("vk"), 2)
  assert.equal(peak.get("yandex"), 2)
  assert.equal(peak.get("2gis"), 2)
  assert.equal(maxTotal, 6)
  assert.equal(results[0].count, 5)
  assert.equal(results[0].issues.length, 0)
  const reader = new ZipReader(new BlobReader(results[0].blob))
  const files = await reader.getEntries()
  assert.equal(files.length, 30)
  await reader.close()
})

test("Занятый слот и временная ошибка парсера не прерывают выгрузку", async t => {
  let calls = 0
  t.mock.method(globalThis, "fetch", async () => {
    calls++
    if (calls === 1) return Response.json({ error: "Слот занят" }, { status: 409 })
    if (calls === 2) return Response.json({ error: "Временный сбой" }, { status: 502 })
    return new Response("Данные")
  })
  const response = await fetchSource("https://local.invalid", { source: "vk", name: "ВКонтакте", href: "https://vk.ru/club1" })
  assert.equal(await response.text(), "Данные")
  assert.equal(calls, 3)
})

test("Общий адрес парсера: IPv4 по умолчанию, старые localhost-адреса, HTTPS и префиксы прокси", () => {
  assert.equal(PARSER_ADDRESS_KEY, "parser-address")
  assert.equal(DEFAULT_PARSER_ADDRESS, "http://127.0.0.1:3000/search")
  assert.equal(parserEndpoint(" http://localhost:3000/search/ "), DEFAULT_PARSER_ADDRESS)
  assert.equal(parserEndpoint("http://LOCALHOST:4200", "export-source"), "http://127.0.0.1:4200/export-source")
  assert.equal(parserEndpoint("http://127.0.0.1:4040/export-card", "search"), "http://127.0.0.1:4040/search")
  assert.equal(parserEndpoint("https://localhost:4435/search", "export-source"), "https://localhost:4435/export-source")
  assert.equal(parserEndpoint("https://some-parser.invalid:8888/proxy/search", "export-source"), "https://some-parser.invalid:8888/proxy/export-source")
  assert.equal(parserEndpoint("http://localhost:8080/proxy/search"), "http://localhost:8080/proxy/search")
  for (const bad of ["ftp://host.invalid", "host.invalid", "https://user:password@host.invalid", "http://host.invalid/#x", "http://host.invalid/?key=1"]) {
    assert.equal(parserEndpoint(bad), null, bad)
  }
})

test("Не создаёт пустые папки, смешанная группа содержит только компании с данными, полностью пустые ZIP не скачиваются", async t => {
  const calls = []
  t.mock.method(globalThis, "fetch", async (_endpoint, options) => {
    const { source, url } = JSON.parse(options.body)
    calls.push(url)
    if (url.includes("server-error.example")) return Response.json({ error: "Нет доступа" }, { status: 403 })
    const form = new FormData()
    let h = "<h1>Профиль компании</h1>", text = "Профиль компании\nОбновлённые условия услуг.", warning = ""
    if (url.includes("empty-report.example")) text = ""
    else if (url.includes("only-title.example")) text = "Профиль компании"
    else if (url.includes("soft-404.example")) { text = "404 Not Found\nНе удалось найти страницу"; h = "<h1>404 Not Found</h1>" }
    else if (url.includes("app-shell.example")) text = "Профиль компании\nYou need to enable JavaScript to run this app."
    else if (url.includes("valid-low-text.example")) {
      text = "Профиль компании\nmail@example.invalid"
      warning = "В исходном HTML мало текста."
    }
    form.set("snapshot", new Blob([h], { type: "text/html;charset=utf-8" }), "snapshot.html")
    if (source === "website") form.set("original", new Blob(["исходник"]), "original.html.txt")
    form.set("text", text)
    form.set("resolved", url)
    form.set("warning", warning)
    return new Response(form)
  })
  const results = []
  const businesses = [
    company(101, { website: "valid-low-text.example;server-error.example" }),
    company(102, { website: "server-error.example" }),
    company(103),
    company(104, { niche: "Каталог", website: "only-title.example;app-shell.example;soft-404.example;empty-report.example" }),
    company(105, { niche: null, city: null }),
  ]
  await downloadGroups(businesses, "https://local.invalid", () => {}, result => results.push(result))
  assert.equal(results.length, 3)
  assert.equal(results.filter(result => result.blob).length, 1)
  assert.deepEqual(results.filter(result => !result.blob).map(result => result.count), [0, 0])
  const mix = results.find(result => result.blob)
  assert.deepEqual([mix.count, mix.total], [1, 3])
  assert.ok(mix.issues.some(issue => issue.includes("102 —") && issue.includes("Нет доступа")))
  assert.ok(mix.issues.some(issue => issue.includes("103 —") && issue.includes("нет ссылок")))
  assert.ok(results.find(result => result.filename.startsWith("Каталог")).issues.some(issue => issue.includes("страницу ошибки")))
  assert.ok(results.find(result => result.filename.startsWith("Каталог")).issues.some(issue => issue.includes("только заголовок")))
  const reader = new ZipReader(new BlobReader(mix.blob))
  const files = await reader.getEntries()
  assert.equal(files.length, 3)
  assert.ok(files.every(e => e.filename.startsWith("101 — Мастерская/")))
  const text = await files.find(e => e.filename.endsWith("-website.txt")).getData(new TextWriter())
  assert.equal(text, "Профиль компании\r\nmail@example.invalid")
  assert.ok(files.every(e => !e.filename.endsWith("/Отчёт.html")))
  await reader.close()
  assert.equal(calls.length, 7)
  const empty = []
  await downloadGroups([businesses[3], businesses[4]], "https://local.invalid", () => {}, result => empty.push(result))
  assert.equal(empty.length, 2)
  assert.ok(empty.every(result => !result.blob && !result.count && result.issues.length))
})

test("Два сайта: каждый настоящий HTML и бинарные ресурсы в отдельном каталоге", async t => {
  t.mock.method(globalThis, "fetch", async (_endpoint, options) => {
    const {url} = JSON.parse(options.body)
    const form = new FormData()
    form.set("snapshot", new Blob(['<html><img src="index_files/001.png"></html>'], {type:"text/html"}), "snapshot.html")
    form.set("websiteFiles", JSON.stringify({names:["001.png","002.css"],visual:true}))
    form.set("asset-001.png", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {type:"image/png"}))
    form.set("asset-002.css", new Blob(["h1{color:#000}"], {type:"text/css"}))
    form.set("text", url.includes("photo") ? "" : "Информация о компании.")
    form.set("resolved", url)
    form.set("warning", "")
    return new Response(form)
  })
  const results=[]
  await downloadGroups([company(18,{website:"visual.example;photo.example"})], "https://local.invalid", () => {}, result => results.push(result))
  assert.equal(results.length,1)
  assert.equal(results[0].count,1)
  assert.equal(results[0].issues.length,0)
  const reader=new ZipReader(new BlobReader(results[0].blob))
  const files=await reader.getEntries()
  assert.equal(files.length,7)
  const all=files.map(f=>f.filename)
  for(const root of ["01-website","02-website"]){
    for(const file of ["index.html","index_files/001.png","index_files/002.css"]){
      assert.ok(all.includes("18 — Мастерская/"+root+"/"+file))
    }
  }
  assert.ok(all.includes("18 — Мастерская/01-website.txt"))
  assert.ok(all.every(f=>!f.endsWith("/Отчёт.html")))
  assert.ok(all.every(f=>!f.endsWith(".raw.html.txt")))
  await reader.close()
})

test("У пропущенных компаний сохраняются точный номер, исходное название и причина", async t => {
  t.mock.method(globalThis, "fetch", async (_endpoint, options) => {
    const {url}=JSON.parse(options.body)
    if(url.includes("offline")) throw new TypeError("Failed to fetch")
    const form=new FormData()
    form.set("snapshot",new Blob(["<h1>Профиль</h1>"],{type:"text/html"}),"snapshot.html")
    form.set("text","Доступны часы работы и информация об услугах.")
    if(url.includes("malformed"))form.set("websiteFiles",JSON.stringify({names:["../index.html"]}))
    else {
      form.set("websiteFiles", JSON.stringify({names:[]}))
      form.set("warning", "Не удалось сохранить одну из фотографий.")
    }
    return new Response(form)
  })
  const fullName = "Фирма «Гейт / <отдел>» " + "длинное название ".repeat(9)
  const results=[]
  await downloadGroups([
    company(855,{name:fullName, website:"offline.example"}),
    company(856,{name:"Клиника «Лапы & хвост»",niche:"Ветеринария"}),
    company(857,{name:"Сервис / Архив",website:"malformed.example"}),
    company(858,{name:"Сервис Север",website:"party.example"}),
  ],"https://local.invalid", () => {}, result=>results.push(result))
  const good=results.find(r=>r.blob)
  assert.deepEqual([good.count,good.total],[1,3])
  assert.ok(good.issues.some(message=>message.includes("855 — "+fullName) && message.includes("Нет связи")))
  assert.ok(good.issues.some(message=>message.includes("857 — Сервис / Архив") && message.includes("Недопустимое имя")))
  assert.ok(good.issues.some(message=>message.includes("858 — Сервис Север") && message.includes("фотографий")))
  const failed=results.find(r=>!r.blob)
  assert.ok(failed.issues.some(message=>message.includes("856 — Клиника «Лапы & хвост»") && message.includes("нет ссылок")))
})
