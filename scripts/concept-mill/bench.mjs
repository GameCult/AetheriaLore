// The Concept Mill's bench driver: the only path from a prompt bench to Raven.
//
//   node scripts/concept-mill/bench.mjs plan <bench> <slug> [--items a,b] [--seeds N] [--size WxH] [--label L] [--seeds-file f.json] [--reproduces "<what>"]
//   node scripts/concept-mill/bench.mjs captions <recipe> --renders <dir>
//   node scripts/concept-mill/bench.mjs render <recipe> --renders <dir>
//   node scripts/concept-mill/bench.mjs screen <recipe> --renders <dir>
//
// A bench (benches/<bench>.yaml) owns prompt text, item identity and the
// operator's word; the prompt rules and the standard frame clause live in the
// guideline it points at. `plan` freezes one round into rounds/<bench>/<round>.yaml
// (the exact text each image sends, and its seed). `render` calls raven-image
// per image; the PNG and the <image>.json record of the exact caption land in
// <renders>/<bench>/<round>/. `screen` reads each render on Raven's Ollama and
// commits the model's checks to screens/<bench>/<round>.json; a grade is derived
// from those checks by the guideline's thresholds, ranks and annotates, and never
// hides.
//
// Environment: RAVEN_IMAGE (a path, or a JSON array command such as
// ["py","-3","<path>"]; default raven-image on PATH), RAVEN_URL (read by
// raven-image; this driver does not own the tunnel), OLLAMA_URL (default
// http://10.77.0.4:11434), SCREEN_MODEL (default qwen3.5:4b).
// js-yaml and sharp come from GameCult-Quartz, as for build.mjs.

import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
export const repoRoot = path.resolve(here, "..", "..")
const quartzRoot = process.env.GAMECULT_QUARTZ_ROOT ?? path.resolve(repoRoot, "..", "GameCult-Quartz")
const quartzRequire = createRequire(path.join(quartzRoot, "package.json"))
export const yaml = quartzRequire("js-yaml")
export const sharp = quartzRequire("sharp")

export const benchDir = path.join(here, "benches")
export const roundDir = path.join(here, "rounds")
const guidelinePath = path.join(repoRoot, "Aetheria", "Brainstorming", "Faction Ship Concept Prompts.md")
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const GRADE_RANK = { pass: 0, doubt: 1, fail: 2 }

export class BenchError extends Error {
  name = "BenchError"
}
const fail = (message) => {
  throw new BenchError(message)
}
const sha256 = (data) => createHash("sha256").update(data).digest("hex")

// ---------- guideline: the frame clause and the screen rubric ----------

function guideline() {
  return fs.readFileSync(guidelinePath, "utf8").replace(/\r\n/g, "\n")
}

export function standardFrame() {
  const line = guideline()
    .split("\n")
    .find((l) => l.startsWith("**Standard frame clause:**"))
  if (!line) fail("the guideline has no '**Standard frame clause:**' line")
  return line.slice("**Standard frame clause:**".length).trim()
}

// The Structural screen subsection holds two fenced blocks: the rubric the model
// reads, and the JSON thresholds that turn its checks into a grade.
export function rubric() {
  const lines = guideline().split("\n")
  const at = lines.findIndex((l) => /^#{2,4} Structural screen\s*$/.test(l))
  if (at < 0) fail("the guideline has no 'Structural screen' heading")
  const blocks = []
  for (let i = at + 1; i < lines.length && !/^#{1,4} /.test(lines[i]); i++) {
    if (!lines[i].startsWith("```")) continue
    const close = lines.findIndex((l, j) => j > i && l.startsWith("```"))
    if (close < 0) fail("an unclosed fence under the Structural screen heading")
    blocks.push(lines.slice(i + 1, close).join("\n"))
    i = close
  }
  if (blocks.length < 2) fail("the Structural screen heading needs a rubric block and a thresholds block")
  let thresholds
  try {
    thresholds = JSON.parse(blocks[1])
  } catch {
    fail("the thresholds block is not JSON")
  }
  if (!Array.isArray(thresholds.fail_if_false) || !Number.isInteger(thresholds.fail_at_false_count)) fail("the thresholds block needs fail_if_false and fail_at_false_count")
  return { text: blocks[0], sha: sha256(blocks[0]), thresholds }
}

// ---------- benches and recipes ----------

export function loadBench(name) {
  if (!ID.test(name)) fail(`bench name '${name}' is not a lowercase id`)
  const file = path.join(benchDir, `${name}.yaml`)
  if (!fs.existsSync(file)) fail(`no bench file for '${name}'`)
  const bench = yaml.load(fs.readFileSync(file, "utf8"))
  if (bench.bench !== name) fail(`${name}: the bench field must equal the file name`)
  for (const f of ["title", "ship", "brief", "rules", "compose", "frame", "groups"]) {
    if (bench[f] === undefined) fail(`${name}: missing ${f}`)
  }
  if (bench.frame !== "standard") fail(`${name}: frame is 'standard'; the guideline owns the frame clause`)
  const items = new Map()
  const groupKeys = new Set()
  for (const group of bench.groups) {
    if (!ID.test(group.key ?? "") || groupKeys.has(group.key)) fail(`${name}: bad or duplicate group key`)
    groupKeys.add(group.key)
    for (const item of group.items ?? []) {
      if (!ID.test(item.id ?? "")) fail(`${name}: item id '${item.id}' is not a lowercase id`)
      if (items.has(item.id)) fail(`${name}: duplicate item id ${item.id}`)
      if (!item.name || !item.text) fail(`${name}/${item.id}: name and text are required`)
      if (item.bet !== undefined && !["safe", "moonshot"].includes(item.bet)) fail(`${name}/${item.id}: bet is safe or moonshot`)
      items.set(item.id, { item, group })
    }
  }
  return { ...bench, items }
}

export function composeText(bench, group, item) {
  const blocks = { item: item.text, group: group.clause, frame: standardFrame() }
  return bench.compose
    .map((b) => {
      if (!(b in blocks)) fail(`${bench.bench}: unknown compose block ${b}`)
      return blocks[b]
    })
    .filter(Boolean)
    .join(", ")
}

export function loadRecipe(file) {
  const recipe = yaml.load(fs.readFileSync(file, "utf8"))
  for (const f of ["bench", "round", "size", "images"]) if (recipe[f] === undefined) fail(`recipe ${path.basename(file)}: missing ${f}`)
  return recipe
}

export function benchNames() {
  return fs.readdirSync(benchDir).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -5)).sort()
}

export function recipeFiles(bench) {
  const dir = path.join(roundDir, bench)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort().map((f) => path.join(dir, f))
}

export const imageDir = (recipe, renders) => path.join(renders, recipe.bench, recipe.round)
export const imageBase = (recipe, renders, image) => path.join(imageDir(recipe, renders), image.id)

// ---------- plan ----------

function derivedSeed(round, item, k) {
  return parseInt(sha256(`${round}:${item}:${k}`).slice(0, 12), 16)
}

function plan(args) {
  const [benchName, slug] = args._
  if (!benchName || !slug) fail("usage: plan <bench> <slug> [--items a,b] [--seeds N] [--size WxH] [--label L] [--seeds-file f.json]")
  if (!ID.test(slug)) fail("the round slug is a lowercase id")
  const bench = loadBench(benchName)
  const round = `${new Date().toISOString().slice(0, 10)}-${slug}`
  const file = path.join(roundDir, benchName, `${round}.yaml`)
  if (fs.existsSync(file)) fail(`recipe ${round} already exists; a recipe is never edited, plan a new slug`)
  const size = args.size ?? "1024x1024"
  if (!/^\d+x\d+$/.test(size)) fail("--size is WxH")
  const explicit = args["seeds-file"] ? JSON.parse(fs.readFileSync(args["seeds-file"], "utf8")) : null
  const wanted = args.items ? args.items.split(",") : [...bench.items.keys()].filter((id) => !explicit || id in explicit)
  const perItem = Number(args.seeds ?? 2)
  const images = []
  for (const id of wanted) {
    const entry = bench.items.get(id)
    if (!entry) fail(`no item '${id}' in bench ${benchName}`)
    // A seeds file entry is a seed, or {seed, utc} when it reproduces an earlier render made at utc.
    const seeds = explicit ? explicit[id] : Array.from({ length: perItem }, (_, i) => derivedSeed(round, id, i + 1))
    if (!seeds?.length) fail(`no seeds for item ${id}`)
    const text = composeText(bench, entry.group, entry.item)
    seeds.forEach((s, i) => {
      const image = { id: `${benchName}-${round}-${id}-${i + 1}`, item: id, k: i + 1, seed: s.seed ?? s, text }
      if (s.utc) image.original_utc = s.utc
      images.push(image)
    })
  }
  const recipe = { bench: benchName, round, label: args.label ?? slug, size, enhance: true, images }
  if (args.reproduces) recipe.reproduces = args.reproduces
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, yaml.dump(recipe, { lineWidth: -1, noRefs: true }))
  console.log(`bench: wrote ${path.relative(repoRoot, file)} (${images.length} images)`)
}

// ---------- raven-image ----------

function ravenCommand() {
  const raw = process.env.RAVEN_IMAGE ?? "raven-image"
  const cmd = raw.trim().startsWith("[") ? JSON.parse(raw) : [raw]
  return { program: cmd[0], lead: cmd.slice(1) }
}

function raven(argv) {
  const { program, lead } = ravenCommand()
  const run = spawnSync(program, [...lead, ...argv], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (run.error) fail(`cannot run raven-image: ${run.error.code ?? "error"}`)
  return run
}

const sizeOf = (recipe) => recipe.size

// Every image but the last runs with --keep-loaded; a run that stops early must
// not leave Raven's VRAM held. A caption-only call without --keep-loaded frees it
// when the queue is idle, through the same client.
function releaseGpu(recipe) {
  raven(["--caption-only", "a", "--size", sizeOf(recipe)])
}

// ---------- captions ----------

function captions(args, recipe) {
  const renders = path.resolve(args.renders ?? fail("--renders <dir> is required"))
  const texts = new Map()
  for (const image of recipe.images) texts.set(image.text, [...(texts.get(image.text) ?? []), image.id])
  const entries = [...texts.entries()]
  const out = [`# Captions: ${recipe.bench} ${recipe.round}`, "", "What the upsampler made of each distinct prompt, read before a render is spent. Look for attractors: a boat on water, a car, a bottle, a person.", ""]
  entries.forEach(([text, ids], i) => {
    const run = raven(["--caption-only", text, "--size", sizeOf(recipe), ...(i < entries.length - 1 ? ["--keep-loaded"] : [])])
    if (run.status === 75) fail(`Raven is busy or off; ${entries.length - i} captions remain`)
    if (run.status !== 0) {
      if (i < entries.length - 1) releaseGpu(recipe)
      fail(`raven-image --caption-only exited ${run.status}`)
    }
    out.push(`## ${ids.join(", ")}`, "", `Sent: ${text}`, "", `Caption: ${run.stdout.trim()}`, "")
    console.log(`bench: caption ${i + 1}/${entries.length}`)
  })
  fs.mkdirSync(imageDir(recipe, renders), { recursive: true })
  fs.writeFileSync(path.join(imageDir(recipe, renders), "captions.md"), out.join("\n"))
}

// ---------- render ----------

function render(args, recipe) {
  const renders = path.resolve(args.renders ?? fail("--renders <dir> is required"))
  fs.mkdirSync(imageDir(recipe, renders), { recursive: true })
  const done = (image) => {
    const base = imageBase(recipe, renders, image)
    return fs.existsSync(`${base}.png`) && fs.existsSync(`${base}.json`)
  }
  const todo = recipe.images.filter((i) => !done(i))
  console.log(`bench: ${recipe.images.length - todo.length} of ${recipe.images.length} already rendered; ${todo.length} to do`)
  for (const [n, image] of todo.entries()) {
    const base = imageBase(recipe, renders, image)
    const argv = [image.text, "--size", sizeOf(recipe), "--seed", String(image.seed), "-o", `${base}.png`]
    if (recipe.enhance === false) argv.push("--no-enhance")
    if (n < todo.length - 1) argv.push("--keep-loaded")
    const run = raven(argv)
    if (run.status === 75) {
      if (n > 0) releaseGpu(recipe)
      console.error(`bench: Raven is busy or off; stopped with ${todo.length - n} images remaining (run render again later)`)
      process.exit(75)
    }
    if (run.status !== 0 || !done(image)) {
      if (n < todo.length - 1) releaseGpu(recipe)
      fail(`raven-image exited ${run.status} on ${image.id}; ${todo.length - n} images remaining`)
    }
    console.log(`bench: rendered ${recipe.images.length - todo.length + n + 1}/${recipe.images.length} ${image.id}`)
  }
}

// ---------- screen ----------

function firstJson(text) {
  const start = text.indexOf("{")
  for (let end = text.lastIndexOf("}"); end > start; end = text.lastIndexOf("}", end - 1)) {
    try {
      return JSON.parse(text.slice(start, end + 1))
    } catch {}
  }
  return null
}

const CHECKS = ["closed", "symmetric", "attached", "solid", "perspective", "spacecraft"]

export function gradeOf(checks, thresholds) {
  const failed = CHECKS.filter((c) => checks[c] === false).length
  if (thresholds.fail_if_false.some((c) => checks[c] === false) || failed >= thresholds.fail_at_false_count) return "fail"
  return failed ? "doubt" : "pass"
}

// The committed screen record for a round: screens/<bench>/<round>.json, image id -> the model's checks.
export const screenFile = (recipe) => path.join(here, "screens", recipe.bench, `${recipe.round}.json`)
export function loadScreens(recipe) {
  const file = screenFile(recipe)
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
}

async function ollama(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(600_000),
  })
  if (!res.ok) throw new Error(`ollama ${route} answered ${res.status}`)
  return res.json()
}

async function screen(args, recipe) {
  const renders = path.resolve(args.renders ?? fail("--renders <dir> is required"))
  const base = process.env.OLLAMA_URL ?? "http://10.77.0.4:11434"
  const model = process.env.SCREEN_MODEL ?? "qwen3.5:4b"
  const { text: prompt, sha, thresholds } = rubric()
  const tags = await ollama(base, "/api/tags")
  const digest = tags.models.find((m) => m.name === model)?.digest
  if (!digest) fail(`model ${model} is not on the screen host`)
  const screens = loadScreens(recipe)
  let graded = 0
  let skipped = 0
  const problems = []
  for (const image of recipe.images) {
    const stem = imageBase(recipe, renders, image)
    if (!fs.existsSync(`${stem}.png`)) continue
    const old = screens[image.id]
    if (old && old.rubric_sha256 === sha && old.model === model && old.digest === digest) {
      skipped++
      continue
    }
    const jpeg = await sharp(`${stem}.png`).resize(512, 512, { fit: "inside" }).jpeg({ quality: 85 }).toBuffer()
    const started = Date.now()
    let checks = null
    let reason = ""
    for (let attempt = 0; attempt < 4 && !checks; attempt++) {
      try {
        const reply = await ollama(base, "/api/chat", {
          model,
          stream: false,
          think: false,
          format: "json",
          options: { temperature: 0 },
          messages: [{ role: "user", content: prompt, images: [jpeg.toString("base64")] }],
        })
        const parsed = firstJson(reply.message?.content ?? "")
        if (parsed && CHECKS.every((c) => typeof parsed[c] === "boolean")) {
          checks = Object.fromEntries(CHECKS.map((c) => [c, parsed[c]]))
          reason = String(parsed.reason ?? "").trim()
        }
      } catch (e) {
        // The screen host's GPU may be Deru's at this moment; wait and ask again, never preempt.
        await new Promise((r) => setTimeout(r, 30_000))
      }
    }
    if (!checks) {
      problems.push(image.id)
      continue
    }
    screens[image.id] = { model, digest, rubric_sha256: sha, checks, reason, seconds: Math.round((Date.now() - started) / 100) / 10, utc: new Date().toISOString() }
    fs.mkdirSync(path.dirname(screenFile(recipe)), { recursive: true })
    fs.writeFileSync(screenFile(recipe), JSON.stringify(screens, null, 1) + "\n")
    graded++
    console.log(`bench: ${image.id} ${gradeOf(checks, thresholds)} (${screens[image.id].seconds}s)`)
  }
  console.log(`bench: screen graded ${graded}, kept ${skipped}, unreadable ${problems.length}`)
  if (problems.length) fail(`no usable reply for ${problems.join(", ")}`)
}

// ---------- main ----------

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) args[argv[i].slice(2)] = argv[++i]
    else args._.push(argv[i])
  }
  return args
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const args = parseArgs(rest)
  if (cmd === "plan") return plan(args)
  const handlers = { captions, render, screen }
  if (!handlers[cmd]) fail("commands: plan, captions, render, screen")
  const file = args._[0] ?? fail(`usage: ${cmd} <recipe> --renders <dir>`)
  await handlers[cmd](args, loadRecipe(path.resolve(file)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`bench: ${e instanceof BenchError ? e.message : e.stack}`)
    process.exit(1)
  })
}
