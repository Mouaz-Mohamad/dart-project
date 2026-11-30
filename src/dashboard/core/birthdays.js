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
