import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const distDir = path.resolve(process.cwd(), 'dist')
const leakedPattern = /\b(AtMost|Modifies|Effects|Join|Footprint|Dense|Fresh|SafeInt|Pure)\b/

function isIdentChar(ch: string | undefined): boolean {
  if (ch === undefined) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  )
}

function skipString(text: string, start: number): number {
  const quote = text[start]
  let i = start + 1
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === quote) return i + 1
    i++
  }
  return text.length
}

function findMatchingAngle(text: string, openIndex: number): number {
  let depth = 0
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  let i = openIndex
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipString(text, i)
      continue
    }
    if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth--
    else if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === '<') depth++
      else if (ch === '>') {
        // Ignore `=>` arrow token
        if (i > openIndex && text[i - 1] === '=') {
          i++
          continue
        }
        depth--
        if (depth === 0) return i
      }
    }
    i++
  }
  throw new Error(`Unmatched '<' at offset ${openIndex}`)
}

function splitTopLevelTypeArgs(inner: string): string[] {
  const parts: string[] = []
  let angleDepth = 0
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  let start = 0
  let i = 0
  while (i < inner.length) {
    const ch = inner[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipString(inner, i)
      continue
    }
    if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth--
    else if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    else if (ch === '<') angleDepth++
    else if (ch === '>' && (i === 0 || inner[i - 1] !== '=')) angleDepth--
    else if (
      ch === ',' &&
      angleDepth === 0 &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      parts.push(inner.slice(start, i).trim())
      start = i + 1
    }
    i++
  }
  parts.push(inner.slice(start).trim())
  return parts
}

function stripEffectTypeParams(text: string): { text: string; erasedAliases: Set<string> } {
  const erasedAliases = new Set<string>()
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (ch === '<') {
      const close = findMatchingAngle(text, i)
      const inner = text.slice(i + 1, close)
      const effectParam = /^[A-Za-z_$][A-Za-z0-9_$]*\s+extends\s+(?:AtMost\s*<|Footprint\b)/
      const params = splitTopLevelTypeArgs(inner)
      if (params.some(param => effectParam.test(param))) {
        const aliasMatch = /\btype\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*$/.exec(out)
        const kept = params.filter(param => !effectParam.test(param))
        if (aliasMatch !== null && kept.length === 0) {
          const aliasName = aliasMatch[1]
          if (aliasName !== undefined) erasedAliases.add(aliasName)
        }
        if (kept.length > 0) out += `<${kept.join(', ')}>`
        i = close + 1
        continue
      }
    }
    out += ch
    i++
  }
  return { text: out, erasedAliases }
}

function stripTypeArgsOnAliases(text: string, aliases: ReadonlySet<string>): string {
  if (aliases.size === 0) return text
  let current = text
  for (const name of aliases) {
    let out = ''
    let i = 0
    while (i < current.length) {
      const ch = current[i]
      if (ch === '"' || ch === "'" || ch === '`') {
        const end = skipString(current, i)
        out += current.slice(i, end)
        i = end
        continue
      }
      if (
        current.startsWith(name, i) &&
        !isIdentChar(current[i - 1]) &&
        current[i + name.length] === '<'
      ) {
        const close = findMatchingAngle(current, i + name.length)
        out += name
        i = close + 1
        continue
      }
      out += ch
      i++
    }
    current = out
  }
  return current
}

function unwrapNamedGeneric(text: string, name: string, keepArgIndex: number): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (
      text.startsWith(name, i) &&
      !isIdentChar(text[i - 1]) &&
      text[i + name.length] === '<'
    ) {
      const close = findMatchingAngle(text, i + name.length)
      const args = splitTopLevelTypeArgs(text.slice(i + name.length + 1, close))
      const kept = args[keepArgIndex]
      if (kept === undefined) {
        throw new Error(`Expected type argument ${keepArgIndex} in ${name}<...>`)
      }
      out += kept
      i = close + 1
      continue
    }
    out += ch
    i++
  }
  return out
}

function stripTscertTypes(source: string): string {
  let prev = ''
  let current = source
  const allErasedAliases = new Set<string>()
  while (current !== prev) {
    prev = current
    const stripped = stripEffectTypeParams(current)
    for (const alias of stripped.erasedAliases) allErasedAliases.add(alias)
    current = stripTypeArgsOnAliases(stripped.text, allErasedAliases)
    current = unwrapNamedGeneric(current, 'Effects', 1)
    current = unwrapNamedGeneric(current, 'Modifies', 1)
    current = unwrapNamedGeneric(current, 'Dense', 0)
    current = unwrapNamedGeneric(current, 'Fresh', 0)
    current = unwrapNamedGeneric(current, 'Pure', 0)
    current = current.replace(/\bSafeInt\b/g, 'number')
  }
  return current
}

async function collectDtsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectDtsFiles(full)))
    } else if (entry.name.endsWith('.d.ts')) {
      files.push(full)
    }
  }
  return files
}

const dtsFiles = await collectDtsFiles(distDir)
for (const file of dtsFiles) {
  const original = await readFile(file, 'utf8')
  const stripped = stripTscertTypes(original)
  const leaked = leakedPattern.exec(stripped)
  if (leaked !== null) {
    throw new Error(`Leaked TScert type '${leaked[0]}' remained in ${path.relative(process.cwd(), file)}`)
  }
  if (stripped !== original) {
    await writeFile(file, stripped)
  }
}
