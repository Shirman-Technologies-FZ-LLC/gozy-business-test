// 0.4 — Business words: no customer sentence in the server code says "ride" or "your driver" (card images: task 0.5).
import { describe, it, expect } from 'vitest'
import * as ts from 'typescript'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'

const SRC = join(__dirname, '../src')
const SKIP = /(-1\.ts$|\/business\/|\/templates\/.*Renderer\.ts$)/
const SQLISH = /\b(select|insert into|update \w+ set|delete from|where|join|returning|on conflict)\b/i
function files(d: string): string[] { return readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') && !SKIP.test(p) ? [p] : [] }) }

describe('0.4 Business words', () => {
  it('no customer sentence with "ride" / "your driver"', () => {
    const bad: string[] = []
    for (const f of files(SRC)) {
      const src = readFileSync(f, 'utf8'); const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node): void => {
        if (ts.isTaggedTemplateExpression(n) && /sql/i.test(n.tag.getText(sf))) return
        if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n))) {
          const raw = src.slice(n.getStart(sf), n.getEnd())
          const p = n.parent
          const isKeyOrCompare = (ts.isPropertyAssignment(p) && p.name === n) || ts.isCaseClause(p) || ts.isLiteralTypeNode(p) ||
            (ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(p.operatorToken.kind))
          if (!isKeyOrCompare && /\s/.test(raw) && !SQLISH.test(raw) && /\b([Rr]ides?|RIDES?)\b|\b[Yy]our driver\b/.test(raw))
            bad.push(`${f.replace(SRC, '')}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${raw.slice(0, 80)}`)
        }
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    expect(bad).toEqual([])
  })
  it('no minimum notice', async () => {
    const src = readFileSync(join(SRC, 'tools.ts'), 'utf8')
    expect(/export const MIN_NOTICE_MIN: number = 0\b/.test(src)).toBe(true)
  })
})
