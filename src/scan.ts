import { lastLine, type CommandResult, type ContainerRuntime } from './runtime.js'
import type { Finding } from './store.js'

// The image scan (decision 0002 point 14.6): Trivy, run as a container that gets the image on its input, never the Docker
// socket. A high or critical finding with a fix refuses the start, with the findings.

/** The scanner, pinned by digest: the same Trivy as the host's own CI. */
export const TRIVY_IMAGE = 'aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb'
/** Trivy's database, kept between scans. */
const TRIVY_CACHE_VOLUME = 'shade-programs-trivy-cache'
const SCAN_TIMEOUT_MS = 20 * 60_000

/** The findings of Trivy's JSON report. */
function parseFindings(report: string): Finding[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(report)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const results = (parsed as { Results?: unknown }).Results
  const findings: Finding[] = []
  for (const result of Array.isArray(results) ? results : []) {
    for (const found of (result as { Vulnerabilities?: unknown[] }).Vulnerabilities ?? []) {
      const one = found as Record<string, unknown>
      findings.push({
        id: String(one.VulnerabilityID ?? ''),
        severity: String(one.Severity ?? ''),
        package: String(one.PkgName ?? ''),
        installed: String(one.InstalledVersion ?? ''),
        fixed: String(one.FixedVersion ?? ''),
        ...(typeof one.Title === 'string' ? { title: one.Title } : {})
      })
    }
  }
  return findings
}

/** Scans a pulled image: Trivy's own exit code is 0 when it found nothing to refuse. */
export function scanImage(runtime: ContainerRuntime, name: string, image: string): Promise<CommandResult> {
  return runtime.docker([
    'run', '--rm', '--interactive',
    '--label', `shade-programs.scan=${name}`,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--volume', `${TRIVY_CACHE_VOLUME}:/root/.cache/trivy`,
    '--entrypoint', 'sh',
    TRIVY_IMAGE,
    '-c',
    // A fixed script: the image comes on the input, never through the Docker socket.
    'cat > /tmp/image.tar && exec trivy image --input /tmp/image.tar --disable-telemetry --skip-version-check --quiet --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --format json'
  ], { timeoutMs: SCAN_TIMEOUT_MS, inputFrom: ['save', image] })
}

/** Why a scan that did not pass refuses the start, and its findings when it found some. */
export function scanFailure(scan: CommandResult): { error: string, findings?: Finding[] } {
  const findings = parseFindings(scan.stdout)
  if (findings?.length) return { error: `The image scan found ${findings.length} high or critical ${findings.length === 1 ? 'vulnerability' : 'vulnerabilities'} with a fix`, findings }
  return { error: `The image scan did not finish: ${lastLine(scan.stderr)}` }
}
