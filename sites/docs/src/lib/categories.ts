/**
 * Labels for the `mockingbird.category` slug each service declares in its package.json.
 * The build fails if a service names a slug that is not listed here.
 */
export const CATEGORIES = {
  infrastructure: {
    label: "Infrastructure",
    blurb: "Containers, compute, DNS, cloud resources, deployment and source hosting.",
  },
  payments: { label: "Payments", blurb: "Charges, subscriptions, checkout and HSA/FSA billing." },
  commerce: {
    label: "Commerce",
    blurb: "Store orders, products, fulfilment and merchant webhooks.",
  },
  health: {
    label: "Health & labs",
    blurb: "EHRs, lab ordering, diagnostics, telehealth, nutrition.",
  },
  pharmacy: { label: "Pharmacy", blurb: "eRx, compounding pharmacies and fulfilment." },
  communication: {
    label: "Communication",
    blurb: "Email, SMS, push, chat, video, inbox testing, queues and event buses.",
  },
  marketing: { label: "Marketing", blurb: "Customer data, campaigns and referral tracking." },
  ai: {
    label: "AI & speech",
    blurb: "LLM runtimes, retrieval, speech synthesis and transcription.",
  },
  observability: {
    label: "Observability",
    blurb: "Product analytics, feature flags and telemetry.",
  },
  productivity: { label: "Productivity", blurb: "Calendars, issue trackers, CMS and surveys." },
  logistics: { label: "Maps & logistics", blurb: "Places, geocoding and shipment tracking." },
  identity: {
    label: "Identity",
    blurb: "Sign-in, OAuth, IAM, secrets, keys, bot checks and identity verification.",
  },
  databases: {
    label: "Databases",
    blurb: "In-memory SQL engines, key-value stores, connection poolers and search.",
  },
  storage: { label: "Storage", blurb: "Object and file storage APIs for binary test fixtures." },
} as const satisfies Record<string, { label: string; blurb: string }>

export type CategorySlug = keyof typeof CATEGORIES

export const isCategory = (slug: string): slug is CategorySlug => Object.hasOwn(CATEGORIES, slug)
