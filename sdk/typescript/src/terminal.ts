// SPDX-License-Identifier: Apache-2.0

import { count, jobRequest, type Terminal, terminalSchema } from "@sandbox/contracts"
import { APIError, decode, validate } from "./transport.js"

// Parse literal argv only. An explicit shell executable remains the caller's choice.
export function parseCommand(line: string): string[] {
  const argv: string[] = []
  let current: string | undefined
  let quote: string | undefined
  let slash = false
  for (const c of line) {
    if (slash) {
      current = (current ?? "") + c
      slash = false
    } else if (c === "\\" && quote !== "'") slash = true
    else if (quote === c) quote = undefined
    else if (!quote && (c === '"' || c === "'")) {
      quote = c
      current ??= ""
    } else if (!quote && /\s/u.test(c)) {
      if (current !== undefined) argv.push(current)
      current = undefined
    } else current = (current ?? "") + c
  }
  if (current !== undefined) argv.push(current)
  if (quote || slash || !jobRequest.safeParse({ command: argv }).success)
    throw new SyntaxError("Invalid command")
  return argv
}

export function frameBytes(frame: Pick<Terminal, "cursor" | "data" | "truncated">, previous: number) {
  const bytes = Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0))
  const advanced = frame.cursor - previous
  if (advanced < bytes.length || (!frame.truncated && advanced !== bytes.length)) {
    throw new APIError(502, "invalid_cursor")
  }
  return bytes
}

export class TerminalDecoder {
  #cursor: number
  #decoder = new TextDecoder()
  constructor(cursor = 0) {
    this.#cursor = validate(count, cursor)
  }
  get cursor() {
    return this.#cursor
  }
  append(frame: Terminal): string {
    decode(terminalSchema, frame)
    const bytes = frameBytes(frame, this.#cursor)
    if (frame.truncated) this.#decoder = new TextDecoder()
    const text = this.#decoder.decode(bytes, { stream: !frame.closed })
    this.#cursor = frame.cursor
    return text
  }
}
