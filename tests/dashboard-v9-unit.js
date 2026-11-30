// DART CODE GUIDE | tests/dashboard-v9-unit.js
// الغرض: اختبار Frontend/Contract يثبت أن الواجهة والعقود الأساسية ما زالت تعمل كما هو متوقع.
const fs = require("fs");
const vm = require("vm");
const assert = require("node:assert/strict");

class Storage {
  constructor() {
    this.values = new Map();
  }
  getItem(key) {
    return this.values.has(key) ? this.values.get(key) : null;
  }
  setItem(key, value) {
    this.values.set(key, String(value));
  }
}

const source = fs.readFileSync("Eye/dart.js", "utf8");
const localStorage = new Storage();
const nodes = new Map();
function node(id) {
  if (!nodes.has(id))
    nodes.set(id, {
      id,
      classList: { toggle() {} },
      textContent: "",
      innerHTML: "",
      onclick: null,
    });
  return nodes.get(id);
}

const context = vm.createContext({
  console,
  Date,
  Intl,
  JSON,
  String,
  Number,
  Boolean,
  Object,
  Array,
  Set,
  Map,
  Math,
  localStorage,
  document: { getElementById: node },
  openModal() {},
  closeModal() {},
  dartEsc: (value) => String(value ?? ""),
  dartIsArchived: (row) => Boolean(row?.isArchived || row?.isDeleted),
  dartIsActive: (row) => !row?.isArchived && !row?.isDeleted,
  dartDateValue(value) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  },
  dartSyncUserCardFlags() {},
  dartAudit() {},
  dartSaveAll() {},
  dartRefreshAll() {},
});
context.window = context;
context.DartState = {
  read(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  },
  write(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  },
};

function loadSegment(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert(start >= 0 && end > start, `Unable to find ${startMarker}`);
  vm.runInContext(source.slice(start, end), context, {
    filename: "Eye/dart.js",
  });
}

const birthdaySource = fs.readFileSync("src/dashboard/core/birthdays.js", "utf8");
vm.runInContext(birthdaySource.slice(birthdaySource.indexOf("function dartCairoCalendar"), birthdaySource.indexOf("window.DartBirthdayWidget =")), context);

context.customersData = [
  {
    id: "customer-db-1",
    clientId: "DR-1",
    clientName: "Moaz Mohamed Ahmed",
    birthday: "2-9-2008",
  },
  {
    id: "customer-db-2",
    clientId: "DR-2",
    clientName: "Second Customer Name",
    birthday: "2001-09-02",
  },
  {
    id: "customer-db-3",
    clientId: "DR-3",
    clientName: "Different Birthday",
    birthday: "2000-09-03",
  },
  {
    id: "customer-db-4",
    clientId: "DR-4",
    clientName: "Current Batch Customer",
    birthday: "2000-09-01",
  },
];

const afterEight = new Date("2026-09-01T20:30:00+03:00");
context.afterEight = afterEight;
let batch = vm.runInContext('dartBirthdayView("nearest", afterEight)', context);
assert.equal(batch.key, "2026-09-01", "Display must stay on today after 8 PM");
assert.deepEqual(Array.from(batch.rows, row => row.customer.clientId), ["DR-4"]);
context.tomorrow = new Date("2026-09-02T12:00:00+03:00");
batch = vm.runInContext('dartBirthdayView("today", tomorrow)', context);
assert.deepEqual(Array.from(batch.rows, row => row.customer.clientId), ["DR-1", "DR-2"]);
localStorage.setItem("dart_birthday_messages", JSON.stringify([
  { customerRecordId: "customer-db-1", clientId: "DR-1", birthdayDate: "2026-09-02", outboxEventId: "queued" },
]));
batch = vm.runInContext('dartBirthdayView("today", tomorrow)', context);
assert.equal(batch.rows.length, 2, "Queued customers remain in the displayed birthday count");

loadSegment("function dartDeleteImpact", "function dartCustomerStats");

function resetDeleteFixtures() {
  context.modelsData = [];
  context.itemsData = [
    { id: "item-db-1", itemCode: "PIC-1", orderId: "ORD-1" },
  ];
  context.customersData = [
    { id: "customer-db-1", clientId: "DR-1", clientName: "Moaz Mohamed" },
  ];
  context.ordersData = [
    {
      id: "order-db-1",
      orderId: "ORD-1",
      clientId: "DR-1",
      items: ["PIC-1"],
    },
  ];
  context.returnsData = [
    {
      id: "return-db-1",
      returnId: "RET-1",
      clientId: "DR-1",
      orderId: "ORD-1",
      itemCode: "PIC-1",
    },
  ];
  context.reviewsData = [{ id: "review-db-1", clientId: "DR-1" }];
  context.cardsData = [
    { id: "card-db-1", clientId: "DR-1", status: "Active" },
  ];
  context.representativeData = [];
  context.damageData = [
    { id: "damage-db-1", itemCode: "PIC-1", returnId: "RET-1" },
  ];
  context.sectionsMap = {
    customers: {
      get data() {
        return context.customersData;
      },
      set data(value) {
        context.customersData = value;
      },
    },
  };
  localStorage.setItem("dart_users", JSON.stringify([{ customerId: "DR-1" }]));
  localStorage.setItem(
    "dart_birthday_rewards",
    JSON.stringify([{ id: "reward-1", customerId: "DR-1" }]),
  );
  localStorage.setItem(
    "dart_birthday_messages",
    JSON.stringify([{ id: "message-1", clientId: "DR-1" }]),
  );
  localStorage.setItem(
    "dart_message_queue",
    JSON.stringify([{ id: "queue-1", customerId: "DR-1" }]),
  );
}

resetDeleteFixtures();
vm.runInContext('deletePermanently("customer-db-1", "customers")', context);
node("hard-delete-only").onclick();
assert.equal(context.customersData.length, 0, "record-only must delete the selected record");
assert.equal(context.ordersData.length, 1, "record-only must preserve linked orders");
assert.equal(JSON.parse(localStorage.getItem("dart_users")).length, 1, "record-only must preserve the linked login");

resetDeleteFixtures();
vm.runInContext('deletePermanently("customer-db-1", "customers")', context);
node("hard-delete-cascade").onclick();
for (const key of [
  "customersData",
  "ordersData",
  "itemsData",
  "returnsData",
  "reviewsData",
  "cardsData",
  "damageData",
]) assert.equal(context[key].length, 0, `cascade must clear linked ${key}`);
assert.equal(JSON.parse(localStorage.getItem("dart_users")).length, 0, "legacy development cascade must clear the linked login");

console.log("PASS dashboard birthday queue and both hard-delete modes");
