/**
 * The Live Activity for conversions. The job processor says when a job starts, moves along,
 * finishes or fails; this keeps count of the batch (the jobs from the queue starting up until it
 * is empty again) and tells Hobwork.
 */

import path from 'path';
import { hobworkActivity, liveActivitiesOn } from './hobwork-service';
import { formatDuration } from '../src/lib/copy-progress';
import type { Job } from '../src/types/database';

const ACTIVITY_ID = 'convert';
/** Progress changes come every second or so; a phone needs one every few seconds. */
const MIN_SECONDS_BETWEEN_UPDATES = 10;
/** Hobwork takes a card that is silent for long to be lost, so a quiet one says it is still there. */
const HEARTBEAT_SECONDS = 5 * 60;
const TICK_MS = 30_000;
/** The time left is only worked out from here on, or it jumps about. */
const MIN_PROGRESS_FOR_TIME = 0.02;
const MIN_SECONDS_FOR_TIME = 60;

type Activity = Parameters<typeof hobworkActivity>[0];

export interface QueueCounts {
  pending: number;
  processing: number;
}

export interface ConvertActivityOptions {
  counts: () => QueueCounts;
  send: (activity: Activity) => void | Promise<unknown>;
  enabled: () => boolean;
  /** Seconds, for tests */
  now?: () => number;
}

/** A job's name for a title: the file it converts, without its folder or extension. */
export function jobTitle(job: Pick<Job, 'input_file' | 'name'>): string {
  const file = job.input_file
    ? path.parse(job.input_file).name
    : job.name || 'Converting';
  return file.length > 64 ? `${file.slice(0, 63)}…` : file;
}

export class ConvertActivity {
  private done = 0;
  private failed = 0;
  private lastSent = 0;
  private active = false;
  private startedAt = 0;
  /** Files' worth of work already done when the card started: none of it took any of the card's time. */
  private startedWith = 0;
  /** The job last heard of, for the heartbeat. */
  private current: Job | null = null;

  constructor(private readonly options: ConvertActivityOptions) {}

  private now(): number {
    return (this.options.now ?? (() => Date.now() / 1000))();
  }

  private total(): number {
    const { pending, processing } = this.options.counts();
    return this.done + this.failed + pending + processing;
  }

  private overall(job: Job): number {
    const total = Math.max(1, this.total());
    const within = Math.min(1, Math.max(0, (job.progress ?? 0) / 100));
    return Math.min(1, (this.done + this.failed + within) / total);
  }

  private timeLeft(progress: number, now: number): string {
    const elapsed = now - this.startedAt;
    const total = Math.max(1, this.total());
    // The speed comes only from what was converted while the card was up.
    const gained = progress - this.startedWith / total;
    if (gained < MIN_PROGRESS_FOR_TIME || elapsed < MIN_SECONDS_FOR_TIME)
      return 'working out the time';
    return `${formatDuration((elapsed / gained) * (1 - progress))} left`;
  }

  private async update(job: Job, force: boolean): Promise<void> {
    this.current = job;
    if (!this.options.enabled()) {
      this.active = false;
      return;
    }
    const now = this.now();
    if (!force && now - this.lastSent < MIN_SECONDS_BETWEEN_UPDATES) return;
    this.lastSent = now;
    const total = Math.max(1, this.total());
    const position = Math.min(total, this.done + this.failed + 1);
    const state = this.active ? 'update' : 'start';
    const progress = this.overall(job);
    if (!this.active) {
      this.startedAt = now;
      this.startedWith = progress * total;
    }
    this.active = true;
    const left = this.timeLeft(progress, now);
    await this.options.send({
      kind: 'convert',
      id: ACTIVITY_ID,
      state,
      title: jobTitle(job),
      subtitle: total > 1 ? `${position} of ${total} · ${left}` : left,
      progress,
      // The same number as the bar: the whole queue, not this file.
      value: `${Math.round(progress * 100)}%`,
      icon: 'film',
      path: '/',
    });
  }

  /** Every half minute: a sign of life, and the end of a queue that was cancelled without a word. */
  async tick(): Promise<void> {
    if (!this.active || !this.current) return;
    const { pending, processing } = this.options.counts();
    if (pending + processing === 0) return this.close(this.current);
    if (this.now() - this.lastSent >= HEARTBEAT_SECONDS)
      await this.update(this.current, true);
  }

  /** A job began. */
  onStart(job: Job): Promise<void> {
    return this.update(job, true);
  }

  /** A job moved along. */
  onProgress(job: Job): Promise<void> {
    return this.update(job, false);
  }

  /** A job finished, failed or was cancelled; says when the whole queue is done. */
  async onFinish(job: Job, failed: boolean): Promise<void> {
    if (job.status !== 'cancelled') {
      if (failed) this.failed++;
      else this.done++;
    }
    const { pending, processing } = this.options.counts();
    if (pending + processing > 0) return;
    await this.close(job);
  }

  private async close(job: Job): Promise<void> {
    // The queue is empty: close the activity and start the next batch's count over.
    const done = this.done;
    const failures = this.failed;
    this.done = 0;
    this.failed = 0;
    if (!this.active || !this.options.enabled()) {
      this.active = false;
      return;
    }
    this.active = false;
    if (done + failures === 0) {
      await this.options.send({
        kind: 'convert',
        id: ACTIVITY_ID,
        state: 'end',
        title: 'Conversions stopped',
        canceled: true,
        path: '/',
      });
      return;
    }
    await this.options.send({
      kind: 'convert',
      id: ACTIVITY_ID,
      state: 'end',
      title:
        failures > 0
          ? `${failures} failed`
          : done === 1
            ? 'Conversion finished'
            : `${done} conversions finished`,
      subtitle:
        failures > 0
          ? `${done} converted, ${failures} failed`
          : `Last: ${jobTitle(job)}`,
      progress: failures > 0 ? undefined : 1,
      failed: failures > 0,
      icon: failures > 0 ? 'exclamationmark.triangle' : 'checkmark.circle',
      path: '/',
    });
  }
}

/** Connects a conversion activity to the job processor's events. */
export function attachConvertActivity(
  processor: {
    on(
      event: 'job:start' | 'job:progress' | 'job:complete',
      fn: (job: Job) => void,
    ): unknown;
    on(event: 'job:fail', fn: (job: Job, error: string) => void): unknown;
  },
  counts: () => QueueCounts,
): ConvertActivity {
  const activity = new ConvertActivity({
    counts,
    send: (event) => hobworkActivity(event),
    enabled: liveActivitiesOn,
  });
  const quietly = (promise: Promise<void>) => void promise.catch(() => {});
  processor.on('job:start', (job) => quietly(activity.onStart(job)));
  processor.on('job:progress', (job) => quietly(activity.onProgress(job)));
  processor.on('job:complete', (job) => quietly(activity.onFinish(job, false)));
  processor.on('job:fail', (job) => quietly(activity.onFinish(job, true)));
  // The timer must not keep the server alive on its own.
  setInterval(() => quietly(activity.tick()), TICK_MS).unref?.();
  return activity;
}
