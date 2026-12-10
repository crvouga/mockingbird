import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const harness = () => {
  const runtime = createRuntime()
  return async (path: string, params?: Record<string, string>) => {
    const response = await runtime.fetch(
      new Request(`http://stripe.mock${path}`, {
        method: params ? "POST" : "GET",
        headers: {
          authorization: "Bearer sk_test_regressions",
          "stripe-version": "2024-06-20",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: params ? new URLSearchParams(params) : null,
      }),
    )
    return { status: response.status, body: await response.json() }
  }
}

test("edits a pending item's draft invoice line and its backing invoice item", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  const { body: item } = await call("/v1/invoiceitems", {
    customer: customer.id,
    amount: "500",
    currency: "usd",
  })
  const { body: invoice } = await call("/v1/invoices", {
    customer: customer.id,
    pending_invoice_items_behavior: "include",
  })
  const base = `/v1/invoices/${invoice.id}`
  const line = invoice.lines.data[0]
  const path = `${base}/lines/${line.id}`
  expect(
    await call(path, { amount: "-100", description: "Credit", "metadata[source]": "adjustment" }),
  ).toMatchObject({
    status: 200,
    body: {
      id: line.id,
      invoice_item: item.id,
      amount: -100,
      description: "Credit",
      metadata: { source: "adjustment" },
    },
  })
  expect((await call(base)).body).toMatchObject({
    total: -100,
    amount_due: 0,
    lines: { data: [{ id: line.id, amount: -100 }] },
  })
  expect((await call(`/v1/invoiceitems/${item.id}`)).body).toMatchObject({ amount: -100 })
  const missingResources = [
    [`${base}/lines/il_missing`, "line_item_id"],
    [`/v1/invoices/in_missing/lines/${line.id}`, "invoice"],
  ] as const
  for (const [missing, param] of missingResources) {
    expect(await call(missing, { amount: "100" })).toMatchObject({
      status: 404,
      body: { error: { code: "resource_missing", param } },
    })
  }
  expect((await call(`${base}/finalize`, {})).body).toMatchObject({ status: "paid", total: -100 })
  expect(await call(path, { amount: "500" })).toMatchObject({
    status: 400,
    body: { error: { type: "invalid_request_error" } },
  })
  expect((await call(`/v1/invoiceitems/${item.id}`)).body.amount).toBe(-100)
})

test("rejects subminimum PaymentIntents before creating them", async () => {
  const call = harness()
  const path = "/v1/payment_intents"
  for (const [currency, minimum] of Object.entries({
    usd: 50,
    gbp: 30,
    eur: 50,
    jpy: 50,
    hkd: 400,
  })) {
    for (const confirm of ["false", "true"]) {
      expect(
        await call(path, {
          currency,
          amount: String(minimum - 1),
          confirm,
          payment_method: "pm_card_visa",
        }),
      ).toMatchObject({
        status: 400,
        body: {
          error: { type: "invalid_request_error", code: "amount_too_small", param: "amount" },
        },
      })
    }
  }
  expect((await call(path)).body.data).toEqual([])
  for (const [currency, amount] of Object.entries({
    usd: "50",
    gbp: "30",
    eur: "50",
    jpy: "50",
    hkd: "400",
  })) {
    expect((await call(path, { currency, amount })).status).toBe(200)
  }
})

test("authentication-required test PaymentMethods use Stripe's documented identities", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  for (const [id, last4] of Object.entries({
    authenticationRequiredOnSetup: "3155",
    authenticationRequired: "3184",
    authenticationRequiredSetupForOffSession: "0446",
    authenticationRequiredChargeDeclinedInsufficientFunds: "3178",
    threeDSecure2Required: "3220",
    threeDSecureRequiredChargeDeclined: "1629",
    threeDSecureRequiredProcessingError: "1280",
    threeDSecureOptional: "3055",
    threeDSecureOptionalProcessingError: "3097",
    amex_threeDSecureNotSupported: "0005",
  })) {
    expect(
      await call(`/v1/payment_methods/pm_card_${id}/attach`, { customer: customer.id }),
    ).toMatchObject({
      status: 200,
      body: { card: { last4 } },
    })
  }
})

test("off-session authorization depends on the fixture and completed setup", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  const attach = async (name: string) =>
    (await call(`/v1/payment_methods/pm_card_${name}/attach`, { customer: customer.id })).body.id
  const pay = (method: string, offSession: boolean) =>
    call("/v1/payment_intents", {
      customer: customer.id,
      payment_method: method,
      amount: "500",
      currency: "usd",
      confirm: "true",
      off_session: String(offSession),
    })
  const method = await attach("authenticationRequiredOnSetup")
  expect(await pay(method, true)).toMatchObject({
    status: 402,
    body: { error: { code: "authentication_required" } },
  })
  const { body: setup } = await call("/v1/setup_intents", {
    customer: customer.id,
    payment_method: method,
    usage: "off_session",
  })
  expect(await call(`/v1/setup_intents/${setup.id}/confirm`, {})).toMatchObject({
    status: 200,
    body: { status: "requires_action", next_action: { type: "use_stripe_sdk" } },
  })
  expect(await pay(method, true)).toMatchObject({
    status: 402,
    body: { error: { code: "authentication_required" } },
  })
  expect(
    await call(`/c/3ds/${setup.id}/authenticate`, { client_secret: setup.client_secret }),
  ).toMatchObject({
    status: 200,
    body: { status: "succeeded" },
  })
  expect((await pay(method, true)).body.status).toBe("succeeded")
  expect((await pay(method, false)).body.status).toBe("requires_action")
  const alreadySetUp = await attach("authenticationRequiredSetupForOffSession")
  expect((await pay(alreadySetUp, true)).body.status).toBe("succeeded")
  expect((await pay(alreadySetUp, false)).body.status).toBe("requires_action")
  for (const name of ["authenticationRequired", "threeDSecure2Required"]) {
    expect(await pay(await attach(name), true)).toMatchObject({
      status: 402,
      body: { error: { code: "authentication_required" } },
    })
  }
})

test("named 3DS test tokens can succeed, fail during lookup, or decline after authentication", async () => {
  const call = harness()
  const create = (payment_method: string) =>
    call("/v1/payment_intents", {
      amount: "500",
      currency: "usd",
      payment_method,
    })
  const authenticate = (intent: { id: string; client_secret: string }) =>
    call(`/c/3ds/${intent.id}/authenticate`, { client_secret: intent.client_secret })
  const force3ds = { "payment_method_options[card][request_three_d_secure]": "challenge" }
  for (const [name, decline_code] of [
    ["threeDSecureRequiredChargeDeclined", "generic_decline"],
    ["authenticationRequiredChargeDeclinedInsufficientFunds", "insufficient_funds"],
  ] as const) {
    const { body: method } = await call("/v1/payment_methods", {
      type: "card",
      "card[token]": `tok_${name}`,
    })
    const { body: intent } = await create(method.id)
    expect((await call(`/v1/payment_intents/${intent.id}/confirm`, {})).body.status).toBe(
      "requires_action",
    )
    expect(await authenticate(intent)).toMatchObject({
      status: 402,
      body: {
        error: {
          code: "card_declined",
          decline_code,
          payment_intent: { status: "requires_payment_method" },
        },
      },
    })
  }
  for (const [name, options, status] of [
    ["threeDSecureRequiredProcessingError", {}, 402],
    ["threeDSecureOptionalProcessingError", force3ds, 402],
    ["threeDSecureOptionalProcessingError", {}, 200],
    ["threeDSecureOptional", force3ds, 200],
    ["threeDSecureOptional", {}, 200],
    ["amex_threeDSecureNotSupported", force3ds, 200],
  ] as const) {
    const { body: intent } = await create(`pm_card_${name}`)
    const result = await call(`/v1/payment_intents/${intent.id}/confirm`, options)
    expect(result.status).toBe(status)
    if (status === 402) expect(result.body.error.code).toBe("card_declined")
    else if (name === "threeDSecureOptional" && options === force3ds) {
      expect(result.body.status).toBe("requires_action")
      expect((await authenticate(intent)).body.status).toBe("succeeded")
    } else expect(result.body.status).toBe("succeeded")
  }
})

test("zero-dollar invoices settle while positive subminimum payments are refused", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  for (const amount of ["0", "49"]) {
    const { body: invoice } = await call("/v1/invoices", { customer: customer.id })
    const base = `/v1/invoices/${invoice.id}`
    expect(
      (await call("/v1/invoiceitems", { customer: customer.id, invoice: invoice.id, amount }))
        .status,
    ).toBe(200)
    const finalized = await call(`${base}/finalize`, {})
    expect(finalized.body.status).toBe(amount === "0" ? "paid" : "open")
    if (amount === "0") continue
    for (const path of [
      `${base}/pay`,
      `/v1/payment_intents/${finalized.body.payment_intent}/confirm`,
    ]) {
      expect(await call(path, { payment_method: "pm_card_visa" })).toMatchObject({
        status: 400,
        body: { error: { code: "amount_too_small", message: expect.stringContaining("0.50 USD") } },
      })
    }
  }
})

test("draft line changes validate inline prices before storing them and preserve line identity", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  const { body: product } = await call("/v1/products", { name: "Invoice service" })
  const { body: invoice } = await call("/v1/invoices", { customer: customer.id })
  const { body: item } = await call("/v1/invoiceitems", {
    customer: customer.id,
    invoice: invoice.id,
    amount: "500",
  })
  const base = `/v1/invoices/${invoice.id}`
  const { body: draft } = await call(base)
  const id = draft.lines.data[0].id
  const path = `${base}/lines/${id}`
  const priceParams = {
    "price_data[product]": product.id,
    "price_data[unit_amount_decimal]": "123.75",
    quantity: "4",
    discountable: "false",
    "period[start]": "120",
    "period[end]": "240",
  }
  expect((await call(path, { ...priceParams, "price_data[currency]": "eur" })).status).toBe(400)
  expect((await call("/v1/prices")).body.data).toEqual([])
  expect((await call(base)).body.total).toBe(500)
  expect(await call(path, { ...priceParams, "price_data[currency]": "usd" })).toMatchObject({
    status: 200,
    body: { id, amount: 495, quantity: 4, discountable: false, period: { start: 120, end: 240 } },
  })
  expect((await call(`/v1/invoiceitems/${item.id}`)).body).toMatchObject({
    amount: 495,
    quantity: 4,
    discountable: false,
  })
  expect((await call(path, { description: "New text" })).body.amount).toBe(495)
  expect((await call(`${base}/finalize`, {})).body).toMatchObject({ status: "open", total: 495 })
  expect((await call(path, { quantity: "1" })).status).toBe(400)
})

test("raw card numbers preserve their existing off-session results", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  for (const [number, status] of [
    ["4000002500003155", 200],
    ["4000002760003184", 402],
    ["4000000000003220", 402],
  ] as const) {
    const created = await call("/v1/payment_methods", { type: "card", "card[number]": number })
    expect(created).toMatchObject({ status: 200, body: { card: { last4: number.slice(-4) } } })
    await call(`/v1/payment_methods/${created.body.id}/attach`, { customer: customer.id })
    const result = await call("/v1/payment_intents", {
      amount: "500",
      currency: "usd",
      customer: customer.id,
      payment_method: created.body.id,
      confirm: "true",
      off_session: "true",
    })
    expect(result.status).toBe(status)
    if (status === 402)
      expect(result.body.error.payment_intent.last_payment_error.code).toBe(
        "authentication_required",
      )
    else expect(result.body.status).toBe("succeeded")
  }
})

test("issuer-decline test PaymentMethods cannot be attached and store nothing (#975)", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  const cases = [
    ["chargeDeclinedIncorrectCvc", "incorrect_cvc", "incorrect_cvc", "cvc"],
    ["chargeDeclinedProcessingError", "processing_error", "processing_error", undefined],
    ["visa_chargeDeclinedLostCard", "card_declined", "lost_card", undefined],
    ["chargeDeclinedLostCard", "card_declined", "lost_card", undefined],
    ["visa_chargeDeclinedStolenCard", "card_declined", "stolen_card", undefined],
    ["chargeDeclinedStolenCard", "card_declined", "stolen_card", undefined],
    [
      "visa_chargeDeclinedVelocityLimitExceeded",
      "card_declined",
      "card_velocity_exceeded",
      undefined,
    ],
    ["chargeDeclinedVelocityLimitExceeded", "card_declined", "card_velocity_exceeded", undefined],
  ] as const
  for (const [name, code, decline_code, param] of cases) {
    const result = await call(`/v1/payment_methods/pm_card_${name}/attach`, {
      customer: customer.id,
    })
    expect(result).toMatchObject({
      status: 402,
      body: { error: { type: "card_error", code, decline_code } },
    })
    expect(result.body.error.param).toBe(param)
  }
  expect(
    (
      await call(`/v1/payment_methods/pm_card_chargeDeclinedIncorrectCvc/attach`, {
        customer: customer.id,
      })
    ).body.error.message,
  ).toBe("Your card's security code is incorrect.")
  expect((await call(`/v1/payment_methods?customer=${customer.id}&type=card`)).body.data).toEqual(
    [],
  )
  // A token-created card is refused the same way and stays unattached.
  const { body: lost } = await call("/v1/payment_methods", {
    type: "card",
    "card[token]": "tok_visa_chargeDeclinedLostCard",
  })
  expect(
    (await call(`/v1/payment_methods/${lost.id}/attach`, { customer: customer.id })).body.error
      .decline_code,
  ).toBe("lost_card")
  expect((await call(`/v1/payment_methods/${lost.id}`)).body.customer).toBeNull()
  // An unknown customer is still a 404, not a decline.
  expect(
    (await call("/v1/payment_methods/pm_card_chargeDeclinedLostCard/attach", { customer: "cus_x" }))
      .status,
  ).toBe(404)
  // A SetupIntent cannot save one either.
  const { body: setup } = await call("/v1/setup_intents", {
    customer: customer.id,
    payment_method: "pm_card_chargeDeclinedIncorrectCvc",
    confirm: "true",
  })
  expect(setup.error).toMatchObject({ code: "incorrect_cvc", param: "cvc" })
})

test("Radar-blocked test PaymentMethods attach, then every payment declines as fraudulent (#975)", async () => {
  const call = harness()
  const { body: customer } = await call("/v1/customers", {})
  for (const [name, last4] of [
    ["chargeDeclinedFraudulent", "0019"],
    ["radarBlock", "0019"],
    ["riskLevelHighest", "4954"],
  ] as const) {
    const attached = await call(`/v1/payment_methods/pm_card_${name}/attach`, {
      customer: customer.id,
    })
    expect(attached).toMatchObject({
      status: 200,
      body: { customer: customer.id, card: { last4 } },
    })
    const { body: intent } = await call("/v1/payment_intents", {
      customer: customer.id,
      payment_method: attached.body.id,
      amount: "2000",
      currency: "usd",
    })
    const declined = await call(`/v1/payment_intents/${intent.id}/confirm`, {})
    expect(declined).toMatchObject({
      status: 402,
      body: {
        error: {
          type: "card_error",
          code: "card_declined",
          decline_code: "fraudulent",
          message: "Your card was declined.",
          payment_intent: { status: "requires_payment_method" },
        },
      },
    })
    const { body: charge } = await call(`/v1/charges/${declined.body.error.charge}`)
    expect(charge.outcome).toMatchObject({
      type: "blocked",
      risk_level: "highest",
      network_status: "not_sent_to_network",
    })
  }
})

test("issuer-decline test cards decline the payment with Stripe's documented codes (#975)", async () => {
  const call = harness()
  for (const [name, code, decline_code] of [
    ["chargeDeclinedIncorrectCvc", "incorrect_cvc", "incorrect_cvc"],
    ["chargeDeclinedProcessingError", "processing_error", "processing_error"],
    ["visa_chargeDeclinedLostCard", "card_declined", "lost_card"],
    ["visa_chargeDeclinedStolenCard", "card_declined", "stolen_card"],
    ["visa_chargeDeclinedVelocityLimitExceeded", "card_declined", "card_velocity_exceeded"],
  ] as const) {
    expect(
      await call("/v1/payment_intents", {
        amount: "500",
        currency: "usd",
        payment_method: `pm_card_${name}`,
        confirm: "true",
      }),
    ).toMatchObject({ status: 402, body: { error: { type: "card_error", code, decline_code } } })
  }
})
