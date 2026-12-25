import { readFile, writeFile } from 'node:fs/promises'

const UPSTREAM = '@deepseek-ai/dsh-experimental-client-ui-forge'
const LOCAL = '@local/dsh-jj-forge-panel'

const file = new URL('../lib/client.js', import.meta.url)
let source = await readFile(file, 'utf8')

const id = 'id:`@deepseek-ai/dsh-experimental-client-ui-forge`,'
const localId = 'id:`@local/dsh-jj-forge-panel`,'
if (source.includes(id)) source = source.replace(id, localId)
else if (!source.includes(localId)) throw new Error('Expected upstream Forge client bundle id')

const original = 'const base=created.from===null?created.baseCommit.slice(0,7):branchLabel(created.from);return{name:branch??commit,detached:branch===null,kind:t(`checkout.worktreeFrom`,{base}),tooltip:t(`branch.worktree`,{base,path}),missing:false,path:root,worktree:true}'
const replacement = 'const base=created.from===null?created.baseCommit.slice(0,7):branchLabel(created.from);const jjWorkspace=branch===null;return{name:jjWorkspace?created.branch:branch??commit,detached:branch===null&&!jjWorkspace,kind:t(jjWorkspace?`checkout.jjWorkspaceFrom`:`checkout.worktreeFrom`,{base}),tooltip:t(jjWorkspace?`branch.jjWorkspace`:`branch.worktree`,{base,path}),missing:false,path:root,worktree:true}'
if (source.includes(original)) source = source.replace(original, replacement)
else if (!source.includes(replacement)) throw new Error('Expected upstream checkout label implementation')

/** Locale insertion order in the upstream client bundle. */
const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']

/** Add one locale key after the existing key, one value for each upstream locale dictionary. */
function addLocaleKey(key, addedKey, translations) {
  if (source.includes(`"${addedKey}":`)) return
  if (translations.length !== LOCALES.length) throw new Error(`Expected ${LOCALES.length} translations for ${addedKey}`)
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`"${escaped}":\`([^\`]*)\``, 'g')
  let index = 0
  source = source.replace(pattern, (match) => {
    const value = translations[index]
    if (value === undefined) throw new Error(`Unexpected locale occurrence for ${key}`)
    index += 1
    return `${match},"${addedKey}":\`${value}\``
  })
  if (index !== LOCALES.length) throw new Error(`Expected ${LOCALES.length} locale dictionaries for ${key}, found ${index}`)
}

addLocaleKey('checkout.worktreeFrom', 'checkout.jjWorkspaceFrom', [
  'JJ 工作区 · 基于 {base}',
  'JJ workspace · from {base}',
  'JJ ワークスペース · {base} から',
  'Espacio de trabajo JJ · desde {base}',
  'Espace de travail JJ · depuis {base}',
  'JJ-Arbeitsbereich · von {base}',
  'Рабочее пространство JJ · от {base}',
  'Workspace JJ · de {base}',
])

addLocaleKey('branch.worktree', 'branch.jjWorkspace', [
  'JJ 工作区：{path}',
  'JJ workspace: {path}',
  'JJ ワークスペース: {path}',
  'Espacio de trabajo JJ: {path}',
  'Espace de travail JJ : {path}',
  'JJ-Arbeitsbereich: {path}',
  'Рабочее пространство JJ: {path}',
  'Workspace JJ: {path}',
])

/** Rename every package-owned identifier in the client bundle, including the remote spec and type symbols. */
source = source.replaceAll(UPSTREAM, LOCAL)

await writeFile(file, source)

/** The TYPERT manifests and remote spec must be owned by the renamed package. */
for (const name of ['typert.host.js', 'typert.remote-client.js']) {
  const url = new URL(`../lib/${name}`, import.meta.url)
  const text = await readFile(url, 'utf8')
  const renamed = text.replaceAll(UPSTREAM, LOCAL)
  if (renamed === text && !text.includes(LOCAL)) throw new Error(`Expected Forge package identifiers in ${name}`)
  if (renamed !== text) await writeFile(url, renamed)
}
