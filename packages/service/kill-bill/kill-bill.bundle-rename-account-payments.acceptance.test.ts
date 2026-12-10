import { describe, expect, test } from "bun:test"
import { KillBillAPI } from "./src/index.js"

/**
 * Issues #971 (PUT /bundles/{id}/renameKey) and #972 (paymentAmount and pluginProperty on
 * POST /accounts/{id}/invoicePayments). Behavior follows the Kill Bill docs
 * (https://killbill.github.io/slate/) and the 0.24.16 source (BundleResource.renameExternalKey,
 * DefaultSubscriptionApi.updateExternalKey, AccountResource.payAllInvoices); a test says where it is
 * a best guess, not oracle-verified.
 */
const headers = {
  authorization: `Basic ${btoa("admin:password")}`,
  "content-type": "application/json",
  "x-killbill-apikey": "bob",
  "x-killbill-apisecret": "lazar",
  "x-killbill-createdby": "issues-971-972",
}

const fixture = async () => {
  const api = new KillBillAPI({ now: () => Date.parse("2026-01-01T00:00:00Z") })
  const call = (path: string, method = "GET", body?: unknown, extra: HeadersInit = {}) =>
    api.fetch(
      new Request(`http://mock/1.0/kb${path}`, {
        method,
        headers: { ...headers, ...extra },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const account = async (externalKey: string) => {
    const created = await call("/accounts", "POST", { externalKey, currency: "USD" })
    return created.headers.get("location")?.split("/").at(-1) as string
  }
  const bundle = async (accountId: string, bundleExternalKey: string) => {
    expect(
      (
        await call("/subscriptions", "POST", {
          accountId,
          planName: "standard-monthly",
          bundleExternalKey,
        })
      ).status,
    ).toBe(201)
    const [found] = await (
      await call(`/accounts/${accountId}/bundles?externalKey=${bundleExternalKey}`)
    ).json()
    return found.bundleId as string
  }
  /** A committed $amount external-charge invoice, unpaid (the account has no payment method). */
  const charge = async (accountId: string, amount: number) => {
    const charged = await call(`/invoices/charges/${accountId}?autoCommit=true`, "POST", [
      { amount },
    ])
    expect(charged.status).toBe(201)
    return charged.headers.get("location")?.split("/").at(-1) as string
  }
  const invoice = async (invoiceId: string) =>
    (await (await call(`/invoices/${invoiceId}`)).json()) as { balance: number }
  return { api, call, account, bundle, charge, invoice }
}

describe("PUT /bundles/{bundleId}/renameKey (#971)", () => {
  test("renames the key: 204, the new key finds the bundle and the old key is gone", async () => {
    const { call, account, bundle } = await fixture()
    const bundleId = await bundle(await account("rename-ok"), "old-key")
    const renamed = await call(`/bundles/${bundleId}/renameKey`, "PUT", {
      bundleId,
      externalKey: "new-key",
    })
    expect(renamed.status).toBe(204)
    expect(await renamed.text()).toBe("")
    const found = await call("/bundles?externalKey=new-key")
    expect(found.status).toBe(200)
    expect(await found.json()).toMatchObject([{ bundleId, externalKey: "new-key" }])
    const gone = await call("/bundles?externalKey=old-key")
    expect(gone.status).toBe(404)
    expect(await gone.json()).toMatchObject({ code: 1084 })
  })

  test("an unknown bundle id is 404 ObjectDoesNotExist (type=BUNDLE)", async () => {
    const { call } = await fixture()
    const bundleId = "00000000-0000-4000-8000-00000000abcd"
    const missing = await call(`/bundles/${bundleId}/renameKey`, "PUT", {
      bundleId,
      externalKey: "new-key",
    })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({
      className:
        "org.killbill.billing.util.callcontext.InternalCallContextFactory$ObjectDoesNotExist",
      message: `Object id=${bundleId} type=BUNDLE doesn't exist!`,
    })
  })

  test("a key another bundle in the tenant holds is 400 bundles_external_key and changes nothing (best guess)", async () => {
    const { call, account, bundle } = await fixture()
    const accountId = await account("rename-taken")
    await bundle(accountId, "taken-key")
    const bundleId = await bundle(await account("rename-taken-2"), "mine-key")
    const refused = await call(`/bundles/${bundleId}/renameKey`, "PUT", {
      bundleId,
      externalKey: "taken-key",
    })
    expect(refused.status).toBe(400)
    expect((await refused.json()).message).toContain("bundles_external_key")
    expect(await (await call("/bundles?externalKey=mine-key")).json()).toMatchObject([
      { bundleId, externalKey: "mine-key" },
    ])
    expect(await (await call("/bundles?externalKey=taken-key")).json()).toHaveLength(1)
  })

  test("missing or wrong Basic credentials are 401 and change nothing", async () => {
    const { call, account, bundle } = await fixture()
    const bundleId = await bundle(await account("rename-auth"), "auth-key")
    for (const authorization of ["", `Basic ${btoa("admin:wrong")}`]) {
      const denied = await call(
        `/bundles/${bundleId}/renameKey`,
        "PUT",
        { bundleId, externalKey: "new-key" },
        { authorization },
      )
      expect(denied.status).toBe(401)
    }
    expect((await call("/bundles?externalKey=auth-key")).status).toBe(200)
  })
})

describe("POST /accounts/{accountId}/invoicePayments paymentAmount and pluginProperty (#972)", () => {
  test("paymentAmount pays that much, oldest invoice first (best guess for ordering)", async () => {
    const { api, call, account, charge, invoice } = await fixture()
    const accountId = await account("pay-partial")
    const single = await charge(accountId, 100)
    const paid = await call(
      `/accounts/${accountId}/invoicePayments?paymentAmount=40.00&externalPayment=true`,
      "POST",
    )
    expect(paid.status).toBe(201)
    expect((await invoice(single)).balance).toBe(60)
    const payments = await (await call(`/invoices/${single}/payments`)).json()
    expect(payments).toMatchObject([
      { purchasedAmount: 40, targetInvoiceId: single, transactions: [{ amount: 40 }] },
    ])
    // Two more invoices: 140 pays the rest of the oldest (60) and 80 of the next (100).
    const second = await charge(accountId, 100)
    const third = await charge(accountId, 100)
    expect(
      (
        await call(
          `/accounts/${accountId}/invoicePayments?paymentAmount=140&externalPayment=true`,
          "POST",
        )
      ).status,
    ).toBe(201)
    expect((await invoice(single)).balance).toBe(0)
    expect((await invoice(second)).balance).toBe(20)
    expect((await invoice(third)).balance).toBe(100)
    expect(
      api.state.payments.list({ order: "oldest" }).map(({ value }) => value.purchasedAmount),
    ).toEqual([40, 60, 80])
  })

  test("an external paymentAmount above what is owed leaves the rest as account credit", async () => {
    const { call, account, charge, invoice } = await fixture()
    const accountId = await account("pay-over")
    const invoiceId = await charge(accountId, 100)
    expect(
      (
        await call(
          `/accounts/${accountId}/invoicePayments?paymentAmount=125&externalPayment=true`,
          "POST",
        )
      ).status,
    ).toBe(201)
    expect((await invoice(invoiceId)).balance).toBe(0)
    expect(
      await (await call(`/accounts/${accountId}?accountWithBalanceAndCBA=true`)).json(),
    ).toMatchObject({
      accountCBA: 25,
    })
  })

  test("pluginProperty (repeatable) pays every unpaid invoice and records the properties", async () => {
    const { api, call, account, charge, invoice } = await fixture()
    const accountId = await account("pay-props")
    const first = await charge(accountId, 100)
    const second = await charge(accountId, 30)
    const paid = await call(
      `/accounts/${accountId}/invoicePayments?externalPayment=true&pluginProperty=key%3Dvalue&pluginProperty=note%3Da%3Db`,
      "POST",
    )
    expect(paid.status).toBe(201)
    expect((await invoice(first)).balance).toBe(0)
    expect((await invoice(second)).balance).toBe(0)
    const transactions = api.state.payments.list().flatMap(({ value }) => value.transactions)
    expect(transactions).toHaveLength(2)
    for (const transaction of transactions)
      expect(transaction.pluginProperties).toEqual([
        { key: "key", value: "value", isUpdatable: false },
        { key: "note", value: "a=b", isUpdatable: false },
      ])
  })

  test("a non-numeric, zero or negative paymentAmount is 400 and pays nothing", async () => {
    const { api, call, account, charge, invoice } = await fixture()
    const accountId = await account("pay-invalid")
    const invoiceId = await charge(accountId, 100)
    for (const amount of ["abc", "0", "-5", "", "1e2x"]) {
      const refused = await call(
        `/accounts/${accountId}/invoicePayments?paymentAmount=${encodeURIComponent(amount)}&externalPayment=true`,
        "POST",
      )
      expect(refused.status).toBe(400)
      expect(await refused.json()).toMatchObject({ code: "INVALID_PAYMENT_AMOUNT" })
    }
    expect((await invoice(invoiceId)).balance).toBe(100)
    expect(api.state.payments.list()).toHaveLength(0)
  })
})
