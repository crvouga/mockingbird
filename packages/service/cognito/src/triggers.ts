import type { CognitoAttribute } from "./state.js"

const preSignUpSources = [
  "PreSignUp_SignUp",
  "PreSignUp_AdminCreateUser",
  "PreSignUp_ExternalProvider",
] as const
const migrationSources = ["UserMigration_Authentication", "UserMigration_ForgotPassword"] as const

export type PreSignUpSource = (typeof preSignUpSources)[number]
export type MigrationSource = (typeof migrationSources)[number]

type Verification = {
  autoConfirmUser?: boolean
  autoVerifyEmail?: boolean
  autoVerifyPhone?: boolean
}
export type PreSignUpRule = {
  triggerSource: PreSignUpSource
  clientId?: string
  userAttributes?: Record<string, string>
  nativeEmailCollision?: boolean
} & (({ decision: "allow" } & Verification) | { decision: "reject"; message: string })

export type MigrationRule = {
  clientId?: string
  username?: string
  decision: "accept"
  userAttributes: Record<string, string>
} & (
  | { triggerSource: "UserMigration_Authentication"; password: string }
  | { triggerSource: "UserMigration_ForgotPassword" }
)

export type TriggerRule = PreSignUpRule | MigrationRule
export type TriggerInvocation = {
  triggerSource: TriggerRule["triggerSource"]
  decision: TriggerRule["decision"] | "no_match"
}

const verificationFields = ["autoConfirmUser", "autoVerifyEmail", "autoVerifyPhone"] as const
const commonFields = ["triggerSource", "clientId", "decision", "userAttributes"]
const fail = (path: string, message: string): never => {
  throw new Error(`${path}: ${message}`)
}
function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return fail(path, "expected an object")
  return value as Record<string, unknown>
}
function validateAttributes(value: unknown, path: string, migration: boolean) {
  for (const [name, attribute] of Object.entries(record(value, path))) {
    if (!name || (migration && name === "sub")) fail(`${path}.${name}`, "invalid attribute name")
    if (typeof attribute !== "string") fail(`${path}.${name}`, "expected a string")
  }
}

function validateRule(value: unknown, path: string): TriggerRule {
  const rule = record(value, path)
  const { triggerSource, decision } = rule
  const preSignUp = preSignUpSources.some((source) => source === triggerSource)
  const migration = migrationSources.some((source) => source === triggerSource)
  if (!preSignUp && !migration) fail(`${path}.triggerSource`, "unknown trigger source")

  const fields = new Set(commonFields)
  if (preSignUp) {
    if (decision !== "allow" && decision !== "reject")
      fail(`${path}.decision`, "expected allow or reject")
    fields.add("nativeEmailCollision")
    if (decision === "reject") {
      fields.add("message")
      if (typeof rule.message !== "string") fail(`${path}.message`, "expected a string")
    } else {
      for (const field of verificationFields) {
        fields.add(field)
        if (field in rule && typeof rule[field] !== "boolean")
          fail(`${path}.${field}`, "expected a boolean")
      }
    }
    if ("nativeEmailCollision" in rule && typeof rule.nativeEmailCollision !== "boolean")
      fail(`${path}.nativeEmailCollision`, "expected a boolean")
  } else {
    if (decision !== "accept") fail(`${path}.decision`, "expected accept")
    fields.add("username")
    if ("username" in rule && (typeof rule.username !== "string" || !rule.username))
      fail(`${path}.username`, "expected a nonempty string")
    if (triggerSource === "UserMigration_Authentication") {
      fields.add("password")
      if (typeof rule.password !== "string" || !rule.password)
        fail(`${path}.password`, "expected a nonempty string")
    }
  }
  for (const field of Object.keys(rule))
    if (!fields.has(field)) fail(`${path}.${field}`, "unknown field")
  if ("clientId" in rule && (typeof rule.clientId !== "string" || !rule.clientId))
    fail(`${path}.clientId`, "expected a nonempty string")
  if (migration || "userAttributes" in rule)
    validateAttributes(rule.userAttributes, `${path}.userAttributes`, migration)
  return rule as TriggerRule
}

export function validateTriggerRules(value: unknown): TriggerRule[] {
  if (!Array.isArray(value)) return fail("rules", "expected an array")
  return value.map((rule, i) => validateRule(rule, `rules[${i}]`))
}

export function verifiedAttributes(
  attributes: CognitoAttribute[],
  rule: Verification | undefined,
): CognitoAttribute[] {
  const verified = new Set<string>()
  if (rule?.autoVerifyEmail && attributes.some(({ Name, Value }) => Name === "email" && Value))
    verified.add("email_verified")
  if (
    rule?.autoVerifyPhone &&
    attributes.some(({ Name, Value }) => Name === "phone_number" && Value)
  )
    verified.add("phone_number_verified")
  if (!verified.size) return attributes
  return [
    ...attributes.filter(({ Name }) => !verified.has(Name)),
    ...Array.from(verified, (Name) => ({ Name, Value: "true" })),
  ]
}
