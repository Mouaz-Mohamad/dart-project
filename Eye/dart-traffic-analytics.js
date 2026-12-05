/* Generated from src/runtime-layout.json; edit its listed sources. source-sha256:1a9f2875af25a696efdc2409fb2b378e25199c04088bb1415c29a5a98740ae0f */
(function installDartBirthdayWidget() {
"use strict";
function dartCairoCalendar(reference = new Date()) {
  return Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(reference)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  );
}
function dartBirthdayMonthDay(value) {
  const text = String(value || "").trim(),
    yearFirst = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/),
    dayFirst = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (yearFirst)
    return { month: Number(yearFirst[2]), day: Number(yearFirst[3]) };
  if (dayFirst)
    return { month: Number(dayFirst[2]), day: Number(dayFirst[1]) };
  const parsed = dartDateValue(value);
  return parsed
    ? { month: parsed.getMonth() + 1, day: parsed.getDate() }
    : null;
}
// Display dates are independent of the server-authorized WhatsApp send window.
function dartBirthdayView(mode = "nearest", reference = new Date()) {
  const cairo = dartCairoCalendar(reference);
  const today = Date.UTC(cairo.year, cairo.month - 1, cairo.day);
  const candidates = customersData.filter(dartIsActive).flatMap((customer) => {
    const birthday = dartBirthdayMonthDay(customer.birthday);
    if (!birthday || birthday.month < 1 || birthday.month > 12 || birthday.day < 1 || birthday.day > 31) return [];
    // Feb 29 uses its next actual calendar occurrence, rather than silently
    // moving a customer's birthday to another day in non-leap years.
    for (let year = cairo.year; year <= cairo.year + 8; year += 1) {
      const date = new Date(Date.UTC(year, birthday.month - 1, birthday.day));
      if (date.getUTCMonth() + 1 !== birthday.month || date.getUTCDate() !== birthday.day) continue;
      if (date.getTime() >= today) return [{ customer, time: date.getTime(), key: date.toISOString().slice(0, 10) }];
    }
    return [];
  });
  const target = mode === "today" ? today : candidates.reduce((min, row) => Math.min(min, row.time), Infinity);
  const rows = candidates.filter((row) => row.time === target);
  return { rows, key: rows[0]?.key || new Date(today).toISOString().slice(0, 10), days: Number.isFinite(target) ? Math.round((target - today) / 86400000) : null };
}
function renderBirthdayWidget() {
  const feed = document.getElementById("birthday-feed");
  if (!feed) return;
  const filter = document.getElementById("birthdayViewFilter");
  if (filter && !filter.dataset.dartBound) {
    filter.dataset.dartBound = "1";
    filter.addEventListener("change", renderBirthdayWidget);
  }
  const selected = new Set([...feed.querySelectorAll(".bday-checkbox:checked")]
    .map((box) => box.closest("[data-client-id]"))
    .filter(Boolean).map((row) => `${row.dataset.birthdayDate}:${row.dataset.clientId}`));
  const view = dartBirthdayView(filter?.value || "nearest");
  const cairo = dartCairoCalendar();
  const today = new Date(Date.UTC(cairo.year, cairo.month - 1, cairo.day));
  const todayKey = today.toISOString().slice(0, 10);
  today.setUTCDate(today.getUTCDate() + 1);
  const sendAllowed = view.key === todayKey || (view.key === today.toISOString().slice(0, 10) && cairo.hour >= 20);
  const history = window.DartState?.read?.("dart_birthday_messages", []) || [];
  const sent = new Set(history.filter((row) => row.birthdayDate === view.key && Boolean(row.outboxEventId))
    .flatMap((row) => [String(row.customerRecordId || ""), String(row.clientId || "")]));
  const label = document.getElementById("birthdayWindowLabel");
  const send = document.getElementById("sendBdayBtn");
  if (filter) filter.disabled = Boolean(send?.dataset.saving);
  if (label) label.textContent = `${view.key} · ${view.rows.length} عميل${view.days > 0 ? ` · بعد ${view.days} يوم` : ""}`;
  if (!view.rows.length) feed.innerHTML = `<div class="dart-empty-state">${filter?.value === "today" ? "مفيش أعياد ميلاد النهارده." : "مفيش تواريخ ميلاد مسجلة للعملاء."}</div>`;
  else feed.innerHTML = view.rows.map(({ customer: c }) => {
    const queued = sent.has(String(c.id)) || sent.has(String(c.clientId));
    const status = queued ? "الرسالة مجدولة" : sendAllowed ? "جاهز للجدولة" : "موعد قادم";
    return `<div class="bday-item overflow" data-client-id="${dartEsc(c.id)}" data-birthday-date="${dartEsc(view.key)}"><input type="checkbox" class="bday-checkbox" aria-label="اختيار ${dartEsc(c.clientName)}" ${queued || !sendAllowed ? "disabled" : selected.has(`${view.key}:${c.id}`) ? "checked" : ""}><span class="bday-date w100">${dartEsc(c.birthday)}</span><span class="bday-name w150">${dartEsc(c.clientName)}</span><span class="bday-age w100">${dartEsc(dartClientAgeLabel(c.birthday))}</span><span class="bday-phone w100">${dartEsc(c.phone1)}</span><span class="orders w100">${dartCurrentMonthlyOrders(c.clientId)} Order</span><span class="from w100">${dartEsc(c.governorate || c.country || "-")}</span><span class="bday-message-status">${status}</span></div>`;
  }).join("");
  const boxes = [...feed.querySelectorAll(".bday-checkbox:not(:disabled)")];
  if (send) send.disabled = !boxes.length || Boolean(send.dataset.saving);
  const master = document.getElementById("selectAllBirthdays");
  if (master) {
    master.disabled = !boxes.length;
    const selectedCount = boxes.filter((box) => box.checked).length;
    master.checked = boxes.length > 0 && selectedCount === boxes.length;
    master.indeterminate = selectedCount > 0 && selectedCount < boxes.length;
    master.onchange = () => boxes.forEach((box) => (box.checked = master.checked));
    feed.onchange = () => {
      const checked = boxes.filter((box) => box.checked).length;
      master.checked = boxes.length > 0 && checked === boxes.length;
      master.indeterminate = checked > 0 && checked < boxes.length;
    };
  }
}

/* BEGIN Brand — birthday message queue action */
function setupBirthdayMessageActions() {
  const send=document.getElementById("sendBdayBtn");
  if(!send || send.dataset.dartBirthdayBound)return;
  send.dataset.dartBirthdayBound="1";
  send.addEventListener("click",async()=>{
    if(send.dataset.saving)return;
    const selected=[...document.querySelectorAll("#birthday-feed .bday-checkbox:checked:not(:disabled)")].map(box=>box.closest("[data-client-id]")).filter(Boolean);
    if(!selected.length){window.DartDialog.alert("Select at least one customer.");return;}
    send.dataset.saving="1";send.disabled=true;
    try {
      const result=await window.DartAdminApi.request("/api/v1/admin/messaging/birthdays",{method:"POST",body:{
        customerRefs:selected.map(row=>row.dataset.clientId),birthdayDate:selected[0].dataset.birthdayDate,
      }});
      await Promise.all(["birthday_messages","message_queue"].map(domain=>window.DartDomainState.hydrateDomain(domain,true)));
      renderBirthdayWidget();
      window.DartDialog.alert(`${result.queued} birthday messages queued; ${result.alreadyQueued} already queued; ${result.skipped.length} without recorded consent. Queued is not delivery confirmation.`);
    }catch(error){window.DartDialog.alert(error.message || "Unable to queue birthday messages. Please retry.");}
    finally{delete send.dataset.saving;renderBirthdayWidget();}
  });
}
/* END Brand — birthday message queue action */


window.DartBirthdayWidget = { render: renderBirthdayWidget, setup: setupBirthdayMessageActions };
setupBirthdayMessageActions();
renderBirthdayWidget();
})();
// DART CODE GUIDE | Eye/dart-traffic-analytics.js
// الغرض: Brand-only traffic/funnel analytics; lazy-loaded to keep dashboard core light.
(function installDartTrafficAnalytics(root) {
  "use strict";
  if (root.DartTrafficAnalyticsLoaded) return;
  root.DartTrafficAnalyticsLoaded = true;

const ctxTow = document.getElementById("analyticsChartTow")?.getContext("2d") || null;
let trafficAggregationTow = "daily";
let trafficRequestGenerationTow = 0;
let trafficReportTow = null;

const AnalyticsChartTow =
  typeof Chart === "function"
    ? Chart
    : class {
        constructor(_ctx, config) { this.data = config.data; }
        update() {}
        toBase64Image() { return ""; }
      };

const analyticsChartTow = ctxTow
  ? new AnalyticsChartTow(ctxTow, {
      type: "bar",
      data: {
        labels: [],
        datasets: [
          {
            type: "line",
            label: "Unique Visitors",
            data: [],
            borderColor: "#ab012b",
            backgroundColor: "rgba(171, 1, 43, 0.12)",
            fill: true,
            tension: 0.32,
            pointRadius: 3,
            yAxisID: "yTrafficTow",
          },
          {
            type: "line",
            label: "Cart Visitors",
            data: [],
            borderColor: "#bf506d",
            backgroundColor: "rgba(191, 80, 109, 0.08)",
            fill: false,
            tension: 0.3,
            pointRadius: 3,
            borderDash: [5, 4],
            yAxisID: "yTrafficTow",
          },
          {
            type: "bar",
            label: "Ordered Pieces",
            data: [],
            backgroundColor: "#1abc9c",
            borderRadius: 5,
            yAxisID: "yTrafficTow",
            barPercentage: 0.6,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { position: "top", align: "end" },
          tooltip: { cornerRadius: 8, padding: 10 },
        },
        scales: {
          x: { grid: { display: false } },
          yTrafficTow: {
            type: "linear",
            position: "left",
            beginAtZero: true,
            ticks: { precision: 0 },
            title: { display: true, text: "Count" },
            grid: { color: "#f0f0f0" },
          },
        },
      },
    })
  : null;

function trafficRangeTow() {
  const current = window.DartFinance?.currentRangeSelection?.();
  if (current?.start && current?.end) return current;

  // The Traffic module can be lazy-loaded immediately after Finance. If the
  // Finance API is not ready yet, derive the same selected range from controls
  // instead of silently leaving the visitor table in its initial Loading state.
  const preset = document.getElementById("brand-period-preset")?.value || "this_month";
  const startInput = document.getElementById("brand-period-start")?.value || "";
  const endInput = document.getElementById("brand-period-end")?.value || "";
  if (preset === "custom") {
    return startInput && endInput && startInput <= endInput
      ? { start: startInput, end: endInput }
      : null;
  }
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (preset === "last_7") start.setDate(start.getDate() - 6);
  else if (preset === "last_30") start.setDate(start.getDate() - 29);
  else if (preset === "last_month") {
    start.setDate(1);
    start.setMonth(start.getMonth() - 1);
    end.setDate(0);
  } else if (preset === "this_quarter") {
    start.setMonth(Math.floor(start.getMonth() / 3) * 3, 1);
  } else if (preset === "this_year") start.setMonth(0, 1);
  else if (preset === "last_year") {
    start.setFullYear(start.getFullYear() - 1, 0, 1);
    end.setFullYear(end.getFullYear() - 1, 11, 31);
  } else start.setDate(1);
  const inputDate = (date) => [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
  return { start: inputDate(start), end: inputDate(end) };
}

function trafficNumberTow(value) {
  return new Intl.NumberFormat("en-EG").format(Math.max(0, Number(value) || 0));
}

function setTrafficKpiTow(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = trafficNumberTow(value);
}

function trafficDateTimeTow(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-EG", {
    timeZone: "Africa/Cairo",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function renderTrafficVisitorsTow(visitors = [], detailsLimit = 250) {
  const body = document.getElementById("trafficVisitorDetailsTow");
  const status = document.getElementById("trafficDetailStatusTow");
  if (!body) return;
  body.replaceChildren();
  if (!visitors.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 9;
    cell.textContent = "No visitors were recorded in this period.";
    row.appendChild(cell);
    body.appendChild(row);
    if (status) status.textContent = "0 visitors";
    return;
  }
  visitors.forEach((visitor) => {
    const row = document.createElement("tr");
    const values = [
      visitor.clientCode ? `${visitor.name} · ${visitor.clientCode}` : visitor.name,
      visitor.type,
      trafficNumberTow(visitor.visits),
      trafficNumberTow(visitor.addToCartEvents),
      trafficNumberTow(visitor.itemsAdded),
      trafficNumberTow(visitor.completedOrders),
      trafficDateTimeTow(visitor.firstVisit),
      trafficDateTimeTow(visitor.lastVisit),
      [...Object.entries(visitor.pageViews || {}).map(([path, count]) => `${path}: ${trafficNumberTow(count)}`), ...Object.entries(visitor.interactions || {}).map(([event, count]) => `${event}: ${trafficNumberTow(count)}`)].join(" · ") || "No page or product interactions",
    ];
    values.forEach((value) => {
      const cell = document.createElement("td");
      cell.textContent = String(value ?? "—");
      row.appendChild(cell);
    });
    body.appendChild(row);
  });
  if (status) {
    status.textContent = visitors.length >= detailsLimit
      ? `Top ${detailsLimit} visitors by activity`
      : `${visitors.length} visitor${visitors.length === 1 ? "" : "s"}`;
  }
}

function renderTrafficReportTow(report) {
  trafficReportTow = report;
  const summary = report?.summary || {};
  setTrafficKpiTow("trafficUniqueVisitorsTow", summary.uniqueVisitors);
  setTrafficKpiTow("trafficVisitsTow", summary.visits);
  setTrafficKpiTow("trafficCartVisitorsTow", summary.addToCartVisitors);
  setTrafficKpiTow("trafficAddEventsTow", summary.addToCartEvents);
  setTrafficKpiTow("trafficItemsAddedTow", summary.itemsAdded);
  setTrafficKpiTow("trafficOrdersTow", summary.ordersPlaced ?? summary.completedOrders);
  setTrafficKpiTow("trafficOrderedPiecesTow", summary.orderedPieces);

  const period = document.getElementById("trafficPeriodLabelTow");
  if (period) {
    period.textContent = report.launchDate && report.end < report.launchDate
      ? `التحليل الجديد يبدأ من ${report.launchDate} · بتوقيت مصر`
      : report.group === "hourly"
      ? `${report.start} → ${report.end} · hourly audience pattern · Cairo time`
      : `${report.start} → ${report.end} · grouped ${report.group} · بداية التحليل 30 نوفمبر 2026`;
  }

  const series = Array.isArray(report?.series) ? report.series : [];
  const note = document.getElementById("chartNoteTextTow");
  if (note) {
    if (report.group === "hourly" && series.length) {
      const audienceRows = series.filter((row) => Number(row.uniqueVisitors || 0) > 0);
      const peak = [...audienceRows].sort((a, b) =>
        Number(b.uniqueVisitors || 0) - Number(a.uniqueVisitors || 0) ||
        Number(b.addToCartVisitors || 0) - Number(a.addToCartVisitors || 0) ||
        Number(b.orderedPieces || 0) - Number(a.orderedPieces || 0)
      )[0];
      const hasCommerceActivity = series.some((row) =>
        Number(row.addToCartVisitors || 0) > 0 || Number(row.orderedPieces || 0) > 0
      );
      note.textContent = peak
        ? `Peak audience: ${peak.label} · ${trafficNumberTow(peak.uniqueVisitors)} unique visitors · ${trafficNumberTow(peak.addToCartVisitors)} added to cart · ${trafficNumberTow(peak.orderedPieces)} ordered pieces`
        : hasCommerceActivity
          ? "No visitor sessions were recorded in this hourly window; cart/order activity exists but cannot identify a reliable audience peak."
          : "No hourly audience activity was recorded in this window.";
    } else {
      note.textContent = `${trafficNumberTow(summary.uniqueVisitors)} unique visitors · ${trafficNumberTow(summary.visits)} visits · Add-to-cart rate ${Number(summary.addToCartRate || 0).toFixed(1)}% · Conversion rate ${Number(summary.conversionRate || 0).toFixed(1)}%`;
    }
  }

  if (analyticsChartTow) {
    analyticsChartTow.data.labels = series.map((row) => row.label);
    analyticsChartTow.data.datasets[0].label = "Unique Visitors";
    analyticsChartTow.data.datasets[1].label = "Cart Visitors";
    analyticsChartTow.data.datasets[2].label = "Ordered Pieces";
    analyticsChartTow.data.datasets[0].data = series.map((row) => Number(row.uniqueVisitors) || 0);
    analyticsChartTow.data.datasets[1].data = series.map((row) => Number(row.addToCartVisitors) || 0);
    analyticsChartTow.data.datasets[2].data = series.map((row) => Number(row.orderedPieces) || 0);
    analyticsChartTow.update();
  }
  renderTrafficVisitorsTow(report?.visitors || [], Number(report?.detailsLimit) || 250);
}

function renderTrafficLoadingTow(message = "Loading website analytics…") {
  const note = document.getElementById("chartNoteTextTow");
  if (note) note.textContent = message;
}

function renderTrafficErrorTow(message) {
  [
    "trafficUniqueVisitorsTow", "trafficVisitsTow", "trafficCartVisitorsTow",
    "trafficAddEventsTow", "trafficItemsAddedTow", "trafficOrdersTow", "trafficOrderedPiecesTow",
  ].forEach((id) => {
    const element = document.getElementById(id);
    if (element) element.textContent = "—";
  });
  const period = document.getElementById("trafficPeriodLabelTow");
  if (period) period.textContent = "Analytics unavailable";
  if (analyticsChartTow) {
    analyticsChartTow.data.labels = [];
    analyticsChartTow.data.datasets.forEach((dataset) => { dataset.data = []; });
    analyticsChartTow.update();
  }
  renderTrafficVisitorsTow([]);
  renderTrafficLoadingTow(message);
}

async function refreshTrafficAnalyticsTow(range = trafficRangeTow()) {
  const selectedRange = range;
  if (!selectedRange?.start || !selectedRange?.end || !window.DartAdminApi?.request) return;
  const generation = ++trafficRequestGenerationTow;
  renderTrafficLoadingTow();
  try {
    const report = await window.DartAdminApi.request(
      `/api/v1/admin/analytics/traffic?start=${encodeURIComponent(selectedRange.start)}&end=${encodeURIComponent(selectedRange.end)}&group=${encodeURIComponent(trafficAggregationTow)}`,
    );
    if (generation !== trafficRequestGenerationTow) return;
    renderTrafficReportTow(report);
  } catch (error) {
    if (generation !== trafficRequestGenerationTow) return;
    renderTrafficErrorTow(error?.message || "Website analytics are temporarily unavailable.");
  }
}

function updateChartTow(period, btn) {
  if (!["hourly", "daily", "weekly", "monthly", "yearly"].includes(period)) return;
  trafficAggregationTow = period;
  document.querySelectorAll(".filter-btn-tow").forEach((button) => {
    button.classList.toggle("active-tow", button === btn);
  });
  void refreshTrafficAnalyticsTow();
}

function exportChartPNGTow() {
  if (!analyticsChartTow?.toBase64Image) return;
  const imageURI = analyticsChartTow.toBase64Image();
  if (!imageURI) return;
  const link = document.createElement("a");
  link.download = "dart-traffic-conversion-report.png";
  link.href = imageURI;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

document.querySelectorAll("[data-chart-period-tow]").forEach((button) => {
  button.addEventListener("click", () => {
    updateChartTow(String(button.dataset.chartPeriodTow || "daily"), button);
  });
});
document.getElementById("exportChartTowBtn")?.addEventListener("click", exportChartPNGTow);
window.addEventListener("dart:finance-period-changed", (event) => {
  void refreshTrafficAnalyticsTow(event.detail || trafficRangeTow());
});
window.addEventListener("dart:admin-authenticated", () => {
  window.setTimeout(() => void refreshTrafficAnalyticsTow(), 0);
});
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    window.setTimeout(() => void refreshTrafficAnalyticsTow(), 0);
  }, { once: true });
} else {
  // Brand loads this module after DOMContentLoaded; do not wait for an event
  // that already fired when the shared Finance period is ready.
  window.setTimeout(() => void refreshTrafficAnalyticsTow(), 0);
}
})(window);
