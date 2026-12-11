import { expect, test } from "bun:test"
import { externalClock } from "@crvouga/mockingbird-service"
import { observeClock } from "./src/runtime.js"

test("observing an external clock preserves read-only controls (#1018)", () => {
  let now = 1000
  let moved = 0
  const clock = observeClock(
    externalClock(() => now),
    () => moved++,
  )
  expect(clock.externallyDriven).toBe(true)
  now += 100
  expect(clock.now()).toBe(1100)
  expect(() => clock.advance(1)).toThrow("clock is externally driven")
  expect(moved).toBe(0)
})
