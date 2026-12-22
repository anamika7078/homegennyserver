import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Only one running backend may run the cron jobs (QA_FIX_PLAN.md WP0.6).
 *
 * During a deploy two backends run side by side on the same database: the
 * live one and the new one being checked. Each is started with its own
 * INSTANCE_NAME (for example `slot-a`, `slot-b`). The row
 * `system_settings.ops.cron_owner` names the one that runs the crons; every
 * other backend keeps its cron jobs stopped. Handing the crons over is one
 * row update, with no restart.
 *
 * A backend started without INSTANCE_NAME is `main`, and `main` owns the crons
 * while the row does not exist. So a single backend (local development, or
 * the server before the first switch) behaves exactly as before.
 *
 * A named instance starts with its crons stopped until the row names it, so a
 * new backend never runs a job twice next to the live one.
 */
export const CRON_OWNER_KEY = 'ops.cron_owner';
const CHECK_EVERY_MS = 15_000;

@Injectable()
export class CronOwnerService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(CronOwnerService.name);
  readonly instance = (process.env.INSTANCE_NAME || 'main').trim() || 'main';
  private owner: boolean | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: SchedulerRegistry,
  ) {}

  onApplicationBootstrap(): void {
    // Nest runs the bootstrap hooks one after another, and the scheduler
    // starts its jobs in its own hook, which can come after this one. So this
    // hook returns at once and a short poll applies the safe starting state
    // the moment the jobs exist: a few milliseconds, not the next check.
    // (Measured on 2026-12-22: waiting inside the hook left a named
    // instance's 36 jobs running until the first 15-second check.)
    const startedAt = Date.now();
    const settle = () => {
      if (this.registry.getCronJobs().size === 0 && Date.now() - startedAt < 60_000) {
        setTimeout(settle, 5);
        return;
      }
      this.apply(this.instance === 'main');
      void this.check();
    };
    setTimeout(settle, 0);
    this.timer = setInterval(() => void this.check(), CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Who owns the crons now, and whether this backend runs them. */
  async status() {
    const owner = await this.readOwner();
    const jobs = [...this.registry.getCronJobs().values()];
    return {
      instance: this.instance,
      owner,
      runs_crons: this.owner === true,
      jobs: jobs.length,
      jobs_running: jobs.filter((j) => j.running).length,
    };
  }

  private async readOwner(): Promise<string> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: CRON_OWNER_KEY } });
    const v = row?.value;
    return typeof v === 'string' && v.trim() ? v.trim() : 'main';
  }

  private async check(): Promise<void> {
    try {
      this.apply((await this.readOwner()) === this.instance);
    } catch (err) {
      // Keep the current state when the database cannot be read for a moment.
      this.logger.warn(`cron owner check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Enforced on every check, so a job the scheduler started late is still stopped. */
  private apply(mine: boolean): void {
    let changed = 0;
    for (const job of this.registry.getCronJobs().values()) {
      if (mine && !job.running) { job.start(); changed++; }
      if (!mine && job.running) { job.stop(); changed++; }
    }
    if (this.owner !== mine || changed) {
      this.logger.log(`${this.instance}: cron jobs ${mine ? 'running' : 'stopped'} (${changed} changed)`);
    }
    this.owner = mine;
  }
}
