// 从 CHANGELOG.md 中提取当前 package.json 版本对应的段落，
// 写入 release-notes.md，供 GitHub Release 使用。
import fs from 'node:fs'

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const version = pkg.version
const changelog = fs.readFileSync('CHANGELOG.md', 'utf8')
const lines = changelog.split(/\r?\n/)

const start = lines.findIndex((line) => line.startsWith(`## [${version}]`))
let body = ''
if (start !== -1) {
  let end = lines.findIndex((line, i) => i > start && /^## \[/.test(line))
  if (end === -1) end = lines.length
  body = lines.slice(start + 1, end).join('\n').trim()
}

if (!body) {
  body =
    '详细变更见 [CHANGELOG.md](https://github.com/wzy-777/vscode-friendly-explorer/blob/main/CHANGELOG.md)。'
}

fs.writeFileSync('release-notes.md', body + '\n')
console.log(`Wrote release-notes.md (${body.length} chars) for v${version}`)
