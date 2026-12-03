/**
 * Live parity: the same random walk against the real ElevenLabs API and a fresh mock,
 * canonicalized and diffed. The credential comes from the environment (`.env.local` locally,
 * repo secrets in the Parity workflow):
 *
 *   ELEVENLABS_API_KEY
 *
 * Two optional settings, read from the environment as they are:
 *
 *   ELEVENLABS_VOICE_ID   a voice the key may use (default: the id in the vendor's examples)
 *   ELEVENLABS_API_URL    default https://api.elevenlabs.io
 *
 * ElevenLabs bills every character it converts, so by default the walk only sends requests
 * the vendor rejects before it synthesizes anything: bodies that fail validation, and
 * well-formed requests for a voice that does not exist. `--include-unsafe` adds real
 * conversions of one short line to MP3 and PCM (a few dozen characters per walk; keep
 * `FC_NUM_RUNS` small). Audio bytes compare as "present"; status, error bodies and the
 * `content-type` and `character-cost` headers are compared exactly.
 */
import { CredentialError } from "@crvouga/mockingbird-credentials"
import { parity } from "@crvouga/mockingbird-parity"
import { elevenLabsParityOptions } from "../src/parity-options.js"

try {
  await parity(
    await elevenLabsParityOptions(process.env, process.argv.includes("--include-unsafe")),
  )
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(error instanceof CredentialError ? 2 : 1)
}
