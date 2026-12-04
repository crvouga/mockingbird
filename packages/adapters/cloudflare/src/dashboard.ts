import type { FleetConfig } from "./config.js"

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  )
/** Shared renderer: Worker responses and catalog stories use the same document. */
export function renderDashboard(
  config: Pick<FleetConfig, "name" | "services" | "tunnels">,
  origin: string,
): string {
  const host = new URL(origin)
  const domain = host.hostname.slice(config.name.length + 1)
  const items = [
    ...Object.entries(config.services).map(([name, service]) => ({
      name,
      detail: `${service.target} emulator`,
      url: `${origin}/${name}`,
      type: "Hosted emulator",
    })),
    ...Object.entries(config.tunnels).map(([name, tunnel]) => ({
      name,
      detail: `localhost:${tunnel.port}`,
      url: `https://${name}--${config.name}.${domain}`,
      type: "Local tunnel",
    })),
  ]
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(config.name)} · Mockingbird</title><style>
:root{font-family:Inter,ui-sans-serif,system-ui,sans-serif;color:#e8ecf2;background:#10151e;color-scheme:dark}*{box-sizing:border-box}body{margin:0}main{max-width:1040px;margin:auto;padding:48px 24px}header{border-bottom:1px solid #303a49;padding-bottom:28px}.brand{font-size:14px;color:#a7b4c6;letter-spacing:.05em}h1{font-size:36px;letter-spacing:-.04em;margin:24px 0 8px}p{color:#a7b4c6;line-height:1.6}h2{font-size:19px;margin-top:32px}.badge{display:inline-block;border:1px solid #376957;border-radius:100px;padding:5px 10px;color:#97dfbc;font-size:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:16px;margin:20px 0 32px}article{border:1px solid #303a49;border-radius:12px;background:#17202c;padding:22px;min-width:0}article h3{font-size:20px;margin:12px 0 6px}article small{color:#a7b4c6}article p{margin:0 0 18px}a{color:#9bc9ff;overflow-wrap:anywhere;text-underline-offset:4px}footer{border-top:1px solid #303a49;padding-top:16px;font-size:13px}code{font-family:ui-monospace,monospace} @media(prefers-color-scheme:light){:root{color:#162336;background:#f5f7fa;color-scheme:light}article{background:white}p,.brand,article small{color:#53647a}a{color:#175bad}.badge{color:#206343}header,footer,article{border-color:#d6dee8}}
</style></head><body><main><header><div class="brand">MOCKINGBIRD / FLEET</div><h1>${escapeHtml(config.name)}</h1><p>One place for your hosted emulators and local services.</p><span class="badge">Free fleet · HTTPS</span></header><h2>Services <small>(${items.length})</small></h2><div class="grid">${items.map((item) => `<article><small>${item.type}</small><h3>${escapeHtml(item.name)}</h3><p>${escapeHtml(item.detail)}</p><a href="${escapeHtml(item.url)}">${escapeHtml(item.url)}</a></article>`).join("")}</div><footer><p>Emulator state is stored with this fleet. Local tunnels are available while <code>mockingbird-fleet expose</code> runs on your machine.</p><p>These endpoints are public. Use test data only. Free hosting has usage and storage limits.</p></footer></main></body></html>`
}
