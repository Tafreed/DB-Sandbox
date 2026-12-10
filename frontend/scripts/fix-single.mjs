// The artifact host rejects raw U+FFFD characters. The bundle only has them
// inside JS string literals, where the � escape means the same thing.
import { readFileSync, writeFileSync } from 'node:fs'
const f = new URL('../dist-single/index.html', import.meta.url)
const s = readFileSync(f, 'utf8')
writeFileSync(f, s.replaceAll('�', '\\uFFFD'))
