import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { BankSyncProvider } from "@financial-management/shared";
import { addLocalDays, earliestFrom } from "./range.js";

/** Non-secret local settings (config.json in the data dir). Never holds credentials or tokens. */
const isoOptional = z.string().datetime({ offset: true }).optional();

export const configSchema = z.object({
  apiOrigin: z.string().default(""),
  /** Per-provider cursor; advances only after a fully successful provider sync. */
  lastSuccessfulSyncAt: z
    .object({ discount: isoOptional, isracard: isoOptional, max: isoOptional })
    .default({}),
});
export type Config = z.infer<typeof configSchema>;

export class ConfigStore {
  constructor(readonly filePath: string) {}

  async load(): Promise<Config> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const parsed = configSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
    } catch {
      // missing or unreadable: fall back to defaults
    }
    return configSchema.parse({});
  }

  async save(config: Config): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, JSON.stringify(configSchema.parse(config), null, 2));
    await rename(tmp, this.filePath);
  }
}

/** Default range start on a provider's first sync. */
export const FIRST_SYNC_DAYS = 90;
/** Later syncs re-scan this many days before the last success (dedupe makes overlap safe). */
export const OVERLAP_DAYS = 14;

/**
 * Suggested first day for a provider (local midnight), used when the page sends no start date
 * and to prefill it: first run = today - 90 days, later = last success - 14 days. Never earlier
 * than the one-year limit the providers serve.
 */
export function computeStartDate(config: Config, provider: BankSyncProvider, now: Date): Date {
  const last = config.lastSuccessfulSyncAt[provider];
  const start = last ? addLocalDays(new Date(last), -OVERLAP_DAYS) : addLocalDays(now, -FIRST_SYNC_DAYS);
  const floor = earliestFrom(now);
  return start < floor ? floor : start;
}
