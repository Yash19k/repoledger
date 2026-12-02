/* RepoLedger admin console: pages. */
(() => {
  "use strict";

  const { App, h, icon, api, toast, modal, act, fmt, pct, ms, duration, bytes, ago, when, timeEl, tz, avatar } = window.RLA;
  const { pageHead, panel, delta, kpis, status, kv, bars, checks, whoCell, dataTable, chart, line, bar, legend, color, COLORS, localHour, navCount } = window.RLA;

  const canWrite = () => App.me && App.me.can_write;
  const isOwner = () => App.me && App.me.is_owner;

  const refreshBtn = () => h("button", { class: "btn btn-secondary btn-sm", type: "button", onclick: () => App.rerender() }, icon("refresh", 14), "Refresh");
  const updatedNow = () => h("span", { class: "updated" }, `Updated ${new Date().toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}`);

  /** A button that does something through the API (hidden for read-only roles). */
  function actionBtn(label, fn, { iconName, danger, kind = "secondary", size = "btn-xs", success, confirm: conf, title } = {}) {
    if (!canWrite()) return null;
    const btn = h(
      "button",
      { class: `btn ${danger ? "btn-danger-ghost" : `btn-${kind}`} ${size}`, type: "button", title: title || null },
      iconName ? icon(iconName, 14) : null,
      label
    );
    btn.addEventListener("click", async () => {
      if (conf) {
        const ok = await modal({ title: conf.title, body: conf.body, confirm: conf.confirm || label, danger });
        if (!ok) return;
      }
      act(btn, fn, { success });
    });
    return btn;
  }

  const TRIGGERS = { schedule: "Schedule", admin: "Admin", user: "User", signin: "Sign-in", resume: "Continued", "collect-all": "Collect all", system: "System" };
  const TASK_NAMES = { collect: "Collect installation", "collect-all": "Collect everyone", maintenance: "Maintenance", lookup: "Public lookup" };
  const PAGE_NAMES = { landing: "Landing page", dashboard: "Dashboard", onboarding: "Onboarding", profile: "Public profile", "how-it-works": "How it works", deploy: "Deploy on AWS" };
  const ACTIONS = {
    "user.block": "Blocked user",
    "user.unblock": "Unblocked user",
    "user.role": "Changed role",
    "user.collect": "Started collection",
    "user.delete": "Deleted user",
    "user.session.revoke": "Ended a session",
    "user.sessions.revoke_all": "Signed user out everywhere",
    "installation.collect": "Started collection",
    "installation.reset": "Reset collection flag",
    "lookup.refresh": "Refreshed lookup",
    "lookup.delete": "Deleted cached lookup",
    "lookup.block": "Blocked username",
    "lookup.unblock": "Unblocked username",
    "job.run": "Ran job",
    "network.block": "Blocked network",
    "network.unblock": "Unblocked network",
    "settings.update": "Changed settings",
  };

  // =========================================================================
  // Overview
  // =========================================================================

  App.page("overview", async (view) => {
    const d = await api(`/overview?tz=${encodeURIComponent(tz())}`);
    const c = d.counts;
    const t = d.last24h ? d.last24h.totals : null;
    const p = d.last24h ? d.last24h.previous : null;
    navCount("errors", d.health.errors_24h, d.health.errors_24h > 0);
    navCount("users", c.users);

    const alerts = [];
    if (d.health.maintenance) alerts.push(h("div", { class: "banner warn" }, icon("alert"), h("div", {}, h("strong", {}, "Maintenance mode is on. "), "Sign-ins, lookups and “Collect now” are paused. ", h("a", { href: "#/settings", class: "text-link" }, "Settings"))));
    if (d.health.warnings.length) alerts.push(h("div", { class: "banner warn" }, icon("alert"), h("div", {}, h("strong", {}, "Configuration"), h("ul", {}, d.health.warnings.map((w) => h("li", {}, w))))));

    const s = d.last24h ? d.last24h.series : [];
    const x = s.map((r) => localHour(r.t));

    const lastAll = d.health.last_collect_all;
    const overdue = !lastAll || Date.now() - Date.parse(lastAll.at) > 7 * 3600 * 1000;
    const rate = d.health.github_public;

    view.append(
      pageHead("Overview", "How RepoLedger is doing right now.", updatedNow(), refreshBtn()),
      ...alerts,
      kpis([
        { label: "Users", value: fmt(c.users), sub: `${fmt(c.new_users_7d)} new · ${fmt(c.active_users_7d)} active this week` },
        { label: "Installations", value: fmt(c.installations), sub: c.collecting ? `${fmt(c.collecting)} collecting now` : c.suspended ? `${fmt(c.suspended)} suspended` : "All idle" },
        { label: "Repositories tracked", value: fmt(c.repos_tracked), sub: `${fmt(c.private_repos)} private` },
        { label: "Cached lookups", value: fmt(c.profiles), sub: c.lookups_running ? `${fmt(c.lookups_running)} running` : "None running" },
        { label: "Online now", value: fmt(d.live ? d.live.online : null), sub: d.live ? `${fmt(d.live.today.visitors)} visitors today` : null },
        { label: "Requests · 24 h", value: fmt(t && t.requests), sub: t ? delta(t.requests, p.requests, { label: "day before" }) : null },
        { label: "Server errors · 24 h", value: pct(t && t.error_rate, 2), sub: t ? `${fmt(t.errors_5xx)} of ${fmt(t.requests)} requests` : null },
        { label: "Latency p95 · 24 h", value: t && t.p95_ms ? `≤ ${ms(t.p95_ms)}` : "–", sub: t && t.avg_ms != null ? `${ms(t.avg_ms)} average` : null },
      ]),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Traffic",
          { meta: "Last 24 hours, by hour", tools: legend([["Page views", color(0)], ["Visitors", color(1)]]) },
          chart([line(x, s.map((r) => r.page_views), "Page views", color(0), { fill: true }), line(x, s.map((r) => r.visitors), "Visitors", color(1))], { hourly: true })
        ),
        panel(
          "Requests and errors",
          { meta: "Last 24 hours, by hour", tools: legend([["Requests", color(0), true], ["Server errors", COLORS.danger()]]) },
          chart([bar(x, s.map((r) => r.requests), "Requests", color(0)), line(x, s.map((r) => r.errors_5xx), "Server errors", COLORS.danger(), { yaxis: "y2", shape: "linear" })], { hourly: true, y2: true })
        )
      ),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Health",
          { meta: "Live checks" },
          checks([
            { name: "Database", ok: d.health.database_ms != null, tone: d.health.database_ms == null ? "danger" : null, detail: "DynamoDB round trip from this server", value: d.health.database_ms == null ? "down" : ms(d.health.database_ms) },
            {
              name: "Scheduled collection",
              ok: !overdue && (!lastAll || lastAll.ok),
              tone: lastAll && !lastAll.ok ? "danger" : null,
              detail: lastAll ? `Last run ${ago(lastAll.at)}${lastAll.ok ? "" : ` failed: ${lastAll.error || "unknown error"}`}` : "No run recorded yet (runs every 6 hours)",
              value: lastAll ? ms(lastAll.ms) : null,
            },
            { name: "Collection freshness", ok: !c.stale, detail: c.stale ? `${fmt(c.stale)} installation(s) not collected in 12+ hours` : c.last_collected_at ? `Latest collection ${ago(c.last_collected_at)}` : "Nothing collected yet" },
            {
              name: "GitHub lookup budget",
              ok: rate.token && (rate.remaining == null || rate.remaining > 500),
              detail: rate.token ? "Requests left this hour for public lookups" : "No lookup token: GitHub allows 60 requests an hour",
              value: rate.remaining != null ? `${fmt(rate.remaining)} / ${fmt(rate.limit)}` : "not used yet",
            },
            { name: "GitHub App", ok: d.health.app_configured, tone: d.health.app_configured ? null : "danger", detail: d.health.app_configured ? "Sign-in and collection are configured" : "Not configured: sign-in and collection are off" },
            { name: "Server errors", ok: !d.health.errors_24h, detail: "Unhandled errors in the last 24 hours", value: fmt(d.health.errors_24h) },
          ]),
          h("p", { class: "fine" }, h("a", { class: "text-link", href: "#/system" }, "System details"))
        ),
        panel("Recent activity", { meta: "Admin actions, jobs and errors" }, activityFeed(d.recent))
      )
    );
  });

  function activityFeed(recent) {
    const items = [
      ...recent.audit.map((a) => ({ at: a.at, ic: "audit", tone: "accent", text: `${ACTIONS[a.action] || a.action}${a.detail ? `: ${a.detail}` : ""}`, by: `by @${a.actor_login}` })),
      ...recent.tasks.map((t) => ({ at: t.at, ic: "jobs", tone: t.ok ? "ok" : "danger", text: `${TASK_NAMES[t.type] || t.type} ${t.ok ? "finished" : "failed"}${t.detail ? ` (${t.detail})` : ""}`, by: `${TRIGGERS[t.trigger] || t.trigger} · ${ms(t.ms)}` })),
      ...recent.errors.map((e) => ({ at: e.at, ic: "errors", tone: "danger", text: e.message, by: `${e.source} · ${e.where}` })),
    ]
      .sort((a, b) => (a.at < b.at ? 1 : -1))
      .slice(0, 10);
    if (!items.length) return h("p", { class: "mono-dim" }, "Nothing yet.");
    return h(
      "ul",
      { class: "feed" },
      items.map((i) => h("li", {}, h("span", { class: `ic ${i.tone}` }, icon(i.ic, 14)), h("span", { class: "what" }, i.text, h("small", {}, i.by)), timeEl(i.at)))
    );
  }

  // =========================================================================
  // Analytics
  // =========================================================================

  const RANGES = [
    ["24h", "24 hours"],
    ["7d", "7 days"],
    ["30d", "30 days"],
    ["90d", "90 days"],
  ];
  let analyticsRange = "7d";
  try {
    analyticsRange = sessionStorage.getItem("rla-range") || "7d";
  } catch {
    /* ignore */
  }

  App.page("analytics", async (view) => {
    const range = analyticsRange;
    const [a, live] = await Promise.all([api(`/analytics?range=${range}&tz=${encodeURIComponent(tz())}`), api("/analytics/live").catch(() => null)]);
    const hourly = a.bucket === "hour";
    const x = a.series.map((r) => (hourly ? localHour(r.t) : r.t));
    const t = a.totals;
    const p = a.previous;
    const prevLabel = hourly ? "prev. 24 h" : `prev. ${range.replace("d", " d")}`;
    const s = (k) => a.series.map((r) => r[k]);

    const seg = h(
      "div",
      { class: "segmented", role: "radiogroup", "aria-label": "Period" },
      RANGES.map(([k, label]) =>
        h(
          "button",
          {
            type: "button",
            role: "radio",
            "aria-checked": String(k === range),
            onclick: () => {
              analyticsRange = k;
              try {
                sessionStorage.setItem("rla-range", k);
              } catch {
                /* ignore */
              }
              App.rerender();
            },
          },
          label
        )
      )
    );

    const liveBox = h("div");
    const drawLive = (l) => {
      if (!l) return liveBox.replaceChildren();
      liveBox.replaceChildren(
        panel(
          "Right now",
          {
            meta: `Refreshes every 15 seconds · ${new Date(l.at).toLocaleTimeString("en-US")}`,
            tools: h("span", { class: "online" }, h("span", { class: "pulse", "aria-hidden": "true" }), h("strong", {}, fmt(l.online)), l.online === 1 ? "visitor online" : "visitors online"),
          },
          h(
            "div",
            { class: "grid grid-3", style: { marginBottom: "0" } },
            h("div", {}, h("p", { class: "label" }, "Pages being viewed"), bars(l.pages.map((x) => ({ ...x, name: PAGE_NAMES[x.name] || x.name })), { empty: "Nobody is on the site." })),
            h(
              "div",
              { class: "span-2" },
              h("p", { class: "label" }, "Online visitors"),
              l.visitors.length
                ? h(
                    "div",
                    { class: "dt-scroll" },
                    h(
                      "table",
                      {},
                      h("thead", {}, h("tr", {}, ["Page", "Device", "Came from", "On site", "Signed in"].map((c) => h("th", {}, c)))),
                      h(
                        "tbody",
                        {},
                        l.visitors.slice(0, 12).map((v) =>
                          h(
                            "tr",
                            {},
                            h("td", {}, PAGE_NAMES[v.page] || v.page),
                            h("td", {}, `${v.browser} · ${v.os} · ${v.device}`),
                            h("td", {}, v.ref || "Direct"),
                            h("td", { class: "num" }, duration((Date.now() - v.since) / 1000)),
                            h("td", {}, v.signed_in ? status("ok", "Yes") : status("muted", "No"))
                          )
                        )
                      )
                    )
                  )
                : h("p", { class: "mono-dim" }, "Nobody is on the site right now.")
            )
          ),
          h(
            "p",
            { class: "fine" },
            `Today so far: ${fmt(l.today.visitors)} visitors · ${fmt(l.today.page_views)} page views · ${fmt(l.today.signins)} sign-ins · ${fmt(l.today.lookups)} lookups${
              l.lookups_running && l.lookups_running.length ? ` · ${l.lookups_running.length} lookup(s) running` : ""
            }${l.collecting && l.collecting.length ? ` · ${l.collecting.length} collection(s) running` : ""}`
          )
        )
      );
    };
    drawLive(live);
    App.every(15000, async () => drawLive(await api("/analytics/live").catch(() => null)));

    const pagesPerVisit = t.visitors ? t.page_views / t.visitors : null;
    const prevPagesPerVisit = p.visitors ? p.page_views / p.visitors : null;
    const colRate = t.collections_ok + t.collections_failed ? t.collections_ok / (t.collections_ok + t.collections_failed) : null;

    view.append(
      pageHead("Analytics", `Visitors, usage and reliability · times in ${a.tz}`, seg, refreshBtn()),
      liveBox,
      h("h2", { class: "label", style: { margin: "4px 0 8px" } }, "Audience"),
      kpis([
        { label: "Visitors", value: fmt(t.visitors), sub: delta(t.visitors, p.visitors, { label: prevLabel }) },
        { label: "Page views", value: fmt(t.page_views), sub: delta(t.page_views, p.page_views, { label: prevLabel }) },
        { label: "Pages per visit", value: pagesPerVisit == null ? "–" : pagesPerVisit.toFixed(1), sub: delta(pagesPerVisit, prevPagesPerVisit, { label: prevLabel }) },
        { label: "Average time on site", value: t.visitors ? duration(t.avg_secs) : "–", sub: delta(t.avg_secs, p.avg_secs, { label: prevLabel }) },
        { label: "Bounce rate", value: pct(t.bounce_rate, 0), sub: delta(t.bounce_rate, p.bounce_rate, { goodWhenUp: false, label: prevLabel }), title: "Visitors who saw one page for under 15 seconds" },
        { label: "New visitors", value: fmt(t.new_visitors), sub: t.visitors ? `${pct(t.new_visitors / t.visitors, 0)} of visitors` : null },
      ]),
      h("h2", { class: "label", style: { margin: "4px 0 8px" } }, "Product"),
      kpis([
        { label: "Active users", value: fmt(t.active_users), sub: `DAU ${fmt(a.active.dau)} · WAU ${fmt(a.active.wau)} · MAU ${fmt(a.active.mau)}`, title: "Signed-in users who used the dashboard" },
        { label: "Sign-ins", value: fmt(t.signins), sub: delta(t.signins, p.signins, { label: prevLabel }) },
        { label: "New users", value: fmt(t.signups), sub: `${fmt(a.users.total)} users in total` },
        { label: "Public lookups", value: fmt(t.lookups), sub: t.lookups_failed ? `${fmt(t.lookups_failed)} not found or failed` : delta(t.lookups, p.lookups, { label: prevLabel }) },
        { label: "Collections", value: fmt(t.collections_ok + t.collections_failed), sub: colRate == null ? "None in this period" : `${pct(colRate, 0)} succeeded · ${fmt(t.repos_collected)} repos` },
      ]),
      h("h2", { class: "label", style: { margin: "4px 0 8px" } }, "Reliability"),
      kpis([
        { label: "API requests", value: fmt(t.requests), sub: delta(t.requests, p.requests, { label: prevLabel }) },
        { label: "Server error rate", value: pct(t.error_rate, 2), sub: `${fmt(t.errors_5xx)} errors (5xx)` },
        { label: "Client errors", value: fmt(t.errors_4xx), sub: `${fmt(t.rate_limited)} rate-limited (429)` },
        { label: "Latency p50", value: t.p50_ms ? `≤ ${ms(t.p50_ms)}` : "–", sub: t.avg_ms != null ? `${ms(t.avg_ms)} average` : null },
        { label: "Latency p95", value: t.p95_ms ? `≤ ${ms(t.p95_ms)}` : "–", sub: delta(t.p95_ms, p.p95_ms, { goodWhenUp: false, label: prevLabel }) },
        { label: "Background tasks", value: fmt(t.tasks_ok + t.tasks_failed), sub: t.tasks_failed ? `${fmt(t.tasks_failed)} failed` : "None failed" },
      ]),

      h(
        "div",
        { class: "stack" },
        panel(
          "Visitors and page views",
          { meta: hourly ? "By hour" : "By day", tools: legend([["Page views", color(0)], ["Visitors", color(1)], ["New visitors", color(2)]]) },
          chart([line(x, s("page_views"), "Page views", color(0), { fill: true }), line(x, s("visitors"), "Visitors", color(1)), line(x, s("new_visitors"), "New visitors", color(2), { dash: "dot" })], { hourly, size: "tall" })
        )
      ),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Active users",
          { meta: "Signed-in users who opened the dashboard", tools: legend([["Active users", color(4)]]) },
          chart([bar(x, s("active_users"), "Active users", color(4))], { hourly })
        ),
        panel("Total users", { meta: "Accounts over time", tools: legend([["Users", color(0)]]) }, chart([line(x, s("total_users"), "Users", color(0), { fill: true })], { hourly, empty: "No users yet." }))
      ),
      h(
        "div",
        { class: "grid grid-2" },
        panel("Sign-ins and new users", { tools: legend([["Sign-ins", color(0), true], ["New users", color(2), true]]) }, chart([bar(x, s("signins"), "Sign-ins", color(0)), bar(x, s("signups"), "New users", color(2))], { hourly, barmode: "group" })),
        panel("Public lookups", { tools: legend([["Started", color(1), true], ["Not found or failed", COLORS.danger(), true]]) }, chart([bar(x, s("lookups"), "Started", color(1)), bar(x, s("lookups_failed"), "Not found or failed", COLORS.danger())], { hourly, barmode: "group" }))
      ),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Collections",
          { meta: "Installations collected", tools: legend([["Succeeded", COLORS.ok(), true], ["Failed", COLORS.danger(), true], ["Repos", color(0)]]) },
          chart([bar(x, s("collections_ok"), "Succeeded", COLORS.ok()), bar(x, s("collections_failed"), "Failed", COLORS.danger()), line(x, s("repos_collected"), "Repos", color(0), { yaxis: "y2" })], { hourly, barmode: "stack", y2: true })
        ),
        panel(
          "Requests and errors",
          { tools: legend([["Requests", color(0), true], ["Server errors", COLORS.danger()], ["Rate-limited", color(1)]]) },
          chart([bar(x, s("requests"), "Requests", color(0)), line(x, s("errors_5xx"), "Server errors", COLORS.danger(), { yaxis: "y2", shape: "linear" }), line(x, s("rate_limited"), "Rate-limited", color(1), { yaxis: "y2", dash: "dot", shape: "linear" })], { hourly, y2: true })
        )
      ),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Response time",
          { meta: "API and sign-in requests, ms", tools: legend([["Average", color(0)], ["p95", color(3)]]) },
          chart([line(x, s("avg_ms"), "Average", color(0)), line(x, s("p95_ms"), "p95", color(3), { dash: "dot" })], { hourly })
        ),
        panel("When people visit", { meta: `Page views by weekday and hour (${a.tz})` }, heatmap(a.heatmap))
      ),
      h(
        "div",
        { class: "grid grid-4" },
        panel("Top pages", {}, bars(a.pages.map((x) => ({ ...x, name: PAGE_NAMES[x.name] || x.name })))),
        panel("Entry pages", { meta: "Where visits start" }, bars(a.entry_pages.map((x) => ({ ...x, name: PAGE_NAMES[x.name] || x.name })))),
        panel("Referrers", { meta: "Sites that sent visitors" }, bars(a.referrers, { empty: "No referrals yet: most visits are direct." })),
        panel("Profiles viewed", { meta: "Public lookups opened" }, bars(a.profiles, { label: (x) => `@${x.name}`, href: (x) => `/u/${encodeURIComponent(x.name)}` }))
      ),
      h(
        "div",
        { class: "grid grid-4" },
        panel("Browsers", {}, bars(a.browsers)),
        panel("Operating systems", {}, bars(a.os)),
        panel("Devices", {}, bars(a.devices)),
        panel("Languages", { meta: "Browser language" }, bars(a.languages))
      ),
      panel(
        "API endpoints",
        { meta: "Busiest routes in this period", flush: true },
        dataTable({
          columns: [
            { key: "route", label: "Route", render: (r) => h("span", { class: "mono-dim", style: { color: "var(--text)" } }, r.route) },
            { key: "requests", label: "Requests", num: true, render: (r) => fmt(r.requests) },
            { key: "errors", label: "5xx", num: true, render: (r) => fmt(r.errors) },
            { key: "rate", label: "Error rate", num: true, sort: (r) => (r.requests ? r.errors / r.requests : 0), render: (r) => pct(r.requests ? r.errors / r.requests : null, 2) },
            { key: "avg_ms", label: "Average", num: true, render: (r) => ms(r.avg_ms) },
          ],
          rows: a.endpoints,
          search: (r) => r.route,
          searchPlaceholder: "Filter routes",
          empty: "No API requests in this period.",
          defaultSort: { key: "requests", desc: true },
          pageSize: 15,
          exportName: "endpoints",
        })
      ),
      h(
        "p",
        { class: "fine" },
        "Visitors are counted with a random id kept in the browser: no cookies, no IP addresses, nothing that identifies a person. Browsers that send “Do Not Track” or Global Privacy Control aren't counted. Latency percentiles are bucketed (≤ 50, 100, 250, 500 ms, 1, 2.5 s)."
      )
    );
  });

  function heatmap(z) {
    const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const hours = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}:00`);
    const c0 = window.RLA.isDark() ? "rgba(96,165,250,0.04)" : "rgba(37,99,235,0.03)";
    return chart(
      [
        {
          type: "heatmap",
          z,
          x: hours,
          y: days,
          colorscale: [
            [0, c0],
            [1, color(0)],
          ],
          showscale: false,
          xgap: 2,
          ygap: 2,
          hovertemplate: "%{y} %{x}: %{z:,} page views<extra></extra>",
        },
      ],
      { xDate: false, layout: { yaxis: { autorange: "reversed", fixedrange: true, showgrid: false, zeroline: false, automargin: true }, xaxis: { type: "category", fixedrange: true, showgrid: false, tickvals: ["00:00", "06:00", "12:00", "18:00"], automargin: true }, hovermode: "closest" } }
    );
  }

  // =========================================================================
  // Users
  // =========================================================================

  const roleLabel = (r) => (r ? h("span", { class: `role-tag ${r}` }, r) : h("span", { class: "mono-dim" }, "user"));

  App.page("users", async (view, params) => {
    if (params[0]) return userDetail(view, params[0]);
    const { users } = await api("/users");
    navCount("users", users.length);
    const now = Date.now();
    view.append(
      pageHead("Users", "Everyone who has signed in with GitHub.", refreshBtn()),
      kpis([
        { label: "Users", value: fmt(users.length) },
        { label: "Active this week", value: fmt(users.filter((u) => u.last_active_at && now - Date.parse(u.last_active_at) < 7 * 864e5).length) },
        { label: "Joined this month", value: fmt(users.filter((u) => u.created_at && now - Date.parse(u.created_at) < 30 * 864e5).length) },
        { label: "Signed in now", value: fmt(users.filter((u) => u.sessions > 0).length), sub: "Have a live session" },
        { label: "Blocked", value: fmt(users.filter((u) => u.blocked).length) },
      ]),
      dataTable({
        columns: [
          { key: "login", label: "User", render: (u) => whoCell(u), csv: (u) => u.login },
          { key: "id", label: "GitHub id", render: (u) => h("span", { class: "mono-dim" }, u.id) },
          { key: "admin_role", label: "Role", render: (u) => roleLabel(u.admin_role), sort: (u) => u.admin_role || "" },
          { key: "state", label: "Status", sort: (u) => (u.blocked ? "blocked" : u.suspended ? "suspended" : "active"), render: (u) => (u.blocked ? status("danger", "Blocked") : u.suspended ? status("warn", "Suspended on GitHub") : u.installations ? status("ok", "Active") : status("muted", "Not installed")) },
          { key: "repos", label: "Repos", num: true, render: (u) => fmt(u.repos) },
          { key: "sessions", label: "Sessions", num: true, render: (u) => fmt(u.sessions) },
          { key: "created_at", label: "Joined", render: (u) => timeEl(u.created_at) },
          { key: "last_active_at", label: "Last active", sort: (u) => u.last_active_at || u.last_login_at, render: (u) => timeEl(u.last_active_at || u.last_login_at) },
          { key: "last_collected_at", label: "Last collected", render: (u) => timeEl(u.last_collected_at) },
        ],
        rows: users,
        search: (u) => `${u.login} ${u.id}`,
        searchPlaceholder: "Search by username or id",
        filters: [
          {
            label: "All users",
            options: [
              { value: "active", label: "Active this week", test: (u) => u.last_active_at && now - Date.parse(u.last_active_at) < 7 * 864e5 },
              { value: "staff", label: "Admins and viewers", test: (u) => !!u.admin_role },
              { value: "blocked", label: "Blocked", test: (u) => u.blocked },
              { value: "noinstall", label: "Not installed", test: (u) => !u.installations },
              { value: "never", label: "Never collected", test: (u) => u.installations && !u.last_collected_at },
            ],
          },
        ],
        empty: "Nobody has signed in yet.",
        defaultSort: { key: "last_active_at", desc: true },
        exportName: "users",
        onRow: (u) => (location.hash = `#/users/${u.id}`),
      })
    );
  });

  async function userDetail(view, id) {
    const d = await api(`/users/${encodeURIComponent(id)}`);
    const u = d.user;
    App.crumbs([{ label: "Admin", href: "#/overview" }, { label: "Users", href: "#/users" }, { label: `@${u.login}` }]);
    document.title = `@${u.login} · RepoLedger admin`;
    const self = App.me.user.id === u.id;
    const owner = u.admin_role === "owner";

    const actions = [
      actionBtn("Collect now", () => api(`/users/${u.id}/collect`, { method: "POST" }), { iconName: "refresh", success: "Collection started.", size: "btn-sm" }),
      d.sessions.length
        ? actionBtn("Sign out everywhere", () => api(`/users/${u.id}/sessions/revoke`, { method: "POST", body: {} }), {
            iconName: "logout",
            size: "btn-sm",
            success: "All sessions ended.",
            confirm: { title: `Sign @${u.login} out everywhere?`, body: `Ends all ${d.sessions.length} session(s)${self ? ", including this one" : ""}. They can sign in again.`, confirm: "Sign out everywhere" },
          })
        : null,
      isOwner() && !owner
        ? actionBtn(
            "Change role",
            async () => {
              const v = await modal({
                title: `Role for @${u.login}`,
                body: "Admins can do everything in this console except change roles. Viewers can look but not change anything.",
                fields: [{ name: "role", label: "Role", type: "select", value: u.role || "", options: [{ value: "", label: "None (regular user)" }, { value: "viewer", label: "Viewer (read-only)" }, { value: "admin", label: "Admin" }] }],
                confirm: "Save role",
                onSubmit: (vals) => api(`/users/${u.id}/role`, { method: "POST", body: { role: vals.role || null } }),
              });
              if (!v) return false;
              toast("Role updated.");
            },
            { iconName: "lock", size: "btn-sm" }
          )
        : null,
      !self && !owner
        ? u.blocked
          ? actionBtn("Unblock", () => api(`/users/${u.id}/unblock`, { method: "POST", body: {} }), { iconName: "check", size: "btn-sm", success: "User unblocked." })
          : actionBtn(
              "Block",
              async () => {
                const v = await modal({
                  title: `Block @${u.login}?`,
                  body: "They're signed out at once and can't sign in again. Their installation isn't collected while blocked. Their data is kept.",
                  fields: [{ name: "reason", label: "Reason (only admins see this)", type: "text", placeholder: "e.g. abuse of public lookups" }],
                  confirm: "Block user",
                  danger: true,
                  onSubmit: (vals) => api(`/users/${u.id}/block`, { method: "POST", body: { reason: vals.reason } }),
                });
                if (!v) return false;
                toast("User blocked.");
              },
              { iconName: "ban", danger: true, size: "btn-sm" }
            )
        : null,
      !self && !owner
        ? actionBtn(
            "Delete user",
            async () => {
              const v = await modal({
                title: `Delete @${u.login}?`,
                body: "Uninstalls RepoLedger from their GitHub account and permanently deletes their stored traffic, statistics and sessions. This can't be undone.",
                fields: [{ name: "confirm", label: `Type ${u.login} to confirm`, type: "text", required: true }],
                confirm: "Delete everything",
                danger: true,
                onSubmit: (vals) => api(`/users/${u.id}/delete`, { method: "POST", body: { confirm: vals.confirm } }),
              });
              if (!v) return false;
              toast("User deleted.");
              location.hash = "#/users";
              return false;
            },
            { iconName: "trash", danger: true, size: "btn-sm" }
          )
        : null,
    ].filter(Boolean);

    const insts = d.installations.length
      ? d.installations.map((i) =>
          h(
            "div",
            { class: "inst" },
            h(
              "div",
              { class: "inst-row" },
              h("strong", {}, i.account_login),
              h("span", { class: "mono-dim" }, `#${i.id}`),
              instStatus(i),
              h("span", { class: "grow" }),
              h("span", { class: "mono-dim" }, `${fmt(i.repo_count)} repos · collected ${ago(i.last_collected_at)}`),
              h("a", { class: "btn btn-ghost btn-xs", href: i.manage_url, target: "_blank", rel: "noopener" }, icon("external", 13), "GitHub")
            ),
            i.repos.length
              ? h(
                  "ul",
                  { class: "repo-list" },
                  i.repos.map((r) => h("li", { title: r.repo }, r.private ? icon("lock", 12) : icon("installations", 12), h("span", {}, r.repo)))
                )
              : null
          )
        )
      : [h("p", { class: "mono-dim" }, "No installation: they signed in but haven't installed the GitHub App.")];

    view.append(
      h("a", { class: "back", href: "#/users" }, icon("back", 14), "All users"),
      h(
        "div",
        { class: "user-head" },
        u.avatar_url ? h("img", { src: avatar(u.avatar_url, 112), alt: "" }) : null,
        h(
          "div",
          {},
          h("h1", {}, `@${u.login}`),
          h(
            "div",
            { class: "facts" },
            h("span", {}, `GitHub id ${u.id}`),
            h("span", {}, roleLabel(u.admin_role)),
            u.blocked ? status("danger", `Blocked ${ago(u.blocked_at)}${u.blocked_reason ? `: ${u.blocked_reason}` : ""}`) : status("ok", "Active"),
            h("a", { class: "text-link", href: `https://github.com/${encodeURIComponent(u.login)}`, target: "_blank", rel: "noopener" }, "GitHub profile", icon("external", 12))
          )
        ),
        h("div", { class: "actions" }, actions)
      ),
      kpis([
        { label: "Joined", value: u.created_at ? new Date(u.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "–", sub: u.created_at ? `${new Date(u.created_at).getFullYear()} · ${ago(u.created_at)}` : null },
        { label: "Last sign-in", value: ago(u.last_login_at), sub: when(u.last_login_at) },
        { label: "Last active", value: ago(u.last_active_at), sub: u.last_active_at ? when(u.last_active_at) : "Hasn't used the dashboard" },
        { label: "Repositories", value: fmt(d.installations.reduce((a, i) => a + i.repo_count, 0)), sub: `${fmt(d.installations.reduce((a, i) => a + i.repos.filter((r) => r.private).length, 0))} private` },
        { label: "Live sessions", value: fmt(d.sessions.length) },
      ]),
      h(
        "div",
        { class: "grid grid-2" },
        panel("Installations", { meta: "Where the GitHub App is installed" }, insts),
        panel(
          "Sessions",
          { meta: "Browsers signed in as this user", flush: true },
          d.sessions.length
            ? h(
                "div",
                { class: "dt-scroll" },
                h(
                  "table",
                  {},
                  h("thead", {}, h("tr", {}, h("th", {}, "Device"), h("th", {}, "Signed in"), h("th", {}, "Expires"), h("th", {}, ""))),
                  h(
                    "tbody",
                    {},
                    d.sessions.map((s) =>
                      h(
                        "tr",
                        {},
                        h("td", {}, s.device || "Unknown browser", s.current ? h("span", { class: "mono-dim" }, " · this session") : null),
                        h("td", {}, timeEl(s.created_at)),
                        h("td", {}, s.expires_at ? when(s.expires_at, { time: false }) : "–"),
                        h(
                          "td",
                          { class: "num" },
                          actionBtn("End", () => api(`/users/${u.id}/sessions/revoke`, { method: "POST", body: { session: s.id } }), { success: "Session ended.", danger: true })
                        )
                      )
                    )
                  )
                )
              )
            : h("p", { class: "dt-empty" }, "Not signed in anywhere.")
        )
      ),
      panel(
        "Activity",
        { meta: "Admin actions on or by this user" },
        d.audit.length
          ? h(
              "ul",
              { class: "feed" },
              d.audit.map((a) => h("li", {}, h("span", { class: "ic accent" }, icon("audit", 14)), h("span", { class: "what" }, ACTIONS[a.action] || a.action, h("small", {}, [a.detail, `by @${a.actor_login}`].filter(Boolean).join(" · "))), timeEl(a.at)))
            )
          : h("p", { class: "mono-dim" }, "No admin actions yet.")
      )
    );
  }

  function instStatus(i) {
    if (i.suspended) return status("warn", "Suspended");
    if (i.collecting) return status("running", `Collecting since ${ago(i.collecting_since)}`);
    if (!i.last_collected_at) return status("muted", "Never collected");
    if (Date.now() - Date.parse(i.last_collected_at) > 12 * 3600 * 1000) return status("warn", "Stale");
    return status("ok", "Up to date");
  }

  // =========================================================================
  // Installations
  // =========================================================================

  App.page("installations", async (view) => {
    const { installations: rows } = await api("/installations");
    const stale = rows.filter((i) => !i.suspended && i.last_collected_at && Date.now() - Date.parse(i.last_collected_at) > 12 * 3600 * 1000);
    view.append(
      pageHead("Installations", "Accounts that installed the GitHub App, and how their collections are doing.", refreshBtn()),
      kpis([
        { label: "Installations", value: fmt(rows.length) },
        { label: "Repositories", value: fmt(rows.reduce((a, i) => a + (i.repo_count || 0), 0)) },
        { label: "Collecting now", value: fmt(rows.filter((i) => i.collecting).length) },
        { label: "Stale (12 h+)", value: fmt(stale.length) },
        { label: "Never collected", value: fmt(rows.filter((i) => !i.last_collected_at).length) },
        { label: "Suspended", value: fmt(rows.filter((i) => i.suspended).length) },
      ]),
      dataTable({
        columns: [
          { key: "account_login", label: "Account", render: (i) => h("span", { class: "who-cell" }, h("a", { href: `#/users/${i.account_id}` }, h("span", { class: "name" }, i.account_login)), h("span", { class: "mono-dim" }, `#${i.id}`)) },
          { key: "account_type", label: "Type" },
          { key: "state", label: "Status", sort: (i) => (i.suspended ? 0 : i.collecting ? 1 : i.last_collected_at ? 3 : 2), render: instStatus },
          { key: "repo_count", label: "Repos", num: true, render: (i) => fmt(i.repo_count) },
          { key: "last_collected_at", label: "Last collected", render: (i) => timeEl(i.last_collected_at) },
          { key: "created_at", label: "Installed", render: (i) => timeEl(i.created_at) },
          {
            key: "actions",
            label: "",
            nosort: true,
            nocsv: true,
            render: (i) =>
              h(
                "div",
                { class: "row-actions" },
                h(
                  "button",
                  {
                    class: "btn btn-ghost btn-xs",
                    type: "button",
                    onclick: async () => {
                      const { repos } = await api(`/installations/${i.id}/repos`);
                      modal({
                        title: `${i.account_login}: ${repos.length} repositories`,
                        body: repos.length ? h("div", { class: "scroll" }, h("ul", { class: "repo-list" }, repos.map((r) => h("li", { title: r.repo }, r.private ? icon("lock", 12) : icon("installations", 12), h("span", {}, r.repo))))) : "No repositories.",
                        confirm: "Close",
                        cancel: null,
                        wide: true,
                      });
                    },
                  },
                  "Repos"
                ),
                i.collecting
                  ? actionBtn("Reset", () => api(`/installations/${i.id}/reset`, { method: "POST", body: {} }), {
                      success: "Flag cleared.",
                      title: "Clear a stuck “collecting” flag",
                      confirm: { title: "Clear the “collecting” flag?", body: "Only do this if a collection is stuck: a running collection isn't stopped, it just won't show as running.", confirm: "Clear flag" },
                    })
                  : actionBtn("Collect", () => api(`/installations/${i.id}/collect`, { method: "POST", body: {} }), { iconName: "refresh", success: "Collection started." }),
                h("a", { class: "btn btn-ghost btn-xs icon-only", href: i.manage_url, target: "_blank", rel: "noopener", title: "Open on GitHub", "aria-label": "Open on GitHub" }, icon("external", 13))
              ),
          },
        ],
        rows,
        search: (i) => `${i.account_login} ${i.id}`,
        searchPlaceholder: "Search accounts",
        filters: [
          {
            label: "All statuses",
            options: [
              { value: "collecting", label: "Collecting", test: (i) => i.collecting },
              { value: "stale", label: "Stale", test: (i) => stale.includes(i) },
              { value: "never", label: "Never collected", test: (i) => !i.last_collected_at },
              { value: "suspended", label: "Suspended", test: (i) => i.suspended },
            ],
          },
        ],
        empty: "Nobody has installed the GitHub App yet.",
        defaultSort: { key: "account_login" },
        exportName: "installations",
      })
    );
    if (rows.some((i) => i.collecting)) App.every(10000, () => App.rerender());
  });

  // =========================================================================
  // Lookups
  // =========================================================================

  App.page("lookups", async (view) => {
    const d = await api("/lookups");
    const L = d.limits;
    const blockForm = canWrite()
      ? (() => {
          const login = h("input", { type: "text", placeholder: "username", maxlength: 39, spellcheck: "false", autocomplete: "off", "aria-label": "Username" });
          const reason = h("input", { type: "text", placeholder: "Reason (optional)", maxlength: 200, "aria-label": "Reason" });
          const btn = h("button", { class: "btn btn-secondary btn-sm", type: "submit" }, icon("ban", 14), "Block");
          return h(
            "form",
            {
              class: "inline-form",
              onsubmit: (e) => {
                e.preventDefault();
                const v = login.value.trim().replace(/^@/, "");
                if (!v) return;
                act(btn, () => api(`/lookups/${encodeURIComponent(v)}/block`, { method: "POST", body: { reason: reason.value } }), { success: `@${v} can't be looked up any more.` });
              },
            },
            h("label", { class: "field" }, h("span", {}, "Username"), login),
            h("label", { class: "field" }, h("span", {}, "Reason"), reason),
            btn
          );
        })()
      : null;

    view.append(
      pageHead("Public lookups", "Usernames looked up without signing in. Cached, refreshed in the background, deleted when nobody opens them.", refreshBtn()),
      kpis([
        { label: "Cached profiles", value: fmt(d.profiles.length), sub: `Keeps at most ${fmt(L.max_profiles)}` },
        { label: "Running now", value: fmt(d.running.length), sub: `At most ${fmt(L.concurrency)} at once` },
        { label: "Blocked usernames", value: fmt(d.blocked.length) },
        { label: "GitHub budget", value: d.github.remaining != null ? fmt(d.github.remaining) : "–", sub: d.github.token ? `of ${fmt(d.github.limit || 5000)} this hour` : "No token: 60 an hour" },
        { label: "Cache", value: `${L.cache_hours} h`, sub: `Unopened for ${L.ttl_days} days: deleted` },
      ]),
      d.running.length
        ? panel(
            "Running now",
            {},
            h(
              "ul",
              { class: "checks" },
              d.running.map((j) =>
                h(
                  "li",
                  {},
                  h("span", { class: "ic" }, status("running", "")),
                  h("span", {}, `@${j.login}`, h("span", { class: "detail" }, `Started ${ago(j.started_at)}`)),
                  h("span", { class: "val", style: { display: "flex", alignItems: "center", gap: "8px" } }, h("span", { class: "bar" }, h("span", { style: { width: `${j.total ? Math.round((j.done / j.total) * 100) : 5}%` } })), `${j.done}/${j.total || "?"}`)
                )
              )
            )
          )
        : null,
      h("div", { style: { height: d.running.length ? "16px" : "0" } }),
      dataTable({
        columns: [
          {
            key: "login",
            label: "Profile",
            render: (p) => h("span", { class: "who-cell" }, p.avatar_url ? h("img", { src: avatar(p.avatar_url, 48), alt: "", loading: "lazy" }) : null, h("span", {}, h("a", { href: `/u/${encodeURIComponent(p.login)}`, target: "_blank", rel: "noopener" }, h("span", { class: "name" }, `@${p.login}`)), p.name ? h("span", { class: "sub" }, p.name) : null)),
          },
          { key: "public_repos", label: "Public repos", num: true, render: (p) => fmt(p.public_repos) },
          { key: "fetched_at", label: "Refreshed", render: (p) => timeEl(p.fetched_at) },
          { key: "last_viewed_at", label: "Last opened", sort: (p) => p.last_viewed_at || p.fetched_at, render: (p) => timeEl(p.last_viewed_at || p.fetched_at) },
          {
            key: "expires",
            label: "Deleted in",
            sort: (p) => Date.parse(p.last_viewed_at || p.fetched_at || 0),
            render: (p) => {
              const seen = Date.parse(p.last_viewed_at || p.fetched_at || 0);
              const left = seen + L.ttl_days * 864e5 - Date.now();
              return h("span", { class: "mono-dim" }, seen ? (left > 0 ? duration(left / 1000).split(" ")[0] : "next run") : "–");
            },
          },
          {
            key: "actions",
            label: "",
            nosort: true,
            nocsv: true,
            render: (p) =>
              h(
                "div",
                { class: "row-actions" },
                actionBtn("Refresh", () => api(`/lookups/${encodeURIComponent(p.login)}/refresh`, { method: "POST", body: {} }), { success: `Refreshing @${p.login}.` }),
                actionBtn("Delete", () => api(`/lookups/${encodeURIComponent(p.login)}/delete`, { method: "POST", body: {} }), {
                  danger: true,
                  success: "Cached lookup deleted.",
                  confirm: { title: `Delete the cached lookup of @${p.login}?`, body: "Its public stats are removed. Anyone can look the username up again, which fetches it afresh.", confirm: "Delete" },
                }),
                actionBtn(
                  "Block",
                  async () => {
                    const v = await modal({
                      title: `Block lookups of @${p.login}?`,
                      body: "Deletes the cached lookup and stops anyone looking this username up again (for example when the owner asks to opt out).",
                      fields: [{ name: "reason", label: "Reason", type: "text", placeholder: "e.g. owner asked to opt out" }],
                      confirm: "Block username",
                      danger: true,
                      onSubmit: (vals) => api(`/lookups/${encodeURIComponent(p.login)}/block`, { method: "POST", body: { reason: vals.reason } }),
                    });
                    if (!v) return false;
                    toast("Username blocked.");
                  },
                  { danger: true }
                )
              ),
          },
        ],
        rows: d.profiles,
        search: (p) => `${p.login} ${p.name || ""}`,
        searchPlaceholder: "Search usernames",
        empty: "No lookups cached yet.",
        defaultSort: { key: "last_viewed_at", desc: true },
        exportName: "lookups",
      }),
      panel(
        "Blocked usernames",
        { meta: "These can't be looked up. Owners can still sign in and see their own data." },
        d.blocked.length
          ? h(
              "ul",
              { class: "checks" },
              d.blocked.map((b) =>
                h(
                  "li",
                  {},
                  h("span", { class: "ic danger" }, icon("ban", 16)),
                  h("span", {}, `@${b.login}`, h("span", { class: "detail" }, `${b.reason || "No reason given"} · by @${b.by || "?"} ${ago(b.at)}`)),
                  actionBtn("Unblock", () => api(`/lookups/${encodeURIComponent(b.login)}/unblock`, { method: "POST", body: {} }), { success: "Unblocked." }) || h("span")
                )
              )
            )
          : h("p", { class: "mono-dim" }, "No usernames are blocked."),
        blockForm ? h("div", { style: { marginTop: "14px" } }, blockForm) : null
      )
    );
    if (d.running.length) App.every(5000, () => App.rerender());
  });

  // =========================================================================
  // Jobs
  // =========================================================================

  let jobDays = 7;

  App.page("jobs", async (view) => {
    const d = await api(`/jobs?days=${jobDays}`);
    const failed = d.runs.filter((r) => !r.ok);
    const schedule = (s) => {
      const last = s.last;
      const everyMs = s.type === "collect-all" ? 6 * 3600e3 : 3600e3;
      const next = last ? Date.parse(last.at) + everyMs : null;
      return panel(
        TASK_NAMES[s.type],
        { meta: `Runs every ${s.every}`, tools: actionBtn("Run now", () => api("/jobs/run", { method: "POST", body: { type: s.type } }), { iconName: "play", success: "Started. It will show below when it finishes." }) },
        kv([
          ["Last run", last ? h("span", {}, timeEl(last.at), " · ", last.ok ? status("ok", "Succeeded") : status("danger", "Failed")) : "No run recorded yet"],
          ["Duration", last ? ms(last.ms) : null],
          ["Next run", next ? (next < Date.now() ? "Due now" : `in about ${duration((next - Date.now()) / 1000)}`) : "Within the next hour"],
          ["Result", last ? last.error || last.detail || "–" : null],
        ])
      );
    };

    const daysSel = h(
      "select",
      {
        "aria-label": "Period",
        onchange: (e) => {
          jobDays = Number(e.target.value);
          App.rerender();
        },
      },
      [1, 7, 30].map((n) => h("option", { value: n, selected: n === jobDays }, n === 1 ? "Last 24 hours" : `Last ${n} days`))
    );

    view.append(
      pageHead("Jobs", "Background work: scheduled collections, housekeeping, lookups and collections started by people.", daysSel, refreshBtn()),
      kpis([
        { label: "Runs", value: fmt(d.runs.length), sub: jobDays === 1 ? "Last 24 hours" : `Last ${jobDays} days` },
        { label: "Failed", value: fmt(failed.length), sub: d.runs.length ? `${pct(failed.length / d.runs.length, 1)} of runs` : null },
        { label: "Collections running", value: fmt(d.active.collecting.length) },
        { label: "Lookups running", value: fmt(d.active.lookups.length) },
        { label: "Worker", value: d.worker ? "Lambda" : "In-process", sub: d.worker || "Local development" },
      ]),
      h("div", { class: "grid grid-2" }, d.schedules.map(schedule)),
      d.active.collecting.length || d.active.lookups.length
        ? panel(
            "Running now",
            {},
            h(
              "ul",
              { class: "checks" },
              [
                ...d.active.collecting.map((c) => h("li", {}, h("span", { class: "ic" }, status("running", "")), h("span", {}, `Collecting ${c.account_login}`, h("span", { class: "detail" }, `installation #${c.id}`)), h("span", { class: "val" }, `since ${ago(c.since)}`))),
                ...d.active.lookups.map((j) => h("li", {}, h("span", { class: "ic" }, status("running", "")), h("span", {}, `Looking up @${j.login}`), h("span", { class: "val" }, `${j.done}/${j.total || "?"} repos`))),
              ]
            )
          )
        : null,
      h("div", { style: { height: "16px" } }),
      dataTable({
        columns: [
          { key: "at", label: "Finished", render: (r) => timeEl(r.at) },
          { key: "type", label: "Job", render: (r) => TASK_NAMES[r.type] || r.type },
          { key: "trigger", label: "Started by", render: (r) => TRIGGERS[r.trigger] || r.trigger },
          { key: "ok", label: "Result", sort: (r) => (r.ok ? 1 : 0), render: (r) => (r.ok ? status("ok", "Succeeded") : status("danger", "Failed")), csv: (r) => (r.ok ? "ok" : "failed") },
          { key: "ms", label: "Duration", num: true, render: (r) => ms(r.ms) },
          { key: "detail", label: "Details", cls: "wrap", render: (r) => h("span", {}, r.detail || "–", r.error ? h("span", { class: "sub", style: { color: "var(--danger)" } }, r.error) : null), csv: (r) => [r.detail, r.error].filter(Boolean).join(" | ") },
        ],
        rows: d.runs,
        search: (r) => `${r.type} ${r.detail || ""} ${r.error || ""}`,
        searchPlaceholder: "Search runs",
        filters: [
          { label: "All jobs", options: Object.entries(TASK_NAMES).map(([k, v]) => ({ value: k, label: v, test: (r) => r.type === k })) },
          { label: "Any result", options: [{ value: "ok", label: "Succeeded", test: (r) => r.ok }, { value: "fail", label: "Failed", test: (r) => !r.ok }] },
        ],
        empty: "No runs recorded in this period.",
        defaultSort: { key: "at", desc: true },
        exportName: "jobs",
      })
    );
    if (d.active.collecting.length || d.active.lookups.length) App.every(10000, () => App.rerender());
  });

  // =========================================================================
  // Errors
  // =========================================================================

  let errorDays = 7;

  App.page("errors", async (view) => {
    const { errors } = await api(`/errors?days=${errorDays}`);
    navCount("errors", errors.filter((e) => Date.now() - Date.parse(e.at) < 864e5).length, true);
    // Group identical problems: same place, same message once numbers and ids are blanked out.
    const groups = new Map();
    for (const e of errors) {
      const key = `${e.source}|${e.where}|${String(e.message).replace(/\d+/g, "#")}`;
      const g = groups.get(key) || { key, source: e.source, where: e.where, message: e.message, count: 0, first: e.at, last: e.at, sample: e };
      g.count++;
      if (e.at < g.first) g.first = e.at;
      if (e.at > g.last) {
        g.last = e.at;
        g.sample = e;
      }
      groups.set(key, g);
    }
    const byDay = new Map();
    for (const e of errors) {
      const d = new Date(e.at);
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const v = byDay.get(k) || { web: 0, worker: 0 };
      v[e.source === "worker" ? "worker" : "web"]++;
      byDay.set(k, v);
    }
    const dayKeys = Array.from({ length: errorDays }, (_, i) => {
      const d = new Date(Date.now() - (errorDays - 1 - i) * 864e5);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    });

    const daysSel = h(
      "select",
      {
        "aria-label": "Period",
        onchange: (e) => {
          errorDays = Number(e.target.value);
          App.rerender();
        },
      },
      [1, 7, 30].map((n) => h("option", { value: n, selected: n === errorDays }, n === 1 ? "Last 24 hours" : `Last ${n} days`))
    );

    view.append(
      pageHead("Errors", "Unhandled server errors and failed background tasks, grouped by cause. Kept for 30 days.", daysSel, refreshBtn()),
      kpis([
        { label: "Errors", value: fmt(errors.length) },
        { label: "Distinct issues", value: fmt(groups.size) },
        { label: "Web", value: fmt(errors.filter((e) => e.source === "web").length) },
        { label: "Worker", value: fmt(errors.filter((e) => e.source === "worker").length) },
        { label: "Latest", value: errors[0] ? ago(errors[0].at) : "None" },
      ]),
      errorDays > 1
        ? panel(
            "Errors per day",
            { tools: legend([["Web", COLORS.danger(), true], ["Worker", color(1), true]]) },
            chart([bar(dayKeys, dayKeys.map((k) => (byDay.get(k) || {}).web || 0), "Web", COLORS.danger()), bar(dayKeys, dayKeys.map((k) => (byDay.get(k) || {}).worker || 0), "Worker", color(1))], { barmode: "stack", size: "short", empty: "No errors in this period." })
          )
        : null,
      h("div", { style: { height: "16px" } }),
      dataTable({
        columns: [
          {
            key: "message",
            label: "Issue",
            cls: "wrap",
            render: (g) =>
              h(
                "details",
                { class: "issue" },
                h("summary", {}, h("strong", {}, g.message), h("span", { class: "sub" }, g.where)),
                g.sample.stack ? h("pre", { class: "stack" }, g.sample.stack) : h("p", { class: "mono-dim" }, "No stack trace.")
              ),
          },
          { key: "source", label: "Source", render: (g) => h("span", { class: "mono-dim" }, g.source) },
          { key: "count", label: "Events", num: true, render: (g) => fmt(g.count) },
          { key: "first", label: "First seen", render: (g) => timeEl(g.first) },
          { key: "last", label: "Last seen", render: (g) => timeEl(g.last) },
        ],
        rows: [...groups.values()],
        search: (g) => `${g.message} ${g.where}`,
        searchPlaceholder: "Search errors",
        filters: [{ label: "All sources", options: [{ value: "web", label: "Web", test: (g) => g.source === "web" }, { value: "worker", label: "Worker", test: (g) => g.source === "worker" }] }],
        empty: "No errors. Nice.",
        defaultSort: { key: "last", desc: true },
        exportName: "errors",
      })
    );
  });

  // =========================================================================
  // Security
  // =========================================================================

  App.page("security", async (view) => {
    const d = await api(`/security?tz=${encodeURIComponent(tz())}`);
    const blockForm = canWrite()
      ? (() => {
          const addr = h("input", { type: "text", placeholder: "203.0.113.7 or 2001:db8::1", maxlength: 60, spellcheck: "false", autocomplete: "off" });
          const hours = h("select", {}, [["1", "1 hour"], ["24", "24 hours"], ["168", "7 days"], ["720", "30 days"], ["0", "Permanently"]].map(([v, l]) => h("option", { value: v, selected: v === "24" }, l)));
          const reason = h("input", { type: "text", placeholder: "Reason (optional)", maxlength: 200 });
          const btn = h("button", { class: "btn btn-secondary btn-sm", type: "submit" }, icon("ban", 14), "Block");
          return h(
            "form",
            {
              class: "inline-form",
              onsubmit: (e) => {
                e.preventDefault();
                if (!addr.value.trim()) return;
                act(btn, () => api("/security/networks", { method: "POST", body: { network: addr.value.trim(), hours: Number(hours.value), reason: reason.value } }), { success: "Network blocked." });
              },
            },
            h("label", { class: "field" }, h("span", {}, "IP address"), addr),
            h("label", { class: "field", style: { flex: "0 0 140px" } }, h("span", {}, "For"), hours),
            h("label", { class: "field" }, h("span", {}, "Reason"), reason),
            btn
          );
        })()
      : null;

    const x = d.rate_limited.map((r) => r.t);
    view.append(
      pageHead("Security", "Access, blocks, rate limits and the protections in place.", refreshBtn()),
      kpis([
        { label: "Blocked networks", value: fmt(d.networks.length) },
        { label: "Blocked users", value: fmt(d.blocked_users.length) },
        { label: "Refused sign-ins · 7 d", value: fmt(d.signin_failures_7d), sub: "Failed, blocked or sign-ups closed" },
        { label: "Rate-limited · 7 d", value: fmt(d.rate_limited.reduce((a, r) => a + r.n, 0)), sub: "Requests answered 429" },
        { label: "Admin actions · 30 d", value: fmt(d.admin_actions_30d), sub: h("a", { class: "text-link", href: "#/audit" }, "Audit log") },
      ]),
      h(
        "div",
        { class: "grid grid-2" },
        panel("Protections", { meta: "Checked on this server" }, checks(d.checks.map((c) => ({ ...c, tone: c.ok ? null : "warn" })))),
        h(
          "div",
          { class: "stack", style: { marginBottom: "0" } },
          panel("Rate-limited requests", { meta: "Last 7 days" }, chart([bar(x, d.rate_limited.map((r) => r.n), "429 responses", color(1))], { size: "short", empty: "Nothing was rate-limited." })),
          panel(
            "Limits",
            {},
            kv([
              ["API requests", `${fmt(d.limits.api_per_min)} a minute per network`],
              ["New lookups", `${fmt(d.limits.lookups_per_hour)} an hour per network`],
              ["Sign-in attempts", `${fmt(d.limits.sign_in_per_min)} a minute per network`],
              ["Sessions last", `${d.limits.session_days} days`],
            ])
          )
        )
      ),
      panel(
        "Blocked networks",
        { meta: `Blocked networks get a 403 for every page. Your network: ${d.your_network}` },
        d.networks.length
          ? h(
              "ul",
              { class: "checks" },
              d.networks.map((n) =>
                h(
                  "li",
                  {},
                  h("span", { class: "ic danger" }, icon("ban", 16)),
                  h("span", {}, h("span", { class: "mono-dim", style: { color: "var(--text)" } }, n.network), h("span", { class: "detail" }, `${n.reason || "No reason given"} · by @${n.by || "?"} ${ago(n.at)} · ${n.expires_at ? `until ${when(n.expires_at)}` : "permanent"}`)),
                  actionBtn("Unblock", () => api("/security/networks/delete", { method: "POST", body: { network: n.network } }), { success: "Unblocked." }) || h("span")
                )
              )
            )
          : h("p", { class: "mono-dim" }, "No networks are blocked."),
        blockForm ? h("div", { style: { marginTop: "14px" } }, blockForm, h("p", { class: "fine" }, "IPv6 addresses block their whole /56 network, the same unit the rate limits use.")) : null
      ),
      h("div", { style: { height: "16px" } }),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Console access",
          { meta: "Owners come from ADMIN_USER_IDS; owners grant admin and viewer on a user's page" },
          d.admins.length
            ? h(
                "ul",
                { class: "feed" },
                d.admins.map((a) => h("li", {}, h("span", { class: "ic accent" }, icon("lock", 14)), h("span", { class: "what" }, whoCell(a), h("small", {}, `${a.role} · ${fmt(a.sessions)} session(s)`)), timeEl(a.last_active_at)))
              )
            : h("p", { class: "mono-dim" }, "No admins found.")
        ),
        panel(
          "Blocked users",
          {},
          d.blocked_users.length
            ? h(
                "ul",
                { class: "feed" },
                d.blocked_users.map((u) => h("li", {}, h("span", { class: "ic danger" }, icon("ban", 14)), h("span", { class: "what" }, h("a", { href: `#/users/${u.id}`, class: "text-link" }, `@${u.login}`), h("small", {}, u.reason || "No reason given")), timeEl(u.at)))
              )
            : h("p", { class: "mono-dim" }, "Nobody is blocked.")
        )
      )
    );
  });

  // =========================================================================
  // Audit log
  // =========================================================================

  let auditMonths = 3;

  App.page("audit", async (view) => {
    const { entries } = await api(`/audit?months=${auditMonths}`);
    const actions = [...new Set(entries.map((e) => e.action))].sort();
    const actors = [...new Set(entries.map((e) => e.actor_login))].sort();
    const monthsSel = h(
      "select",
      {
        "aria-label": "Period",
        onchange: (e) => {
          auditMonths = Number(e.target.value);
          App.rerender();
        },
      },
      [1, 3, 6, 12].map((n) => h("option", { value: n, selected: n === auditMonths }, n === 1 ? "This month" : `Last ${n} months`))
    );
    view.append(
      pageHead("Audit log", "Every change made in this console: who, what, when and from where. Kept for 400 days.", monthsSel, refreshBtn()),
      dataTable({
        columns: [
          { key: "at", label: "When", render: (e) => h("span", { title: when(e.at) }, when(e.at)), csv: (e) => e.at },
          { key: "actor_login", label: "Who", render: (e) => h("span", { class: "who-cell" }, h("span", { class: "name" }, `@${e.actor_login}`)) },
          { key: "action", label: "Action", render: (e) => h("span", {}, ACTIONS[e.action] || e.action, h("span", { class: "sub mono-dim" }, e.action)) },
          { key: "target", label: "Target", render: (e) => (e.target && e.target.startsWith("user:") ? h("a", { class: "text-link", href: `#/users/${e.target.slice(5)}` }, e.target) : h("span", { class: "mono-dim" }, e.target || "–")) },
          { key: "detail", label: "Details", cls: "wrap", render: (e) => e.detail || "–" },
          { key: "network", label: "From", render: (e) => h("span", {}, h("span", { class: "mono-dim" }, e.network || "–"), e.device ? h("span", { class: "sub" }, e.device) : null), csv: (e) => [e.network, e.device].filter(Boolean).join(" | ") },
        ],
        rows: entries,
        search: (e) => `${e.actor_login} ${e.action} ${e.target || ""} ${e.detail || ""} ${e.network || ""}`,
        searchPlaceholder: "Search the log",
        filters: [
          { label: "All actions", options: actions.map((a) => ({ value: a, label: ACTIONS[a] ? `${ACTIONS[a]} (${a})` : a, test: (e) => e.action === a })) },
          { label: "Everyone", options: actors.map((a) => ({ value: a, label: `@${a}`, test: (e) => e.actor_login === a })) },
        ],
        empty: "No admin actions recorded yet.",
        defaultSort: { key: "at", desc: true },
        pageSize: 50,
        exportName: "audit-log",
      })
    );
  });

  // =========================================================================
  // Settings
  // =========================================================================

  App.page("settings", async (view) => {
    const { settings: s } = await api("/settings");
    const ro = !canWrite();

    const save = (patch, msg) => act(null, () => api("/settings", { method: "POST", body: patch }), { success: msg });

    function switchRow(key, title, text, { danger, confirmOn } = {}) {
      const btn = h("button", { class: `switch${danger ? " danger" : ""}`, type: "button", role: "switch", "aria-checked": String(!!s[key]), "aria-label": title, disabled: ro });
      btn.addEventListener("click", async () => {
        const next = btn.getAttribute("aria-checked") !== "true";
        if (next && confirmOn) {
          const ok = await modal({ title: confirmOn.title, body: confirmOn.body, confirm: confirmOn.confirm, danger: true });
          if (!ok) return;
        }
        btn.disabled = true;
        save({ [key]: next }, `${title}: ${next ? "on" : "off"}.`);
      });
      return h("div", { class: "switch-row" }, h("div", { class: "text" }, h("h3", {}, title), h("p", {}, text)), btn);
    }

    const a = s.announcement || {};
    const text = h("textarea", { maxlength: 280, placeholder: "e.g. Collection is delayed today while GitHub's API is degraded.", disabled: ro }, a.text || "");
    const tone = h("select", { disabled: ro }, [["info", "Information"], ["warning", "Warning"]].map(([v, l]) => h("option", { value: v, selected: (a.tone || "info") === v }, l)));
    const untilVal = a.until ? new Date(Date.parse(a.until) - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
    const until = h("input", { type: "datetime-local", value: untilVal, disabled: ro });
    const preview = h("div", { class: `preview-banner ${a.tone === "warning" ? "warning" : ""}` });
    const drawPreview = () => {
      preview.className = `preview-banner ${tone.value === "warning" ? "warning" : ""}`;
      preview.textContent = text.value.trim() || "Your announcement appears here, at the top of every page.";
    };
    text.addEventListener("input", drawPreview);
    tone.addEventListener("change", drawPreview);
    drawPreview();

    const saveBtn = h("button", { class: "btn btn-primary btn-sm", type: "button", disabled: ro }, "Publish announcement");
    saveBtn.addEventListener("click", () => {
      if (!text.value.trim()) return toast("Write the announcement first.", "error");
      act(saveBtn, () => api("/settings", { method: "POST", body: { announcement: { text: text.value, tone: tone.value, until: until.value ? new Date(until.value).toISOString() : null } } }), { success: "Announcement published." });
    });
    const clearBtn = a.text
      ? h("button", { class: "btn btn-secondary btn-sm", type: "button", disabled: ro, onclick: (e) => act(e.currentTarget, () => api("/settings", { method: "POST", body: { announcement: null } }), { success: "Announcement removed." }) }, "Remove")
      : null;

    view.append(
      pageHead("Settings", "Change how the site behaves, without a redeploy. Changes reach every server within 15 seconds."),
      ro ? h("div", { class: "banner" }, icon("lock"), "Your role is read-only: you can see these settings but not change them.") : null,
      s.updated_at ? h("p", { class: "fine", style: { margin: "-8px 0 16px" } }, `Last changed ${ago(s.updated_at)} by @${s.updated_by || "?"}.`) : null,
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Features",
          {},
          switchRow("lookups_enabled", "Public lookups", "Anyone can look up a GitHub username. Off: cached lookups still show, nothing new is fetched."),
          switchRow("signups_enabled", "New sign-ups", "People who have never signed in can create an account. Off: only existing users can sign in."),
          switchRow("maintenance", "Maintenance mode", "Pauses sign-ins, lookups and “Collect now”, and shows a notice. Scheduled collection keeps running.", {
            danger: true,
            confirmOn: { title: "Turn on maintenance mode?", body: "Nobody can sign in, look up a username or start a collection until you turn it off. People already signed in can still view their dashboards.", confirm: "Turn on" },
          })
        ),
        panel(
          "Announcement",
          { meta: a.text ? (a.until ? `Showing until ${when(a.until)}` : "Showing now") : "Not showing" },
          h(
            "div",
            { class: "form-grid" },
            h("label", { class: "field" }, h("span", {}, "Message"), text, h("small", {}, "Up to 280 characters, plain text.")),
            h("div", { class: "inline-form" }, h("label", { class: "field" }, h("span", {}, "Style"), tone), h("label", { class: "field" }, h("span", {}, "Hide after (optional)"), until)),
            h("div", {}, h("p", { class: "label" }, "Preview"), preview),
            h("div", { class: "form-actions" }, clearBtn, saveBtn)
          )
        )
      )
    );
  });

  // =========================================================================
  // System
  // =========================================================================

  App.page("system", async (view) => {
    const d = await api("/system");
    const db = d.database;
    const rate = d.github.rate;
    view.append(
      pageHead("System", "Versions, runtime, database and configuration of the server that answered.", refreshBtn()),
      d.warnings.length ? h("div", { class: "banner warn" }, icon("alert"), h("div", {}, h("strong", {}, "Warnings"), h("ul", {}, d.warnings.map((w) => h("li", {}, w))))) : null,
      kpis([
        { label: "Version", value: d.app.version ? d.app.version.slice(0, 7) : "dev", sub: d.app.node },
        { label: "Database round trip", value: ms(db.ping_ms), sub: db.endpoint },
        { label: "Items stored", value: db.items != null ? fmt(db.items) : "–", sub: db.bytes != null ? `${bytes(db.bytes)} · updated every ~6 h` : null },
        { label: "Memory in use", value: `${fmt(d.runtime.heap_mb)} MB`, sub: d.runtime.memory_mb ? `of ${fmt(d.runtime.memory_mb)} MB` : `${fmt(d.runtime.rss_mb)} MB resident` },
        { label: "Instance uptime", value: duration(d.runtime.uptime_s), sub: `Started ${ago(d.app.started_at)}` },
      ]),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "Application",
          {},
          kv([
            ["Name", d.app.name],
            ["Version", d.app.version || "Not set (local build)"],
            ["Node.js", d.app.node],
            ["Region", d.app.region],
            ["Address", h("a", { class: "text-link", href: d.config.public_url, target: "_blank", rel: "noopener" }, d.config.public_url)],
            ["Function", d.runtime.lambda || "Not on Lambda (local server)"],
            ["Worker", d.runtime.worker],
          ])
        ),
        panel(
          "Database",
          {},
          db.error
            ? h("p", { class: "mono-dim" }, `Couldn't describe the table: ${db.error}`)
            : kv([
                ["Table", h("span", { class: "mono-dim", style: { color: "var(--text)" } }, db.name)],
                ["Status", db.status === "ACTIVE" ? status("ok", "Active") : status("warn", db.status)],
                ["Billing", db.billing === "PAY_PER_REQUEST" ? "On demand" : db.billing],
                ["Items", db.items != null ? fmt(db.items) : "–"],
                ["Size", bytes(db.bytes)],
                ["Indexes", (db.indexes || []).map((i) => `${i.name} (${i.status.toLowerCase()})`).join(", ")],
                ["Created", when(db.created_at)],
              ])
        )
      ),
      h(
        "div",
        { class: "grid grid-2" },
        panel(
          "GitHub",
          {},
          kv([
            ["GitHub App", d.github.app_configured ? status("ok", `${d.github.app_slug} (id ${d.github.app_id})`) : status("danger", "Not configured")],
            ["Lookup token", d.github.public_token ? status("ok", "Set") : status("warn", "Not set")],
            ["Lookup budget", rate && !rate.error ? `${fmt(rate.remaining)} of ${fmt(rate.limit)} left` : rate && rate.error ? `Couldn't check: ${rate.error}` : "–"],
            ["Budget resets", rate && rate.reset ? when(rate.reset) : "–"],
          ])
        ),
        panel(
          "Configuration",
          { meta: "From the environment; change with a redeploy" },
          kv([
            ["Session length", `${d.config.session_days} days`],
            ["Lookup cache", `${d.config.public_cache_hours} hours`],
            ["Repos per lookup", fmt(d.config.public_max_repos)],
            ["Cached lookups kept", `${fmt(d.config.public_max_profiles)}, ${d.config.public_profile_ttl_days} days unopened`],
            ["Lookups at once", fmt(d.config.lookup_concurrency)],
            ["API rate limit", `${fmt(d.config.api_rate_per_min)} a minute per network`],
            ["Lookup rate limit", `${fmt(d.config.lookups_per_hour)} an hour per network`],
            ["GitHub timeout", ms(d.config.github_timeout_ms)],
            ["Trust proxy", d.config.trust_proxy],
            ["Owners", fmt(d.config.owners)],
          ])
        )
      )
    );
  });
})();
