import * as z from 'zod'

/*
 * A program's declaration, `program.json` (decision 0002 point 14.4): what one of the client's programs is and what it
 * needs. It uses the words of SHADE's capabilities declaration (decision 0008): the hosts it calls (`network`), the
 * SHADE actions it uses (`uses`) and the personal data it keeps (`personalData`). An admin approves it in SHADE's admin
 * before anything runs.
 *
 * Keep in step with SHADE's side of this, `shade/features/programs/shared/programs.ts`, which this mirrors: SHADE's
 * packages are not published, so the host holds its own copy. A change to the declaration's shape goes in both.
 */

/** A program's name: lowercase letters, digits and dashes, as a plugin's. */
const ProgramName = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and dashes').min(2).max(40)

/** An image pinned by its digest, so what was approved is exactly what runs: `ghcr.io/acme/model@sha256:…`. */
const PinnedImage = z.string().max(300)
  .regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/, 'Pin the image by its digest: <image>@sha256:<64 hex digits>')

/** A public host name (`api.example.com`), never an address or a local name. */
const PublicHost = z.string().max(253)
  .regex(/^(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/, 'Use a host name such as api.example.com')
  .refine(host => !/\.\d+$/.test(host) && !/\.(?:local|localhost|internal|lan|home\.arpa)$/.test(host), 'Use a public host name, not an address or a local name')

/** A SHADE action the program's token may perform (decision 0002 point 14.5): `collections.posts.read`. */
const Action = z.string().regex(/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/, 'Use an action\'s name, such as collections.posts.read').max(200)

export const ProgramDeclaration = z.strictObject({
  name: ProgramName,
  description: z.string().min(1).max(300),
  image: PinnedImage,
  /** What one container may use: CPUs, memory, disk and processes. */
  limits: z.strictObject({
    cpus: z.number().min(0.1).max(8),
    memoryMb: z.number().int().min(32).max(16_384),
    diskMb: z.number().int().min(16).max(102_400),
    pids: z.number().int().min(8).max(4096).default(256)
  }),
  /** The ports it serves on, reached only through the host's sanctioned calls; none by default. */
  ports: z.array(z.number().int().min(1024).max(65_535)).max(5).default([]),
  /** What it needs, in the words of SHADE's capabilities declaration. */
  capabilities: z.strictObject({
    network: z.strictObject({ hosts: z.array(PublicHost).max(50) }).optional(),
    uses: z.array(Action).max(200).optional(),
    personalData: z.strictObject({ purpose: z.string().min(1).max(200), kept: z.enum(['user', 'person']) }).optional()
  }).default({})
})
export type ProgramDeclaration = z.infer<typeof ProgramDeclaration>

/** A declaration checked: its normalised form, or what is wrong with it, one line per problem. */
export function checkDeclaration(input: unknown): { ok: true, declaration: ProgramDeclaration } | { ok: false, problems: string[] } {
  const parsed = ProgramDeclaration.safeParse(input)
  if (parsed.success) {
    const repeated = parsed.data.ports.filter((port, index) => parsed.data.ports.indexOf(port) !== index)
    if (repeated.length) return { ok: false, problems: [`ports: ${repeated.join(', ')} listed twice`] }
    // Personal data is found and erased through a call on its port (step H5): a program keeping some serves one.
    if (parsed.data.capabilities.personalData && !parsed.data.ports.length) return { ok: false, problems: ['ports: a program that keeps personal data serves a port, where it answers find and erase'] }
    return { ok: true, declaration: parsed.data }
  }
  return { ok: false, problems: parsed.error.issues.map(issue => `${issue.path.join('.') || 'the declaration'}: ${issue.message}`) }
}
