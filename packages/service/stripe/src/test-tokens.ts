/**
 * Stripe's documented test payment methods, card tokens and card numbers, limited to the ones
 * our suites use. A magic payment method id (`pm_card_visa`) resolves to a **new** `pm_` object
 * every time it is used, exactly as Stripe does; a token is materialised by
 * `POST /v1/payment_methods` with `card[token]`; a card number (hosted page, Stripe.js
 * stand-in) maps onto the token with the same behaviour and is never stored.
 */

export type CardDetails = {
  brand: string
  last4: string
  exp_month: number
  exp_year: number
  funding: "credit" | "debit" | "prepaid" | "unknown"
  country: string
  /** Issuing bank; our HSA/FSA detection matches it (only on prepaid cards). */
  issuer: string | null
  /** First six digits. */
  iin: string
  checks: Record<string, string | null>
}

export type DeclineOutcome = {
  kind: "card_error"
  code: string
  decline_code: string
  message: string
  advice_code: string | null
  network_decline_code: string | null
  /** The request field the error points at (`cvc` for an incorrect security code). */
  param?: string
  /** Radar blocked the payment before it reached the network (`outcome.type: "blocked"`). */
  blocked?: true
}

export type ChargeOutcome =
  | { kind: "succeed" }
  /** Needs a 3-D Secure challenge on-session; off-session it declines `authentication_required`. */
  | {
      kind: "authenticate"
      offSession: "decline" | "succeed_when_attached" | "succeed_when_setup" | "skip"
      optional?: boolean
      lookupFailure?: DeclineOutcome
      afterAuthentication?: DeclineOutcome
    }
  | DeclineOutcome

const EXP_YEAR = 2034

const card = (
  brand: string,
  last4: string,
  iin: string,
  extra: Partial<CardDetails> = {},
): CardDetails => ({
  brand,
  last4,
  exp_month: 12,
  exp_year: EXP_YEAR,
  funding: "credit",
  country: "US",
  issuer: null,
  iin,
  checks: { address_line1_check: null, address_postal_code_check: null, cvc_check: "pass" },
  ...extra,
})

const declined = (
  code: string,
  message: string,
  declineCode: string,
  networkCode: string,
  advice: string | null = "try_again_later",
): DeclineOutcome => ({
  kind: "card_error",
  code,
  decline_code: declineCode,
  message,
  advice_code: advice,
  network_decline_code: networkCode,
})

export const GENERIC_DECLINE = declined(
  "card_declined",
  "Your card was declined.",
  "generic_decline",
  "01",
)
export const INSUFFICIENT_FUNDS = declined(
  "card_declined",
  "Your card has insufficient funds.",
  "insufficient_funds",
  "51",
)
export const EXPIRED_CARD = declined(
  "expired_card",
  "Your card has expired.",
  "expired_card",
  "54",
  "do_not_try_again",
)
export const AUTHENTICATION_REQUIRED = declined(
  "authentication_required",
  "Your card was declined. This transaction requires authentication.",
  "authentication_required",
  "1A",
  null,
)

// Stripe's testing docs list these decline codes; messages are Stripe's customer-facing text
// (best guess where the docs do not print it). Advice and network codes are not documented for
// these cards, so they are left out rather than invented.
const issuerDecline = (
  code: string,
  declineCode: string,
  message: string,
  extra: Partial<DeclineOutcome> = {},
): DeclineOutcome => ({
  kind: "card_error",
  code,
  decline_code: declineCode,
  message,
  advice_code: null,
  network_decline_code: null,
  ...extra,
})

export const INCORRECT_CVC = issuerDecline(
  "incorrect_cvc",
  "incorrect_cvc",
  "Your card's security code is incorrect.",
  { param: "cvc" },
)
export const PROCESSING_ERROR = issuerDecline(
  "processing_error",
  "processing_error",
  "An error occurred while processing your card. Try again in a little bit.",
)
export const LOST_CARD = issuerDecline("card_declined", "lost_card", "Your card was declined.")
export const STOLEN_CARD = issuerDecline("card_declined", "stolen_card", "Your card was declined.")
export const VELOCITY_LIMIT_EXCEEDED = issuerDecline(
  "card_declined",
  "card_velocity_exceeded",
  "Your card was declined for making repeated attempts too frequently or exceeding its amount limit.",
)
/** Radar's block of a highest-risk card: `card_declined` / `fraudulent`, never sent to the network. */
export const RADAR_BLOCK = issuerDecline("card_declined", "fraudulent", "Your card was declined.", {
  blocked: true,
})

type TestCard = {
  details: CardDetails
  outcome: ChargeOutcome
  dispute?: boolean
  /**
   * Stripe validates the card when it is attached to a Customer: cards that simulate issuer
   * declines cannot be attached ("You can't attach cards that simulate issuer declines to a
   * Customer object", docs.stripe.com/testing#declined-payments).
   */
  declinesOnAttach?: true
}

const VISA = card("visa", "4242", "424242")

/** Every test instrument, keyed by the token id the rest of the mock remembers. */
const CARDS: Record<string, TestCard> = {
  tok_refundFail: { details: card("visa", "5126", "400000"), outcome: { kind: "succeed" } },
  tok_bypassPending: { details: card("visa", "0077", "400000"), outcome: { kind: "succeed" } },
  tok_bypassPendingInternational: {
    details: card("visa", "0278", "400000", { country: "IE" }),
    outcome: { kind: "succeed" },
  },
  tok_jcb: {
    details: card("jcb", "0505", "356600", { country: "JP" }),
    outcome: { kind: "succeed" },
  },
  tok_diners: { details: card("diners", "0004", "305693"), outcome: { kind: "succeed" } },
  tok_unionpay: {
    details: card("unionpay", "0005", "620000", { country: "CN" }),
    outcome: { kind: "succeed" },
  },
  tok_mastercard_prepaid: {
    details: card("mastercard", "5100", "510510", { funding: "prepaid" }),
    outcome: { kind: "succeed" },
  },
  tok_mastercard_debit: {
    details: card("mastercard", "8210", "520082", { funding: "debit" }),
    outcome: { kind: "succeed" },
  },
  tok_visa: { details: VISA, outcome: { kind: "succeed" } },
  tok_visa_debit: {
    details: card("visa", "5556", "400005", { funding: "debit" }),
    outcome: { kind: "succeed" },
  },
  tok_mastercard: { details: card("mastercard", "4444", "555555"), outcome: { kind: "succeed" } },
  tok_amex: { details: card("amex", "0005", "378282"), outcome: { kind: "succeed" } },
  tok_discover: { details: card("discover", "1117", "601111"), outcome: { kind: "succeed" } },
  tok_chargeDeclined: { details: card("visa", "0002", "400000"), outcome: GENERIC_DECLINE },
  tok_chargeDeclinedInsufficientFunds: {
    details: card("visa", "9995", "400000"),
    outcome: INSUFFICIENT_FUNDS,
  },
  tok_chargeDeclinedExpiredCard: { details: card("visa", "0069", "400000"), outcome: EXPIRED_CARD },
  tok_chargeDeclinedIncorrectCvc: {
    details: card("visa", "0127", "400000"),
    outcome: INCORRECT_CVC,
    declinesOnAttach: true,
  },
  tok_chargeDeclinedProcessingError: {
    details: card("visa", "0119", "400000"),
    outcome: PROCESSING_ERROR,
    declinesOnAttach: true,
  },
  tok_visa_chargeDeclinedLostCard: {
    details: card("visa", "9987", "400000"),
    outcome: LOST_CARD,
    declinesOnAttach: true,
  },
  tok_visa_chargeDeclinedStolenCard: {
    details: card("visa", "9979", "400000"),
    outcome: STOLEN_CARD,
    declinesOnAttach: true,
  },
  tok_visa_chargeDeclinedVelocityLimitExceeded: {
    details: card("visa", "6975", "400000"),
    outcome: VELOCITY_LIMIT_EXCEEDED,
    declinesOnAttach: true,
  },
  /** Radar always blocks it (risk level `highest`); attaching succeeds, every charge declines. */
  tok_visa_chargeDeclinedFraudulent: {
    details: card("visa", "0019", "410000"),
    outcome: RADAR_BLOCK,
  },
  /**
   * Risk level `highest`: blocked by Radar's default `Block if :risk_level: = 'highest'` rule,
   * which the emulator treats as always enabled. Not a `tok_` (no documented token).
   */
  stripeRiskLevelHighest: { details: card("visa", "4954", "400000"), outcome: RADAR_BLOCK },
  /** Attaches to a customer, then every charge declines. */
  tok_chargeCustomerFail: { details: card("visa", "0341", "400000"), outcome: GENERIC_DECLINE },
  tok_threeDSecure2Required: {
    details: card("visa", "3155", "400000"),
    outcome: { kind: "authenticate", offSession: "succeed_when_attached" },
  },
  tok_threeDSecureRequired: {
    details: card("visa", "3184", "400000"),
    outcome: { kind: "authenticate", offSession: "decline" },
  },
  tok_authenticationRequired: {
    details: card("visa", "3220", "400000"),
    outcome: { kind: "authenticate", offSession: "decline" },
  },
  tok_authenticationRequiredOnSetup: {
    details: card("visa", "3155", "400000"),
    outcome: { kind: "authenticate", offSession: "succeed_when_setup" },
  },
  tok_authenticationRequiredSetupForOffSession: {
    details: card("visa", "0446", "400000"),
    outcome: { kind: "authenticate", offSession: "skip" },
  },
  tok_authenticationRequiredChargeDeclinedInsufficientFunds: {
    details: card("visa", "3178", "400000"),
    outcome: { kind: "authenticate", offSession: "skip", afterAuthentication: INSUFFICIENT_FUNDS },
  },
  stripeThreeDSecure2Required: {
    details: card("visa", "3220", "400000", { country: "IE" }),
    outcome: { kind: "authenticate", offSession: "decline" },
  },
  tok_threeDSecureRequiredChargeDeclined: {
    details: card("visa", "1629", "400000"),
    outcome: { kind: "authenticate", offSession: "decline", afterAuthentication: GENERIC_DECLINE },
  },
  tok_threeDSecureRequiredProcessingError: {
    details: card("visa", "1280", "400000"),
    outcome: { kind: "authenticate", offSession: "decline", lookupFailure: GENERIC_DECLINE },
  },
  tok_threeDSecureOptional: {
    details: card("visa", "3055", "400000"),
    outcome: { kind: "authenticate", offSession: "decline", optional: true },
  },
  tok_threeDSecureOptionalProcessingError: {
    details: card("visa", "3097", "400000"),
    outcome: {
      kind: "authenticate",
      offSession: "decline",
      optional: true,
      lookupFailure: GENERIC_DECLINE,
    },
  },
  tok_amex_threeDSecureNotSupported: {
    details: card("amex", "0005", "378282"),
    outcome: { kind: "succeed" },
  },
  tok_createDispute: {
    details: card("visa", "0259", "400000"),
    outcome: { kind: "succeed" },
    dispute: true,
  },
  /** The prepaid HSA card the Flex flows use: our HSA/FSA detection matches the issuer. */
  tok_hsa: {
    details: card("visa", "0072", "400005", { funding: "prepaid", issuer: "OPTUM BANK" }),
    outcome: { kind: "succeed" },
  },
}

/** Public country-table fixtures from https://docs.stripe.com/testing (2026-12-10). */
const COUNTRY_CARDS: ReadonlyArray<
  readonly [string, string, string, string, CardDetails["funding"]]
> = [
  ["us", "4242424242424242", "US", "visa", "credit"],
  ["ar", "4000000320000021", "AR", "visa", "credit"],
  ["br", "4000000760000002", "BR", "visa", "credit"],
  ["ca", "4000001240000000", "CA", "visa", "credit"],
  ["cl", "4000001520000001", "CL", "visa", "credit"],
  ["co", "4000001700000003", "CO", "visa", "credit"],
  ["cr", "4000001880000005", "CR", "visa", "credit"],
  ["ec", "4000002180000000", "EC", "visa", "credit"],
  ["mx", "4000004840008001", "MX", "visa", "credit"],
  ["pa", "4000005910000000", "PA", "visa", "credit"],
  ["py", "4000006000000066", "PY", "visa", "credit"],
  ["pe", "4000006040000068", "PE", "visa", "credit"],
  ["uy", "4000008580000003", "UY", "visa", "credit"],
  ["ae", "4000007840000001", "AE", "visa", "credit"],
  ["ae_mastercard", "5200007840000022", "AE", "mastercard", "credit"],
  ["at", "4000000400000008", "AT", "visa", "credit"],
  ["be", "4000000560000004", "BE", "visa", "credit"],
  ["bg", "4000001000000000", "BG", "visa", "credit"],
  ["by", "4000001120000005", "BY", "visa", "credit"],
  ["hr", "4000001910000009", "HR", "visa", "credit"],
  ["cy", "4000001960000008", "CY", "visa", "credit"],
  ["cz", "4000002030000002", "CZ", "visa", "credit"],
  ["dk", "4000002080000001", "DK", "visa", "credit"],
  ["ee", "4000002330000009", "EE", "visa", "credit"],
  ["fi", "4000002460000001", "FI", "visa", "credit"],
  ["fr", "4000002500000003", "FR", "visa", "credit"],
  ["de", "4000002760000016", "DE", "visa", "credit"],
  ["gi", "4000002920000005", "GI", "visa", "credit"],
  ["gr", "4000003000000030", "GR", "visa", "credit"],
  ["hu", "4000003480000005", "HU", "visa", "credit"],
  ["ie", "4000003720000005", "IE", "visa", "credit"],
  ["it", "4000003800000008", "IT", "visa", "credit"],
  ["lv", "4000004280000005", "LV", "visa", "credit"],
  ["li", "4000004380000004", "LI", "visa", "credit"],
  ["lt", "4000004400000000", "LT", "visa", "credit"],
  ["lu", "4000004420000006", "LU", "visa", "credit"],
  ["mt", "4000004700000007", "MT", "visa", "credit"],
  ["nl", "4000005280000002", "NL", "visa", "credit"],
  ["no", "4000005780000007", "NO", "visa", "credit"],
  ["pl", "4000006160000005", "PL", "visa", "credit"],
  ["pt", "4000006200000007", "PT", "visa", "credit"],
  ["ro", "4000006420000001", "RO", "visa", "credit"],
  ["si", "4000007050000006", "SI", "visa", "credit"],
  ["sk", "4000007030000001", "SK", "visa", "credit"],
  ["es", "4000007240000007", "ES", "visa", "credit"],
  ["se", "4000007520000008", "SE", "visa", "credit"],
  ["ch", "4000007560000009", "CH", "visa", "credit"],
  ["gb", "4000008260000000", "GB", "visa", "credit"],
  ["gb_debit", "4000058260000005", "GB", "visa", "debit"],
  ["gb_mastercard", "5555558265554449", "GB", "mastercard", "credit"],
  ["au", "4000000360000006", "AU", "visa", "credit"],
  ["cn", "4000001560000002", "CN", "visa", "credit"],
  ["hk", "4000003440000004", "HK", "visa", "credit"],
  ["in", "4000003560000008", "IN", "visa", "credit"],
  ["jp", "4000003920000003", "JP", "visa", "credit"],
  ["my", "4000004580000002", "MY", "visa", "credit"],
  ["nz", "4000005540000008", "NZ", "visa", "credit"],
  ["sg", "4000007020000003", "SG", "visa", "credit"],
  ["tw", "4000001580000008", "TW", "visa", "credit"],
  ["th_credit", "4000007640000003", "TH", "visa", "credit"],
  ["th_debit", "4000057640000008", "TH", "visa", "debit"],
]
for (const [name, number, country, brand, funding] of COUNTRY_CARDS)
  CARDS[`tok_${name}`] = {
    details: card(brand, number.slice(-4), number.slice(0, 6), { country, funding }),
    outcome: { kind: "succeed" },
  }

/** Magic payment method ids, each an alias of a token. */
const PAYMENT_METHOD_ALIASES: Record<string, string> = {
  pm_card_refundFail: "tok_refundFail",
  pm_card_bypassPending: "tok_bypassPending",
  pm_card_bypassPendingInternational: "tok_bypassPendingInternational",
  pm_card_jcb: "tok_jcb",
  pm_card_diners: "tok_diners",
  pm_card_unionpay: "tok_unionpay",
  pm_card_mastercard_prepaid: "tok_mastercard_prepaid",
  pm_card_mastercard_debit: "tok_mastercard_debit",
  pm_card_visa: "tok_visa",
  pm_card_visa_debit: "tok_visa_debit",
  pm_card_mastercard: "tok_mastercard",
  pm_card_amex: "tok_amex",
  pm_card_discover: "tok_discover",
  pm_card_chargeDeclined: "tok_chargeDeclined",
  pm_card_visa_chargeDeclined: "tok_chargeDeclined",
  pm_card_chargeDeclinedInsufficientFunds: "tok_chargeDeclinedInsufficientFunds",
  pm_card_visa_chargeDeclinedInsufficientFunds: "tok_chargeDeclinedInsufficientFunds",
  pm_card_chargeDeclinedExpiredCard: "tok_chargeDeclinedExpiredCard",
  pm_card_chargeDeclinedIncorrectCvc: "tok_chargeDeclinedIncorrectCvc",
  pm_card_chargeDeclinedProcessingError: "tok_chargeDeclinedProcessingError",
  pm_card_visa_chargeDeclinedLostCard: "tok_visa_chargeDeclinedLostCard",
  pm_card_chargeDeclinedLostCard: "tok_visa_chargeDeclinedLostCard",
  pm_card_visa_chargeDeclinedStolenCard: "tok_visa_chargeDeclinedStolenCard",
  pm_card_chargeDeclinedStolenCard: "tok_visa_chargeDeclinedStolenCard",
  pm_card_visa_chargeDeclinedVelocityLimitExceeded: "tok_visa_chargeDeclinedVelocityLimitExceeded",
  pm_card_chargeDeclinedVelocityLimitExceeded: "tok_visa_chargeDeclinedVelocityLimitExceeded",
  pm_card_chargeDeclinedFraudulent: "tok_visa_chargeDeclinedFraudulent",
  pm_card_visa_chargeDeclinedFraudulent: "tok_visa_chargeDeclinedFraudulent",
  pm_card_radarBlock: "tok_visa_chargeDeclinedFraudulent",
  pm_card_riskLevelHighest: "stripeRiskLevelHighest",
  pm_card_chargeCustomerFail: "tok_chargeCustomerFail",
  pm_card_authenticationRequired: "tok_threeDSecureRequired",
  pm_card_authenticationRequiredOnSetup: "tok_authenticationRequiredOnSetup",
  pm_card_authenticationRequiredSetupForOffSession: "tok_authenticationRequiredSetupForOffSession",
  pm_card_authenticationRequiredChargeDeclinedInsufficientFunds:
    "tok_authenticationRequiredChargeDeclinedInsufficientFunds",
  pm_card_threeDSecure2Required: "stripeThreeDSecure2Required",
  pm_card_threeDSecureRequiredChargeDeclined: "tok_threeDSecureRequiredChargeDeclined",
  pm_card_threeDSecureRequiredProcessingError: "tok_threeDSecureRequiredProcessingError",
  pm_card_threeDSecureOptional: "tok_threeDSecureOptional",
  pm_card_threeDSecureOptionalProcessingError: "tok_threeDSecureOptionalProcessingError",
  pm_card_amex_threeDSecureNotSupported: "tok_amex_threeDSecureNotSupported",
  pm_card_createDispute: "tok_createDispute",
}

for (const [name] of COUNTRY_CARDS) PAYMENT_METHOD_ALIASES[`pm_card_${name}`] = `tok_${name}`

/** Card numbers typed into the hosted page or the Stripe.js stand-in. */
const CARD_NUMBERS: Record<string, string> = {
  "4000000000005126": "tok_refundFail",
  "4000000000000077": "tok_bypassPending",
  "4000003720000278": "tok_bypassPendingInternational",
  "3566002020360505": "tok_jcb",
  "3056930009020004": "tok_diners",
  "6200000000000005": "tok_unionpay",
  "5105105105105100": "tok_mastercard_prepaid",
  "5200828282828210": "tok_mastercard_debit",
  "4242424242424242": "tok_visa",
  "4000056655665556": "tok_visa_debit",
  "5555555555554444": "tok_mastercard",
  "378282246310005": "tok_amex",
  "6011111111111117": "tok_discover",
  "4000000000000002": "tok_chargeDeclined",
  "4000000000009995": "tok_chargeDeclinedInsufficientFunds",
  "4000000000000069": "tok_chargeDeclinedExpiredCard",
  "4000000000000127": "tok_chargeDeclinedIncorrectCvc",
  "4000000000000119": "tok_chargeDeclinedProcessingError",
  "4000000000009987": "tok_visa_chargeDeclinedLostCard",
  "4000000000009979": "tok_visa_chargeDeclinedStolenCard",
  "4000000000006975": "tok_visa_chargeDeclinedVelocityLimitExceeded",
  "4100000000000019": "tok_visa_chargeDeclinedFraudulent",
  "4000000000004954": "stripeRiskLevelHighest",
  "4000000000000341": "tok_chargeCustomerFail",
  "4000002500003155": "tok_threeDSecure2Required",
  "4000002760003184": "tok_threeDSecureRequired",
  "4000000000003220": "tok_authenticationRequired",
  "4000000000000259": "tok_createDispute",
  "4000051230000072": "tok_hsa",
}

for (const [name, number] of COUNTRY_CARDS) CARD_NUMBERS[number] ??= `tok_${name}`

export const bypassesPendingBalance = (token: string | null | undefined) =>
  token === "tok_bypassPending" || token === "tok_bypassPendingInternational"
export const failsRefund = (token: string | null | undefined) => token === "tok_refundFail"

export type TestCardGroup = "succeeds" | "declines" | "authentication"

/** The prefill shortcuts on the hosted Checkout page, in display order. */
export const HOSTED_PAGE_TEST_CARDS: Array<{
  number: string
  label: string
  group: TestCardGroup
  hint: string
}> = [
  { number: "4242424242424242", label: "Visa", group: "succeeds", hint: "Payment succeeds" },
  {
    number: "4000056655665556",
    label: "Visa debit",
    group: "succeeds",
    hint: "Payment succeeds",
  },
  {
    number: "5555555555554444",
    label: "Mastercard",
    group: "succeeds",
    hint: "Payment succeeds",
  },
  { number: "378282246310005", label: "Amex", group: "succeeds", hint: "Payment succeeds" },
  { number: "6011111111111117", label: "Discover", group: "succeeds", hint: "Payment succeeds" },
  {
    number: "4000051230000072",
    label: "HSA / FSA",
    group: "succeeds",
    hint: "Prepaid HSA card, payment succeeds",
  },
  {
    number: "4000000000000002",
    label: "Generic decline",
    group: "declines",
    hint: "card_declined: generic_decline",
  },
  {
    number: "4000000000009995",
    label: "Insufficient funds",
    group: "declines",
    hint: "card_declined: insufficient_funds",
  },
  {
    number: "4000000000000069",
    label: "Expired card",
    group: "declines",
    hint: "expired_card",
  },
  {
    number: "4000000000000341",
    label: "Attach, then fail",
    group: "declines",
    hint: "Attaches to the customer, then every charge declines",
  },
  {
    number: "4000002500003155",
    label: "3D Secure 2",
    group: "authentication",
    hint: "Authenticated on this page; succeeds off-session once saved",
  },
  {
    number: "4000002760003184",
    label: "3D Secure always",
    group: "authentication",
    hint: "Authenticated on this page; declines off-session",
  },
  {
    number: "4000000000003220",
    label: "Auth required",
    group: "authentication",
    hint: "Authenticated on this page; declines off-session",
  },
  {
    number: "4000000000000259",
    label: "Dispute",
    group: "authentication",
    hint: "Succeeds, then the charge is disputed",
  },
]

// Existing stored tokens retain their original behavior. Named token inputs use Stripe's
// documented cards, while raw-number inputs retain the existing fixtures.
const TOKEN_ALIASES: ReadonlyMap<string, string> = new Map([
  ["tok_mockingbird_card_3155", "tok_threeDSecure2Required"],
  ["tok_mockingbird_card_3220", "tok_authenticationRequired"],
  ["tok_threeDSecure2Required", "stripeThreeDSecure2Required"],
  ["tok_authenticationRequired", "tok_threeDSecureRequired"],
  ["tok_visa_chargeDeclinedIncorrectCvc", "tok_chargeDeclinedIncorrectCvc"],
  ["tok_visa_chargeDeclinedProcessingError", "tok_chargeDeclinedProcessingError"],
])

/** Token id for a magic payment method id, card token, or card number; undefined if unknown. */
export const testInstrument = (value: string): string | undefined => {
  const named = TOKEN_ALIASES.get(value)
  if (named !== undefined) return named
  if (Object.hasOwn(CARDS, value) && value.startsWith("tok_")) return value
  const alias = PAYMENT_METHOD_ALIASES[value]
  if (alias) return alias
  return CARD_NUMBERS[value.replace(/[\s-]/g, "")]
}

export const isMagicPaymentMethod = (id: string) => PAYMENT_METHOD_ALIASES[id] !== undefined

export const isTestToken = (id: string) => CARDS[id] !== undefined

/**
 * Details for a token. A Luhn-valid number that is not on Stripe's list behaves like a plain
 * visa that succeeds, the way Stripe's own test mode treats unknown test cards.
 */
export const cardDetailsFor = (token: string): CardDetails => CARDS[token]?.details ?? VISA

export const chargeOutcomeFor = (token: string | null): ChargeOutcome =>
  token === null ? { kind: "succeed" } : (CARDS[token]?.outcome ?? { kind: "succeed" })

export const authenticationFor = (
  outcome: ChargeOutcome,
  request: "automatic" | "any" | "challenge" | undefined,
) =>
  outcome.kind === "authenticate" &&
  (!outcome.optional || request === "any" || request === "challenge")
    ? outcome
    : undefined

/** The decline a card answers when it is attached to a Customer, if it cannot be attached. */
export const attachDeclineFor = (token: string | null | undefined): DeclineOutcome | undefined => {
  const entry = token === null || token === undefined ? undefined : CARDS[token]
  return entry?.declinesOnAttach === true && entry.outcome.kind === "card_error"
    ? entry.outcome
    : undefined
}

export const disputesOnCharge = (token: string | null): boolean =>
  token !== null && CARDS[token]?.dispute === true

export const luhnValid = (number: string): boolean => {
  const digits = number.replace(/\D/g, "")
  if (digits.length < 12 || digits.length > 19) return false
  let sum = 0
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index])
    if (index % 2 === 1) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
  }
  return sum % 10 === 0
}

/** Brand and last4 for an unknown (but Luhn-valid) number. */
export const detailsForNumber = (number: string): CardDetails => {
  const digits = number.replace(/\D/g, "")
  const token = CARD_NUMBERS[digits]
  if (token) return cardDetailsFor(token)
  const brand = digits.startsWith("4")
    ? "visa"
    : digits.startsWith("5")
      ? "mastercard"
      : digits.startsWith("3")
        ? "amex"
        : "unknown"
  return card(brand, digits.slice(-4), digits.slice(0, 6))
}

/** Every token the suites can use, for docs and the QA corpus. */
export const TEST_TOKENS = Object.keys(CARDS).filter((id) => id.startsWith("tok_"))
export const TEST_PAYMENT_METHOD_IDS = Object.keys(PAYMENT_METHOD_ALIASES)
export const TEST_CARD_NUMBERS = Object.keys(CARD_NUMBERS)
