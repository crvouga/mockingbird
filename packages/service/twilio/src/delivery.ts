export const refusalMessages = {
  21211: "Invalid 'To' Phone Number",
  21408: "Message blocked: permissions disabled for the destination region",
  21610: "Attempt to send to unsubscribed recipient",
  21614: "'To' number is not a valid mobile number",
} as const

export const deliveryErrors = {
  30003: "Unreachable destination handset",
  30004: "Message blocked",
  30005: "Unknown destination handset",
  30006: "Landline or unreachable carrier",
  30007: "Message filtered",
  30008: "Unknown error",
} as const

export type Refusal = { code: keyof typeof refusalMessages; status?: number }
export type StatusChange = {
  status: "sent" | "delivered" | "undelivered" | "failed"
  errorCode?: keyof typeof deliveryErrors
}
export type RecipientRule = {
  refuse?: Refusal
  deliver?: StatusChange & { afterMs?: number }
}
export type MessageDelivery = {
  callback?: string
  pending?: StatusChange & { dueAt: number }
}

export const e164 = /^\+[1-9]\d{1,14}$/

export const callbackUrl = (value: string | null | undefined): string | undefined => {
  if (!value) return undefined
  try {
    const parsed = new URL(value)
    if (["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password)
      return value
  } catch {
    return undefined
  }
  return undefined
}
