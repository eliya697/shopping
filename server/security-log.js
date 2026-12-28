"use strict";

const crypto = require("crypto");

/*
 * Suspicious activity, one line each, in the server's log (Render -> Logs, search
 * "[security]"): wrong passwords, limits reached, refused and successful admin sign-ins.
 *
 * The privacy policy says addresses are only kept in memory for a short time, so neither
 * an address nor an email is ever written. `who` (an address, an email or an account id)
 * becomes a short tag: the same source keeps the same tag until the server restarts,
 * which is enough to see one source trying again and again.
 */
const salt = crypto.randomBytes(16);
const tagOf = (who) => crypto.createHmac("sha256", salt).update(String(who)).digest("hex").slice(0, 8);

function securityLog(event, who, details = "") {
  console.warn(`[security] ${event} (source ${tagOf(who)})${details ? ` ${details}` : ""}`);
}

module.exports = { securityLog };
