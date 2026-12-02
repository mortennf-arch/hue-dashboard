// Felles for dashbordet og kjøkkenvisningen: fanen «Vaskerom» med tørketrommelen (Home Connect).
// Siden får tilstanden fra serveren (hendelsen «homeconnect») og kaller Vaskerom.update(state).
//
// Bare visning: hva den gjør, program, tørkegrad og hvor lenge det er igjen. Når den er ferdig,
// kommer et grønt banner øverst på siden uansett fane (Vaskerom.mountBanner), og et varsel på
// telefonen fra serveren. Banneret forsvinner med OK, eller når døra på maskinen åpnes.

(() => {
  const REMINDER_MS = 15 * 60 * 1000;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const svg = (d, size = 24, w = 1.8) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    dryer: (s) => svg('<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="13" r="4.5"/><path d="M7 6.5h2"/>', s),
    check: (s) => svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', s, 2.2),
    alert: (s) => svg('<path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>', s),
  };
  const clock = new Intl.DateTimeFormat("nb-NO", { hour: "2-digit", minute: "2-digit" });
  const hm = (ms) => (ms ? clock.format(new Date(ms)) : "");

  let root = null;
  let big = false;
  let bannerEl = null;
  let state = null;
  let busy = "";
  let message = { text: "", bad: false };
  let deferred = false;
  /** Alle turene, til statistikken. Hentes når antallet endrer seg. */
  let history = [];
  let historyFor = -1;

  // ---------- Tid ----------

  const minutesLeft = (a) => (a.finishAt ? Math.max(0, Math.ceil((a.finishAt - Date.now()) / 60000)) : null);

  function duration(min) {
    if (min == null) return "";
    if (min < 60) return `${min} min`;
    return `${Math.floor(min / 60)} t ${String(min % 60).padStart(2, "0")} min`;
  }

  function dayAndTime(ms) {
    const d = new Date(ms);
    const today = new Date();
    const yesterday = new Date(Date.now() - 86400000);
    const day = d.toDateString() === today.toDateString() ? "I dag" : d.toDateString() === yesterday.toDateString() ? "I går" : d.toLocaleDateString("nb-NO", { weekday: "short", day: "numeric", month: "short" });
    return `${day} ${clock.format(d)}`;
  }

  // ---------- Oppsett ----------

  function mount(el, opts = {}) {
    root = el;
    big = Boolean(opts.big);
    root.classList.add("vr", big ? "vr-big" : "vr-small");
    root.addEventListener("click", onClick);
    root.addEventListener("change", onChange);
    root.addEventListener("submit", onSubmit);
    root.addEventListener("focusout", () => {
      if (deferred) setTimeout(render, 0);
    });
    render();
    // Nedtellingen går videre på skjermen mellom oppdateringene fra serveren.
    setInterval(() => render(), 20_000);
  }

  function mountBanner(el) {
    bannerEl = el;
    bannerEl.addEventListener("click", onClick);
    renderBanner();
  }

  function update(next) {
    state = next;
    render();
    if (!big && state && state.runsRev !== historyFor) loadHistory(state.runsRev);
  }

  async function loadHistory(total) {
    historyFor = total;
    try {
      const res = await fetch("/api/homeconnect/history");
      if (res.ok) history = await res.json();
    } catch {
      historyFor = -1; // prøv igjen ved neste oppdatering
    }
    render();
  }

  async function post(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Feil ${res.status}`);
    return data;
  }

  async function run(key, url, body, done) {
    if (busy) return;
    busy = key;
    message = { text: "", bad: false };
    render(true);
    try {
      await post(url, body);
      if (done) message = { text: done, bad: false };
    } catch (err) {
      message = { text: err.message, bad: true };
    } finally {
      busy = "";
      render(true);
    }
  }

  function onClick(e) {
    const b = e.target.closest("button[data-act]");
    if (!b || b.disabled) return;
    switch (b.dataset.act) {
      case "dismiss":
        return run("dismiss", "/api/homeconnect/dismiss", { haId: b.dataset.ha });
      case "cancel":
        return run("cancel", "/api/homeconnect/cancel");
      case "test":
        return run("test", "/api/homeconnect/test", {}, "Testvarselet er sendt. Kom det fram på telefonen?");
      case "logout":
        if (confirm("Koble fra Home Connect? Du må logge inn på nytt for å se tørketrommelen igjen.")) run("logout", "/api/homeconnect/logout");
        return;
    }
  }

  function onChange(e) {
    const box = e.target.closest("input[data-notify]");
    if (!box) return;
    run(`n:${box.dataset.notify}`, "/api/homeconnect/notify", { [box.dataset.notify]: box.checked });
  }

  function onSubmit(e) {
    const f = e.target.closest("form[data-form='login']");
    if (!f) return;
    e.preventDefault();
    run("login", "/api/homeconnect/login", { clientId: f.elements.clientId.value, clientSecret: f.elements.clientSecret?.value ?? "" });
  }

  // ---------- Tegning ----------

  function render(force = false) {
    renderBanner();
    if (!root) return;
    // Ikke tegn på nytt mens noen skriver i et felt.
    if (!force && root.contains(document.activeElement) && document.activeElement.matches("input[type=text], input[type=password]")) {
      deferred = true;
      return;
    }
    deferred = false;
    root.innerHTML = body();
  }

  function body() {
    if (!state) return "";
    const msg = message.text ? `<p class="vr-msg ${message.bad ? "vr-bad" : "vr-good"}" role="status">${esc(message.text)}</p>` : "";
    if (state.status === "setup") return msg + setupCard();
    if (state.status === "waiting" && state.login) return msg + waitingCard();
    const list = state.appliances ?? [];
    if (!list.length) {
      const text = state.status === "error" ? state.reason : state.status === "connecting" ? "Kobler til Home Connect …" : "Fant ingen tørketrommel eller vaskemaskin på Home Connect-kontoen.";
      return `${msg}<section class="vr-card vr-empty"><h2>Vaskerom</h2><p class="${state.status === "error" ? "vr-bad" : "vr-muted"}">${esc(text)}</p>${big ? "" : footer()}</section>`;
    }
    const cards = list.map(applianceCard).join("");
    const problem = state.status === "error" && state.reason ? `<p class="vr-msg vr-bad" role="status">${esc(state.reason)}</p>` : "";
    if (big) return `${msg}${problem}<div class="vr-stack">${cards}</div>`;
    return `${msg}${problem}<div class="vr-layout"><div class="vr-stack">${cards}${statsCard()}</div><div class="vr-side">${runsCard()}${notifyCard()}${footer()}</div></div>`;
  }

  function setupCard() {
    const reason = state.reason ? `<p class="vr-bad" role="status">${esc(state.reason)}</p>` : "";
    return `<section class="vr-card vr-login">
      <div class="vr-head"><span class="vr-icon">${ICON.dryer(28)}</span><div class="vr-title"><h2>Koble til tørketrommelen</h2><span class="vr-muted">Via Home Connect, bare visning</span></div></div>
      ${reason}
      <ol class="vr-steps">
        <li>Lag en gratis konto på <a href="https://developer.home-connect.com" target="_blank" rel="noopener">developer.home-connect.com</a> med samme e-post som i Home Connect-appen.</li>
        <li>Under <b>Applications</b>, registrer en app med <b>OAuth Flow: Device Flow</b>. Skriv e-posten din under «Home Connect User Account for Testing», og la Redirect URI stå tom.</li>
        <li>Vent 15 minutter, og lim inn <b>Client ID</b> her.</li>
      </ol>
      <form data-form="login" class="vr-form">
        <label for="vr-client">Client ID</label>
        <div class="vr-row">
          <input id="vr-client" name="clientId" type="text" autocomplete="off" spellcheck="false" placeholder="${state.clientIdSet ? "Lagret. Lim inn en ny for å bytte" : "Lim inn Client ID"}">
          <button type="submit" class="vr-primary" ${busy === "login" ? "disabled" : ""}>Logg inn</button>
        </div>
        <details class="vr-details"><summary>Har du fått en Client Secret også?</summary>
          <label for="vr-secret">Client Secret (valgfritt)</label>
          <input id="vr-secret" name="clientSecret" type="password" autocomplete="off">
        </details>
      </form>
    </section>`;
  }

  function waitingCard() {
    const l = state.login;
    const left = Math.max(0, Math.round((l.expiresAt - Date.now()) / 60000));
    return `<section class="vr-card vr-login">
      <div class="vr-head"><span class="vr-icon">${ICON.dryer(28)}</span><div class="vr-title"><h2>Godkjenn tilgangen</h2><span class="vr-muted">Logg inn med Home Connect-kontoen din</span></div></div>
      <p>Åpne lenken og logg inn. Hvis den spør etter en kode, skriv denne:</p>
      <p class="vr-code">${esc(l.userCode)}</p>
      <p><a class="vr-primary vr-link" href="${esc(l.uriComplete)}" target="_blank" rel="noopener">Åpne Home Connect-innlogging</a></p>
      <p class="vr-muted">Venter på godkjenning … Koden gjelder i ${left} min til.</p>
      <p><button type="button" class="vr-btn" data-act="cancel">Avbryt</button></p>
    </section>`;
  }

  function ring(a, size) {
    const min = minutesLeft(a);
    const pct = a.progress ?? (a.startedAt && a.finishAt ? Math.min(100, Math.max(0, ((Date.now() - a.startedAt) / (a.finishAt - a.startedAt)) * 100)) : 0);
    const len = 2 * Math.PI * 94;
    const on = (len * pct) / 100;
    const label = min == null ? "Tid ukjent" : `${Math.round(pct)} prosent ferdig, ${min} minutter igjen`;
    return `<svg class="vr-ring" width="${size}" height="${size}" viewBox="0 0 220 220" role="img" aria-label="${esc(label)}">
      <circle cx="110" cy="110" r="94" fill="none" class="vr-ring-track" stroke-width="15"/>
      <circle cx="110" cy="110" r="94" fill="none" class="vr-ring-fill" stroke-width="15" stroke-linecap="round" stroke-dasharray="${on.toFixed(1)} ${len.toFixed(1)}" transform="rotate(-90 110 110)"/>
      <text x="110" y="106" text-anchor="middle" class="vr-ring-num">${min == null ? "–" : min >= 100 ? duration(min).replace(" min", "") : min}</text>
      <text x="110" y="136" text-anchor="middle" class="vr-ring-unit">${min != null && min >= 100 ? "igjen" : "min igjen"}</text>
    </svg>`;
  }

  function applianceCard(a) {
    const cls = { running: "vr-working", paused: "vr-working", delayed: "", finished: "vr-done", attention: "vr-attn", error: "vr-attn" }[a.phase] ?? "";
    const iconCls = a.phase === "running" ? "vr-on" : a.phase === "finished" ? "vr-ok" : "";
    const online = a.connected ? `<span class="vr-pill"><span class="vr-dot vr-dot-on"></span>Tilkoblet</span>` : `<span class="vr-pill"><span class="vr-dot"></span>Ikke på nett</span>`;
    const head = `<div class="vr-head"><span class="vr-icon ${iconCls}">${ICON.dryer(28)}</span><div class="vr-title"><h2>${esc(a.typeText)}</h2><span class="vr-muted">${esc([a.brand, a.name !== a.typeText ? a.name : ""].filter(Boolean).join(" · "))}</span></div>${big ? "" : online}</div>`;

    let now = "";
    const lines = [];
    let showRing = false;
    switch (a.phase) {
      case "running":
      case "paused": {
        showRing = true;
        now = a.stateText;
        if (a.finishAt) lines.push(`<span class="vr-big-line">Ferdig ca. kl. ${hm(a.finishAt)}</span>`);
        const bits = [a.startedAt ? `Startet ${hm(a.startedAt)}` : "", a.progress != null ? `${Math.round(a.progress)} % ferdig` : ""].filter(Boolean);
        if (bits.length) lines.push(`<span class="vr-muted">${esc(bits.join(" · "))}</span>`);
        break;
      }
      case "delayed":
        now = a.startAt ? `Starter kl. ${hm(a.startAt)}` : "Utsatt start";
        if (a.finishAt) lines.push(`<span class="vr-big-line">Ferdig ca. kl. ${hm(a.finishAt)}</span>`);
        break;
      case "finished": {
        now = a.finishedAt ? `Ferdig kl. ${hm(a.finishedAt)}` : "Ferdig";
        const late = a.finishedAt && Date.now() - a.finishedAt >= REMINDER_MS && a.door !== "open";
        lines.push(`<span class="vr-big-line">${late ? "Tøyet ligger fortsatt inne." : "Ta ut tøyet."}</span>`);
        lines.push(`<span class="vr-muted">Kortet går tilbake til «Klar» når døra åpnes.</span>`);
        break;
      }
      case "attention":
        now = "Sjekk maskinen";
        lines.push(`<span class="vr-big-line">Den har stoppet og venter på deg.</span>`, `<span class="vr-muted">For eksempel full vannbeholder eller tett lofilter.</span>`);
        break;
      case "error":
        now = "Feil på maskinen";
        lines.push(`<span class="vr-muted">Se displayet på maskinen eller Home Connect-appen.</span>`);
        break;
      case "offline":
        now = "Ikke på nett";
        lines.push(`<span class="vr-muted">Den er avslått, eller har mistet wifi.</span>`);
        break;
      default: {
        now = a.stateText || "Klar";
        const lastRun = (state.runs ?? []).find((r) => r.haId === a.haId && !r.aborted);
        lines.push(`<span class="vr-muted">${lastRun ? `Sist ferdig ${esc(dayAndTime(lastRun.end).toLowerCase())}` : "Ingen tur i gang."}</span>`);
      }
    }
    const label = big ? esc(a.typeText) : "Akkurat nå";
    const status = `<div class="vr-now"><span class="vr-label">${label}</span><span class="vr-state">${esc(now)}</span>${lines.join("")}</div>`;
    const hero = `<div class="vr-hero">${showRing ? ring(a, big ? 340 : 210) : ""}${status}</div>`;

    const facts = [];
    // Program og tørkegrad bare mens det er en tur på gang eller nettopp ferdig.
    const current = !["offline", "ready", "off"].includes(a.phase);
    if (a.program && current) facts.push(["Program", a.program]);
    if (a.target && current) facts.push(["Tørkegrad", a.target]);
    if (a.door && a.connected) facts.push(["Døra", { open: "Åpen", closed: "Lukket", locked: "Låst" }[a.door]]);
    const factsHtml = facts.length ? `<div class="vr-facts">${facts.map(([k, v]) => `<div class="vr-fact"><span class="vr-muted">${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}</div>` : "";
    const note = big && ["running", "paused", "delayed"].includes(a.phase) && state.notify?.banner ? `<p class="vr-muted">Du får beskjed her${state.notify.phone ? " og på telefonen" : ""} når den er ferdig.</p>` : "";
    const ok = a.phase === "finished" && !a.dismissed ? `<p><button type="button" class="vr-primary vr-okbtn" data-act="dismiss" data-ha="${esc(a.haId)}">OK, tøyet er tatt ut</button></p>` : "";
    return `<section class="vr-card ${cls}">${big ? "" : head}${hero}${factsHtml}${note}${ok}</section>`;
  }

  function notifyCard() {
    const n = state.notify ?? {};
    const box = (key, text, disabled = false) =>
      `<label class="vr-check"><input type="checkbox" data-notify="${key}" ${n[key] ? "checked" : ""} ${disabled || busy === `n:${key}` ? "disabled" : ""}><span>${text}</span></label>`;
    const nt = state.ntfy ?? {};
    const phoneHelp = n.phone
      ? `<div class="vr-ntfy"><p class="vr-muted">Installer appen <b>ntfy</b> på telefonen, trykk +, og abonner på emnet:</p>
          <p class="vr-topic"><code>${esc(nt.topic)}</code></p>
          ${nt.custom ? "" : `<p class="vr-muted">Emnet er tilfeldig laget, så ingen andre finner det. Server: ntfy.sh.</p>`}
          <p><button type="button" class="vr-btn" data-act="test" ${busy === "test" ? "disabled" : ""}>Send testvarsel</button></p></div>`
      : "";
    return `<section class="vr-card vr-side-card"><h2>Når den er ferdig</h2>
      ${box("banner", "Banner på dashbordet og nettbrettet")}
      ${box("phone", "Varsel på telefonen")}
      ${box("reminder", "Minn meg på det hvis døra ikke er åpnet etter 15 min", !n.phone)}
      ${phoneHelp}
      <p class="vr-muted vr-small">Nest-høyttaleren kommer senere.</p>
    </section>`;
  }

  function runsCard() {
    const runs = state.runs ?? [];
    const multi = new Set((state.appliances ?? []).map((a) => a.haId)).size > 1;
    const name = (id) => state.appliances.find((a) => a.haId === id)?.typeText ?? "";
    const rows = runs.slice(0, 6).map((r) => {
      const what = [multi ? name(r.haId) : "", r.program, r.target].filter(Boolean).join(", ") || "Ukjent program";
      const min = r.start ? Math.round((r.end - r.start) / 60000) : null;
      const price = r.cost != null ? ` · ${kr(r.cost)}` : "";
      return `<li><span>${esc(dayAndTime(r.start ?? r.end))} · ${esc(what)}${r.aborted ? " · avbrutt" : ""}</span><span class="vr-muted">${esc(duration(min) + price)}</span></li>`;
    });
    return `<section class="vr-card vr-side-card"><h2>Siste turer</h2>${rows.length ? `<ul class="vr-runs">${rows.join("")}</ul>` : `<p class="vr-muted">Turene vises her etter hvert.</p>`}</section>`;
  }

  // ---------- Statistikk ----------

  function weekStart(d) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x.getTime();
  }

  function sum(list) {
    const done = list.filter((r) => !r.aborted);
    const minutes = done.reduce((m, r) => m + (r.start ? Math.round((r.end - r.start) / 60000) : 0), 0);
    // Strømmen telles også for avbrutte turer: den ble jo brukt.
    const cost = list.reduce((c, r) => c + (r.cost ?? 0), 0);
    const kwh = list.reduce((c, r) => c + (r.kwh ?? 0), 0);
    const spotKnown = list.every((r) => r.cost == null || r.spotCost != null);
    const spot = spotKnown ? list.reduce((c, r) => c + (r.spotCost ?? 0), 0) : null;
    return { count: done.length, minutes, timed: done.filter((r) => r.start).length, cost, kwh, spot, priced: list.some((r) => r.cost != null) };
  }

  function hours(min) {
    if (!min) return "0 t";
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} t ${m} min` : `${h} t`;
  }

  const kr = (v) => `${v.toLocaleString("nb-NO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kr`;

  const turns = (n) => `${n} ${n === 1 ? "tur" : "turer"}`;

  function statsCard() {
    if (!history.length) return `<section class="vr-card vr-side-card"><h2>Statistikk</h2><p class="vr-muted">Statistikken fylles på etter hvert som tørketrommelen blir brukt.</p></section>`;
    const now = Date.now();
    const thisWeek = weekStart(now);
    const lastWeek = thisWeek - 7 * 86400000;
    const at = (r) => r.start ?? r.end;
    const week = sum(history.filter((r) => at(r) >= thisWeek));
    const prev = sum(history.filter((r) => at(r) >= lastWeek && at(r) < thisWeek));
    const days30 = sum(history.filter((r) => at(r) >= now - 30 * 86400000));
    const all = sum(history);
    const aborted = history.filter((r) => r.aborted).length;
    const first = Math.min(...history.map(at));
    const avg = all.timed ? Math.round(all.minutes / all.timed) : null;
    // Mest brukte program og tørkegrad.
    const counts = new Map();
    for (const r of history) if (!r.aborted && r.program) counts.set(r.program, (counts.get(r.program) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
    const row = (label, v) =>
      `<li><span>${esc(label)}</span><span><b>${esc(turns(v.count))}</b><span class="vr-muted"> · ${esc(hours(v.minutes))}${v.priced ? ` · ${esc(kr(v.cost))}` : ""}</span></span></li>`;
    const since = new Date(first).toLocaleDateString("nb-NO", { day: "numeric", month: "long", year: "numeric" });
    return `<section class="vr-card vr-side-card"><h2>Statistikk</h2>
      <ul class="vr-runs vr-stats">
        ${row("Denne uka", week)}
        ${row("Forrige uke", prev)}
        ${row("Siste 30 dager", days30)}
        ${avg != null ? `<li><span>Snitt per tur</span><b>${esc(hours(avg))}</b></li>` : ""}
      </ul>
      ${days30.priced ? `<p class="vr-muted vr-small">Strøm siste 30 dager: ca. ${esc(days30.kwh.toLocaleString("nb-NO", { maximumFractionDigits: 1 }))} kWh, ${esc(kr(days30.cost))} med Norgespris${days30.spot != null ? `. Med spotpris ville det vært ${esc(kr(days30.spot))}` : ""}. Uten nettleie, og forbruket er anslått ut fra energimerket.</p>` : ""}
      ${top.length ? `<h3 class="vr-subhead">Mest brukte program</h3><ul class="vr-runs vr-stats">${top.map(([p, n]) => `<li><span>${esc(p)}</span><b>${esc(turns(n))}</b></li>`).join("")}</ul>` : ""}
      <p class="vr-muted vr-small">${esc(turns(all.count))} og ${esc(hours(all.minutes))} siden ${esc(since)}${aborted ? `, ${aborted} avbrutt` : ""}.</p>
    </section>`;
  }

  const footer = () => `<p class="vr-footer"><button type="button" class="vr-link-btn" data-act="logout">Koble fra Home Connect</button></p>`;

  // ---------- Banneret ----------

  function renderBanner() {
    if (!bannerEl) return;
    const done = state?.notify?.banner ? (state.appliances ?? []).filter((a) => a.phase === "finished" && !a.dismissed) : [];
    bannerEl.hidden = !done.length;
    if (!done.length) {
      bannerEl.innerHTML = "";
      return;
    }
    bannerEl.innerHTML = done
      .map((a) => {
        const late = a.finishedAt && Date.now() - a.finishedAt >= REMINDER_MS;
        const title = late ? `Tøyet ligger fortsatt i ${a.typeText.toLowerCase()}en` : `${a.typeText}en er ferdig`;
        const detail = late
          ? `Ferdig kl. ${hm(a.finishedAt)}. Døra er ikke åpnet.`
          : `${a.program ? `${a.program} · ` : ""}ferdig kl. ${hm(a.finishedAt)}. Ta ut tøyet.`;
        return `<div class="vr-banner ${late ? "vr-banner-late" : ""}" role="status">
          <span class="vr-banner-icon">${ICON.check(28)}</span>
          <div class="vr-banner-text"><strong>${esc(title)}</strong><span>${esc(detail)}</span></div>
          <button type="button" class="vr-banner-ok" data-act="dismiss" data-ha="${esc(a.haId)}">OK</button>
        </div>`;
      })
      .join("");
  }

  // ---------- Status under fanen ----------

  function tabStatus(s) {
    if (!s) return { text: "", kind: "" };
    if (s.status === "setup" || s.status === "waiting") return { text: "Ikke koblet til", kind: "" };
    const list = s.appliances ?? [];
    if (!list.length) return { text: s.status === "error" ? "Feil" : "", kind: s.status === "error" ? "alert" : "" };
    // Den mest interessante maskinen bestemmer.
    const order = ["attention", "error", "finished", "running", "paused", "delayed", "ready", "off", "offline"];
    const a = [...list].sort((x, y) => order.indexOf(x.phase) - order.indexOf(y.phase))[0];
    const min = minutesLeft(a);
    switch (a.phase) {
      case "attention":
      case "error":
        return { text: "Sjekk", kind: "alert", short: "sjekk" };
      case "finished":
        return { text: "Ferdig!", kind: "good", short: "ferdig" };
      case "running":
        return { text: `${a.stateText}${min != null ? ` · ${duration(min)}` : ""}`, kind: "active", short: min != null ? duration(min) : "i gang" };
      case "paused":
        return { text: "Pause", kind: "active", short: "pause" };
      case "delayed":
        return { text: a.startAt ? `Starter ${hm(a.startAt)}` : "Utsatt start", kind: "", short: a.startAt ? hm(a.startAt) : "" };
      case "offline":
        return { text: "Ikke på nett", kind: "", short: "" };
      default:
        return { text: a.stateText || "Klar", kind: "", short: "" };
    }
  }

  window.Vaskerom = { mount, mountBanner, update, tabStatus };
})();
