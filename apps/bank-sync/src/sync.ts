import {
  BANK_SYNC_PROVIDERS,
  type BankSyncProvider,
  type BankSyncSkipReason,
  type BankSyncUpload,
  type BankSyncUploadAccountResult,
  type SyncAccountLinkStatus,
} from "@financial-management/shared";
import type { ApiClient } from "./api.js";
import { computeStartDate, type ConfigStore } from "./config.js";
import { ApiError, LocalError, MSG, scraperErrorMessage, toUserMessage } from "./errors.js";
import { collectRows, type ExportRows, type WriteExportFn } from "./export.js";
import { PROVIDERS } from "./providers.js";
import { keepUntil, startOfLocalDay, toYmd, type SyncRange } from "./range.js";
import type { ScrapeFn } from "./scrape.js";
import { toUpload } from "./serialize.js";
import type { Vault } from "./vault.js";

export const UNMAPPED_HINT = "יש לשייך את החשבון באפליקציית הווב (עוד > סנכרון בנקים)";
export const AGENT_VERSION = "bank-sync/0.1.0";

/** A row the server did not import, rebuilt locally from the uploaded body (display only). */
export interface SkippedRowReport {
  reason: BankSyncSkipReason;
  /** YYYY-MM-DD as scraped (UTC slice; display only). */
  date: string;
  description: string;
  /** Signed decimal string as uploaded. */
  amount: string;
  currency: string | null;
}

export interface AccountReport {
  /** Last 4 digits only; the full number stays out of the page state. */
  last4: string;
  status: SyncAccountLinkStatus;
  received: number;
  created: number;
  duplicates: number;
  skippedPending: number;
  skippedInvalid: number;
  skippedForeign: number;
  skippedRows: SkippedRowReport[];
  error: string | null;
  hint: string | null;
}

export interface ProviderReport {
  provider: BankSyncProvider;
  label: string;
  /** First and last day of the scanned range (YYYY-MM-DD, local). */
  startDate: string;
  endDate: string;
  ok: boolean;
  error: string | null;
  droppedInvalid: number;
  /** Last 4 digits of accounts the provider refused to return (the others were synced). */
  failedAccounts: string[];
  cursorAdvanced: boolean;
  accounts: AccountReport[];
}

export interface SyncReport {
  startedAt: string;
  finishedAt: string;
  error: string | null;
  providers: ProviderReport[];
  /** Full path of this run's Excel export (local file), or null when nothing was exported. */
  exportFile: string | null;
  exportError: string | null;
}

export interface SyncDeps {
  vault: Vault;
  configStore: ConfigStore;
  scrape: ScrapeFn;
  apiFactory: (origin: string, token: string) => ApiClient;
  /** Writes the scraped rows to a local Excel file; omitted = no export. */
  writeExport?: WriteExportFn;
  now?: () => Date;
}

function skippedRows(r: BankSyncUploadAccountResult, body: BankSyncUpload): SkippedRowReport[] {
  const sent = body.accounts.find((a) => a.accountNumber === r.accountNumber)?.txns ?? [];
  return (r.skipped ?? []).flatMap(({ index, reason }) => {
    const t = sent[index];
    if (!t) return [];
    return [
      {
        reason,
        date: t.date.slice(0, 10),
        description: t.description,
        amount: t.chargedAmount,
        currency: t.chargedCurrency ?? t.originalCurrency ?? null,
      },
    ];
  });
}

function toAccountReport(r: BankSyncUploadAccountResult, body: BankSyncUpload): AccountReport {
  return {
    last4: r.accountNumber.slice(-4),
    status: r.status,
    received: r.received,
    created: r.created,
    duplicates: r.duplicates,
    skippedPending: r.skippedPending,
    skippedInvalid: r.skippedInvalid,
    skippedForeign: r.skippedForeign,
    skippedRows: skippedRows(r, body),
    error: r.error,
    hint: r.status === "unmapped" ? UNMAPPED_HINT : null,
  };
}

/**
 * The cursor for a provider advances only when the scrape and upload succeeded AND no account
 * came back `unmapped` or with an error (e.g. inactive linked account). Otherwise the next sync
 * re-scans the same window, so rows of newly linked/fixed accounts are not lost.
 */
export function shouldAdvanceCursor(results: BankSyncUploadAccountResult[]): boolean {
  return results.every((r) => r.status !== "unmapped" && r.error === null);
}

export class SyncRunner {
  private running = false;
  lastReport: SyncReport | null = null;

  constructor(private readonly deps: SyncDeps) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** `range` omitted = each provider from its suggested start (cursor) up to today. */
  async run(only?: BankSyncProvider[], range?: SyncRange): Promise<SyncReport> {
    if (this.running) throw new LocalError(MSG.alreadyRunning);
    this.running = true;
    try {
      const report = await this.runInner(only, range);
      this.lastReport = report;
      return report;
    } finally {
      this.running = false;
    }
  }

  private async runInner(only?: BankSyncProvider[], range?: SyncRange): Promise<SyncReport> {
    const now = (this.deps.now ?? (() => new Date()))();
    const today = startOfLocalDay(now);
    const endDate = range?.to ?? today;
    const endsToday = endDate.getTime() >= today.getTime();
    const startedAt = now.toISOString();
    const finish = (
      error: string | null,
      providers: ProviderReport[] = [],
      exported: { exportFile: string | null; exportError: string | null } = { exportFile: null, exportError: null },
    ): SyncReport => ({
      startedAt,
      finishedAt: new Date().toISOString(),
      error,
      providers,
      ...exported,
    });

    const { vault } = this.deps;
    if (!vault.unlocked) return finish(MSG.vaultLocked);
    const data = vault.get();
    if (!data.session) return finish(MSG.notLoggedIn);
    const api = this.deps.apiFactory(data.session.apiOrigin, data.session.token);

    // Role is re-checked live before any login to a provider.
    try {
      const me = await api.me();
      if (me.role !== "owner" && me.role !== "admin") return finish(MSG.notAdmin);
    } catch (err) {
      return finish(toUserMessage(err));
    }

    const targets = BANK_SYNC_PROVIDERS.filter((p) => data.providers[p] && (!only || only.includes(p)));
    if (targets.length === 0) return finish(MSG.noProviders);

    const config = await this.deps.configStore.load();
    const reports: ProviderReport[] = [];
    const exportRows: ExportRows = { bank: [], card: [] };
    for (const provider of targets) {
      const suggested = computeStartDate(config, provider, now);
      const startDate = range?.from ?? suggested;
      // The cursor may move only when this run covered everything from the suggested start to
      // today; a range in the past (or starting later) would otherwise leave a gap unsynced.
      const coversCursor = endsToday && startDate.getTime() <= suggested.getTime();
      const report: ProviderReport = {
        provider,
        label: PROVIDERS[provider].label,
        startDate: toYmd(startDate),
        endDate: toYmd(endDate),
        ok: false,
        error: null,
        droppedInvalid: 0,
        failedAccounts: [],
        cursorAdvanced: false,
        accounts: [],
      };
      reports.push(report);

      // Sequential, one attempt per provider: never retry a failed login (lockout risk).
      const outcome = await this.deps.scrape(provider, data.providers[provider] ?? {}, startDate, endDate);
      if (!outcome.success) {
        report.error = scraperErrorMessage(outcome.errorType);
        continue;
      }

      // A refused account doesn't hold the cursor: it may be refused forever (e.g. closed), and
      // later syncs re-scan 14 days back anyway, which covers a one-off refusal.
      report.failedAccounts = outcome.failedAccounts ?? [];
      const accounts = keepUntil(
        outcome.accounts.filter((a) => String(a.accountNumber ?? "").trim() !== ""),
        endDate,
      );
      // The export is built from what was scraped, so it is written even if the upload fails.
      collectRows(exportRows, PROVIDERS[provider].kind, accounts);
      let advance = coversCursor;
      if (accounts.length > 0) {
        const { body, droppedInvalid } = toUpload(provider, now, startDate, accounts, AGENT_VERSION);
        report.droppedInvalid = droppedInvalid;
        try {
          const result = await api.upload(body);
          report.accounts = result.accounts.map((r) => toAccountReport(r, body));
          advance = advance && shouldAdvanceCursor(result.accounts);
        } catch (err) {
          report.error = toUserMessage(err);
          if (err instanceof ApiError && err.status === 401) break; // session gone: stop
          continue;
        }
      }
      report.ok = true;
      if (advance) {
        const fresh = await this.deps.configStore.load();
        fresh.lastSuccessfulSyncAt[provider] = startedAt;
        await this.deps.configStore.save(fresh);
        config.lastSuccessfulSyncAt[provider] = startedAt;
        report.cursorAdvanced = true;
      }
    }
    return finish(null, reports, await this.writeExport(exportRows, now));
  }

  private async writeExport(rows: ExportRows, now: Date): Promise<{ exportFile: string | null; exportError: string | null }> {
    const write = this.deps.writeExport;
    if (!write || (rows.bank.length === 0 && rows.card.length === 0)) return { exportFile: null, exportError: null };
    try {
      return { exportFile: await write(rows, now), exportError: null };
    } catch {
      return { exportFile: null, exportError: MSG.exportFailed };
    }
  }
}
