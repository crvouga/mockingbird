import { Display, Moon, Sun } from "@gravity-ui/icons"
import { ToggleButton, ToggleButtonGroup } from "@heroui/react"
import { useCallback, useEffect, useState } from "react"
import { applyStoredTheme, THEME_STORAGE_KEY } from "../theme-preference.js"
import type { MockingbirdTheme } from "./provider.js"

const read = (): MockingbirdTheme => {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY)
    return stored === "light" || stored === "dark" ? stored : "system"
  } catch {
    return "system"
  }
}

/**
 * The visitor's light, dark or system choice, shared with the docs site (`mb:theme` in
 * localStorage, so one choice holds on every Mockingbird page of an origin) and applied to
 * `<html>` as `data-theme` and a class, which HeroUI and the Mockingbird tokens both read.
 */
export function useMockingbirdTheme(): [MockingbirdTheme, (theme: MockingbirdTheme) => void] {
  const [theme, setThemeState] = useState<MockingbirdTheme>("system")
  useEffect(() => setThemeState(read()), [])
  const setTheme = useCallback((next: MockingbirdTheme) => {
    try {
      if (next === "system") localStorage.removeItem(THEME_STORAGE_KEY)
      else localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // Storage can be blocked (private windows, sandboxed frames); the choice then lasts this page.
    }
    applyStoredTheme(document.documentElement, next)
    setThemeState(next)
  }, [])
  return [theme, setTheme]
}

const OPTIONS = [
  { id: "light", label: "Light theme", Icon: Sun },
  { id: "dark", label: "Dark theme", Icon: Moon },
  { id: "system", label: "System theme", Icon: Display },
] as const

/**
 * Light / dark / system, for the `actions` slot of `AppShell`. The server renders it too, so the
 * header has its final width on first paint. Until the stored choice is read it is marked
 * `data-pending` and selects nothing; `theme.css` then highlights the option `<html>` already
 * carries (`data-theme`, set before paint by `THEME_SCRIPT`), so the highlight never jumps.
 */
export function ThemeSwitch() {
  const [theme, setTheme] = useMockingbirdTheme()
  // Set in the same commit as the stored theme (this effect runs after the hook's).
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  return (
    <ToggleButtonGroup
      className="mb-theme-switch"
      data-pending={ready ? undefined : ""}
      aria-label="Theme"
      size="sm"
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={ready ? [theme] : []}
      onSelectionChange={(keys) => {
        const [next] = [...keys]
        if (next === "light" || next === "dark" || next === "system") setTheme(next)
      }}
    >
      {OPTIONS.map(({ id, label, Icon }) => (
        <ToggleButton key={id} id={id} data-theme-option={id} isIconOnly aria-label={label}>
          <Icon className="size-4" />
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )
}
