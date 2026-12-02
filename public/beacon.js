/*
 * RepoLedger: anonymous visit counts for the admin console's Analytics page.
 * A random id kept in this browser's localStorage, the page name, the referring site and the browser language.
 * No cookies, no IP addresses, nothing that identifies a person. Do Not Track and Global Privacy Control are honoured.
 */
(() => {
  "use strict";

  const optOut = navigator.doNotTrack === "1" || window.doNotTrack === "1" || navigator.globalPrivacyControl === true;

  const hex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

  let vid = null;
  let first = false;
  try {
    vid = localStorage.getItem("rl-vid");
    if (!/^[a-f0-9]{32}$/.test(vid || "")) {
      vid = hex(16);
      localStorage.setItem("rl-vid", vid);
      first = true;
    }
  } catch {
    vid = hex(16);
    first = true;
  }

  let page = null;
  let login = null;
  let visibleSince = null;
  let timer = null;

  function send(event, extra = {}) {
    fetch("/api/beacon", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body: JSON.stringify({ vid, event, page, login, ...extra }),
    }).catch(() => {});
  }

  /** Seconds the page was visible since the last report. */
  function seconds() {
    const s = visibleSince ? (Date.now() - visibleSince) / 1000 : 0;
    visibleSince = document.visibilityState === "visible" ? Date.now() : null;
    return Math.round(s);
  }

  /** Count a page view. Called by the page (app.js) once it knows which view it shows. */
  function track(name, who) {
    if (optOut || !name) return;
    if (name === page && (who || null) === login) return;
    if (page) send("beat", { secs: seconds() });
    page = name;
    login = who || null;
    visibleSince = document.visibilityState === "visible" ? Date.now() : null;
    let ref = null;
    try {
      ref = document.referrer && new URL(document.referrer).origin !== location.origin ? document.referrer : null;
    } catch {
      /* ignore */
    }
    send("view", { ref, lang: navigator.language || null, first });
    first = false;
    timer ||= setInterval(() => document.visibilityState === "visible" && send("beat", { secs: seconds() }), 30000);
  }

  document.addEventListener("visibilitychange", () => {
    if (!page) return;
    if (document.visibilityState === "hidden") send("leave", { secs: seconds() });
    else {
      visibleSince = Date.now();
      send("beat", { secs: 0 });
    }
  });

  window.rlTrack = track;

  const auto = { "/how-it-works": "how-it-works", "/deploy": "deploy" }[location.pathname.replace(/\/+$/, "")];
  if (auto) track(auto);
})();
