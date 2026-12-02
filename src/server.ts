import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HueClient, HueEvent } from "./hue-client.js";
import type { ResourceStore } from "./store.js";
import type { SonosManager, SonosState } from "./sonos.js";
import type { SpotifyClient } from "./spotify.js";
import type { VerisureClient, VerisureState } from "./verisure.js";
import type { WeatherService } from "./weather.js";
import type { WasteCalendar } from "./waste.js";
import type { TimerManager } from "./timers.js";
import type { RoborockManager, RoborockState } from "./roborock.js";
import type { PhotoLibrary } from "./photos.js";
import type { HomeConnectManager, HomeConnectState } from "./homeconnect.js";

/** Mappen med dashbordets filer (index.html, app.js, style.css). */
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
};

const LIGHT_FIELDS = ["on", "dimming", "color", "color_temperature", "dynamics", "alert", "signaling"];
const RESOURCE_RULES: Record<string, { methods: string[]; fields: string[] }> = {
  light: {
    methods: ["PUT"],
    fields: [...LIGHT_FIELDS, "metadata", "effects", "effects_v2", "timed_effects", "powerup", "identify", "gradient"],
  },
  grouped_light: { methods: ["PUT"], fields: LIGHT_FIELDS },
  device: { methods: ["PUT"], fields: ["metadata", "identify"] },
  room: { methods: ["PUT", "POST", "DELETE"], fields: ["metadata", "children"] },
  zone: { methods: ["PUT", "POST", "DELETE"], fields: ["metadata", "children"] },
  scene: {
    methods: ["PUT", "POST", "DELETE"],
    fields: ["metadata", "group", "actions", "palette", "speed", "auto_dynamic", "recall"],
  },
};

export interface WebServer {
  broadcastEvents(events: HueEvent[]): void;
  broadcastSnapshot(): void;
  broadcastSonos(state: SonosState): void;
  broadcastVerisure(state: VerisureState): void;
  broadcastRoborock(state: RoborockState): void;
  broadcastHomeConnect(state: HomeConnectState): void;
  setBridgeStatus(connected: boolean, reason?: string): void;
  close(): void;
}

/**
 * Broen tåler omtrent én kommando i sekundet per gruppe. Når noen drar i en glider, kommer det mange
 * endringer raskt. Vi slår dem sammen per ressurs og sender den siste verdien høyst én gang per intervall.
 */
class Throttle {
  private readonly pending = new Map<string, { body: Record<string, unknown>; send: (b: unknown) => Promise<void> }>();
  private readonly lastSent = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly intervalMs: number) {}

  submit(key: string, body: Record<string, unknown>, send: (b: unknown) => Promise<void>): void {
    const existing = this.pending.get(key);
    const merged: Record<string, unknown> = { ...(existing?.body ?? {}), ...body };
    // Farge og hvittone utelukker hverandre: den siste som ble valgt, vinner.
    if ("color" in body) delete merged.color_temperature;
    if ("color_temperature" in body) delete merged.color;
    this.pending.set(key, { body: merged, send });
    if (this.timers.has(key)) return;
    const wait = Math.max(0, (this.lastSent.get(key) ?? 0) + this.intervalMs - Date.now());
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        const job = this.pending.get(key);
        this.pending.delete(key);
        if (!job) return;
        this.lastSent.set(key, Date.now());
        job.send(job.body).catch((err) => console.error(`Kommando til broen feilet (${key}):`, err.message));
      }, wait),
    );
  }

  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
  }
}

export async function startWebServer(opts: {
  port: number;
  client: HueClient;
  store: ResourceStore;
  sonos?: SonosManager;
  spotify?: SpotifyClient;
  verisure?: VerisureClient;
  weather?: WeatherService;
  waste?: WasteCalendar;
  timers?: TimerManager;
  roborock?: RoborockManager;
  photos?: PhotoLibrary;
  homeconnect?: HomeConnectManager;
}): Promise<WebServer> {
  const { client, store, sonos, spotify, verisure, weather, waste, timers, roborock, photos, homeconnect } = opts;
  const clients = new Set<http.ServerResponse>();
  const groupThrottle = new Throttle(1000);
  const lightThrottle = new Throttle(150);
  const sonosThrottle = new Throttle(250);
  let bridge = { connected: true, reason: "" };
  // De siste hendelsene, slik at et nyåpnet dashbord har noe i loggen med en gang.
  const recent: HueEvent[] = [];
  const snapshot = () => ({ bridge, resources: store.all(), recent, sonos: sonos?.current ?? null, spotify: Boolean(sonos && spotify?.configured), verisure: verisure?.state ?? null, timers: timers?.list() ?? [], roborock: roborock?.state ?? null, homeconnect: homeconnect?.state ?? null });

  const send = (res: http.ServerResponse, event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const broadcast = (event: string, data: unknown) => {
    for (const res of clients) send(res, event, data);
  };
  if (timers) timers.onChange = (list) => broadcast("timers", list);

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: http.IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 10_000) {
          reject(new Error("For stor forespørsel"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          const parsed = text ? JSON.parse(text) : {};
          resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
        } catch {
          reject(new Error("Ugyldig JSON"));
        }
      });
      req.on("error", reject);
    });

  /** Bygger en Hue-kommando av et lite, kontrollert sett felter fra dashbordet. */
  const lightCommand = (body: Record<string, unknown>): Record<string, unknown> | null => {
    const cmd: Record<string, unknown> = {};
    if (typeof body.on === "boolean") cmd.on = { on: body.on };
    if (typeof body.brightness === "number" && Number.isFinite(body.brightness)) {
      cmd.dimming = { brightness: Math.min(100, Math.max(1, Math.round(body.brightness))) };
      if (body.on === undefined) cmd.on = { on: true };
    }
    const xy = body.xy as { x?: unknown; y?: unknown } | undefined;
    if (xy && typeof xy.x === "number" && typeof xy.y === "number" && xy.x >= 0 && xy.x <= 1 && xy.y > 0 && xy.y <= 1) {
      cmd.color = { xy: { x: Number(xy.x.toFixed(4)), y: Number(xy.y.toFixed(4)) } };
      if (body.on === undefined) cmd.on = { on: true };
    } else if (typeof body.mirek === "number" && Number.isFinite(body.mirek)) {
      cmd.color_temperature = { mirek: Math.min(500, Math.max(153, Math.round(body.mirek))) };
      if (body.on === undefined) cmd.on = { on: true };
    }
    return Object.keys(cmd).length ? cmd : null;
  };

  const handleApi = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    if (req.method === "GET" && url.pathname === "/api/state") {
      return json(res, 200, snapshot());
    }

    if (req.method === "GET" && url.pathname === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 3000\n\n");
      send(res, "snapshot", snapshot());
      clients.add(res);
      res.on("close", () => clients.delete(res));
      return;
    }

    const control = url.pathname.match(/^\/api\/(grouped_light|light)\/([0-9a-f-]{36})$/);
    if (req.method === "PUT" && control) {
      const [, type, id] = control;
      if (store.get(id)?.type !== type) return json(res, 404, { error: "Fant ikke ressursen" });
      const cmd = lightCommand(await readBody(req));
      if (!cmd) return json(res, 400, { error: "Send on (true/false), brightness (1–100), xy ({x, y}) eller mirek (153–500)" });
      const throttle = type === "grouped_light" ? groupThrottle : lightThrottle;
      throttle.submit(`${type}/${id}`, cmd, (b) => client.put(type, id, b));
      return json(res, 202, { ok: true });
    }

    const scene = url.pathname.match(/^\/api\/scene\/([0-9a-f-]{36})\/recall$/);
    if (req.method === "POST" && scene) {
      const id = scene[1];
      if (store.get(id)?.type !== "scene") return json(res, 404, { error: "Fant ikke scenen" });
      await client.put("scene", id, { recall: { action: "active" } });
      return json(res, 200, { ok: true });
    }

    // Generell tilgang til broens ressurser for det appen ellers gjør: rom, soner, scener, navn, effekter.
    // Bare et lite sett typer og felter slipper gjennom.
    const generic = url.pathname.match(/^\/api\/resource\/([a-z_]+)(?:\/([0-9a-f-]{36}))?$/);
    if (generic && (req.method === "PUT" || req.method === "POST" || req.method === "DELETE")) {
      const [, type, id] = generic;
      const rule = RESOURCE_RULES[type];
      const method = req.method;
      if (!rule || !rule.methods.includes(method)) return json(res, 405, { error: "Ikke tillatt" });
      if ((method === "POST") === Boolean(id)) return json(res, 400, { error: "Feil adresse" });
      if (id && store.get(id)?.type !== type) return json(res, 404, { error: "Fant ikke ressursen" });
      if (method === "DELETE") {
        await client.remove(type, id!);
        return json(res, 200, { ok: true });
      }
      const body = await readBody(req);
      const keys = Object.keys(body);
      const bad = keys.filter((k) => !rule.fields.includes(k));
      if (!keys.length || bad.length) {
        return json(res, 400, { error: `Felter som ikke er tillatt: ${bad.join(", ") || "(tomt)"}` });
      }
      if (method === "POST") return json(res, 201, { ok: true, created: await client.create(type, body) });
      await client.put(type, id!, body);
      return json(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/api/spotify/search") {
      if (!spotify?.configured) return json(res, 404, { error: "Spotify er ikke satt opp" });
      const types = ["track", "album", "playlist", "artist"] as const;
      const type = types.find((t) => t === url.searchParams.get("type"));
      const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
      return json(res, 200, await spotify.search(url.searchParams.get("q") ?? "", type, offset));
    }

    const artist = url.pathname.match(/^\/api\/spotify\/artist\/([A-Za-z0-9]{10,40})$/);
    if (req.method === "GET" && artist) {
      if (!spotify?.configured) return json(res, 404, { error: "Spotify er ikke satt opp" });
      return json(res, 200, await spotify.artist(artist[1]));
    }

    const accountName = url.pathname.match(/^\/api\/sonos\/spotify-account\/(\d{1,6})$/);
    if (req.method === "PUT" && accountName) {
      if (!sonos) return json(res, 404, { error: "Sonos er ikke satt opp" });
      if (!sonos.hasSpotifyAccount(accountName[1])) return json(res, 404, { error: "Fant ikke kontoen" });
      const body = await readBody(req);
      if (typeof body.name !== "string") return json(res, 400, { error: "Send name" });
      await sonos.nameSpotifyAccount(accountName[1], body.name);
      return json(res, 200, { ok: true });
    }

    // Sonos: avspilling for et rom (en gruppe) og volum for gruppen eller én høyttaler.
    const sonosCmd = url.pathname.match(/^\/api\/sonos\/(group|player)\/([^/]+)\/([a-z]+)$/);
    if (sonosCmd) {
      if (!sonos) return json(res, 404, { error: "Sonos er ikke satt opp" });
      const [, kind, rawId, action] = sonosCmd;
      const id = decodeURIComponent(rawId);
      const exists = kind === "group" ? sonos.hasGroup(id) : sonos.hasPlayer(id);
      if (!exists) return json(res, 404, { error: kind === "group" ? "Fant ikke rommet" : "Fant ikke høyttaleren" });
      if (req.method === "POST" && kind === "group" && action === "favorite") {
        const body = await readBody(req);
        if (typeof body.favoriteId !== "string" || body.favoriteId.length > 200) return json(res, 400, { error: "Send favoriteId" });
        await sonos.playFavorite(id, body.favoriteId);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "group" && action === "spotify") {
        const body = await readBody(req);
        const types = ["track", "album", "playlist", "artist"] as const;
        const type = types.find((t) => t === body.type);
        if (!type || typeof body.id !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(body.id)) {
          return json(res, 400, { error: "Send type (track, album, playlist, artist) og id" });
        }
        const title = typeof body.title === "string" ? body.title.slice(0, 200) : "Spotify";
        const sn = typeof body.account === "string" && /^\d{1,6}$/.test(body.account) ? body.account : undefined;
        const then = Array.isArray(body.then)
          ? (body.then as unknown[])
              .filter((t): t is { id: string; title?: unknown } => typeof (t as { id?: unknown })?.id === "string" && /^[A-Za-z0-9]{10,40}$/.test((t as { id: string }).id))
              .slice(0, 20)
              .map((t) => ({ id: t.id, title: typeof t.title === "string" ? t.title.slice(0, 200) : "Spotify" }))
          : [];
        await sonos.playSpotify(id, type, body.id, title, sn, then);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "group" && action === "seek") {
        const body = await readBody(req);
        if (typeof body.position !== "number" || !Number.isFinite(body.position) || body.position < 0) return json(res, 400, { error: "Send position i sekunder" });
        await sonos.seek(id, body.position);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "group" && action === "track") {
        const body = await readBody(req);
        if (typeof body.number !== "number" || !Number.isInteger(body.number) || body.number < 1) return json(res, 400, { error: "Send number (fra 1)" });
        await sonos.playTrack(id, body.number);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "group" && action === "all") {
        await sonos.joinAll(id);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "group" && action === "split") {
        await sonos.splitGroup(id);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "player" && action === "join") {
        const body = await readBody(req);
        if (typeof body.groupId !== "string" || !sonos.hasGroup(body.groupId)) return json(res, 404, { error: "Fant ikke rommet" });
        await sonos.join(id, body.groupId);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "player" && action === "leave") {
        await sonos.leave(id);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && kind === "group" && ["play", "pause", "next", "previous"].includes(action)) {
        await sonos.transport(id, action as "play" | "pause" | "next" | "previous");
        return json(res, 200, { ok: true });
      }
      if (req.method === "PUT" && action === "volume") {
        const body = await readBody(req);
        const cmd: { volume?: number; mute?: boolean } = {};
        if (typeof body.volume === "number" && Number.isFinite(body.volume)) cmd.volume = Math.min(100, Math.max(0, Math.round(body.volume)));
        if (typeof body.mute === "boolean") cmd.mute = body.mute;
        if (!Object.keys(cmd).length) return json(res, 400, { error: "Send volume (0–100) eller mute (true/false)" });
        sonosThrottle.submit(`${kind}/${id}`, cmd, (b) =>
          kind === "group" ? sonos.setGroupVolume(id, b as typeof cmd) : sonos.setPlayerVolume(id, b as typeof cmd),
        );
        return json(res, 202, { ok: true });
      }
      return json(res, 405, { error: "Ikke tillatt" });
    }

    // Verisure: bare lesing. Det eneste dashbordet kan gjøre, er å fullføre innloggingen med engangskode.
    if (url.pathname.startsWith("/api/verisure/")) {
      if (!verisure) return json(res, 404, { error: "Verisure er ikke satt opp" });
      if (req.method === "POST" && url.pathname === "/api/verisure/mfa/request") {
        await verisure.requestMfa();
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/verisure/mfa/validate") {
        const body = await readBody(req);
        const code = typeof body.code === "string" ? body.code.replace(/\s/g, "") : "";
        if (!/^\d{4,8}$/.test(code)) return json(res, 400, { error: "Skriv inn koden du fikk (bare tall)" });
        await verisure.validateMfa(code);
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/verisure/history") {
        const hours = Math.min(24 * 400, Math.max(1, Math.round(Number(url.searchParams.get("hours")) || 24)));
        const points = Math.min(500, Math.max(10, Math.round(Number(url.searchParams.get("points")) || 300)));
        const id = url.searchParams.get("id") ?? undefined;
        return json(res, 200, { since: verisure.history.since, series: verisure.history.query(hours, points, id) });
      }
      if (req.method === "POST" && url.pathname === "/api/verisure/refresh") {
        verisure.poll();
        return json(res, 202, { ok: true });
      }
      return json(res, 404, { error: "Ukjent adresse" });
    }

    // Roborock: innlogging med kode på e-post, deretter styring på hjemmenettet.
    if (url.pathname === "/api/roborock" || url.pathname.startsWith("/api/roborock/")) {
      if (!roborock) return json(res, 404, { error: "Roborock er skrudd av" });
      if (req.method === "GET" && url.pathname === "/api/roborock") return json(res, 200, roborock.state);
      const mapPath = url.pathname.match(/^\/api\/roborock\/([\w-]{6,64})\/map$/);
      if (req.method === "GET" && mapPath) {
        const m = roborock.map(mapPath[1]);
        return m ? json(res, 200, m) : json(res, 404, { error: "Ingen kart ennå" });
      }
      if (req.method !== "POST") return json(res, 405, { error: "Ikke tillatt" });
      const body = await readBody(req);
      try {
        if (url.pathname === "/api/roborock/code") {
          const email = typeof body.email === "string" ? body.email.trim() : "";
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 400, { error: "Skriv inn e-posten du bruker i Roborock-appen" });
          await roborock.sendCode(email);
          return json(res, 200, { ok: true });
        }
        if (url.pathname === "/api/roborock/login") {
          const code = typeof body.code === "string" ? body.code.replace(/\s/g, "") : "";
          if (!/^\d{4,8}$/.test(code)) return json(res, 400, { error: "Skriv inn koden fra e-posten (bare tall)" });
          await roborock.login(code);
          return json(res, 200, { ok: true });
        }
        if (url.pathname === "/api/roborock/refresh") {
          roborock.refresh().catch((err) => console.error("Roborock:", err.message));
          return json(res, 202, { ok: true });
        }
        if (url.pathname === "/api/roborock/logout") {
          await roborock.logout();
          return json(res, 200, { ok: true });
        }
        const one = url.pathname.match(/^\/api\/roborock\/([\w-]{6,64})\/(command|ip)$/);
        if (one && one[2] === "ip") {
          const ip = typeof body.ip === "string" ? body.ip.trim() : "";
          if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return json(res, 400, { error: "Skriv IP-adressen som fire tall, for eksempel 192.168.68.50" });
          roborock.setIp(one[1], ip);
          return json(res, 200, { ok: true });
        }
        if (one) {
          await roborock.command(one[1], body);
          return json(res, 200, { ok: true });
        }
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
      return json(res, 404, { error: "Ukjent adresse" });
    }

    // Home Connect (tørketrommel): innlogging med kode, deretter bare visning.
    if (url.pathname === "/api/homeconnect" || url.pathname.startsWith("/api/homeconnect/")) {
      if (!homeconnect) return json(res, 404, { error: "Vaskerom er skrudd av" });
      if (req.method === "GET" && url.pathname === "/api/homeconnect") return json(res, 200, homeconnect.state);
      if (req.method === "GET" && url.pathname === "/api/homeconnect/history") return json(res, 200, homeconnect.history);
      if (req.method !== "POST") return json(res, 405, { error: "Bruk POST" });
      try {
        const body = await readBody(req);
        switch (url.pathname) {
          case "/api/homeconnect/login":
            await homeconnect.beginLogin(typeof body.clientId === "string" ? body.clientId : "", typeof body.clientSecret === "string" ? body.clientSecret : "");
            return json(res, 200, { ok: true });
          case "/api/homeconnect/cancel":
            homeconnect.cancelLogin();
            return json(res, 200, { ok: true });
          case "/api/homeconnect/logout":
            await homeconnect.logout();
            return json(res, 200, { ok: true });
          case "/api/homeconnect/notify":
            await homeconnect.setNotify(body as Record<string, boolean>);
            return json(res, 200, { ok: true });
          case "/api/homeconnect/test":
            await homeconnect.testNotification();
            return json(res, 200, { ok: true });
          case "/api/homeconnect/dismiss":
            await homeconnect.dismiss(typeof body.haId === "string" ? body.haId : "");
            return json(res, 200, { ok: true });
        }
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
      return json(res, 404, { error: "Ukjent adresse" });
    }

    if (req.method === "GET" && url.pathname === "/api/weather") {
      if (!weather?.configured) return json(res, 200, { available: false, configured: false });
      return json(res, 200, { configured: true, ...(await weather.state()) });
    }

    if (req.method === "GET" && url.pathname === "/api/waste") {
      if (!waste?.configured) return json(res, 200, { configured: false, available: false, pickups: [] });
      return json(res, 200, await waste.state());
    }

    if (url.pathname === "/api/photos" || url.pathname.startsWith("/api/photos/")) {
      if (!photos) return json(res, 404, { error: "Bilder er skrudd av" });
      if (req.method === "GET" && url.pathname === "/api/photos") return json(res, 200, photos.state);
      if (req.method === "GET" && url.pathname === "/api/photos/list") {
        const folder = url.searchParams.get("folder") || undefined;
        const day = url.searchParams.get("day") || undefined;
        if (day && !/^\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: "day må være MM-DD" });
        return json(res, 200, photos.list(folder, day));
      }
      if (req.method === "POST" && url.pathname === "/api/photos/rescan") {
        await photos.scan();
        return json(res, 200, photos.state);
      }
      const file = url.pathname.match(/^\/api\/photos\/file\/([\w-]{1,1400})$/);
      if (req.method === "GET" && file) {
        if (await photos.serve(file[1], req, res)) return;
        return json(res, 404, { error: "Fant ikke bildet" });
      }
      return json(res, 404, { error: "Ukjent adresse" });
    }

    if (url.pathname === "/api/timers" || url.pathname.startsWith("/api/timers/")) {
      if (!timers) return json(res, 404, { error: "Timere er ikke slått på" });
      if (req.method === "GET" && url.pathname === "/api/timers") return json(res, 200, timers.list());
      if (req.method === "POST" && url.pathname === "/api/timers") {
        try {
          return json(res, 201, timers.add(await readBody(req)));
        } catch (err) {
          return json(res, 400, { error: (err as Error).message });
        }
      }
      const one = url.pathname.match(/^\/api\/timers\/([0-9a-f-]{36})(\/extend)?$/);
      if (one && req.method === "PATCH" && !one[2]) {
        try {
          return json(res, 200, timers.update(one[1], await readBody(req)));
        } catch (err) {
          return json(res, 400, { error: (err as Error).message });
        }
      }
      if (one && req.method === "DELETE" && !one[2]) {
        return timers.remove(one[1]) ? json(res, 200, { ok: true }) : json(res, 404, { error: "Fant ikke timeren" });
      }
      if (one && req.method === "POST" && one[2]) {
        try {
          return json(res, 200, timers.extend(one[1], Number((await readBody(req)).seconds)));
        } catch (err) {
          return json(res, 400, { error: (err as Error).message });
        }
      }
      return json(res, 404, { error: "Ukjent adresse" });
    }

    if (req.method === "POST" && url.pathname === "/api/all-off") {
      // grouped_light som eies av bridge_home er «hele huset».
      const home = store.all().find((r) => r.type === "grouped_light" && r.owner?.rtype === "bridge_home");
      if (!home) return json(res, 404, { error: "Fant ikke gruppen for hele huset" });
      await client.put("grouped_light", home.id, { on: { on: false } });
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: "Ukjent adresse" });
  };

  const serveStatic = async (res: http.ServerResponse, url: URL) => {
    const rel = url.pathname === "/" ? "index.html" : url.pathname === "/kjokken" ? "kjokken.html" : decodeURIComponent(url.pathname.slice(1));
    const file = path.resolve(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Finnes ikke");
    }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const task = url.pathname.startsWith("/api/") ? handleApi(req, res, url) : serveStatic(res, url);
    task.catch((err: Error) => {
      console.error("Feil i webserveren:", err.message);
      if (!res.headersSent) json(res, 502, { error: err.message });
      else res.end();
    });
  });

  // Holder SSE-forbindelsene i live gjennom proxyer og NAT.
  const ping = setInterval(() => {
    for (const res of clients) res.write(": ping\n\n");
  }, 25_000);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "0.0.0.0", () => resolve());
  });

  return {
    broadcastEvents: (events) => {
      recent.push(...events);
      if (recent.length > 200) recent.splice(0, recent.length - 200);
      broadcast("hue", events);
    },
    broadcastSnapshot: () => broadcast("snapshot", snapshot()),
    broadcastSonos: (state) => broadcast("sonos", state),
    broadcastVerisure: (state) => broadcast("verisure", state),
    broadcastRoborock: (state) => broadcast("roborock", state),
    broadcastHomeConnect: (state) => broadcast("homeconnect", state),
    setBridgeStatus: (connected, reason = "") => {
      if (bridge.connected === connected && bridge.reason === reason) return;
      bridge = { connected, reason };
      broadcast("bridge", bridge);
    },
    close: () => {
      clearInterval(ping);
      groupThrottle.close();
      lightThrottle.close();
      sonosThrottle.close();
      for (const res of clients) res.end();
      server.close();
    },
  };
}
