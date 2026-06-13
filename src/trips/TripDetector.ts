import { OBDData } from '../obd/OBDManager';

export interface Trip {
  id: string;
  startTime: number;
  endTime: number;
  durationSec: number;
  maxSpeedKmH: number;
  avgSpeedKmH: number;
  distanceKm: number;
  totalFuelL: number;
  ecoTimePct: number;
  modTimePct: number;
  pushTimePct: number;
}

// Must stay above MOTION_SPEED for MOTION_HOLD_MS before a trip starts
const MOTION_SPEED = 5;       // km/h
const MOTION_HOLD_MS = 8_000; // 8 s

// Must stay below STOP_SPEED for STOP_HOLD_MS before a trip ends
const STOP_SPEED = 2;          // km/h
const STOP_HOLD_MS = 90_000;   // 90 s

// OBD reconnect tolerance: keep the trip alive through brief disconnects.
// If the adapter is gone for longer than this, the trip ends.
const RECONNECT_TOLERANCE_MS = 60_000; // 60 s

interface Sample {
  ts: number;
  speed: number;
  fuelRateLPerH: number | null;
  engineLoadPct: number | null;
}

type Phase = 'idle' | 'arming' | 'running' | 'draining';

export class TripDetector {
  private static _inst: TripDetector;
  static getInstance(): TripDetector {
    if (!TripDetector._inst) TripDetector._inst = new TripDetector();
    return TripDetector._inst;
  }

  private phase: Phase = 'idle';
  private phaseAt = 0;
  private tripStart = 0;
  private stopTime = 0;   // timestamp when car first dropped below STOP_SPEED (used for clean endTime)
  private disconnectAt = 0; // timestamp when OBD left 'ready' during an active trip
  private samples: Sample[] = [];
  private onEnded: ((t: Trip) => void) | null = null;
  private onActive: ((active: boolean, start: number) => void) | null = null;

  setTripEndedHandler(fn: (t: Trip) => void): void { this.onEnded = fn; }
  setActiveHandler(fn: (active: boolean, start: number) => void): void { this.onActive = fn; }

  get active(): boolean {
    return this.phase === 'running' || this.phase === 'draining';
  }
  get tripStartTime(): number { return this.tripStart; }

  feed(data: OBDData): void {
    const now = Date.now();

    if (data.state !== 'ready') {
      if (this.active) {
        // Tolerate brief OBD disconnects (reconnecting) — only abort if the
        // adapter has been gone for longer than RECONNECT_TOLERANCE_MS or if
        // the state is a terminal failure (idle/error).
        const isTransient = data.state === 'reconnecting' || data.state === 'connecting';
        if (isTransient) {
          if (this.disconnectAt === 0) this.disconnectAt = now;
          if (now - this.disconnectAt < RECONNECT_TOLERANCE_MS) return;
        }
        this.disconnectAt = 0;
        this.finish();
      } else {
        this.phase = 'idle';
      }
      return;
    }

    // OBD is back — clear any pending disconnect timer.
    this.disconnectAt = 0;

    const spd = data.speedKmH ?? 0;

    switch (this.phase) {
      case 'idle':
        if (spd >= MOTION_SPEED) { this.phase = 'arming'; this.phaseAt = now; }
        break;

      case 'arming':
        if (spd < MOTION_SPEED) {
          this.phase = 'idle';
        } else if (now - this.phaseAt >= MOTION_HOLD_MS) {
          this.tripStart = this.phaseAt;
          this.stopTime = 0;
          this.samples = [];
          this.phase = 'running';
          this.onActive?.(true, this.tripStart);
        }
        break;

      case 'running':
        this.samples.push({ ts: now, speed: spd, fuelRateLPerH: data.fuelRateLPerH, engineLoadPct: data.engineLoadPct });
        if (spd <= STOP_SPEED) {
          this.phase = 'draining';
          this.phaseAt = now;
          this.stopTime = now;
        }
        break;

      case 'draining':
        this.samples.push({ ts: now, speed: spd, fuelRateLPerH: data.fuelRateLPerH, engineLoadPct: data.engineLoadPct });
        if (spd > STOP_SPEED) {
          this.phase = 'running';
          this.stopTime = 0;
        } else if (now - this.phaseAt >= STOP_HOLD_MS) {
          this.finish();
        }
        break;
    }
  }

  private finish(): void {
    const trip = this.build();
    this.phase = 'idle';
    this.samples = [];
    this.stopTime = 0;
    this.disconnectAt = 0;
    this.onActive?.(false, 0);
    if (trip) this.onEnded?.(trip);
  }

  private build(): Trip | null {
    const s = this.samples;
    if (s.length < 5) return null;

    // Use the moment the car stopped (if known) as endTime so the 90s drain
    // window doesn't inflate duration. Fall back to the last sample if we
    // finished without a clean stop (e.g. OBD disconnected mid-drive).
    const endTime = this.stopTime > 0 ? this.stopTime : s[s.length - 1].ts;

    let maxSpeed = 0, totalMovingSpeed = 0, movingTicks = 0;
    let distKm = 0, fuelL = 0;
    let ecoTicks = 0, modTicks = 0, pushTicks = 0;

    for (let i = 0; i < s.length; i++) {
      // Skip samples after the clean stop time to avoid counting drain-window idle.
      if (s[i].ts > endTime) break;

      const dtSec = i === 0 ? 0 : (s[i].ts - s[i - 1].ts) / 1000;
      const { speed, fuelRateLPerH, engineLoadPct } = s[i];

      maxSpeed = Math.max(maxSpeed, speed);
      if (speed > STOP_SPEED) {
        totalMovingSpeed += speed;
        movingTicks++;
      }
      distKm += speed * (dtSec / 3600);

      if (fuelRateLPerH !== null) fuelL += fuelRateLPerH * (dtSec / 3600);

      const load = (engineLoadPct ?? 0) / 100;
      if (load <= 0.40) ecoTicks++;
      else if (load <= 0.70) modTicks++;
      else pushTicks++;
    }

    const total = ecoTicks + modTicks + pushTicks;
    // Force the three percentages to sum to exactly 100 by adjusting the
    // largest bucket for the rounding remainder.
    let eco = total ? Math.round((ecoTicks / total) * 100) : 0;
    let mod = total ? Math.round((modTicks / total) * 100) : 0;
    let push = total ? Math.round((pushTicks / total) * 100) : 0;
    const remainder = 100 - eco - mod - push;
    if (remainder !== 0) {
      // Add the rounding difference to the dominant bucket.
      if (eco >= mod && eco >= push) eco += remainder;
      else if (mod >= push) mod += remainder;
      else push += remainder;
    }

    return {
      id: String(this.tripStart),
      startTime: this.tripStart,
      endTime,
      durationSec: Math.max(0, (endTime - this.tripStart) / 1000),
      maxSpeedKmH: Math.round(maxSpeed),
      avgSpeedKmH: movingTicks > 0 ? Math.round(totalMovingSpeed / movingTicks) : 0,
      distanceKm: Math.round(distKm * 10) / 10,
      totalFuelL: Math.round(fuelL * 100) / 100,
      ecoTimePct: eco,
      modTimePct: mod,
      pushTimePct: push,
    };
  }
}
