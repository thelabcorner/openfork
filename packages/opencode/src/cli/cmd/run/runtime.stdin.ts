import fs from "fs"
import * as tty from "node:tty"

export const INTERACTIVE_INPUT_ERROR = "--mini requires a controlling terminal for input"

export type PipedInput = {
  readonly text: string
  readonly error?: unknown
}

export async function readPipedStdin(
  stdin: NodeJS.ReadStream = process.stdin,
  read: () => Promise<string> = () => Bun.stdin.text(),
): Promise<PipedInput> {
  if (stdin.isTTY) return { text: "" }

  try {
    return { text: await read() }
  } catch (error) {
    // Windows can surface EUNKNOWN/UV_UNKNOWN read failures for non-console
    // stdin handles (closed IDE pipes, MSYS ptys). Piped input is optional, so
    // keep the command usable with its argv message instead of failing startup.
    return { text: "", error }
  }
}

type InteractiveStdin = {
  stdin: NodeJS.ReadStream
  cleanup?: () => void
}

function openTerminalStdin(path: string): NodeJS.ReadStream {
  return new tty.ReadStream(fs.openSync(path, "r"))
}

export function resolveInteractiveStdin(
  stdin: NodeJS.ReadStream = process.stdin,
  open: (path: string) => NodeJS.ReadStream = openTerminalStdin,
  platform = process.platform,
): InteractiveStdin {
  if (stdin.isTTY) {
    return { stdin }
  }

  const file = platform === "win32" ? "CONIN$" : "/dev/tty"

  try {
    const stream = open(file)
    return {
      stdin: stream,
      cleanup: () => {
        stream.destroy()
      },
    }
  } catch (error) {
    throw new Error(INTERACTIVE_INPUT_ERROR, { cause: error })
  }
}
