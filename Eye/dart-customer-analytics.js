/* DART CUSTOMER TRAFFIC ANALYTICS
 * Read-only projection of the existing traffic report into the Clients page.
 * Guest activity is never attached to a customer unless the API supplies an exact client code.
 */
(function installDartCustomerTrafficAnalytics() {
  "use strict";

  const number = (value) => new Intl.NumberFormat("en-EG").format(Math.max(0, Number(value) || 0));
  const money = (value) => typeof window.dartMoney === "function"
    ? window.dartMoney(value)
    : new Intl.NumberFormat("en-EG", { maximumFractionDigits: 0 }).format(Number(value) || 0) + " EGP";
  let report = null;
  let requestKey = "";
  let requestGeneration = 0;
  let lastError = "";

  function selectedRange() {
    const financeRange = window.DartFinance?.currentRangeSelection?.();
    if (financeRange?.start && financeRange?.end) return financeRange;
    const startInput = document.getElementById("brand-period-start");
    const endInput = document.getElementById("brand-period-end");
    if (startInput?.value && endInput?.value && startInput.value <= endInput.value) {
      return { start: startInput.value, end: endInput.value };
    }
    const now = new Date();
    const end = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(now);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo", year: "numeric", month: "2-digit"
    }).formatToParts(now);
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    return { start: year + "-" + month + "-01", end };
  }

  function dateInRange(value, range) {
    if (!value) return false;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    const key = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(date);
    return key >= range.start && key <= range.end;
  }

  function currentCustomers() {
    return typeof customersData !== "undefined" && Array.isArray(customersData)
      ? customersData.filter((customer) => typeof dartIsActive !== "function" || dartIsActive(customer))
      : [];
  }

  function currentOrders() {
    return typeof ordersData !== "undefined" && Array.isArray(ordersData) ? ordersData : [];
  }

  function metricCard(label, value, hint, icon) {
    return '<article class="dart-customer-traffic-card"><span class="dart-customer-traffic-icon"><i class="' + icon + '" aria-hidden="true"></i></span><div><small>' + label + '</small><strong>' + value + '</strong><span>' + hint + '</span></div></article>';
  }

  function renderCards() {
    const grid = document.getElementById("dart-customer-traffic-kpis");
    const status = document.getElementById("dart-customer-traffic-status");
    if (!grid) return;
    const range = selectedRange();
    const customers = currentCustomers();
    const delivered = currentOrders().filter((order) =>
      order.status === "Delivered" && dateInRange(order.deliveredAt || order.createdAt || order.date, range)
    );
    const revenue = Number.isFinite(Number(report?.summary?.actualPaid))
      ? Math.max(0, Number(report.summary.actualPaid))
      : delivered.reduce((sum, order) => {
          const paidValue = order.amountPaid ?? (Number.isFinite(Number(order.amountPaidMinor))
            ? Number(order.amountPaidMinor) / 100
            : order.finalAmount ?? order.totalPrice);
          const paid = Number(paidValue) || 0;
          return sum + Math.max(0, paid - (Number(order.amountRefunded) || 0));
        }, 0);
    const purchasesByClient = new Map();
    delivered.forEach((order) => {
      const key = String(order.clientId || "");
      if (key) purchasesByClient.set(key, (purchasesByClient.get(key) || 0) + 1);
    });
    const newCustomers = customers.filter((customer) => dateInRange(customer.registeredAt || customer.createdAt, range)).length;
    const activeCustomers = new Set((report?.visitors || []).filter((visitor) => visitor.type === "Customer" && visitor.clientCode).map((visitor) => String(visitor.clientCode))).size;
    const repeatCustomers = [...purchasesByClient.values()].filter((count) => count > 1).length;
    const summary = report?.summary || {};
    grid.innerHTML = [
      metricCard("Total Customers", number(customers.length), "Active customer records", "fa-solid fa-users"),
      metricCard("Unique Visitors", number(summary.uniqueVisitors), "Distinct browsers/accounts in period", "fa-solid fa-user-group"),
      metricCard("Active Customers", number(activeCustomers), "All linked customers with recorded activity", "fa-solid fa-user-check"),
      metricCard("Total Visits", number(summary.visits), "Recorded website sessions", "fa-solid fa-eye"),
      metricCard("Total Sales", money(revenue), "Delivered orders after refunds", "fa-solid fa-sack-dollar"),
      metricCard("Delivered Orders", number(summary.completedOrders), "Website orders successfully delivered in period", "fa-solid fa-bag-shopping"),
      metricCard("Cart Visitors", number(summary.addToCartVisitors), "Distinct visitors who added to cart", "fa-solid fa-cart-shopping"),
      metricCard("Cart Add Events", number(summary.addToCartEvents), "Verified successful cart additions", "fa-solid fa-cart-plus"),
      metricCard("Items Added", number(summary.itemsAdded), "Total quantity reserved in carts", "fa-solid fa-boxes-stacked"),
      metricCard("Delivered Pieces", number(summary.orderedPieces), "Sold inventory pieces in delivered orders", "fa-solid fa-box"),
      metricCard("Conversion Rate", Number(summary.conversionRate || 0).toFixed(1) + "%", "Website orders ÷ unique visitors", "fa-solid fa-chart-line"),
      metricCard("New Customers", number(newCustomers), "Customer records created in period", "fa-solid fa-user-plus"),
      metricCard("Repeat Buyers", number(repeatCustomers), "Customers with 2+ delivered orders", "fa-solid fa-repeat"),
      metricCard("Cart Visitor Rate", Number(summary.addToCartRate || 0).toFixed(1) + "%", "Visitors who added to cart", "fa-solid fa-percent")
    ].join("");
    if (status) {
      status.textContent = lastError
        ? "Website activity could not be loaded: " + lastError
        : report
          ? "Period: " + range.start + " → " + range.end + ". Customer matching uses exact account identity and client code. All linked customers are included; guest detail rows are limited to the top 250."
          : "Loading website activity…";
      status.dataset.state = lastError ? "error" : report ? "ready" : "loading";
    }
  }

  function renderCustomerActivity() {
    const container = document.getElementById("customers-container");
    if (!container || !report) return;
    const byClient = new Map();
    (report.visitors || []).forEach((visitor) => {
      if (visitor.type !== "Customer" || !visitor.clientCode) return;
      const key = String(visitor.clientCode);
      const current = byClient.get(key);
      if (!current) byClient.set(key, visitor);
      else {
        current.visits += visitor.visits || 0;
        current.addToCartEvents += visitor.addToCartEvents || 0;
        current.itemsAdded += visitor.itemsAdded || 0;
        current.completedOrders += visitor.completedOrders || 0;
        current.pageViews = mergeCountMaps(current.pageViews, visitor.pageViews);
        current.interactions = mergeCountMaps(current.interactions, visitor.interactions);
        const productTotals = new Map();
        [...(current.productViews || []), ...(visitor.productViews || [])].forEach((item) => {
          const modelId = String(item.modelId || "Unknown model");
          productTotals.set(modelId, (productTotals.get(modelId) || 0) + Number(item.views || 0));
        });
        current.productViews = [...productTotals.entries()]
          .map(([modelId, views]) => ({ modelId, views }))
          .sort((a, b) => b.views - a.views);
        current.cartAdds = [...(current.cartAdds || []), ...(visitor.cartAdds || [])].sort((a,b) => new Date(b.occurredAt || 0) - new Date(a.occurredAt || 0)).slice(0,50);
        current.firstVisit = !current.firstVisit ? visitor.firstVisit : !visitor.firstVisit ? current.firstVisit : (current.firstVisit < visitor.firstVisit ? current.firstVisit : visitor.firstVisit);
        current.lastVisit = !current.lastVisit ? visitor.lastVisit : !visitor.lastVisit ? current.lastVisit : (current.lastVisit > visitor.lastVisit ? current.lastVisit : visitor.lastVisit);
      }
    });
    container.querySelectorAll("[data-id]").forEach((row) => {
      const customer = currentCustomers().find((item) => String(item.id) === String(row.dataset.id));
      if (!customer) return;
      const key = String(customer.clientId || "");
      const activity = byClient.get(key);
      row.querySelector(".dart-customer-activity-cell")?.remove();
      const cell = document.createElement("span");
      cell.className = "text-item dart-customer-activity-cell";
      if (!activity) {
        cell.innerHTML = '<small class="dart-customer-activity-muted">No linked website activity in this period</small>';
      } else {
        const pages = Object.entries(activity.pageViews || {}).sort((a,b) => b[1]-a[1]);
        const interactions = activity.interactions || {};
        const detail = document.createElement("details");
        detail.className = "dart-customer-activity-details";
        const summary = document.createElement("summary");
        summary.textContent = number(activity.visits) + " visits · " + number(activity.addToCartEvents) + " cart adds · " + number(activity.itemsAdded) + " items · " + number(activity.completedOrders) + " delivered orders";
        const content = document.createElement("div");
        content.className = "dart-customer-activity-content";
        const pageList = pages.length ? pages.map(([path,count]) => '<li><b>' + escapeHtml(pageLabel(path)) + ' <small>' + escapeHtml(path) + '</small></b><span>' + number(count) + '</span></li>').join("") : "<li>No page views recorded</li>";
        const productList = (activity.productViews || []).map((item) => "<li><b>" + escapeHtml(item.modelId || "Unknown model") + "</b><span>" + number(item.views) + " views</span></li>").join("") || "<li>No product detail views recorded</li>";
        const cartList = (activity.cartAdds || []).map((item) => "<li><b>" + escapeHtml([item.modelId, item.color, item.size].filter(Boolean).join(" · ")) + "</b><span>× " + number(item.quantity) + " · " + escapeHtml(formatDate(item.occurredAt)) + "</span></li>").join("") || "<li>No cart additions recorded</li>";
        const interactionList = [
          ["Product detail views", interactions.product_detail_view || 0],
          ["Size chart opens", interactions.size_chart_open || 0],
          ["Review interactions", interactions.review_card_click || 0]
        ].map(([label,count]) => "<li><b>" + label + "</b><span>" + number(count) + "</span></li>").join("");
        content.innerHTML = '<p>Account type: Registered customer</p><p>First visit: ' + escapeHtml(formatDate(activity.firstVisit)) + ' · Last visit: ' + escapeHtml(formatDate(activity.lastVisit)) + '</p><p>Delivered website orders: ' + number(activity.completedOrders) + '</p><h4>Pages visited</h4><ul>' + pageList + '</ul><h4>Products opened</h4><ul>' + productList + '</ul><h4>Cart additions (latest 50)</h4><ul>' + cartList + '</ul><h4>Interactions</h4><ul>' + interactionList + '</ul>';
        detail.append(summary, content);
        cell.append(detail);
      }
      row.insertBefore(cell, row.children[13] || null);
    });
    const header = document.getElementById("customers-activity-header");
    if (header) header.hidden = false;
  }

  function mergeCountMaps(first = {}, second = {}) {
    const merged = { ...(first || {}) };
    Object.entries(second || {}).forEach(([key, value]) => {
      merged[key] = Number(merged[key] || 0) + Number(value || 0);
    });
    return merged;
  }

  function pageLabel(path) {
    let normalized = String(path || "/").toLowerCase();
    try { normalized = decodeURIComponent(normalized); } catch {}
    while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    const labels = {
      "/": "Homepage",
      "/index.html": "Homepage",
      "/products": "Products",
      "/products.html": "Products",
      "/cart-checkout.html": "Cart",
      "/about.html": "About",
      "/contact us.html": "Contact Us",
      "/track.html": "Track Your Order",
      "/form-return.html": "Returns & Exchanges",
      "/search-serial.html": "Track Your Item",
      "/profile.html": "My Account",
      "/policies.html": "Sales & Purchase Policy",
    };
    return labels[normalized] || normalized;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[char]);
  }
  function formatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("en-EG", { timeZone: "Africa/Cairo", dateStyle: "medium", timeStyle: "short" });
  }

  async function refresh(force = false) {
    const range = selectedRange();
    if (!range?.start || !range?.end || range.start > range.end || !window.DartAdminApi?.request) {
      renderCards();
      return;
    }
    const key = range.start + "|" + range.end;
    if (!force && key === requestKey && report) {
      renderCards();
      renderCustomerActivity();
      return;
    }
    const generation = ++requestGeneration;
    requestKey = key;
    lastError = "";
    renderCards();
    try {
      const result = await window.DartAdminApi.request("/api/v1/admin/analytics/traffic?start=" + encodeURIComponent(range.start) + "&end=" + encodeURIComponent(range.end) + "&group=daily");
      if (generation !== requestGeneration) return;
      report = result;
      renderCards();
      renderCustomerActivity();
    } catch (error) {
      if (generation !== requestGeneration) return;
      report = null;
      lastError = error?.message || "Temporary API error";
      renderCards();
      const header = document.getElementById("customers-activity-header");
      if (header) header.hidden = true;
    }
  }

  window.DartCustomerTrafficAnalytics = { refresh, getReport: () => report, renderCustomerActivity };
  window.DartCustomerTrafficAnalyticsLoaded = true;
  window.addEventListener("dart:dashboard-section-activated", (event) => {
    if (event.detail?.id === "customers") window.setTimeout(() => void refresh(true), 0);
  });
  window.addEventListener("dart:finance-period-changed", () => {
    if (document.getElementById("customers")?.classList.contains("active-section")) void refresh(true);
  });
  window.addEventListener("dart:customers-hydrated", () => {
    renderCards();
    renderCustomerActivity();
  });
  const customerRows = document.getElementById("customers-container");
  if (customerRows && typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(() => {
      if (report) renderCustomerActivity();
    });
    observer.observe(customerRows, { childList: true });
  }
})();
