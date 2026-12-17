export function writeAtomic(file: string, data: string | Uint8Array, options?: {
  mode?: number
  sync?: boolean
  exclusive?: boolean
  prepare?: (temporary: string) => Promise<void> | void
}): Promise<void>
