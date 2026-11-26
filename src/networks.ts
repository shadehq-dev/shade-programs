/*
 * Ported from SHADE's shade/kernel/internal-networks.ts, so a program's outgoing calls follow the same rule as a
 * plugin's: only the public internet. Keep the two the same.
 */

/*
 * Addresses no outgoing call of a plugin, a webhook or the sandbox may reach (decision 0011 point 13): everything that
 * is not the public internet. Wider than INTERNAL_NETWORKS (which says who our proxies are): it adds carrier-grade NAT,
 * "this network", multicast and the reserved ranges, and for IPv6 the forms that carry an IPv4 address inside
 * (`::ffff:127.0.0.1`, written `::ffff:7f00:1` too, NAT64 and 6to4), which are judged by that IPv4 address. Cloud
 * metadata programs sit inside these ranges (169.254.169.254, fd00:ec2::254, 100.100.100.200).
 */

/** IPv4 ranges that are not the public internet, as [first address, prefix length]. */
const NON_PUBLIC_V4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT (and Alibaba's metadata, 100.100.100.200)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local: the cloud metadata program, 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation (TEST-NET-1)
  ['192.88.99.0', 24], // the old 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation (TEST-NET-2)
  ['203.0.113.0', 24], // documentation (TEST-NET-3)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reserved, and 255.255.255.255
]

/** IPv6 ranges that are not the public internet and carry no IPv4 address to judge instead, as [first address, prefix length]. */
const NON_PUBLIC_V6: readonly (readonly [string, number])[] = [
  ['::', 96], // unspecified, loopback and the deprecated IPv4-compatible addresses
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['fc00::', 7], // unique local (fd00:ec2::254 among them)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8] // multicast
]

/** An IPv4 address as a number, or null when it is not one in dotted decimal. */
function v4Number(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null
    value = value * 256 + Number(part)
  }
  return value
}

/** An IPv6 address as eight 16-bit words (a trailing dotted IPv4 part and a zone allowed), or null. */
function v6Words(ip: string): number[] | null {
  let text = ip.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  const lastColon = text.lastIndexOf(':')
  if (text.slice(lastColon + 1).includes('.')) {
    // A trailing dotted IPv4 part (::ffff:127.0.0.1) as its two words.
    const v4 = v4Number(text.slice(lastColon + 1))
    if (v4 === null) return null
    text = `${text.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parse = (half: string) => (half === '' ? [] : half.split(':').map(word => (/^[0-9a-f]{1,4}$/.test(word) ? parseInt(word, 16) : Number.NaN)))
  const head = parse(halves[0]!)
  const rest = halves.length === 2 ? parse(halves[1]!) : []
  if ([...head, ...rest].some(Number.isNaN)) return null
  const given = head.length + rest.length
  if (halves.length === 1 ? given !== 8 : given > 7) return null
  return [...head, ...Array.from({ length: 8 - given }, () => 0), ...rest]
}

function inV4(value: number, [first, prefix]: readonly [string, number]): boolean {
  const base = v4Number(first)!
  const size = 2 ** (32 - prefix)
  return Math.floor(value / size) === Math.floor(base / size)
}

function inV6(words: readonly number[], [first, prefix]: readonly [string, number]): boolean {
  const base = v6Words(first)!
  for (let index = 0, left = prefix; left > 0; index++, left -= 16) {
    const bits = Math.min(16, left)
    const shift = 16 - bits
    if (words[index]! >> shift !== base[index]! >> shift) return false
  }
  return true
}

const v4Of = (high: number, low: number) => high * 65536 + low
const v4Text = (value: number) => [24, 16, 8, 0].map(shift => Math.floor(value / 2 ** shift) % 256).join('.')

/**
 * Whether an IP address is anything but the public internet: private, loopback, link-local (cloud metadata),
 * carrier-grade NAT, unique-local, multicast, reserved, or an IPv6 form carrying such an IPv4 address. Fails closed:
 * anything that is not an IP address counts as internal.
 */
export function isInternalAddress(ip: string): boolean {
  const v4 = v4Number(ip)
  if (v4 !== null) return NON_PUBLIC_V4.some(range => inV4(v4, range))
  const words = v6Words(ip)
  if (!words) return true
  const zeros = (count: number) => words.slice(0, count).every(word => word === 0)
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-translated (::ffff:0:a.b.c.d): the IPv4 address decides.
  if (zeros(5) && words[5] === 0xFFFF) return isInternalAddress(v4Text(v4Of(words[6]!, words[7]!)))
  if (zeros(4) && words[4] === 0xFFFF && words[5] === 0) return isInternalAddress(v4Text(v4Of(words[6]!, words[7]!)))
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::): the IPv4 address inside decides.
  if (words[0] === 0x64 && words[1] === 0xFF9B && words.slice(2, 6).every(word => word === 0)) return isInternalAddress(v4Text(v4Of(words[6]!, words[7]!)))
  if (words[0] === 0x2002) return isInternalAddress(v4Text(v4Of(words[1]!, words[2]!)))
  return NON_PUBLIC_V6.some(range => inV6(words, range))
}
