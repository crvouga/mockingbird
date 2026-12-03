import { invalidRequest } from "./errors.js"

// https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts
// Stripe's payment API takes these amounts in minor units, including for HUF.
const MINIMUM_CHARGE: ReadonlyMap<string, number> = new Map([
  ["aed", 200],
  ["ars", 50],
  ["aud", 50],
  ["brl", 50],
  ["cad", 50],
  ["chf", 50],
  ["cop", 50],
  ["czk", 1500],
  ["dkk", 250],
  ["eur", 50],
  ["gbp", 30],
  ["hkd", 400],
  ["huf", 17500],
  ["idr", 50],
  ["ils", 50],
  ["inr", 50],
  ["jpy", 50],
  ["krw", 50],
  ["mxn", 1000],
  ["myr", 200],
  ["nok", 300],
  ["nzd", 50],
  ["php", 50],
  ["pln", 200],
  ["ron", 200],
  ["rub", 50],
  ["sek", 300],
  ["sgd", 50],
  ["thb", 1000],
  ["usd", 50],
  ["zar", 50],
])

export const currenciesWithMinimumCharge = [...MINIMUM_CHARGE.keys()]

export const assertMinimumCharge = (amount: number, currency: string): void => {
  const minimum = MINIMUM_CHARGE.get(currency.toLowerCase())
  if (amount > 0 && minimum !== undefined && amount < minimum) {
    const formatted = /^(jpy|krw)$/i.test(currency) ? String(minimum) : (minimum / 100).toFixed(2)
    throw invalidRequest(
      `Amount must be at least ${formatted} ${currency.toUpperCase()}.`,
      "amount",
      "amount_too_small",
    )
  }
}
