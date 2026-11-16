import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as z from 'zod'
import { ProgramDeclaration } from './declaration.js'

/*
 * What the host remembers: each registered program, its approved declaration, whether it should run and how it is.
 * One JSON file in the data folder (`SHADE_PROGRAMS_DATA`), written whole to a new file and then renamed over the old
 * one, so a crash never leaves half a file.
 */

const ProgramStatus = z.enum(['pulling', 'scanning', 'running', 'restarting', 'failed', 'stopped'])
type ProgramStatus = z.infer<typeof ProgramStatus>

/** One finding of the image scan: a high or critical vulnerability with a fix. */
export const Finding = z.object({
  id: z.string(),
  severity: z.string(),
  package: z.string(),
  installed: z.string(),
  fixed: z.string(),
  title: z.string().optional()
})
export type Finding = z.infer<typeof Finding>

export const ProgramRecord = z.object({
  declaration: ProgramDeclaration,
  /** Set by the approval: a trusted program runs in a plain container, an untrusted one under gVisor. */
  trusted: z.boolean(),
  approvedAt: z.string(),
  /** Whether it should run: a restart of the host starts again what should run. */
  desired: z.enum(['running', 'stopped']),
  status: ProgramStatus,
  /** Why it failed or was refused, in a sentence. */
  error: z.string().optional(),
  /** The scan's findings when the scan refused the image. */
  findings: z.array(Finding).optional(),
  /** Restarts since it last ran steadily. */
  restarts: z.number().int().min(0),
  startedAt: z.string().optional(),
  /** The program's own token on the egress proxy (step H4). */
  egressToken: z.string().optional(),
  /** Its token on SHADE's API (step H6), from its last start: never logged, never answered by the API. */
  shadeToken: z.string().optional(),
  lastExitCode: z.number().int().optional()
})
export type ProgramRecord = z.infer<typeof ProgramRecord>

const StateFile = z.object({ programs: z.record(z.string(), ProgramRecord) })

export class Store {
  private readonly file: string
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly dir: string, readonly programs: Map<string, ProgramRecord> = new Map()) {
    this.file = join(dir, 'state.json')
  }

  /** The state kept in `dir`, or an empty one. A file that cannot be read stops the host rather than losing it. */
  static async open(dir: string): Promise<Store> {
    // Only the host's own user reads its state: it holds the programs' tokens.
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const store = new Store(dir)
    let text: string
    try {
      text = await readFile(store.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return store
      throw error
    }
    const parsed = StateFile.safeParse(JSON.parse(text))
    if (!parsed.success) throw new Error(`shade-programs cannot read ${store.file}: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
    for (const [name, record] of Object.entries(parsed.data.programs)) store.programs.set(name, record)
    return store
  }

  /** Writes the whole state, one write after another. */
  save(): Promise<void> {
    const next = this.writing.then(async () => {
      const temporary = `${this.file}.${process.pid}.tmp`
      await writeFile(temporary, `${JSON.stringify({ programs: Object.fromEntries(this.programs) }, null, 2)}\n`, { mode: 0o600 })
      await rename(temporary, this.file)
    })
    this.writing = next.catch(() => {})
    return next
  }
}
