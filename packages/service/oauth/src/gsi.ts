/**
 * The script served at `GET /gsi/client` by the `google` profile: a small stand-in for Google
 * Identity Services' `google.accounts.oauth2` (`initCodeClient`, `initTokenClient`).
 *
 * Source: https://developers.google.com/identity/oauth2/web/reference/js-reference. This is
 * documentation-based, not oracle-verified. Where the page is silent, the choice is a best guess
 * and is marked below: the popup uses the `postmessage` redirect URI, the response reaches the
 * opener through `window.postMessage`, and the code client sends `access_type=offline`.
 */
export const GSI_REDIRECT_URI = "postmessage"
/** `type` of the message the popup page posts to its opener. */
export const GSI_MESSAGE_TYPE = "mockingbird:gsi"

export function gsiClientScript(authorizeUrl: string): string {
  const origin = new URL(authorizeUrl).origin
  return `/* Mockingbird: Google Identity Services (oauth2) emulation. Not Google's script. */
(function (window) {
  "use strict";
  var AUTHORIZE = ${JSON.stringify(authorizeUrl)};
  var ORIGIN = ${JSON.stringify(origin)};
  var TYPE = ${JSON.stringify(GSI_MESSAGE_TYPE)};
  var google = (window.google = window.google || {});
  var accountsApi = (google.accounts = google.accounts || {});

  function merge(base, extra) {
    var out = {};
    var key;
    for (key in base) out[key] = base[key];
    for (key in extra || {}) out[key] = extra[key];
    return out;
  }
  function first() {
    for (var i = 0; i < arguments.length; i++) if (arguments[i] !== undefined && arguments[i] !== null) return arguments[i];
    return undefined;
  }
  function query(params) {
    var parts = [];
    for (var key in params) {
      if (params[key] === undefined || params[key] === null) continue;
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(params[key])));
    }
    return parts.join("&");
  }
  function fail(config, type) {
    if (typeof config.error_callback === "function") config.error_callback({ type: type });
  }
  // Opens the authorization popup; reports the response to done() or a popup failure to error_callback.
  function popupFlow(config, params, done) {
    var popup = window.open(AUTHORIZE + "?" + query(params), "mockingbird-google-oauth", "popup,width=500,height=640");
    if (!popup) return fail(config, "popup_failed_to_open");
    var timer;
    function stop() {
      window.removeEventListener("message", onMessage);
      window.clearInterval(timer);
    }
    function onMessage(event) {
      if (event.source !== popup || event.origin !== ORIGIN) return;
      var data = event.data;
      if (!data || data.type !== TYPE) return;
      stop();
      var response = {};
      for (var key in data) if (key !== "type") response[key] = data[key];
      try { popup.close(); } catch (ignored) {}
      done(response);
    }
    window.addEventListener("message", onMessage);
    timer = window.setInterval(function () {
      if (popup.closed) {
        stop();
        fail(config, "popup_closed");
      }
    }, 500);
  }
  function common(config) {
    return {
      client_id: config.client_id,
      scope: config.scope,
      state: config.state,
      include_granted_scopes: config.include_granted_scopes === false ? undefined : "true",
      login_hint: first(config.login_hint, config.hint),
      hd: first(config.hd, config.hosted_domain)
    };
  }
  function scopesOf(response) {
    return String((response && response.scope) || "").split(/\\s+/).filter(Boolean);
  }

  var oauth2 = {
    initCodeClient: function (config) {
      return {
        requestCode: function () {
          var params = merge(common(config), {
            response_type: "code",
            access_type: "offline", // best guess: GIS code flow returns a refresh token on first exchange
            prompt: config.select_account ? "select_account" : undefined
          });
          if (config.ux_mode === "redirect") {
            params.redirect_uri = config.redirect_uri;
            window.location.assign(AUTHORIZE + "?" + query(params));
            return;
          }
          params.redirect_uri = ${JSON.stringify(GSI_REDIRECT_URI)};
          popupFlow(config, params, function (response) {
            if (typeof config.callback === "function") config.callback(response);
          });
        }
      };
    },
    initTokenClient: function (config) {
      return {
        requestAccessToken: function (override) {
          var settings = merge(config, override);
          // The documented default prompt is select_account; an empty string means no prompt.
          var prompt = settings.prompt === undefined ? "select_account" : settings.prompt;
          var params = merge(common(settings), {
            response_type: "token",
            redirect_uri: ${JSON.stringify(GSI_REDIRECT_URI)},
            prompt: prompt === "" ? undefined : prompt
          });
          popupFlow(settings, params, function (response) {
            if (response.expires_in !== undefined) response.expires_in = Number(response.expires_in);
            if (prompt !== undefined) response.prompt = prompt;
            if (typeof config.callback === "function") config.callback(response);
          });
        }
      };
    },
    hasGrantedAllScopes: function (response) {
      var granted = scopesOf(response);
      for (var i = 1; i < arguments.length; i++) if (granted.indexOf(arguments[i]) < 0) return false;
      return true;
    },
    hasGrantedAnyScope: function (response) {
      var granted = scopesOf(response);
      for (var i = 1; i < arguments.length; i++) if (granted.indexOf(arguments[i]) >= 0) return true;
      return false;
    }
  };
  accountsApi.oauth2 = oauth2;
})(typeof window !== "undefined" ? window : this);
`
}
