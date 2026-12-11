import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"

/* -------------------------------------------------------------------------------------------------
 * First paint
 *
 * A screen is drawn once, in its final layout: what its first render asks for (every
 * `useResource` and `useHold` below a `FirstLoad`) arrives before the screen is shown, so tables,
 * banners and rows never push the content around as replies come in. Until then the screen is
 * laid out but invisible, and the fallback is drawn over it.
 * -----------------------------------------------------------------------------------------------*/

type Gate = { hold: () => () => void }

const GateContext = createContext<Gate | null>(null)

/** How long a screen waits for slow requests before it is drawn anyway, still loading. */
export const FIRST_LOAD_TIMEOUT_MS = 1_000

/**
 * Hold the nearest `FirstLoad` closed until the returned function is called (or the component
 * unmounts). A held gate past `FirstLoad` already open is a no-op.
 */
export function useHold(): () => void {
  const gate = useContext(GateContext)
  const release = useRef<() => void>(() => {})
  // A layout effect: it runs before the gate checks, in the commit that mounted the component.
  useLayoutEffect(() => {
    if (!gate) return
    const done = gate.hold()
    release.current = done
    return () => {
      release.current = () => {}
      done()
    }
  }, [gate])
  return useCallback(() => release.current(), [])
}

/**
 * Show `fallback` until everything the children's first render requested has settled (loaded or
 * failed), then the children, already in place. A `FirstLoad` inside another holds the outer one
 * until it opens, so a screen and the shell around it are revealed together.
 *
 * A new `id` draws new children (a screen, a table) and waits for them again, keeping the height
 * the previous ones had meanwhile, so what sits below does not jump up and back down.
 */
export function FirstLoad({
  id = "",
  fallback,
  children,
  pending: waiting = false,
  timeoutMs,
}: {
  id?: string
  fallback: ReactNode
  children: ReactNode
  /** Also wait while this is true: a request made above the gate, by the component drawing it. */
  pending?: boolean
  /** How long to wait for slow requests before drawing the children anyway, still loading. */
  timeoutMs?: number | undefined
}) {
  const timeout = timeoutMs ?? FIRST_LOAD_TIMEOUT_MS
  const parent = useContext(GateContext)
  const [openId, setOpenId] = useState<string | null>(null)
  const open = openId === id
  const [held, setHeld] = useState<number | undefined>(undefined)
  const [settled, settle] = useReducer((count: number) => count + 1, 0)
  const pending = useRef(0)
  const box = useRef<HTMLDivElement>(null)
  const shown = useRef({ id, open, height: 0 })
  shown.current.open = open
  const gate = useMemo<Gate>(
    () => ({
      hold: () => {
        pending.current += 1
        let held = true
        return () => {
          if (!held) return
          held = false
          pending.current -= 1
          settle()
        }
      },
    }),
    [],
  )
  useLayoutEffect(() => {
    if (open || !parent) return
    return parent.hold()
  }, [open, parent])
  // Released before the check below: an effect's cleanup runs ahead of every effect of the commit.
  useLayoutEffect(() => {
    if (open || !waiting) return
    return gate.hold()
  }, [open, waiting, gate])
  // After the children's own layout effects, so a request a just-mounted child starts (a table
  // opened once the list of tables arrives) holds the gate before it is checked.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settled` re-checks after a release.
  useLayoutEffect(() => {
    if (!open && pending.current === 0) setOpenId(id)
  }, [open, settled, id])
  useEffect(() => {
    // A delay past the timer's range (`Infinity`) would fire at once.
    if (open || !(timeout < 2 ** 31)) return
    const timer = setTimeout(() => setOpenId(id), Math.max(0, timeout))
    return () => clearTimeout(timer)
  }, [open, id, timeout])
  // The height of what is shown, kept while the next children load.
  useLayoutEffect(() => {
    if (open && box.current) shown.current.height = box.current.offsetHeight
  }, [open])
  useEffect(() => {
    const element = box.current
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (shown.current.open) shown.current.height = element.offsetHeight
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (shown.current.id === id) return
    shown.current.id = id
    setHeld(shown.current.height || undefined)
  }, [id])
  return (
    <GateContext value={gate}>
      <div
        ref={box}
        className="relative min-w-0"
        style={open || held === undefined ? undefined : { minHeight: held }}
        data-first-load={open ? "open" : "pending"}
      >
        {open ? null : <div className="absolute top-0 right-0 left-0">{fallback}</div>}
        <div key={id} className={open ? "min-w-0" : "invisible min-w-0"}>
          {children}
        </div>
      </div>
    </GateContext>
  )
}
