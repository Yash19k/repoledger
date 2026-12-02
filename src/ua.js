/** Rough browser / OS / device names from a User-Agent header, for aggregate analytics only. */

const BOT_RE = /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|node-fetch|undici|axios|go-http|java\/|okhttp|postman|insomnia|httpclient|preview|facebookexternalhit|embedly|whatsapp|telegram|discord/i;

const isBot = (ua) => !ua || BOT_RE.test(ua);

function browser(ua) {
  if (/Edg\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/SamsungBrowser/.test(ua)) return "Samsung Internet";
  if (/Firefox\/|FxiOS/.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS/.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "Other";
}

function os(ua) {
  if (/iPhone|iPad|iPod/.test(ua)) return "iOS";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return "Other";
}

function device(ua) {
  if (/iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua))) return "Tablet";
  if (/Mobi|iPhone|iPod|Android/.test(ua)) return "Mobile";
  return "Desktop";
}

function parse(ua = "") {
  return { browser: browser(ua), os: os(ua), device: device(ua) };
}

/** "Chrome on Windows" */
const describe = (ua = "") => {
  if (!ua) return null;
  const p = parse(ua);
  return `${p.browser} on ${p.os}`;
};

module.exports = { isBot, parse, describe };
