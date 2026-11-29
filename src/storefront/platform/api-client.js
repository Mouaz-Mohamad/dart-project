  let csrfMemory = "";

  async function sendApiRequest(path, options = {}) {
    if (!API_BASE)
      throw Object.assign(new Error("API_NOT_CONFIGURED"), {
        code: "API_NOT_CONFIGURED",
      });
    const method = String(options.method || "GET").toUpperCase();
    const csrfToken =
      document.cookie
        .split("; ")
        .find((row) => row.startsWith("dart_csrf="))
        ?.split("=")
        .slice(1)
        .join("=") || csrfMemory;
    const response = await fetch(`${API_BASE}${path}`, {
      credentials: "include",
      cache: "no-store",
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(/^\/api\/v1\/(?:cart(?:\/|$)|guest\/)/.test(path) ? { "X-Dart-Guest-Cart": "1" } : {}),
        ...(!["GET", "HEAD", "OPTIONS"].includes(method) && csrfToken
          ? { "X-CSRF-Token": decodeURIComponent(csrfToken) }
          : {}),
        ...(options.headers || {}),
      },
      body:
        options.body && typeof options.body !== "string"
          ? JSON.stringify(options.body)
          : options.body,
    });
    const payload = await response.json().catch(() => ({}));
    if (payload?.csrfToken) csrfMemory = payload.csrfToken;
    if (!response.ok)
      throw Object.assign(
        new Error(payload?.error?.message || payload.message || "Request failed"),
        {
        status: response.status,
        payload,
        code: payload?.error?.code,
        details: payload?.error?.details,
        retryAfterMs: retryAfterMilliseconds(response.headers?.get?.("Retry-After")),
      },
      );
    return payload;
  }

  function retryAfterMilliseconds(value) {
    if (!value) return 0;
    const seconds = Number(value);
    return Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()) || 0;
  }

  async function apiRequest(path, options = {}) {
    const { pollRevision, pollMaxAgeMs, ...requestOptions } = options;
    const load = () => sendApiRequest(path, requestOptions);
    return pollRevision !== undefined && window.DartTracking?.shareRead &&
      String(options.method || "GET").toUpperCase() === "GET"
      ? window.DartTracking.shareRead(path, pollRevision, pollMaxAgeMs, load) : load();
  }
