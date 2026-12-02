import crypto from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { costOf } from "./strompris.js";

/**
 * Tørketrommel (og vaskemaskin) fra Bosch/Siemens via Home Connect sitt offisielle API.
 *
 * Oppsett: Morten lager en gratis app på developer.home-connect.com (OAuth Flow «Device Flow») og
 * limer inn Client ID i fanen «Vaskerom». Serveren ber Home Connect om en kode, fanen viser koden og
 * en lenke, og når den er godkjent får serveren en nøkkel (24 t) og en fornyingsnøkkel. Alt lagres i
 * homeconnect.json i datasettet.
 *
 * Etter det holder serveren én åpen strøm (Server-Sent Events) mot Home Connect, og får beskjed med
 * en gang noe endrer seg på maskinene. Vi spør bare direkte ved oppstart og når strømmen kobles til
 * igjen, fordi Home Connect bare tillater 1000 kall i døgnet.
 *
 * Bare visning: ingen start eller stopp herfra.
 */

// HOMECONNECT_BASE_URL kan overstyres, for eksempel for å teste mot en falsk server.
const TEST_URL = process.env.HOMECONNECT_BASE_URL?.trim().replace(/\/$/, "") || "";
const BASE = TEST_URL || "https://api.home-connect.com";
const storePath = path.join(dataDir, "homeconnect.json");
const SCOPE = "IdentifyAppliance Monitor";
const LANG = "nb-NO";
/** Når tøyet har ligget så lenge uten at døra er åpnet, kommer en påminnelse. */
export const REMINDER_MS = 15 * 60_000;
/** Alle turer lagres (til statistikken), men bare de siste sendes med tilstanden. */
const MAX_RUNS = 5000;
const RECENT_RUNS = 12;
/** Vi lar være å bruke opp hele døgnkvoten på 1000 kall. */
const DAILY_LIMIT = 900;

export type Phase = "offline" | "off" | "ready" | "delayed" | "running" | "paused" | "attention" | "finished" | "error";

export interface Run {
  haId: string;
  program: string;
  target: string;
  start: number | null;
  end: number;
  aborted: boolean;
  /** Anslått forbruk (kWh) og kostnad i kroner med mva: med Norgespris, og med spotpris til sammenligning. */
  kwh?: number;
  cost?: number;
  spotCost?: number | null;
}

/**
 * Home Connect oppgir ikke strømforbruket til tørketromler. Energimerket for WQK2420LSN sier 1,28 kWh
 * per tur (vektet hel og halv last, 3:50 og 2:12), det vil si ca. 0,44 kW i snitt. Forbruket anslås
 * som det ganger hvor lenge turen varte. Kan overstyres med TORKETROMMEL_KW.
 */
const DRYER_KW = Number(process.env.TORKETROMMEL_KW?.replace(",", ".")) || 0.44;

export interface ApplianceView {
  haId: string;
  name: string;
  brand: string;
  type: string;
  typeText: string;
  connected: boolean;
  phase: Phase;
  stateText: string;
  program: string;
  target: string;
  /** Når programmet er ventet ferdig (ms siden 1970), regnet ut fra gjenstående tid. */
  finishAt: number | null;
  /** Når utsatt start begynner. */
  startAt: number | null;
  progress: number | null;
  door: "open" | "closed" | "locked" | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** Ferdig-banneret er lukket med OK. */
  dismissed: boolean;
  /** Påminnelsen er sendt (døra ikke åpnet etter 15 min). */
  reminded: boolean;
}

export interface Notify {
  banner: boolean;
  phone: boolean;
  reminder: boolean;
}

export interface HomeConnectState {
  status: "setup" | "waiting" | "connecting" | "ok" | "error";
  reason: string;
  clientIdSet: boolean;
  login: { userCode: string; uri: string; uriComplete: string; expiresAt: number } | null;
  appliances: ApplianceView[];
  notify: Notify;
  ntfy: { url: string; topic: string; custom: boolean };
  runs: Run[];
  /** Antall lagrede turer. Skjermene henter hele listen (/api/homeconnect/history) når tallet endrer seg. */
  runsTotal: number;
  /** Øker hver gang en tur legges til eller får kostnad, så skjermene vet når de skal hente på nytt. */
  runsRev: number;
}

interface Stored {
  clientId: string;
  clientSecret: string;
  token: { access: string; refresh: string; expiresAt: number } | null;
  notify: Notify;
  ntfyTopic: string;
  runs: Run[];
  /** Det vi husker om hver maskin mellom omstarter: når den startet og ble ferdig. */
  memory: Record<string, { startedAt: number | null; finishedAt: number | null; dismissed: boolean; reminded: boolean; program: string; target: string }>;
}

interface Appliance {
  haId: string;
  name: string;
  brand: string;
  type: string;
  connected: boolean;
  values: Map<string, unknown>;
  /** Når gjenstående tid sist ble målt, så skjermene kan telle ned selv. */
  remainingAt: number;
  startInAt: number;
  /** Forrige tolkede tilstand, for å se overganger. Mangler rett etter omstart. */
  lastPhase?: Phase;
}

// ---------- Norske navn ----------

const PROGRAMS: Record<string, string> = {
  Cotton: "Bomull",
  Synthetic: "Syntetisk",
  Mix: "Mix",
  Blankets: "Tepper",
  BusinessShirts: "Skjorter",
  DownFeathers: "Dun",
  Hygiene: "Hygiene",
  Jeans: "Jeans",
  Outdoor: "Outdoor",
  SyntheticRefresh: "Oppfrisking",
  Towels: "Håndklær",
  Delicates: "Fintøy",
  Super40: "Super 40'",
  Shirts15: "Skjorter 15'",
  Pillow: "Puter",
  AntiShrink: "Anti-krymp",
  WoolFinish: "Ull finish",
  Wool: "Ull",
  TimeCold: "Tid kald",
  TimeWarm: "Tid varm",
  TimeColdFix: "Tid kald",
  TimeWarmFix: "Tid varm",
  InBasket: "Kurv",
  Dessous: "Undertøy",
  Sportswear: "Sport",
  EasyCare: "Lettstelt",
  DelicatesSilk: "Fin/silke",
  Sensitive: "Sensitiv",
  Rinse: "Skyll",
  Spin: "Sentrifuge",
  Quick: "Hurtig",
  "Super153045.Super15": "Super 15'",
  "Super153045.Super1530": "Super 15'/30'",
  MixNight: "Mix natt",
  Shirts: "Skjorter",
  RapidDry: "Hurtigtørk",
  AllergyPlus: "Allergi+",
};

const TARGETS: Record<string, string> = {
  IronDry: "Stryketørt",
  GentleDry: "Skånsomt tørt",
  CupboardDry: "Skaptørt",
  CupboardDryPlus: "Skaptørt+",
  ExtraDry: "Ekstra tørt",
};

const TYPES: Record<string, string> = {
  Dryer: "Tørketrommel",
  Washer: "Vaskemaskin",
  WasherDryer: "Vask og tørk",
  Dishwasher: "Oppvaskmaskin",
};

const last = (key: unknown) => (typeof key === "string" ? (key.split(".").pop() ?? "") : "");
const humanize = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2");

function programName(key: unknown, fallback?: unknown): string {
  if (typeof key !== "string" || !key) return "";
  const m = key.match(/\.Program\.(.+)$/);
  const short = m ? m[1] : last(key);
  return PROGRAMS[short] ?? (typeof fallback === "string" && fallback ? fallback : humanize(short));
}

const targetName = (v: unknown) => (typeof v === "string" && v ? (TARGETS[last(v)] ?? humanize(last(v))) : "");

const PHASE_TEXT: Record<Phase, string> = {
  offline: "Ikke på nett",
  off: "Av",
  ready: "Klar",
  delayed: "Utsatt start",
  running: "",
  paused: "Satt på pause",
  attention: "Sjekk maskinen",
  finished: "Ferdig",
  error: "Feil",
};

// ---------- Hjelpere ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    message: string,
  ) {
    super(message);
  }
}

function errorText(status: number, body: Record<string, unknown>): string {
  const err = body.error as { key?: string; description?: string } | string | undefined;
  const desc = typeof err === "object" ? err?.description || err?.key : (body.error_description as string) || err;
  return `Home Connect svarte ${status}${desc ? `: ${desc}` : ""}`;
}

export class HomeConnectManager {
  private s: Stored = {
    clientId: process.env.HOMECONNECT_CLIENT_ID?.trim() ?? "",
    clientSecret: process.env.HOMECONNECT_CLIENT_SECRET?.trim() ?? "",
    token: null,
    notify: { banner: true, phone: true, reminder: true },
    ntfyTopic: "",
    runs: [],
    memory: {},
  };
  private appliances = new Map<string, Appliance>();
  private status: HomeConnectState["status"] = "setup";
  private reason = "";
  private login: HomeConnectState["login"] = null;
  private loginAbort: AbortController | null = null;
  private stream: AbortController | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;
  private costTimer: NodeJS.Timeout | null = null;
  private runsRev = 0;
  private stopped = false;
  private calls = { day: "", n: 0 };
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly onChange: () => void) {}

  // ---------- Utsiden ----------

  get state(): HomeConnectState {
    const ntfy = this.ntfyTarget();
    return {
      status: this.status,
      reason: this.reason,
      clientIdSet: Boolean(this.s.clientId),
      login: this.login,
      appliances: [...this.appliances.values()].map((a) => this.view(a)).sort((a, b) => a.typeText.localeCompare(b.typeText, "nb")),
      notify: this.s.notify,
      ntfy: { url: ntfy.web, topic: ntfy.topic, custom: ntfy.custom },
      runs: this.s.runs.slice(0, RECENT_RUNS),
      runsTotal: this.s.runs.length,
      runsRev: this.runsRev,
    };
  }

  /** Alle turene, nyeste først, til statistikken. */
  get history(): Run[] {
    return this.s.runs;
  }

  async start(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(storePath, "utf8")) as Partial<Stored>;
      this.s = { ...this.s, ...raw, notify: { ...this.s.notify, ...(raw.notify ?? {}) }, memory: raw.memory ?? {}, runs: raw.runs ?? [] };
      // Miljøvariabelen vinner, hvis den er satt.
      if (process.env.HOMECONNECT_CLIENT_ID?.trim()) this.s.clientId = process.env.HOMECONNECT_CLIENT_ID.trim();
      if (process.env.HOMECONNECT_CLIENT_SECRET?.trim()) this.s.clientSecret = process.env.HOMECONNECT_CLIENT_SECRET.trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("Home Connect: klarte ikke å lese homeconnect.json:", (err as Error).message);
    }
    if (!this.s.ntfyTopic) {
      this.s.ntfyTopic = `hjem-${crypto.randomBytes(6).toString("hex")}`;
      await this.save();
    }
    // Hvert halve minutt: sjekk påminnelser, og send oppdatert nedtelling.
    this.tick = setInterval(() => this.checkReminders(), 30_000);
    // Kostnader som mangler (for eksempel fordi strømprisen ikke kunne hentes): ved oppstart og hver time.
    this.backfillCosts().catch(() => {});
    this.costTimer = setInterval(() => this.backfillCosts().catch(() => {}), 3600_000);
    if (this.s.token) await this.connect();
    else this.setStatus("setup", "");
  }

  stop(): void {
    this.stopped = true;
    this.stream?.abort();
    this.loginAbort?.abort();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.tick) clearInterval(this.tick);
    if (this.costTimer) clearInterval(this.costTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
  }

  /** Steg 1: Client ID inn, og Home Connect gir en kode som godkjennes i nettleseren. */
  async beginLogin(clientId: string, clientSecret: string): Promise<void> {
    clientId = clientId.trim();
    if (clientId) this.s.clientId = clientId;
    if (clientSecret.trim()) this.s.clientSecret = clientSecret.trim();
    if (!this.s.clientId) throw new Error("Lim inn Client ID fra developer.home-connect.com");
    this.loginAbort?.abort();
    let res: Record<string, unknown>;
    try {
      res = await this.form("/security/oauth/device_authorization", { client_id: this.s.clientId, scope: SCOPE });
    } catch (err) {
      await this.save();
      throw err instanceof HttpError ? new Error(loginHelp(err)) : err;
    }
    const expiresIn = Number(res.expires_in) || 300;
    this.login = {
      userCode: String(res.user_code ?? ""),
      uri: String(res.verification_uri ?? ""),
      uriComplete: String(res.verification_uri_complete ?? res.verification_uri ?? ""),
      expiresAt: Date.now() + expiresIn * 1000,
    };
    await this.save();
    this.setStatus("waiting", "");
    const abort = new AbortController();
    this.loginAbort = abort;
    this.pollLogin(String(res.device_code), Number(res.interval) || 5, abort.signal).catch((err) => {
      if (abort.signal.aborted) return;
      this.login = null;
      this.setStatus(this.s.token ? "error" : "setup", (err as Error).message);
      console.error("Home Connect: innloggingen feilet:", (err as Error).message);
    });
  }

  cancelLogin(): void {
    this.loginAbort?.abort();
    this.login = null;
    this.setStatus(this.s.token ? this.status : "setup", "");
  }

  async logout(): Promise<void> {
    this.stream?.abort();
    this.loginAbort?.abort();
    this.login = null;
    this.s.token = null;
    this.appliances.clear();
    await this.save();
    this.setStatus("setup", "");
  }

  async setNotify(patch: Partial<Notify>): Promise<void> {
    for (const k of ["banner", "phone", "reminder"] as const) if (typeof patch[k] === "boolean") this.s.notify[k] = patch[k];
    await this.save();
    this.onChange();
  }

  async dismiss(haId: string): Promise<void> {
    const mem = this.s.memory[haId];
    if (mem) mem.dismissed = true;
    await this.save();
    this.onChange();
  }

  async testNotification(): Promise<void> {
    await this.ntfy("Testvarsel fra dashbordet", "Slik ser det ut når tørketrommelen er ferdig.", ["white_check_mark"]);
  }

  // ---------- Innlogging ----------

  private async pollLogin(deviceCode: string, interval: number, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await sleep(interval * 1000);
      if (signal.aborted) return;
      if (this.login && Date.now() > this.login.expiresAt) throw new Error("Koden gikk ut før den ble godkjent. Prøv igjen.");
      try {
        const body: Record<string, string> = { grant_type: "device_code", device_code: deviceCode, client_id: this.s.clientId };
        if (this.s.clientSecret) body.client_secret = this.s.clientSecret;
        const tok = await this.form("/security/oauth/token", body);
        if (signal.aborted) return;
        this.setToken(tok);
        this.login = null;
        await this.save();
        console.log("Home Connect: innlogget");
        await this.connect();
        return;
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        const code = String(err.body.error ?? "");
        if (code === "authorization_pending") continue;
        if (code === "slow_down") {
          interval += 5;
          continue;
        }
        if (code === "access_denied") throw new Error("Innloggingen ble avvist.");
        if (code === "expired_token") throw new Error("Koden gikk ut før den ble godkjent. Prøv igjen.");
        throw new Error(loginHelp(err));
      }
    }
  }

  private setToken(tok: Record<string, unknown>): void {
    const access = String(tok.access_token ?? "");
    if (!access) throw new Error("Home Connect sendte ingen nøkkel");
    this.s.token = {
      access,
      refresh: String(tok.refresh_token ?? this.s.token?.refresh ?? ""),
      expiresAt: Date.now() + (Number(tok.expires_in) || 86_400) * 1000,
    };
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (!this.s.token) return;
    // En time før nøkkelen går ut, men aldri oftere enn hvert minutt.
    const wait = Math.max(60_000, this.s.token.expiresAt - Date.now() - 60 * 60_000);
    this.refreshTimer = setTimeout(() => this.refreshToken().catch((err) => console.error("Home Connect:", err.message)), Math.min(wait, 2 ** 31 - 1));
  }

  private async refreshToken(): Promise<void> {
    if (!this.s.token?.refresh) throw new Error("Mangler fornyingsnøkkel");
    try {
      const body: Record<string, string> = { grant_type: "refresh_token", refresh_token: this.s.token.refresh, client_id: this.s.clientId };
      if (this.s.clientSecret) body.client_secret = this.s.clientSecret;
      this.setToken(await this.form("/security/oauth/token", body));
      await this.save();
    } catch (err) {
      if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
        // Fornyingen er avvist for godt: må logge inn på nytt.
        this.s.token = null;
        this.stream?.abort();
        await this.save();
        this.setStatus("setup", "Innloggingen hos Home Connect har gått ut. Logg inn på nytt.");
      }
      throw err;
    }
  }

  // ---------- Kall mot API-et ----------

  private async form(pathname: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    this.count();
    const res = await fetch(`${BASE}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new HttpError(res.status, data, errorText(res.status, data));
    return data;
  }

  private async get(pathname: string, retried = false): Promise<Record<string, unknown>> {
    if (!this.s.token) throw new Error("Ikke innlogget");
    if (!this.count()) throw new Error("Brukt opp dagens kall til Home Connect. Prøver igjen i morgen.");
    const res = await fetch(`${BASE}${pathname}`, {
      headers: { Authorization: `Bearer ${this.s.token.access}`, Accept: "application/vnd.bsh.sdk.v1+json", "Accept-Language": LANG },
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 401 && !retried) {
      await this.refreshToken();
      return this.get(pathname, true);
    }
    if (!res.ok) throw new HttpError(res.status, data, errorText(res.status, data));
    return (data.data as Record<string, unknown>) ?? {};
  }

  /** Teller kall per døgn. Gir false når vi nærmer oss grensen. */
  private count(): boolean {
    const day = new Date().toISOString().slice(0, 10);
    if (this.calls.day !== day) this.calls = { day, n: 0 };
    return ++this.calls.n <= DAILY_LIMIT;
  }

  // ---------- Tilkobling og strøm ----------

  private async connect(): Promise<void> {
    if (this.stopped || !this.s.token) return;
    this.setStatus("connecting", "");
    if (this.s.token.expiresAt - Date.now() < 5 * 60_000) {
      try {
        await this.refreshToken();
      } catch (err) {
        if (!this.s.token) return;
        this.setStatus("error", (err as Error).message);
        setTimeout(() => this.connect(), 5 * 60_000);
        return;
      }
    } else this.scheduleRefresh();
    this.runStream();
  }

  /** Henter maskinene og tilstanden deres. Kalles ved oppstart og når strømmen kobles til igjen. */
  private async loadAppliances(): Promise<void> {
    const data = await this.get("/api/homeappliances");
    const list = (data.homeappliances as Record<string, unknown>[]) ?? [];
    const seen = new Set<string>();
    for (const h of list) {
      const haId = String(h.haId ?? "");
      if (!haId) continue;
      const type = String(h.type ?? "");
      // Vaskerommet: tørketrommel og vaskemaskin.
      if (!["Dryer", "Washer", "WasherDryer"].includes(type)) continue;
      seen.add(haId);
      const a = this.appliances.get(haId) ?? { haId, name: "", brand: "", type, connected: false, values: new Map(), remainingAt: 0, startInAt: 0 };
      a.name = String(h.name ?? TYPES[type] ?? type);
      a.brand = String(h.brand ?? "");
      a.type = type;
      a.connected = Boolean(h.connected);
      this.appliances.set(haId, a);
      if (a.connected) await this.loadState(a);
    }
    for (const id of this.appliances.keys()) if (!seen.has(id)) this.appliances.delete(id);
    const names = [...this.appliances.values()].map((a) => `${a.name === TYPES[a.type] ? a.name : `${TYPES[a.type] ?? a.type} «${a.name}»`}${a.connected ? "" : " (ikke på nett)"}`);
    console.log(`Home Connect: ${names.length ? names.join(", ") : "fant ingen tørketrommel eller vaskemaskin på kontoen"}`);
  }

  private async loadState(a: Appliance): Promise<void> {
    try {
      const st = await this.get(`/api/homeappliances/${encodeURIComponent(a.haId)}/status`);
      for (const item of (st.status as Record<string, unknown>[]) ?? []) this.setValue(a, item);
    } catch (err) {
      console.error(`Home Connect: klarte ikke å hente status for ${a.name}:`, (err as Error).message);
    }
    const phase = this.phaseOf(a);
    if (["running", "paused", "delayed", "attention"].includes(phase)) {
      try {
        const prog = await this.get(`/api/homeappliances/${encodeURIComponent(a.haId)}/programs/active`);
        a.values.set("BSH.Common.Root.ActiveProgram", prog.key);
        if (prog.name) a.values.set("program.name", prog.name);
        for (const item of (prog.options as Record<string, unknown>[]) ?? []) this.setValue(a, item);
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) console.error(`Home Connect: klarte ikke å hente programmet for ${a.name}:`, (err as Error).message);
      }
    }
    this.observe(a);
  }

  private async runStream(): Promise<void> {
    let backoff = 10_000;
    while (!this.stopped && this.s.token) {
      const abort = new AbortController();
      this.stream = abort;
      let opened = false;
      try {
        await this.loadAppliances();
        this.count();
        const res = await fetch(`${BASE}/api/homeappliances/events`, {
          headers: { Authorization: `Bearer ${this.s.token.access}`, Accept: "text/event-stream", "Accept-Language": LANG },
          signal: abort.signal,
        });
        if (res.status === 401) {
          await this.refreshToken();
          continue;
        }
        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          throw new HttpError(res.status, data, errorText(res.status, data));
        }
        opened = true;
        backoff = 10_000;
        this.setStatus("ok", "");
        await this.readStream(res.body, abort.signal);
        if (!abort.signal.aborted) console.log("Home Connect: strømmen ble lukket, kobler til igjen");
      } catch (err) {
        if (abort.signal.aborted || this.stopped || !this.s.token) return;
        const msg = (err as Error).message;
        console.error("Home Connect:", msg);
        if (err instanceof HttpError && err.status === 429) backoff = Math.max(backoff, (Number(err.body.retry_after) || 600) * 1000);
        this.setStatus("error", msg);
      }
      if (abort.signal.aborted || this.stopped) return;
      // Hver ny tilkobling koster kall, så vi venter lenger og lenger hvis den faller ut med en gang.
      await sleep(opened ? 5_000 : backoff);
      if (!opened) backoff = Math.min(backoff * 2, 15 * 60_000);
    }
  }

  private async readStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    let event = "";
    let id = "";
    let data = "";
    // Home Connect sender KEEP-ALIVE hvert 55. sekund. Kommer ingenting på to minutter, er strømmen død.
    let watchdog: NodeJS.Timeout | null = null;
    const reader = body.getReader();
    const kick = () => {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => reader.cancel().catch(() => {}), 120_000);
    };
    kick();
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) return;
        kick();
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (line === "") {
            if (event) this.onEvent(event, id, data);
            event = id = data = "";
          } else if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("id:")) id = line.slice(3).trim();
          else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trim();
        }
      }
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
  }

  private onEvent(event: string, haId: string, data: string): void {
    if (event === "KEEP-ALIVE") return;
    const a = this.appliances.get(haId);
    if (event === "PAIRED" || event === "DEPAIRED" || (!a && haId)) {
      // En ny maskin, eller en som er fjernet: hent listen på nytt.
      if (event === "DEPAIRED" || event === "PAIRED") this.loadAppliances().then(() => this.onChange()).catch((err) => console.error("Home Connect:", err.message));
      return;
    }
    if (!a) return;
    if (event === "CONNECTED" || event === "DISCONNECTED") {
      a.connected = event === "CONNECTED";
      console.log(`Home Connect: ${a.name} ${a.connected ? "er på nett" : "er ikke på nett"}`);
      if (a.connected) this.loadState(a).then(() => this.onChange()).catch(() => {});
      else this.onChange();
      return;
    }
    let items: Record<string, unknown>[] = [];
    try {
      items = (JSON.parse(data || "{}").items as Record<string, unknown>[]) ?? [];
    } catch {
      return;
    }
    for (const item of items) {
      const key = String(item.key ?? "");
      if (event === "EVENT") this.onApplianceEvent(a, key);
      else this.setValue(a, item);
    }
    this.observe(a);
    this.onChange();
  }

  private setValue(a: Appliance, item: Record<string, unknown>): void {
    const key = String(item.key ?? "");
    if (!key) return;
    a.values.set(key, item.value);
    if (key === "BSH.Common.Option.RemainingProgramTime") a.remainingAt = Date.now();
    if (key === "BSH.Common.Option.StartInRelative") a.startInAt = Date.now();
    if (key === "BSH.Common.Root.ActiveProgram" && item.value == null) {
      a.values.delete("program.name");
    }
    if (key === "BSH.Common.Root.ActiveProgram" && typeof item.name === "string") a.values.set("program.name", item.name);
  }

  private onApplianceEvent(a: Appliance, key: string): void {
    if (/ProgramFinished$|DryingProcessFinished$/.test(key)) this.markFinished(a);
    if (/ProgramAborted$/.test(key)) this.markAborted(a);
  }

  // ---------- Tolkning ----------

  private phaseOf(a: Appliance): Phase {
    if (!a.connected) return "offline";
    const op = last(a.values.get("BSH.Common.Status.OperationState"));
    const power = last(a.values.get("BSH.Common.Setting.PowerState"));
    switch (op) {
      case "Run":
        return "running";
      case "Pause":
        return "paused";
      case "DelayedStart":
        return "delayed";
      case "ActionRequired":
        return "attention";
      case "Finished":
        return "finished";
      case "Error":
        return "error";
      case "Aborting":
        return "ready";
      case "Ready":
        return "ready";
      case "Inactive":
        return "off";
    }
    if (power === "Off" || power === "Standby") return "off";
    return "ready";
  }

  /** Følger med på overgangene: start, ferdig, døra åpnet. */
  private observe(a: Appliance): void {
    const mem = (this.s.memory[a.haId] ??= { startedAt: null, finishedAt: null, dismissed: false, reminded: false, program: "", target: "" });
    const phase = this.phaseOf(a);
    const prog = a.values.get("BSH.Common.Root.ActiveProgram");
    if (prog) mem.program = programName(prog, a.values.get("program.name"));
    const tgt = targetName(a.values.get("LaundryCare.Dryer.Option.DryingTarget"));
    if (tgt) mem.target = tgt;

    const prev = a.lastPhase;
    a.lastPhase = phase;
    const wasRunning = prev === "running" || prev === "paused" || prev === "attention";
    const running = phase === "running" || phase === "paused";
    // En ny tur: fra klar/utsatt/ferdig til i gang. Rett etter omstart beholder vi den vi husket.
    if (running && !wasRunning && !(prev === undefined && mem.startedAt)) {
      mem.startedAt = Date.now();
      mem.finishedAt = null;
      mem.dismissed = false;
      mem.reminded = false;
      this.persist();
    }
    if (phase === "finished") this.markFinished(a);
    if (phase === "attention" && prev !== undefined && prev !== "attention" && this.s.notify.phone) {
      this.ntfy(`${TYPES[a.type] ?? a.name}en trenger tilsyn`, "Den har stoppet. Sjekk vannbeholder og lofilter.", ["warning"]).catch((err) => console.error("Home Connect: varselet ble ikke sendt:", err.message));
    }
    // Fra i gang rett til klar eller av, uten «ferdig»: avbrutt.
    if (wasRunning && (phase === "ready" || phase === "off") && mem.startedAt) this.markAborted(a);
    // Døra åpnet etter at den er ferdig: tøyet er tatt ut.
    const door = last(a.values.get("BSH.Common.Status.DoorState"));
    if (mem.finishedAt && door === "Open" && !mem.dismissed) {
      mem.dismissed = true;
      this.persist();
    }
  }

  private markFinished(a: Appliance): void {
    const mem = this.s.memory[a.haId];
    if (!mem || mem.finishedAt) return;
    mem.finishedAt = Date.now();
    mem.dismissed = false;
    mem.reminded = false;
    const minutes = mem.startedAt ? Math.round((mem.finishedAt - mem.startedAt) / 60_000) : 0;
    this.addRun({ haId: a.haId, program: mem.program, target: mem.target, start: mem.startedAt, end: mem.finishedAt, aborted: false });
    mem.startedAt = null;
    this.persist();
    console.log(`Home Connect: ${a.name} er ferdig${mem.program ? ` (${mem.program})` : ""}`);
    const what = TYPES[a.type] ?? a.name;
    const dur = minutes >= 60 ? `${Math.floor(minutes / 60)} t ${minutes % 60} min` : minutes ? `${minutes} min` : "";
    const detail = [mem.program, dur].filter(Boolean).join(", ");
    if (this.s.notify.phone) {
      this.ntfy(`${what}en er ferdig`, `${detail ? `${detail}. ` : ""}Ta ut tøyet.`, ["white_check_mark"]).catch((err) => console.error("Home Connect: varselet ble ikke sendt:", err.message));
    }
  }

  private markAborted(a: Appliance): void {
    const mem = this.s.memory[a.haId];
    if (!mem?.startedAt) return;
    this.addRun({ haId: a.haId, program: mem.program, target: mem.target, start: mem.startedAt, end: Date.now(), aborted: true });
    mem.startedAt = null;
    this.persist();
  }

  private addRun(run: Run): void {
    this.s.runs.unshift(run);
    this.s.runs.splice(MAX_RUNS);
    this.runsRev++;
    this.priceRun(run).catch(() => {});
  }

  /** Regner ut forbruk og kostnad for en tur. Spotprisen prøves igjen senere hvis den ikke kunne hentes. */
  private async priceRun(run: Run): Promise<void> {
    if (!run.start || run.end <= run.start) return;
    const c = await costOf(run.start, run.end, DRYER_KW);
    run.kwh = Math.round(c.kwh * 100) / 100;
    run.cost = Math.round(c.cost * 100) / 100;
    run.spotCost = c.spotCost == null ? null : Math.round(c.spotCost * 100) / 100;
    this.runsRev++;
    this.persist();
    this.onChange();
  }

  /** Turer uten kostnad (eller uten spotpris) fra de siste 60 dagene får den regnet ut. */
  private async backfillCosts(): Promise<void> {
    const since = Date.now() - 60 * 86_400_000;
    for (const run of this.s.runs) {
      if (run.end < since) break;
      if (run.start && (run.cost == null || run.spotCost == null)) await this.priceRun(run).catch(() => {});
    }
  }

  private checkReminders(): void {
    let changed = false;
    for (const a of this.appliances.values()) {
      const mem = this.s.memory[a.haId];
      if (!mem?.finishedAt || mem.dismissed || mem.reminded) continue;
      if (Date.now() - mem.finishedAt < REMINDER_MS) continue;
      if (last(a.values.get("BSH.Common.Status.DoorState")) === "Open") continue;
      mem.reminded = true;
      changed = true;
      if (this.s.notify.reminder && this.s.notify.phone) {
        const what = TYPES[a.type] ?? a.name;
        this.ntfy(`Tøyet ligger fortsatt i ${what.toLowerCase()}en`, "Ferdig for 15 minutter siden. Døra er ikke åpnet.", ["shirt"]).catch((err) => console.error("Home Connect: påminnelsen ble ikke sendt:", err.message));
      }
    }
    if (changed) this.persist();
    // Skjermene teller ned selv, men en jevnlig oppdatering holder dem i takt.
    if (changed || [...this.appliances.values()].some((a) => this.phaseOf(a) === "running")) this.onChange();
  }

  private view(a: Appliance): ApplianceView {
    const mem = this.s.memory[a.haId];
    const phase = this.phaseOf(a);
    const v = a.values;
    const active = ["running", "paused", "delayed", "attention"].includes(phase);
    const remaining = Number(v.get("BSH.Common.Option.RemainingProgramTime"));
    const startIn = Number(v.get("BSH.Common.Option.StartInRelative"));
    const progress = Number(v.get("BSH.Common.Option.ProgramProgress"));
    const door = last(v.get("BSH.Common.Status.DoorState")).toLowerCase();
    // Utsatt start: programmet begynner da, og er ferdig gjenstående programtid etter det.
    const startAt = phase === "delayed" && Number.isFinite(startIn) && startIn > 0 ? (a.startInAt || Date.now()) + startIn * 1000 : null;
    const program = active ? programName(v.get("BSH.Common.Root.ActiveProgram"), v.get("program.name")) || mem?.program || "" : mem?.program ?? "";
    const target = active ? targetName(v.get("LaundryCare.Dryer.Option.DryingTarget")) || mem?.target || "" : mem?.target ?? "";
    // Ferdig, men døra er åpnet (eller den er startet på nytt): da er den bare klar.
    const finished = Boolean(mem?.finishedAt) && !active && (phase === "finished" || !mem?.dismissed);
    const shown: Phase = finished && phase !== "offline" ? "finished" : phase;
    let stateText = PHASE_TEXT[shown];
    if (shown === "running") stateText = a.type === "Washer" ? "Vasker" : "Tørker";
    if (shown === "running" && progress >= 99) stateText = "Snart ferdig";
    return {
      haId: a.haId,
      name: a.name,
      brand: a.brand,
      type: a.type,
      typeText: TYPES[a.type] ?? a.type,
      connected: a.connected,
      phase: shown,
      stateText,
      program,
      target,
      finishAt: !active || !Number.isFinite(remaining) || remaining < 0 ? null : startAt ? startAt + remaining * 1000 : (a.remainingAt || Date.now()) + remaining * 1000,
      startAt,
      progress: active && Number.isFinite(progress) ? progress : null,
      door: door === "open" || door === "closed" || door === "locked" ? door : null,
      startedAt: mem?.startedAt ?? null,
      finishedAt: shown === "finished" ? (mem?.finishedAt ?? null) : null,
      dismissed: Boolean(mem?.dismissed),
      reminded: Boolean(mem?.reminded),
    };
  }

  // ---------- Varsel på telefonen (ntfy) ----------

  private ntfyTarget(): { server: string; topic: string; web: string; custom: boolean } {
    const custom = process.env.NTFY_URL?.trim();
    if (custom) {
      try {
        const u = new URL(custom);
        const topic = u.pathname.replace(/^\/+|\/+$/g, "");
        if (topic) return { server: u.origin, topic, web: `${u.origin}/${topic}`, custom: true };
      } catch {
        // ugyldig: bruk standard
      }
    }
    return { server: "https://ntfy.sh", topic: this.s.ntfyTopic, web: `https://ntfy.sh/${this.s.ntfyTopic}`, custom: false };
  }

  private async ntfy(title: string, message: string, tags: string[]): Promise<void> {
    const t = this.ntfyTarget();
    if (!t.topic) return;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (process.env.NTFY_TOKEN?.trim()) headers.Authorization = `Bearer ${process.env.NTFY_TOKEN.trim()}`;
    const res = await fetch(t.server, {
      method: "POST",
      headers,
      body: JSON.stringify({ topic: t.topic, title, message, tags, priority: 4 }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`ntfy svarte ${res.status}`);
  }

  // ---------- Lagring ----------

  private setStatus(status: HomeConnectState["status"], reason: string): void {
    this.status = status;
    this.reason = reason;
    this.onChange();
  }

  /** Samler lagringer, så en strøm av hendelser ikke skriver filen hele tiden. */
  private persist(): void {
    this.saveTimer ??= setTimeout(() => {
      this.saveTimer = null;
      this.save().catch((err) => console.error("Home Connect: klarte ikke å lagre:", err.message));
    }, 1000);
  }

  private async save(): Promise<void> {
    const tmp = `${storePath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.s, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, storePath);
  }
}

function loginHelp(err: HttpError): string {
  const code = String(err.body.error ?? "");
  const desc = String(err.body.error_description ?? "");
  if (code === "unauthorized_client" || code === "invalid_client" || /not assigned/i.test(desc)) {
    return `Home Connect godtok ikke appen (${desc || code}). Sjekk at OAuth Flow er «Device Flow», at e-posten under «Home Connect User Account for Testing» er den samme som i Home Connect-appen, og vent 15 minutter etter at appen er lagret.`;
  }
  return err.message;
}
