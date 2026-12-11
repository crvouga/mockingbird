/** Search engines cut a meta description at about this many characters. */
export const META_DESCRIPTION_MAX = 160

/**
 * A page's copy as a meta description: plain text (the shared copy is inline markdown), at most
 * {@link META_DESCRIPTION_MAX} characters. It keeps whole sentences when the first one fits, and
 * otherwise cuts at a word and ends with an ellipsis.
 */
export function metaDescription(copy: string, max = META_DESCRIPTION_MAX): string {
  const text = copy
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim()
  const chars = [...text]
  if (chars.length <= max) return text

  let kept = ""
  for (const sentence of text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/)) {
    const next = kept ? `${kept} ${sentence}` : sentence
    if ([...next].length > max) break
    kept = next
  }
  if (kept) return kept

  const head = chars.slice(0, max).join("")
  const cut = head.lastIndexOf(" ")
  return `${(cut > 0 ? head.slice(0, cut) : head.slice(0, max - 1)).replace(/[\s,;:(–—-]+$/, "")}…`
}

/** The homepage `<title>`: what it is, in the words people search with, and real services. */
export const HOME_TITLE = "Mockingbird · TypeScript emulators for Stripe, Postgres, S3 and Twilio"

/** The homepage meta description, and the default for a page that gives none. */
export const HOME_DESCRIPTION = (services: number): string =>
  `${services} emulators for Stripe, Postgres, S3, Twilio, Redis and more, written in TypeScript. Each runs in-process in Node, Bun, browsers and Workers, with no Docker.`

/** What a newcomer needs from every service page: where it runs, and what it does not need. */
export const RUNS_IN_PROCESS =
  "Runs in-process in Node, Bun, browsers and Workers. No Docker, no network."

/** Parity statements that describe how an emulator is checked, not what it covers. */
const GENERIC_PARITY = /^(Documented operations|Scaffold only|Vendor API workflows)/

/** First words of parity statements that are ordinary words, lowercased mid-sentence. */
const COMMON_FIRST_WORD =
  /^(Accounts|Billing|Body|Catalogs|Checkout|Collection|Contact|Contacts|Conversions|Document|Email|Events|Every|Executions|Flags|Food|Forms|Inquiries|Items|Jobs|Lab|Medication|Messages|Orders|Patients|Payments|Phlebotomy|Photo|Pipelines|Prescriptions|Promoters|Queues|Rooms|Scripted|Seeded|Surveys|Text|Trackers|Transaction|Uploads|Users?|Webhooks|Work)\b/

/** A service's parity statement as the end of a sentence, or null when it says nothing specific. */
export function parityPhrase(parity: string): string | null {
  if (GENERIC_PARITY.test(parity)) return null
  const text = parity.replace(/\.$/, "").replace(/\s*\(best guess\)$/, "")
  return COMMON_FIRST_WORD.test(text) ? (text[0]?.toLowerCase() ?? "") + text.slice(1) : text
}

interface ServiceMeta {
  displayName: string
  kind: "http" | "sql" | "node"
  parity: string
  opsSupported: number
  opsTotal: number
  scaffold: boolean
  awsOperations: { implemented: string[]; planned?: string[] } | null
  rpcContract: boolean
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * The operations a service can be counted by: an AWS service by the operation names its README
 * lists (implemented and planned), any other by its vendored contract. Null when the contract
 * lists only transport or RPC envelopes, or there is no contract (SQL engines, real servers), so
 * totals never add envelope counts to real ones.
 */
export function countedOperations(
  s: Pick<ServiceMeta, "awsOperations" | "rpcContract" | "opsSupported" | "opsTotal">,
): { supported: number; total: number } | null {
  if (s.awsOperations) {
    const supported = s.awsOperations.implemented.length
    return { supported, total: supported + (s.awsOperations.planned?.length ?? 0) }
  }
  if (s.opsTotal === 0 || s.rpcContract) return null
  return { supported: s.opsSupported, total: s.opsTotal }
}

/**
 * How much of the vendor's API an emulator covers, from its coverage data: the AWS operations it
 * implements, or the operations of its vendored contract. Null when operations don't apply.
 */
export function coveragePhrase(s: ServiceMeta): string | null {
  if (s.awsOperations) return plural(s.awsOperations.implemented.length, "AWS operation")
  if (s.opsTotal === 0 || s.rpcContract) return null
  return s.opsSupported === s.opsTotal
    ? plural(s.opsTotal, "API operation")
    : `${s.opsSupported} of ${plural(s.opsTotal, "API operation")}`
}

/** `<Service> emulator for TypeScript tests`: the service first, then what it is and is for. */
export const serviceTitle = (s: Pick<ServiceMeta, "displayName">): string =>
  `${s.displayName} emulator for TypeScript tests`

/**
 * A service page's meta description: the service, what it covers (its parity statement, its
 * operation count, or both), and where it runs. The richest variant that fits is used.
 */
export function serviceDescription(s: ServiceMeta): string {
  const name = `${s.displayName} emulator in TypeScript`
  if (s.scaffold) {
    return `${s.displayName} emulator scaffold in TypeScript. No ${s.displayName} operations are implemented yet: the package reserves the name and the transport.`
  }
  const focus = s.kind === "sql" ? null : parityPhrase(s.parity)
  // "Every MinIO S3 API, byte-exact against …" → "every MinIO S3 API" when the whole is too long.
  const shortFocus = focus?.includes(", ") ? focus.slice(0, focus.indexOf(", ")) : null
  const ops = coveragePhrase(s)
  const variants = [
    s.kind === "sql" ? `${name}: the ${s.displayName} SQL dialect, in memory.` : null,
    focus && ops ? `${name} for ${focus}, with ${ops}.` : null,
    focus ? `${name} for ${focus}.` : null,
    shortFocus && !/ (and|or)$/.test(shortFocus) && !/^\w+$/.test(shortFocus)
      ? `${name} for ${shortFocus}.`
      : null,
    ops ? `${name} with ${ops}.` : null,
    `${name}.`,
  ].filter((v): v is string => v !== null)
  const fits = variants.find((v) => `${v} ${RUNS_IN_PROCESS}`.length <= META_DESCRIPTION_MAX)
  return `${fits ?? variants.at(-1)} ${RUNS_IN_PROCESS}`
}

/** A category page's title: the category, then up to three of its emulators by name. */
export function categoryTitle(label: string, names: string[]): string {
  const shown = names.slice(0, 3)
  const more = names.length > shown.length ? " and more" : ""
  return `${label} emulators: ${shown.join(", ")}${more}`
}
