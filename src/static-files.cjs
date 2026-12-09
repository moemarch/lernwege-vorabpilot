"use strict";

const publicFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/assets/bkb-logo.svg", ["assets/bkb-logo.svg", "image/svg+xml"]],
  ["/assets/ubuntu-regular.woff2", ["assets/ubuntu-regular.woff2", "font/woff2"]],
  ["/assets/ubuntu-700.woff2", ["assets/ubuntu-700.woff2", "font/woff2"]],
  ["/demo/Beispielraster-Demokratie.xlsx", ["demo/Beispielraster-Demokratie.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]]
]);
const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store"
};

module.exports = { publicFiles, securityHeaders };
