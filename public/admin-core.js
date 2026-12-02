/* RepoLedger admin console: shared helpers, components, router and shell. Pages are in admin-pages.js. */
(() => {
  "use strict";

  const SANS = '"Geist", system-ui, sans-serif';
  const $ = (id) => document.getElementById(id);

  // -------------------------------------------------------------------------
  // DOM
  // -------------------------------------------------------------------------

  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "style" && typeof v === "object") {
        for (const [prop, val] of Object.entries(v)) {
          if (prop.startsWith("--")) el.style.setProperty(prop, val);
          else el.style[prop] = val;
        }
      }
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  // Line icons (24px grid, stroked).
  const ICONS = {
    overview: "M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z",
    analytics: "M3 3v18h18M7 15l4-4 3 3 6-6",
    users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8",
    installations: "M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7zM3.3 7 12 12l8.7-5M12 22V12",
    lookups: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3",
    jobs: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2",
    errors: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01",
    security: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
    audit: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M16 13H8M16 17H8M10 9H8",
    settings: "M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6",
    system: "M2 4h20v12H2zM8 20h8M12 16v4",
    refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6",
    check: "M20 6 9 17l-5-5",
    x: "M18 6 6 18M6 6l12 12",
    alert: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 8v4M12 16h.01",
    info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01",
    download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
    external: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3",
    lock: "M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4",
    play: "M6 4l14 8-14 8z",
    trash: "M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6",
    ban: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM4.9 4.9l14.2 14.2",
    logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
    user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    back: "M19 12H5M11 6l-6 6 6 6",
    globe: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20",
    flag: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7",
    edit: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  };

  function icon(name, size = 16) {
    const ns = "http://www.w3.org/2000/svg";
    const s = document.createElementNS(ns, "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("width", size);
    s.setAttribute("height", size);
    s.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(ns, "path");
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "2");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    p.setAttribute("d", ICONS[name] || ICONS.info);
    s.append(p);
    return s;
  }

  // -------------------------------------------------------------------------
  // Formatting
  // -------------------------------------------------------------------------

  const nf = new Intl.NumberFormat("en-US");
  const fmt = (n) => (n == null || Number.isNaN(Number(n)) ? "–" : nf.format(Math.round(Number(n))));
  const compact = (n) => (n == null ? "–" : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n));
  const pct = (x, digits = 1) => (x == null || !Number.isFinite(x) ? "–" : `${(x * 100).toFixed(digits)}%`);
  const ms = (n) => (n == null ? "–" : n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)} s` : `${Math.round(n)} ms`);
  function duration(secs) {
    if (secs == null) return "–";
    secs = Math.round(secs);
    if (secs < 60) return `${secs}s`;
    const m = Math.floor(secs / 60);
    if (m < 60) return `${m}m ${secs % 60}s`;
    const hr = Math.floor(m / 60);
    if (hr < 48) return `${hr}h ${m % 60}m`;
    return `${Math.floor(hr / 24)}d ${hr % 24}h`;
  }
  const bytes = (b) => {
    if (b == null) return "–";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    let n = b;
    while (n >= 1024 && i < u.length - 1) {
      n /= 1024;
      i++;
    }
    return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
  };
  const toMs = (t) => (t == null ? NaN : typeof t === "number" ? t : Date.parse(t));
  function ago(t) {
    const v = toMs(t);
    if (!Number.isFinite(v)) return "never";
    const s = Math.round((Date.now() - v) / 1000);
    if (s < 0) return `in ${duration(-s)}`;
    if (s < 45) return "just now";
    const m = Math.round(s / 60);
    if (m < 60) return `${m} min ago`;
    const hr = Math.round(m / 60);
    if (hr < 48) return `${hr} h ago`;
    const d = Math.round(hr / 24);
    if (d < 60) return `${d} days ago`;
    return new Date(v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }
  function when(t, { time = true } = {}) {
    const v = toMs(t);
    if (!Number.isFinite(v)) return "–";
    return new Date(v).toLocaleString("en-US", time ? { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", year: "numeric" });
  }
  /** A <time> element: "3 h ago", with the full date on hover. */
  const timeEl = (t) => (Number.isFinite(toMs(t)) ? h("time", { datetime: new Date(toMs(t)).toISOString(), title: when(t) }, ago(t)) : h("span", { class: "mono-dim" }, "never"));
  const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const avatar = (url, size = 48) => (url ? `${url}${url.includes("?") ? "&" : "?"}s=${size}` : null);

  // -------------------------------------------------------------------------
  // API
  // -------------------------------------------------------------------------

  async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(`/api/admin${path}`, {
      method,
      credentials: "same-origin",
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(data.error || `Request failed (${res.status})`);
      e.status = res.status;
      throw e;
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // Feedback: toast, modal
  // -------------------------------------------------------------------------

  let toastTimer = null;
  function toast(message, tone = "info") {
    let el = $("toast");
    if (!el) {
      el = h("div", { id: "toast", class: "toast", role: "status" });
      document.body.append(el);
    }
    el.replaceChildren(icon(tone === "error" ? "alert" : "check", 14), " ", message);
    el.style.display = "flex";
    el.style.alignItems = "center";
    el.style.gap = "8px";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 4500);
  }

  /**
   * A themed dialog. fields: [{ name, label, type: "text"|"textarea"|"select"|"datetime", options, value, placeholder, help, required }]
   * `onSubmit(values)` may throw to show an error and keep the dialog open. Resolves with the values, or null if cancelled.
   */
  function modal({ title, body, fields = [], confirm = "Confirm", danger = false, cancel = "Cancel", wide = false, onSubmit }) {
    const dlg = $("modal");
    dlg.className = `dialog admin-dialog${wide ? " wide" : ""}`;
    return new Promise((resolve) => {
      const inputs = {};
      const err = h("p", { class: "err", role: "alert", hidden: true });
      const controls = fields.map((f) => {
        let input;
        if (f.type === "textarea") input = h("textarea", { name: f.name, placeholder: f.placeholder || "", maxlength: f.maxlength || 500 }, f.value || "");
        else if (f.type === "select") input = h("select", { name: f.name }, f.options.map((o) => h("option", { value: o.value, selected: String(o.value) === String(f.value ?? "") }, o.label)));
        else input = h("input", { name: f.name, type: f.type === "datetime" ? "datetime-local" : "text", value: f.value || "", placeholder: f.placeholder || "", autocomplete: "off", spellcheck: "false", maxlength: f.maxlength || 200 });
        inputs[f.name] = input;
        return h("label", { class: "field" }, h("span", {}, f.label), input, f.help ? h("small", {}, f.help) : null);
      });
      const ok = h("button", { type: "submit", class: `btn ${danger ? "btn-danger" : "btn-primary"}` }, confirm);
      const no = cancel ? h("button", { type: "button", class: "btn btn-secondary", onclick: () => close(null) }, cancel) : null;
      const form = h(
        "form",
        { method: "dialog" },
        h("h2", {}, title),
        body ? (body instanceof Node ? body : h("p", {}, body)) : null,
        controls.length ? h("div", { class: "form-grid" }, controls) : null,
        err,
        h("div", { class: "dialog-actions" }, no, ok)
      );
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const values = Object.fromEntries(Object.entries(inputs).map(([k, el]) => [k, el.value]));
        for (const f of fields) {
          if (f.required && !String(values[f.name] || "").trim()) {
            err.textContent = `${f.label} is required.`;
            err.hidden = false;
            inputs[f.name].focus();
            return;
          }
        }
        if (onSubmit) {
          ok.disabled = true;
          try {
            await onSubmit(values);
          } catch (ex) {
            err.textContent = ex.message;
            err.hidden = false;
            ok.disabled = false;
            return;
          }
        }
        close(values);
      });
      function close(v) {
        dlg.removeEventListener("cancel", onCancel);
        if (dlg.open) dlg.close();
        resolve(v);
      }
      const onCancel = (e) => {
        e.preventDefault();
        close(null);
      };
      dlg.addEventListener("cancel", onCancel);
      dlg.replaceChildren(form);
      dlg.showModal();
      const first = controls.length ? inputs[fields[0].name] : ok;
      setTimeout(() => first.focus(), 0);
    });
  }

  /** Run an action that calls the API: confirm (optional), busy button, toast, then refresh the page. */
  async function act(btn, fn, { success, refresh = true } = {}) {
    if (btn) btn.disabled = true;
    try {
      const r = await fn();
      if (r === false) return;
      if (success) toast(success);
      if (refresh) App.rerender();
    } catch (e) {
      toast(e.message, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // -------------------------------------------------------------------------
  // Components
  // -------------------------------------------------------------------------

  function pageHead(title, lede, ...actions) {
    return h("div", { class: "page-head" }, h("div", {}, h("h1", {}, title), lede ? h("p", {}, lede) : null), actions.length ? h("div", { class: "actions" }, actions) : null);
  }

  function panel(title, { meta, tools, flush, foot, cls } = {}, ...body) {
    return h(
      "section",
      { class: `panel${cls ? ` ${cls}` : ""}` },
      h("div", { class: "panel-head" }, h("h2", {}, title), meta ? h("span", { class: "meta" }, meta) : null, tools ? h("div", { class: "tools" }, tools) : null),
      h("div", { class: `panel-body${flush ? " flush" : ""}` }, body),
      foot ? h("div", { class: "panel-foot" }, foot) : null
    );
  }

  /** Change versus the previous period. `goodWhenUp` false for errors, latency, bounce rate. */
  function delta(cur, prev, { goodWhenUp = true, label = "previous period" } = {}) {
    if (cur == null || prev == null) return null;
    if (!prev && !cur) return h("span", { class: "delta flat" }, "no change");
    if (!prev) return h("span", { class: `delta ${goodWhenUp ? "good" : "bad"}` }, `new vs ${label}`);
    const d = (cur - prev) / prev;
    if (Math.abs(d) < 0.005) return h("span", { class: "delta flat" }, `same as ${label}`);
    const up = d > 0;
    return h("span", { class: `delta ${up === goodWhenUp ? "good" : "bad"}`, title: `Previous: ${fmt(prev)}` }, `${up ? "▲" : "▼"} ${Math.abs(d * 100).toFixed(Math.abs(d) < 0.1 ? 1 : 0)}% vs ${label}`);
  }

  /** items: [{ label, value, sub, title }] */
  function kpis(items) {
    return h(
      "dl",
      { class: "kpis" },
      items.filter(Boolean).map((k) => h("div", { class: "kpi", title: k.title || null }, h("dt", {}, k.label), h("dd", {}, k.value), k.sub ? h("div", { class: "sub" }, k.sub) : null))
    );
  }

  const status = (tone, text) => h("span", { class: `status ${tone}` }, text);

  function kv(rows) {
    return h("dl", { class: "kv" }, rows.filter(Boolean).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v == null || v === "" ? "–" : v)]));
  }

  /** Horizontal bar list: [{ name, n }] */
  function bars(items, { empty = "No data yet.", total, label = (x) => x.name, href } = {}) {
    if (!items || !items.length) return h("p", { class: "mono-dim" }, empty);
    const max = Math.max(...items.map((i) => i.n), 1);
    const sum = total || items.reduce((a, b) => a + b.n, 0);
    return h(
      "ul",
      { class: "bars" },
      items.map((i) =>
        h(
          "li",
          { style: { "--w": `${(i.n / max) * 100}%` } },
          h("span", { class: "name", title: label(i) }, href ? h("a", { href: href(i), class: "text-link", target: "_blank", rel: "noopener" }, label(i)) : label(i)),
          h("span", { class: "val" }, fmt(i.n), sum ? h("small", {}, pct(i.n / sum, 0)) : null)
        )
      )
    );
  }

  function checks(items) {
    return h(
      "ul",
      { class: "checks" },
      items.map((c) =>
        h(
          "li",
          {},
          h("span", { class: `ic ${c.tone || (c.ok ? "ok" : "warn")}` }, icon(c.ok ? "check" : c.tone === "danger" ? "x" : "alert", 16)),
          h("span", {}, c.name, c.detail ? h("span", { class: "detail" }, c.detail) : null),
          c.value != null ? h("span", { class: "val" }, c.value) : h("span")
        )
      )
    );
  }

  function whoCell(u, { link = true } = {}) {
    const img = u.avatar_url ? h("img", { src: avatar(u.avatar_url, 48), alt: "", loading: "lazy" }) : h("span", { class: "avatar", style: { width: "24px", height: "24px" } });
    const name = h("span", { class: "name" }, `@${u.login}`);
    return h("span", { class: "who-cell" }, img, link ? h("a", { href: `#/users/${u.id}` }, name) : name);
  }

  function csvDownload(name, columns, rows) {
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [columns.map((c) => esc(c.label)).join(",")];
    for (const r of rows) lines.push(columns.map((c) => esc(c.csv ? c.csv(r) : c.sort ? c.sort(r) : r[c.key])).join(","));
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const a = h("a", { href: URL.createObjectURL(blob), download: `repoledger-${name}-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.append(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  /**
   * Sortable, searchable, paged table.
   * columns: [{ key, label, num, render(row), sort(row), csv(row), cls }]
   * filters: [{ label, options: [{ value, label, test(row) }] }]
   */
  function dataTable({ columns, rows, search, searchPlaceholder = "Search", filters = [], empty = "Nothing here yet.", pageSize = 25, exportName, onRow, defaultSort, tools = [] }) {
    const st = { q: "", filter: filters.map(() => ""), sort: defaultSort ? defaultSort.key : null, desc: defaultSort ? !!defaultSort.desc : false, page: 0 };
    const tbody = h("tbody");
    const thead = h("thead");
    const countEl = h("span", { class: "count" });
    const pager = h("div", { class: "dt-pager" });

    function visible() {
      let list = rows.filter((r) => {
        if (st.q && search && !search(r).toLowerCase().includes(st.q.toLowerCase())) return false;
        return filters.every((f, i) => {
          if (!st.filter[i]) return true;
          const o = f.options.find((x) => x.value === st.filter[i]);
          return !o || !o.test || o.test(r);
        });
      });
      if (st.sort) {
        const col = columns.find((c) => c.key === st.sort);
        const val = (r) => (col.sort ? col.sort(r) : r[col.key]);
        list = list
          .map((r, i) => [r, i])
          .sort(([a, ia], [b, ib]) => {
            const va = val(a);
            const vb = val(b);
            if (va == null && vb == null) return ia - ib;
            if (va == null) return 1;
            if (vb == null) return -1;
            const c = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb));
            return (st.desc ? -c : c) || ia - ib;
          })
          .map(([r]) => r);
      }
      return list;
    }

    function drawHead() {
      thead.replaceChildren(
        h(
          "tr",
          {},
          columns.map((c) =>
            h(
              "th",
              { class: c.num ? "num" : null, "aria-sort": st.sort === c.key ? (st.desc ? "descending" : "ascending") : null },
              c.nosort
                ? c.label
                : h(
                    "button",
                    {
                      type: "button",
                      onclick: () => {
                        if (st.sort === c.key) st.desc = !st.desc;
                        else {
                          st.sort = c.key;
                          st.desc = !!c.num;
                        }
                        st.page = 0;
                        draw();
                      },
                    },
                    c.label,
                    st.sort === c.key ? h("span", { class: "arrow" }, st.desc ? "↓" : "↑") : null
                  )
            )
          )
        )
      );
    }

    function draw() {
      drawHead();
      const list = visible();
      const pages = Math.max(1, Math.ceil(list.length / pageSize));
      st.page = Math.min(st.page, pages - 1);
      const slice = list.slice(st.page * pageSize, (st.page + 1) * pageSize);
      countEl.textContent = list.length === rows.length ? `${fmt(rows.length)} total` : `${fmt(list.length)} of ${fmt(rows.length)}`;
      tbody.replaceChildren(
        ...(slice.length
          ? slice.map((r) =>
              h(
                "tr",
                {
                  class: onRow ? "clickable" : null,
                  onclick: onRow
                    ? (e) => {
                        if (e.target.closest("button, a, input, select")) return;
                        onRow(r);
                      }
                    : null,
                },
                columns.map((c) => h("td", { class: [c.num ? "num" : "", c.cls || ""].join(" ").trim() || null }, c.render ? c.render(r) : r[c.key] == null ? "–" : String(r[c.key])))
              )
            )
          : [h("tr", {}, h("td", { colspan: columns.length, class: "dt-empty" }, rows.length ? "No matches." : empty))])
      );
      pager.hidden = pages <= 1;
      pager.replaceChildren(
        h("span", {}, `Page ${st.page + 1} of ${pages}`),
        h(
          "span",
          { class: "btns" },
          h("button", { class: "btn btn-secondary btn-xs", type: "button", disabled: st.page === 0, onclick: () => (st.page--, draw()) }, "Previous"),
          h("button", { class: "btn btn-secondary btn-xs", type: "button", disabled: st.page >= pages - 1, onclick: () => (st.page++, draw()) }, "Next")
        )
      );
    }

    const bar = h(
      "div",
      { class: "dt-bar" },
      search
        ? h("input", {
            type: "search",
            placeholder: searchPlaceholder,
            "aria-label": searchPlaceholder,
            oninput: (e) => {
              st.q = e.target.value;
              st.page = 0;
              draw();
            },
          })
        : null,
      filters.map((f, i) =>
        h(
          "select",
          {
            "aria-label": f.label,
            onchange: (e) => {
              st.filter[i] = e.target.value;
              st.page = 0;
              draw();
            },
          },
          h("option", { value: "" }, f.label),
          f.options.map((o) => h("option", { value: o.value }, o.label))
        )
      ),
      countEl,
      h("span", { class: "grow" }),
      tools,
      exportName
        ? h("button", { class: "btn btn-secondary btn-xs", type: "button", onclick: () => csvDownload(exportName, columns.filter((c) => !c.nocsv), visible()) }, icon("download", 14), "Export CSV")
        : null
    );
    draw();
    return h("div", { class: "dt" }, bar, h("div", { class: "dt-scroll" }, h("table", {}, thead, tbody)), pager);
  }

  // -------------------------------------------------------------------------
  // Charts (Plotly, styled like the dashboard)
  // -------------------------------------------------------------------------

  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const isDark = () => document.documentElement.getAttribute("data-theme") === "dark";
  // Series colours: blue, amber, teal, pink, violet (the dashboard's palette).
  const SERIES = () => (isDark() ? ["#60a5fa", "#fbbf24", "#34d399", "#f472b6", "#a78bfa", "#94a3b8"] : ["#2563eb", "#d97706", "#059669", "#db2777", "#7c3aed", "#64748b"]);
  const color = (i) => SERIES()[i % SERIES().length];
  const COLORS = { danger: () => cssVar("--danger"), ok: () => cssVar("--ok"), muted: () => cssVar("--text-3") };

  function layout({ xDate = true, barmode, y2, ytitle, hourly = false, percent = false } = {}) {
    const ink = cssVar("--text");
    const rule = cssVar("--border");
    return {
      paper_bgcolor: "rgba(0,0,0,0)",
      plot_bgcolor: "rgba(0,0,0,0)",
      font: { family: SANS, size: 11, color: cssVar("--text-3") },
      margin: { t: 8, r: y2 ? 8 : 6, b: 8, l: 6 },
      showlegend: false,
      hovermode: "x unified",
      hoverlabel: { bgcolor: cssVar("--surface"), bordercolor: cssVar("--border-strong"), font: { family: SANS, size: 12, color: ink }, align: "left" },
      xaxis: { type: xDate ? "date" : "category", tickformat: xDate ? (hourly ? "%H:%M" : "%b %d") : undefined, hoverformat: hourly ? "%b %d, %H:%M" : "%a, %b %d", showgrid: false, zeroline: false, showline: true, linecolor: rule, ticks: "", automargin: true, fixedrange: true },
      yaxis: { gridcolor: rule, zeroline: true, zerolinecolor: rule, tickformat: percent ? ".0%" : ",~r", automargin: true, fixedrange: true, rangemode: "tozero", title: ytitle ? { text: ytitle, font: { size: 11 } } : undefined },
      ...(y2 ? { yaxis2: { overlaying: "y", side: "right", showgrid: false, zeroline: false, tickformat: ",~r", automargin: true, fixedrange: true, rangemode: "tozero" } } : {}),
      bargap: 0.3,
      ...(barmode ? { barmode } : {}),
    };
  }
  const PLOT_CONFIG = { responsive: true, displayModeBar: false };

  /** Local "YYYY-MM-DD HH:MM" for an ISO hour (Plotly shows date strings as written, without time zones). */
  function localHour(iso) {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:00`;
  }

  /** A chart container. `traces` empty or all-zero shows an empty state. */
  function chart(traces, opts = {}) {
    const el = h("div", { class: `chart${opts.size ? ` ${opts.size}` : ""}` });
    const hasData = traces.some((t) => (t.y || t.z || []).flat().some((v) => v));
    if (!hasData && !opts.always) {
      el.append(h("div", { class: "chart-empty" }, opts.empty || "No data for this period yet."));
      return el;
    }
    requestAnimationFrame(() => {
      if (!el.isConnected) return;
      Plotly.newPlot(el, traces, { ...layout(opts), ...(opts.layout || {}) }, PLOT_CONFIG);
    });
    return el;
  }

  const line = (x, y, name, c, { fill = false, dash, yaxis, width = 2, shape = "spline" } = {}) => ({
    type: "scatter",
    mode: "lines",
    x,
    y,
    name,
    line: { color: c, width, shape, smoothing: 0.4, dash },
    fill: fill ? "tozeroy" : "none",
    fillcolor: fill ? hexA(c, isDark() ? 0.16 : 0.1) : undefined,
    yaxis,
    hovertemplate: `%{y:,}<extra>${name}</extra>`,
  });
  const bar = (x, y, name, c, { yaxis } = {}) => ({ type: "bar", x, y, name, marker: { color: c }, yaxis, hovertemplate: `%{y:,}<extra>${name}</extra>` });

  function hexA(c, a) {
    if (!c.startsWith("#")) return c;
    const n = parseInt(c.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function legend(items) {
    return h("div", { class: "legend" }, items.map(([label, c, box]) => h("span", {}, h("i", { class: box ? "box" : null, style: { "--c": c } }), label)));
  }

  function purgeCharts(root) {
    root.querySelectorAll(".js-plotly-plot").forEach((p) => Plotly.purge(p));
  }

  // -------------------------------------------------------------------------
  // Router and shell
  // -------------------------------------------------------------------------

  const NAV = [
    ["Monitor", [["overview", "Overview"], ["analytics", "Analytics"]]],
    ["Manage", [["users", "Users"], ["installations", "Installations"], ["lookups", "Lookups"]]],
    ["Operate", [["jobs", "Jobs"], ["errors", "Errors"], ["security", "Security"], ["audit", "Audit log"]]],
    ["Configure", [["settings", "Settings"], ["system", "System"]]],
  ];
  const TITLES = Object.fromEntries(NAV.flatMap(([, items]) => items));

  const App = {
    me: null,
    pages: {},
    timers: [],
    current: null,
    /** Register a page renderer: (view, params) => Promise|void */
    page(name, fn) {
      this.pages[name] = fn;
    },
    /** Repeat `fn` every `ms` while this page is open. */
    every(ms, fn) {
      this.timers.push(setInterval(() => document.visibilityState === "visible" && fn(), ms));
    },
    clearTimers() {
      for (const t of this.timers) clearInterval(t);
      this.timers = [];
    },
    crumbs(parts) {
      $("crumbs").replaceChildren(
        ...parts
          .flatMap((p, i) => [i ? h("span", { class: "sep" }, "/") : null, p.href && i < parts.length - 1 ? h("a", { href: p.href }, p.label) : h("span", { class: i === parts.length - 1 ? "cur" : null }, p.label)])
          .filter(Boolean)
      );
    },
    async render() {
      const [name = "overview", ...params] = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
      const page = this.pages[name] ? name : "overview";
      this.clearTimers();
      const view = $("view");
      purgeCharts(view);
      for (const a of $("side-nav").querySelectorAll("a")) a.toggleAttribute("aria-current", a.dataset.page === page);
      if (this.current !== `${page}/${params.join("/")}`) view.replaceChildren(h("div", { class: "loading" }, h("span", { class: "spinner" }), "Loading"));
      this.current = `${page}/${params.join("/")}`;
      document.title = `${TITLES[page] || "Admin"} · RepoLedger admin`;
      this.crumbs([{ label: "Admin", href: "#/overview" }, { label: TITLES[page] || page, href: `#/${page}` }]);
      closeSide();
      const token = (this.token = Symbol());
      try {
        const out = h("div");
        await this.pages[page](out, params);
        if (token !== this.token) return; // the user moved on
        purgeCharts(view);
        view.replaceChildren(...out.childNodes);
      } catch (e) {
        if (token !== this.token) return;
        if (e.status === 404 && name !== page) return;
        view.replaceChildren(h("div", { class: "page-error" }, h("strong", {}, "Couldn't load this page"), e.message, h("p", {}, h("button", { class: "btn btn-secondary btn-sm", onclick: () => App.rerender() }, "Try again"))));
      }
    },
    rerender() {
      return this.render();
    },
  };

  function buildNav() {
    const nav = $("side-nav");
    nav.replaceChildren(
      ...NAV.flatMap(([group, items]) => [
        h("div", { class: "side-group" }, group),
        ...items.map(([key, label]) => h("a", { href: `#/${key}`, "data-page": key }, icon(key, 16), label, h("span", { class: "count", id: `nav-count-${key}` }))),
      ])
    );
  }

  function navCount(key, n, alert = false) {
    const el = $(`nav-count-${key}`);
    if (!el) return;
    el.textContent = n ? fmt(n) : "";
    el.classList.toggle("alert", !!alert);
  }

  function openSide() {
    $("side").classList.add("open");
    $("side-scrim").hidden = false;
    $("menu-btn").setAttribute("aria-expanded", "true");
  }
  function closeSide() {
    $("side").classList.remove("open");
    $("side-scrim").hidden = true;
    $("menu-btn").setAttribute("aria-expanded", "false");
  }

  function wireTheme() {
    const btn = $("theme-toggle");
    const SUN = "M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6 4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z";
    const MOON = "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z";
    const draw = () => {
      const dark = isDark();
      ICONS._theme = dark ? SUN : MOON;
      btn.replaceChildren(icon("_theme", 18));
      const label = dark ? "Switch to light mode" : "Switch to dark mode";
      btn.setAttribute("aria-label", label);
      btn.title = label;
    };
    draw();
    btn.addEventListener("click", () => {
      const next = isDark() ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try {
        localStorage.setItem("rl-theme", next);
      } catch {
        /* storage unavailable */
      }
      draw();
      App.rerender(); // charts pick up the new colours
    });
  }

  function showGate(text) {
    $("boot").hidden = true;
    $("console").hidden = true;
    $("gate").hidden = false;
    if (text) $("gate-text").textContent = text;
  }

  async function init() {
    wireTheme();
    let me;
    try {
      me = await api("/me");
    } catch (e) {
      // Signed out and "no access" both look like a 404, so the console doesn't reveal who is an admin.
      const signedIn = await fetch("/api/me", { credentials: "same-origin" }).then((r) => r.ok).catch(() => false);
      if (signedIn) {
        $("gate-signin").hidden = true;
        return showGate("This account doesn't have access to the admin console.");
      }
      return showGate(e.status === 404 ? null : `Couldn't reach the server: ${e.message}`);
    }
    App.me = me;
    buildNav();
    $("me").replaceChildren(
      me.user.avatar_url ? h("img", { class: "avatar", src: avatar(me.user.avatar_url, 52), alt: "" }) : null,
      h("span", { class: "who" }, `@${me.user.login}`),
      h("span", { class: "role" }, me.role)
    );
    $("env").textContent = location.host;
    $("menu-btn").addEventListener("click", openSide);
    $("side-scrim").addEventListener("click", closeSide);
    document.addEventListener("keydown", (e) => e.key === "Escape" && closeSide());
    window.addEventListener("hashchange", () => App.render());
    $("boot").hidden = true;
    $("console").hidden = false;
    if (!location.hash) history.replaceState(null, "", "#/overview");
    await App.render();
  }

  window.RLA = {
    App,
    h,
    icon,
    api,
    toast,
    modal,
    act,
    fmt,
    compact,
    pct,
    ms,
    duration,
    bytes,
    ago,
    when,
    timeEl,
    tz,
    avatar,
    pageHead,
    panel,
    delta,
    kpis,
    status,
    kv,
    bars,
    checks,
    whoCell,
    dataTable,
    csvDownload,
    chart,
    line,
    bar,
    legend,
    color,
    COLORS,
    localHour,
    navCount,
    isDark,
  };

  document.addEventListener("DOMContentLoaded", () => setTimeout(init, 0));
})();
