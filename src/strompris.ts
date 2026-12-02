import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";

/**
 * Strømpriser fra hvakosterstrommen.no (spotpris per time eller kvarter, uten mva), og hva en periode
 * med jevnt forbruk har kostet. Prisene for en dag hentes én gang og lagres i strompris/ i datasettet.
 *
 * Husstanden har Norgespris (fast pris). Spotprisen brukes til sammenligning.
 */

const ZONE = (process.env.STROM_SONE?.trim().toUpperCase() || "NO2").replace(/[^A-Z0-9]/g, "");
const BASE = process.env.STROMPRIS_BASE_URL?.trim().replace(/\/$/, "") || "https://www.hvakosterstrommen.no/api/v1/prices";
const MVA = 1.25;
/**
 * Norgespris i kroner per kWh med mva: 40 øre + mva i 2025–2026, og 45 øre + mva foreslått for 2027
 * (kilde: snl.no/norgespris). Kan overstyres med STROM_FASTPRIS (kroner per kWh med mva).
 */
const FIXED_OVERRIDE = Number(process.env.STROM_FASTPRIS?.replace(",", "."));
export function fixedPrice(ms: number): number {
  if (FIXED_OVERRIDE > 0) return FIXED_OVERRIDE;
  return Number(osloDate(ms).slice(0, 4)) >= 2027 ? 0.45 * MVA : 0.4 * MVA;
}
const cacheDir = path.join(dataDir, "strompris");

interface Interval {
  start: number;
  end: number;
  /** Kroner per kWh, uten mva. */
  nok: number;
}

const memory = new Map<string, Interval[]>();

/** Datoen i Norge (YYYY-MM-DD) for et tidspunkt. */
function osloDate(ms: number): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

async function dayPrices(date: string): Promise<Interval[]> {
  const hit = memory.get(date);
  if (hit) return hit;
  const file = path.join(cacheDir, `${ZONE}-${date}.json`);
  try {
    const list = JSON.parse(await readFile(file, "utf8")) as Interval[];
    memory.set(date, list);
    return list;
  } catch {
    // ikke lagret ennå
  }
  const [y, m, d] = date.split("-");
  const res = await fetch(`${BASE}/${y}/${m}-${d}_${ZONE}.json`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`hvakosterstrommen.no svarte ${res.status} for ${date}`);
  const raw = (await res.json()) as { NOK_per_kWh: number; time_start: string; time_end: string }[];
  const list = raw.map((p) => ({ start: Date.parse(p.time_start), end: Date.parse(p.time_end), nok: Number(p.NOK_per_kWh) })).filter((p) => Number.isFinite(p.start) && Number.isFinite(p.nok));
  if (!list.length) throw new Error(`Ingen priser for ${date}`);
  // Bare hele, ferdige dager lagres til disk.
  if (list.at(-1)!.end <= Date.now() + 36 * 3600_000) {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(file, JSON.stringify(list));
  }
  memory.set(date, list);
  return list;
}

export interface Cost {
  kwh: number;
  /** Med fast pris (Norgespris), kroner med mva. */
  cost: number;
  /** Med spotpris, kroner med mva. null hvis prisene ikke kunne hentes. */
  spotCost: number | null;
}

/** Kostnaden for å bruke `kw` kilowatt jevnt fra `start` til `end` (ms). */
export async function costOf(start: number, end: number, kw: number): Promise<Cost> {
  const hours = Math.max(0, end - start) / 3600_000;
  const kwh = kw * hours;
  let spotCost: number | null = null;
  try {
    const dates = new Set<string>();
    for (let t = start; t < end + 3600_000; t += 3600_000) dates.add(osloDate(Math.min(t, end)));
    const intervals = (await Promise.all([...dates].map(dayPrices))).flat();
    let sum = 0;
    let covered = 0;
    for (const p of intervals) {
      const overlap = Math.min(end, p.end) - Math.max(start, p.start);
      if (overlap <= 0) continue;
      covered += overlap;
      sum += (overlap / 3600_000) * kw * p.nok * MVA;
    }
    // Mangler det priser for en del av turen, er tallet ikke til å stole på.
    if (covered >= (end - start) * 0.98) spotCost = sum;
  } catch (err) {
    console.error("Strømpris:", (err as Error).message);
  }
  return { kwh, cost: kwh * fixedPrice(start), spotCost };
}
