# تحديث الإصلاح الثاني — 2026-10-26

- `GET /api/v1/me/cart/quote?reservationId=...&promotionCode=...` يعيد `currency`, `fingerprint`, `subtotalMinor`, `discountMinor`, `totalMinor` و`lines` بالقروش. الحساب مشترك مع Checkout، بما فيه نطاق Campaign وتوزيع Set وحدود المكافآت. الرد `no-store`، وصلاحية السلة والعميل تُفحص خادميًا.
- المتجر يرسل `quoteFingerprint` و`expectedTotalMinor` إلى `POST /orders`. الإجمالي الأخير للعرض فقط؛ اختلاف fingerprint يعيد `PRICE_CHANGED` حتى عند `acceptPriceChanges: true`، ولا ينشئ طلبًا. القبول مربوط بالأسعار ومصادر الخصم المعروضة.
- عند وجود رد مكتمل للمفتاح القياسي `checkout-<reservationId>` يعيد Quote `completedOrder` بدلاً من فحص السلة المستهلكة. POST المطابق يعيد رده المكتمل قبل إعادة التحقق من السلة والحملة. لا تُكشف `costSnapshot` في قراءات العميل أو الردود القديمة المخزنة.
- تعديلات الاسم/الملاحظات تحافظ على الحقول المالية والعنوان والقيم الاختيارية المحذوفة من الطلب. طلبات Set والمكافآت والتسليم تحتفظ بصور الأسعار والمستفيد؛ التحقق من COD يعاد فقط عند تغير مؤثر في المخاطر.
- `COD Cash In` يأتي من إيصالات الاستلام المؤرخة وحدها. `Paid` على الطلب يصف دفع العميل ولا يثبت دخول المال إلى Dart. المستحق من المندوب = مبلغ البيع ناقص تخصيص التوصيل؛ مرتجع دفعته Dart هو Cash Out منفصل ولا ينقص المستحق مرة ثانية. `amountReceived` إجمالي الإيصال قبل COD fee. التدفق الحالي يفترض أن Dart ترد المبلغ؛ مقاصة مرتجع يدفعه المندوب تحتاج تسجيلاً مستقلاً مع بيان الممول، ولا تُفترض تلقائيًا من `amountRefunded`.
- Migration `0064_set_reward_lifecycle_compatibility.sql` تعيد توافق Birthday مع Set-only legacy وتزامن سجل Set Card، مع الحفاظ على منطق Mixed في 0063. لا تعيد تسعير أو تعديل سجلات العمل التاريخية.
- Representative Forgot Password يحرك رسالة التحدي المحددة `password-reset-code:<challengeId>` بدلاً من دفعة FIFO عامة. سياسة القنوات وحدود التكلفة مستمرة.

# Dart API Contract — Canonical Notes

هذه الوثيقة تصف العقود التشغيلية الحالية التي لا يجوز للواجهة تجاوزها. المرجع التنفيذي النهائي هو Routes + Zod schemas + PostgreSQL migrations داخل `backend/`، و`backend/openapi.yaml` هو العقد المعلن القابل للقراءة آليًا.

## Authority

- كل Business State الحقيقي في PostgreSQL.
- Browser storage مسموح به لتفضيلات الواجهة ومعرّفات الجلسة والتنقّل المؤقتة فقط؛ بيانات السلة والحساب ومجموعات Sets تبقى في الذاكرة وتُستعاد من API.
- Inventory, prices, discounts, Birthday, Dart Card, permissions, finance and order workflow لا تُحسم في المتصفح.
- Money داخل الخادم بوحدة `minor` (piastres) متى كان الحقل ماليًا typed.
- State-changing authenticated requests تستخدم Secure HttpOnly session + CSRF.
- Admin permissions deny-by-default وStaff actions الحساسة تحتاج الصلاحية المناسبة.
- العمليات الحساسة تستخدم Transactions/locks/idempotency حيث يلزم.

## Finance report snapshot

- `GET /api/v1/admin/finance/report?start=YYYY-MM-DD&end=YYYY-MM-DD&previousStart=YYYY-MM-DD&previousEnd=YYYY-MM-DD&buckets=12` يعيد `allowedSections` و`periods[{start,end,summary}]`.
- Current وPrevious والرسم تُحسب من snapshot واحدة باستخدام تسع قراءات داخل `REPEATABLE READ READ ONLY`. الحسابات الجزئية تنفّذ بعد تحرير الاتصال. لا توجد migrations أو كتابات على سجلات الإنتاج.
- `finance.read` يمنح التقرير الكامل؛ الصلاحيات الجزئية تعيد اتحاد الحقول المسموح بها فقط. Staff/MFA والصلاحيات تُفحص مركزيًا قبل القراءة، وكل الردود المالية `no-store`.
- `archivedAt` و`isArchived` و`isDeleted` تستبعد السجل من الحسابات. تواريخ المصروف والاستحقاق والتحصيل ومشتريات المخزون تبقى كما في العقد السابق. الأيام تشمل حدود منتصف الليل في `Africa/Cairo`.
- `buckets` من 0 إلى 12؛ الفترة الكلية من أول Start إلى آخر End لا تتجاوز 3660 يومًا. المدخلات غير الصحيحة تعيد 422. مسارات Summary/Section/Export القديمة ما زالت متاحة.
- الواجهة تجمع الطلبات المتزامنة، ترفض الاستجابات القديمة بعد التعديل أو Logout، وتعيد المحاولة بمهلة متزايدة أو بزر Retry. فشل الرسم لا ينشئ دورة طلبات.

## Promotion campaigns

- `GET /api/v1/me/promotions/resolve?reservationId=...` يحسم أعلى حملة تلقائية مؤهلة للسلة المحجوزة دون استهلاكها.
- `GET /api/v1/me/promotions/validate-v2?code=...` يتحقق من أهلية العميل لكود الحملة.
- `GET /api/v1/admin/promotions` يعرض الحملات.
- `POST /api/v1/admin/promotions` ينشئ حملة بصلاحية `promotions.manage`.
- `PUT /api/v1/admin/promotions/:id` يحدّث الحملة باستخدام `expectedVersion` لمنع الكتابة فوق تعديل أحدث.
- `GET /api/v1/admin/promotions/:id/analytics` يعرض المحجوز والمستخدم والعملاء والإيراد وتكلفة الخصم والمتبقي.

حد الحملة يدعم `limitBasis: "orders" | "customers"`. ويطبق Checkout خصمًا واحدًا فقط لكل قطعة بالترتيب: Model ثم Campaign ثم Birthday ثم Dart Card.

## Customer authentication

`POST /api/v1/auth/register` creates a Customer and a persistent HttpOnly session from `name`, `phone1` and `birthday`; email is optional for API compatibility. No password or email/phone confirmation is used. Phone-only customers store NULL email values, never invented addresses.

`POST /api/v1/auth/login` accepts `{ identifier }`: a registered email or Egyptian phone number. It resolves only the customer realm and preserves the customer ID, orders, rewards and existing sessions. Public account codes and names are not login identifiers. Suspended/deleted accounts remain blocked.

This is the owner's explicit policy confirmed on 2026-11-08: knowing a customer identifier grants access to that customer's account. It deliberately does not prove ownership. Staff still use allowed Email + one-time email code; Representatives still require their strong 12+ character password. Customer password change/recovery/temporary-password and verification UI are retired; shared recovery endpoints accept Representatives only.

`PATCH /api/v1/me` permits an empty email and updates contact details without verification or logging the customer out. Adding an email enables identifier login with that email. Checkout also accepts no email. Existing hashes are retained for rollback/history but never consulted for customer access.

### Google / Facebook customer sign-in

Social login للعملاء فقط ويستخدم OAuth authorization-code flow من الـBackend. الـprovider secret لا يخرج للمتصفح، وDart لا يخزن provider access/refresh tokens.

Flow:

1. العميل يبدأ Google أو Facebook من صفحة Login/Register.
2. الـProvider يثبت الهوية والبريد ويرجع authorization code للـBackend.
3. Dart ينشئ one-time completion capability قصيرة العمر؛ المخزن في PostgreSQL هو الـhash فقط، والـcapability نفسها ترجع للمتصفح داخل URL fragment وليس query string. بعد إزالة الـfragment من العنوان، الواجهة تقرأ بيانات الـchallenge عبر `POST /api/v1/auth/social/challenge` وتضع الـcapability في JSON body حتى لا تظهر في request URL/logs.
4. Social completion لا يطلب كلمة سر Dart. بيانات Google تؤخذ من OAuth الموثق بالخادم.
5. الحساب الجديد يطلب Full Name + Primary Phone + Birthday فقط.
6. الحساب الموجود يُربط بنفس customer ID عبر البريد أو الهاتف ضمن سياسة الدخول المباشر. Birthday المحفوظة لا تتغير. الحساب المسجل بهاتف فقط يحصل على بريد Google عند الربط دون إنشاء حساب مكرر.
7. بعد النجاح تصدر نفس Secure HttpOnly Customer session العادية ويمكن Claim للـguest cart.

Providers لا يصبحوا Active إلا عند ضبط server-side environment credentials. عدم ضبطهم لا يسبب fallback غير آمن؛ الواجهة توضح أن المزود غير مهيأ.

## Birthday discount

Business invariant:

`UNIQUE(customer_user_id, reward_year)` داخل `birthday_discount_usage`.

- Reward = مرة استخدام واحدة لكل Birthday occurrence year في توقيت Cairo.
- Checkout يحجز الاستخدام داخل نفس transaction بعد إنشاء صف Order.
- `Delivered` يحوله إلى `Used` ويملأ `last_birthday_discount_used_at`.
- `Cancelled`/`Refused` يحرر الحجز.
- تغيير Birthday بعد `Used` لا يفتح Reward جديدًا لنفس reward year، ولا يجب أن يظهر Active reward/message/countdown/navbar promotion مرة أخرى في نفس السنة.
- تغيير Birthday قبل الاستخدام يمسح current-year unused birthday projection ويسمح بإنشاء Reward على التاريخ الجديد عند وصوله.
- تعديل Birthday نفسه audited.
- Migration `0038` تضيف DB insert guard حتى لا يمكن إنشاء Customer جديد بدون Birthday من مسار داخلي يتجاوز HTTP schema.

## Promotions Engine

Admin endpoints:

- `GET /api/v1/admin/promotions` — `promotions.read`
- `POST /api/v1/admin/promotions` — `promotions.manage` + CSRF
- `PUT /api/v1/admin/promotions/:id` — `promotions.manage` + `expectedVersion`
- `GET /api/v1/admin/promotions/:id/analytics` — `promotions.read`

Checkout يعيد تقييم Eligibility داخل معاملة Commerce بعد قراءة رد Idempotency المكتمل؛ تُحجز usage limits transactionally في PostgreSQL مع الأوردر.

### Customer rules

Rule يمكن أن يكون Condition أو Group nested:

```json
{
  "mode": "AND",
  "rules": [
    { "field": "ordersCount", "operator": "eq", "value": 0 },
    { "field": "accountAgeDays", "operator": "gte", "value": 7 }
  ]
}
```

Fields الحالية:

- `ordersCount`
- `purchasedPieces`
- `totalSpendingMinor`
- `lastOrderDaysAgo`
- `customerId` (UUID أو Dart client code)
- `accountAgeDays`
- `isBirthday`

Operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between`, `in`, `notIn`.

`purchasedPieces` يعتمد على Delivered pieces ويستبعد completed returned items. `totalSpendingMinor` = Delivered final minus recorded refunds.

### Campaign controls

- Draft / Scheduled / Active / Paused / Expired
- percent discount
- start/end Cairo dates
- automatic or code-based
- priority
- minimum order minor amount
- minimum quantity
- all/categories/models/products scope
- total usage limit
- per-customer usage limit
- no stacking by default

`promotion_usages` يحجز limit داخل order transaction، ويصبح `Used` عند `Delivered` أو `Released` عند `Cancelled/Refused`.

كل قطعة تأخذ خصمًا واحدًا بالترتيب: Model/Piece ثم Campaign ثم Birthday ثم Dart Card. الحملة المختارة تُطبق على القطع داخل Scope فقط؛ min quantity/value محسوبان على هذه القطع. بقية السلة يمكن أن تستخدم Birthday أو Dart Card دون جمع خصمين على قطعة. الخصم اليدوي لا يُضاف فوق Model discount.

`promotion` يبقى بالشكل القديم عند وجود benefit واحدة؛ عند وجود أكثر من benefit يكون `type: Mixed` مع `benefits[]`. كل benefit تحفظ `discountMinor` المخصص لها، وتعرض قراءة الأوردر `discountBenefits`. Migration `0063_mixed_line_discounts.sql` تجعل reservation/status/restore triggers تدعم الشكلين. المرتجع بعد Delivered لا يعيد استخدام Campaign؛ Birthday يعود فقط بعد رد جميع قطعه المخفضة وداخل نافذته؛ Dart Card يعيد عدد القطع المخفضة المرتجعة فقط.

## Return identity and committed command results

- هوية المرتجع مرتبطة بـOrder + Item + `orderItemId` عند توفره، وليست Item Code وحده. بيع القطعة مرة أخرى يسمح بمطالبة جديدة للمشتري الحالي فقط.
- `POST /api/v1/admin/returns/manual` يقصر refund على صافي سطر البيع والمتبقي المالي للأوردر. `existingReturnId` يثبت عملية البيع والقطعة؛ تعديل المبلغ/البيانات لا يعيد تحرير المخزون أو لمس حجز لاحق.
- `POST /api/v1/returns` يعيد التحقق من ملكية المستخدم والقطعة وحالتها تحت lock. الفحص والتسليم الخاص بالمرتجع يتحققان من ملكية نفس الطلب والمرتجع.
- `POST /api/v1/admin/orders/:orderRef/workflow` يرفض Back من Delivered عند وجود returns/refund/COD settlement باستخدام `DELIVERED_ORDER_LOCKED`. تغير مالك المخزون يرفض بـ`ORDER_ITEM_OWNERSHIP_CHANGED`؛ تبقى الحركة العادية ممكنة إذا لم تتغير الملكية.
- `PATCH /api/v1/admin/orders/:orderRef` يقفل التعديلات المالية عند Delivered/Returned أو وجود reward reservation؛ تفاصيل غير مالية تظل قابلة للتعديل.
- نجاح POST هو حد نجاح Checkout/Return. فشل إعادة تحميل العرض بعد commit لا يحوله إلى فشل ولا يكرر الطلب. Price Changed يستلزم مراجعة واضحة قبل إعادة التأكيد، مع حفظ القروش.
- أحداث إنشاء/تغيير حالة الأوردر الجديدة تُرسل عبر Email outbox بسجل deduplication. فشل SMTP يخضع للـretry ولا يعيد العملية التجارية. لا تُرسل أحداث تاريخية عند نشر هذا التحديث. Web Push ومركز إشعارات شامل ليسا ضمن هذه الدفعة.

## Dart Card monthly draw

Server ranking:

1. أكبر عدد Delivered/non-returned pieces داخل الشهر.
2. عند تعادل القطع: أعلى Net Spending في نفس الشهر.
3. إذا تساوى أعلى العملاء **تمامًا** في عدد القطع وصافي الإنفاق:
   - شخص واحد: يفوز وحده.
   - شخصان: كلاهما يفوز.
   - 3 أشخاص: الثلاثة يفوزون.
   - 4 أشخاص أو أكثر: يتم اختيار **3 فائزين مختلفين عشوائيًا** من مجموعة الـexact ties فقط.

كل فائز يأخذ Dart Card مستقلة: 40% حتى 10 pieces أو سنة من issue date، أيهما أولًا. `dart_card_draw_winners` يحفظ كل الفائزين ومركز كل فائز والكرت الصادر له، بينما الحقول القديمة في `dart_card_draws` تحتفظ بأول فائز للتوافق مع القراءات القديمة. كل Tie method وكل قائمة Winners تسجل في Draw events + Audit.

Eligibility:

- `customers.dart_card_draw_eligible = true`
- Customer account active
- عنده purchases مؤهلة في الشهر
- لا يملك Dart Card فعالة وغير منتهية وبها remaining capacity

Active-card decisions serialized per customer داخل PostgreSQL لمنع concurrent duplicate awards.

Endpoints:

- `GET /api/v1/admin/dart-card/draws/:period/preview`
- `POST /api/v1/admin/dart-card/draws/:period/run`
- `GET /api/v1/admin/dart-card/draws`
- `POST /api/v1/internal/dart-card/monthly-draw` protected by server-only `OUTBOX_CRON_SECRET`

`period_key` unique وrun يستخدم PostgreSQL advisory transaction lock؛ إعادة نفس الشهر idempotent ولا تمنح كروت إضافية.

## Sets — homepage presentation

Existing `POST /api/v1/admin/sets` and `PUT /api/v1/admin/sets/:setId` accept
`shortDescription` (trimmed text, at most 280 characters), `showOnHomepage` (boolean),
and `homepageOrder` (integer 0–9999; lower numbers first). These fields are stored in
`catalog_sets` by migration `0057_set_homepage_presentation.sql`. New Sets default to
hidden with empty short copy and order 0; omitted fields on update preserve the saved values.
A visible homepage Set requires its own uploaded Set image. Auth, CSRF, `sets.manage`,
version conflict handling and audit logs apply to these edits through the existing Set service.
`GET /api/v1/sets` and `GET /api/v1/sets/:setId` expose the presentation fields alongside
the server-calculated Set prices. Homepage visibility does not hide an active Set from
the regular catalogue, create inventory, or reserve pieces.

## Site Settings

`PUT /api/v1/admin/site-settings` يتطلب `expectedVersion` و`settings` التي تمر من strict central Zod schema. Unknown root settings are rejected. Public `GET /api/v1/site-settings` returns explicit allowlisted keys only؛ `codRisk` لا يخرج للمتصفح العام.

## Errors and concurrency

### Authoritative order commands

- `GET /api/v1/admin/orders-state` remains a read-only full snapshot, with its `version` and rows read in one PostgreSQL repeatable-read transaction. It requires `orders.read` and configured MFA.
- Legacy `PUT /api/v1/admin/orders-state` is disabled: authenticated authorized callers receive `405 ORDER_COMMAND_REQUIRED` and `Allow: GET`; it never replaces orders, items, money or status.
- Single `POST /api/v1/admin/orders/:orderRef/workflow` requires `orders.manage`; bulk `POST /api/v1/admin/orders/bulk-workflow` requires `orders.bulk_manage`. Both require CSRF, configured MFA, `expectedStatus` and `target`, reject unknown fields, and call the same server workflow. Stale state and invalid transitions return `409` before stock, rewards or money change.
- Bulk commands return explicit per-order results; partial success is preserved. Each successful transition and its inventory/reward effects are audited in the same transaction.
- A command whose transaction committed remains successful if loading its response snapshot fails: `200` includes `refreshRequired: true` and a placeholder empty `orders` array. Clients must retain the current rows, fetch the read-only snapshot and never automatically retry the mutation. A full snapshot is applied only when its version is at least the current client version.
- Order commands release their transaction connection before reading the response snapshot, including pools with one connection. Catalog/domain refresh runs separately from command completion.
- Single create/edit/workflow/COD/archive commands optionally accept `?responseMode=delta&baseVersion=<safe non-negative integer>`. Existing callers without this query keep the complete response. Bulk commands deliberately remain full snapshots.
- A compact reply includes `responseMode: "delta"`, `baseVersion`, `version`, and the changed order plus all orders belonging to its affected customers (including the previous customer on reassignment). Refusal history and customer-wide COD risk therefore remain consistent. No price, eligibility or inventory calculation moves into the browser.
- A compact reply is produced only for a contiguous single-command version (or a no-op at the same version), and its rows/version come from one repeatable-read snapshot at the committed version. A version gap, intervening commit or unavailable response read yields successful `refreshRequired: true`, never a misleading partial snapshot or an automatic repeated command.
- The browser merges compact rows only when `baseVersion` equals its current confirmed version and no recovery is pending. Older replies cannot overwrite newer rows; gaps, malformed replies and uncertain results retain confirmed rows until a full snapshot succeeds.
- Post-command refresh reads catalog/domain versions first and fetches changed readable domains only. It does not save unrelated local edits, respects permission filtering, rechecks an overlapping version read, and retries failed secondary reads without retrying a committed command. Audit remains refreshed because each sensitive command is audited. Logout invalidates late private reads.
- The dashboard prevents overlapping actions on the same order while permitting actions on different orders. Transport failures/timeouts and mutation `5xx` trigger read reconciliation; no automatic mutation retry. Legacy browser saves can change checkbox selection only.

Expected categories:

- `400` malformed business/request parameters
- `401` missing/invalid session or internal bearer
- `403` denied permission/MFA/CSRF
- `404` missing entity
- `409` optimistic concurrency, exhausted eligibility, conflicting state
- `422` request-schema validation
- `429` rate limit
- `5xx` unexpected infrastructure/server error without leaking stack/SQL/secrets

`expectedVersion` is required on versioned mutable admin resources. Order creation already uses `Idempotency-Key`; monthly Dart Card draw uses unique period + lock؛ Social completion يستخدم one-time hashed capability + row lock/advisory lock.

## Migration set

Rewards/Promotions/Dart Card/Social Auth hardening is an ordered set:

- `0034_rewards_promotions_draw_integrity.sql` — ledgers, draw/audit tables, business triggers and permissions.
- `0035_reward_history_reference_compatibility.sql` — preserves immutable historical IDs across legacy projection rebuilds.
- `0036_dart_card_active_concurrency_lock.sql` — per-customer active-card serialization.
- `0037_reward_reservation_after_order_insert.sql` — ensures FK-safe reward reservation timing while staying in the same order transaction.
- `0038_customer_social_auth_and_multi_winner_draw.sql` — hashed Social OAuth challenges/identity links, required-Birthday insert guard, and one-to-many Dart Card draw winners with maximum 3 winners.

## Deployment boundary

Code in GitHub does not mean production schema is applied. Migrations `0034`–`0038` must run through the existing migration runner in the target environment before enabling these current reward/social/draw contracts. Social providers also require their server-side environment credentials and provider callback registration. The internal monthly endpoint must be called by a trusted scheduler; it is intentionally scheduler-provider neutral.

## News

Migration `0059_news_foundation.sql` adds independent `news_articles`, with RLS and no direct Data API grants. The backend table owner reads it through permissioned APIs. Only Owner receives `news.read` and `news.manage` automatically; additional Staff access is explicitly granted in Settings.

- Public `GET /api/v1/news?limit=100&offset=0` returns published, non-archived summaries, `total` and nullable `nextOffset`. Full body and staff metadata are excluded.
- Public `GET /api/v1/news/:id` returns current complete plain text; draft/archived/missing records return 404.
- Staff `GET /api/v1/admin/news` accepts `q`, `status=all|draft|published`, `archive=active|archived|all`, `limit` (1–100) and `offset` (0–100000); read/detail require `news.read` or `news.manage`.
- Staff `POST /api/v1/admin/news` creates; `PUT /api/v1/admin/news/:id` replaces editable fields with `expectedVersion`; `POST /api/v1/admin/news/:id/state` accepts `archive|restore` and `expectedVersion`. All writes require `news.manage`, CSRF and MFA when configured.
- Staff `PUT /api/v1/admin/news/assets` uploads one primary JPG/PNG/WebP cover (4 MiB compressed maximum) under `NEWSIMG-…`; this does not require or grant catalog management.

Fields: title (1–160), optional excerpt (≤280; falls back to the start of body), plain-text body (1–30000), existing coverAssetId, draft/published status and optional integer sortOrder (0–9999). Unknown keys are rejected. Manual order ascending precedes automatic newest publication first. Republishing a draft sets a fresh publication timestamp; restoring an archived record preserves its prior publication status.

Row locks and expectedVersion prevent silent overwrites. A stable newsId plus identical create payload by the same actor is safe to retry; duplicate archive/restore is a no-op. Every successful content/state change writes actor, request ID and before/after values in the same transaction. News does not modify orders, prices or inventory and is never persisted in browser storage.

Public cards use 187.5×250px images (3:4) on desktop and mobile. News follows products on Home and brand story on About. Swipe/drag, arrows and five-second automatic movement share the same runtime; interaction, open dialogs, hidden pages and reduced-motion preferences pause automatic movement. Read more fetches current plain text into an accessible dialog, fullscreen on mobile.
# Catalog scale foundation — reviewed unpublished batch

Optional `GET /api/v1/catalog` paging is bounded to 200 selected models with fresh stock and a total over the full filter. Query-free reads retain the full legacy projection. Public responses never expose acquisition cost, private physical IDs or customer details. Admin GET supports independent model/item pages with `totalModels`/`totalItems`, requires central Staff/MFA/permissions, and is no-store. See OpenAPI for exact supported filters.

`PATCH /api/v1/admin/catalog-state` commits only supplied rows and preserves omitted records. Stored model/item versions guard conflicts; zero is for new records. Protected physical identity/status and acquisition cost remain immutable through this path. Changing variants validates every related unit. Responses include changed rows plus base/committed/observed versions; clients rehydrate on a global gap. A failed PATCH must not fall back to full PUT after 409, network failure or 500.

Metadata caching is process-local, capped at 20 entries/128 KiB/10 seconds and checked against the PostgreSQL catalog version. Stock, customer data and eligibility remain authoritative fresh reads. Expired reservation cleanup can still write from a read path; only work that is due is attempted under a try-advisory lock.

Shared limits require migration 0060 and `RATE_LIMIT_STORE=postgres`, now the production default (development/test default to memory). Application, Contact Us and customer-interaction limits use that shared store; the liveness probe is excluded. Outbox POST is bearer-protected with limits 1–10/default 5. Committed event dispatch uses bounded Vercel lifetime work and a separate five-minute recovery worker. Migration 0061 persists delivery attempts before provider contact. Acceptance and ambiguous outcomes block automatic retry; definite temporary rejection or proven DNS/connect failure can retry. A generic SMTP CONN label alone does not prove non-delivery. The processor response includes whole-queue `health` counters; the scheduled worker fails visibly on unresolved, exhausted or terminal backlog even when `claimed` is zero. This prevents blind resend and does not claim exactly-once external delivery. Operational setup and manual checks: `SIX_FIXES_2026-10-22_AR.md`.

## Six security and messaging corrections — 2026-10-22

- Staff acquisition costs require `finance.read`, `finance.manage` or `finance.view_cost`; profit/margin requires `finance.read`, `finance.manage` or `finance.view_profit`. Central response projection covers admin reads, mutations and nested legacy/audit fields. Catalog buyer identity independently requires `customers.read`. Editing an existing model without financial access preserves its stored cost; creating a model requires financial access to supply acquisition cost. New inventory units derive their snapshot from the saved model cost.
- Generic return domain PUT accepts only archive/delete presentation changes; omitted records are soft archived. It rejects new records, changed workflow/money/identity with `405 RETURN_COMMAND_REQUIRED`. Existing transactional return create/edit/workflow commands remain authoritative for stock and accounting. Generic birthday/message queue writes return `405 BIRTHDAY_COMMAND_REQUIRED`.
- Private Sets list/settings and News list/detail require satisfied MFA when the account requires it. Public published content remains available.
- `GET/PUT /api/v1/me/preferences/whatsapp` are customer-only; PUT requires CSRF and strict `{birthdayMarketing:boolean,consentVersion:"birthday-whatsapp-v1"}`. Consent is unchecked by default, audited and bound to the current primary phone. Changing the phone invalidates the prior preference.
- `POST /api/v1/admin/messaging/birthdays` requires `messaging.manage`, Staff MFA and CSRF. Strict input is `{customerRefs:string[1..100],birthdayDate:"YYYY-MM-DD"}`. Requires `WHATSAPP_BIRTHDAY_TEMPLATE` and provider configuration. Only active matching-birthday opted-in customers are queued, once per customer/date, in the same transaction as both dashboard projections and audit. Today uses Cairo; tomorrow is selectable after 20:00 and scheduled for Cairo midnight. A 202 returns `queued`, `alreadyQueued`, `skipped`; it confirms persistence, not delivery. Consent, phone and birthday are checked again immediately before sending. No automatic or historical birthday campaign is activated by this migration.
- `GET /api/v1/admin/messaging/delivery-health` requires `messaging.read` and Staff MFA; it returns queue counters and masked recent events with attempt status/provider ID. Birthday projections distinguish Queued, Processing, Retry Pending, Accepted, Suppressed, Failed and Requires Review. Provider acceptance is not a delivery receipt. Unknown outcomes are quarantined for reconciliation; there is deliberately no blind retry button. Full Meta webhook reconciliation remains part of the later WhatsApp platform connection.
- Worker runs every five minutes, at most 12 batches of five within 90 seconds. It drains other ready events after a definite rejection and reports delivery issues as a failed workflow. GitHub scheduling can be delayed and is not a real-time SLA. No credentials are added or changed by this task.

## Staff access and deployment alignment — 2026-10-21

- `inventory.manage` permits admin catalog reads and versioned item writes. It cannot change models or model prices. Inventory-only PATCH requires empty `models`; inventory-only PUT also requires `recordVersions` and retains patch semantics, so omitted rows are preserved even for a large edit. Existing catalog.manage/catalog.edit replacement behavior is unchanged.
- Staff representative locations require `representative_location.read` in addition to access to the containing resource. Central response filtering covers administrative snapshots, nested domain records, and full/delta mutation responses. Customer-address latitude/longitude and customer-owned delivery tracking retain their original rules.
- Staff directory responses include `canManageStaff`, derived from the signed-in staff account's protected Owner flag. This is presentation metadata; Staff management remains protected by the server Owner check. Broad and granular permissions retain their existing semantics.
- Dashboard bootstrap, polling and shared saves follow the account's actual grants. No unrelated read-only domain is marked dirty by a shared save. Action visibility and submit guards supplement server authorization.
- `reviews.read/manage` and `contacts.read/manage` are independent. Review projections exclude Contact Us records; contact projections include messages historically stored in `reviews` plus the existing `contacts` store. Review writes preserve unseen contact messages. A permitted contact save consolidates its projection transactionally while preserving reviews. Contact versions track both stores, so an incoming legacy contact causes stale saves to return 409. Feedback write responses include `relatedVersions`; the browser serializes shared feedback writes and updates only previously readable versions. No schema migration or one-off production data rewrite is required.
- Production publishing no longer depends on a batch number, a change count, or commit-message markers. Project ignore scripts compare affected paths; initial builds, explicit redeploys and unavailable history build conservatively. See `DEPLOYMENT_BATCHING.md`.
# Traffic identity and periods — 2026-10-22

- Guest browsers retain a first-party `dart_vid` cookie; navigation has a tab-scoped identifier fallback when the cookie is unavailable. Neither IP addresses nor device fingerprints determine uniqueness.
- PostgreSQL migration `0062_traffic_visitor_numbers.sql` maps each browser identity to one stable `visit-N` display code, backfills existing events and covers older API event writers with an insert trigger. The request still uses the existing UUID contract internally; browser clients cannot select a public visitor number.
- Authenticated traffic is grouped by the server-authenticated account, including that browser's previously anonymous events. Repeating the same visitor/session event is idempotent. Distinct sessions increase visits without increasing unique visitors for that browser/account.
- `GET /api/v1/admin/analytics/traffic` retains Staff/MFA/`analytics.read` checks. Every aggregation uses the same selected `start`/`end` range, bounded to 3660 inclusive days; `hourly` returns 24 Cairo hour-of-day buckets over the selected period, not one bucket per timestamp.
- Brand and Finance share `Last Year` (the previous full calendar year, compared with the calendar year before it). Existing This Year and Custom behavior is retained. Visitor codes are stable across date-filter changes; they are labels, not row numbers or total-visitor counts.
- Brand traffic reporting begins at `2026-11-08` midnight in `Africa/Cairo`. An overlapping range returns the effective start and `launchDate`; a wholly earlier range returns zero totals and empty series/details. Events and stable visitor numbers before launch remain stored. The original requested interval is still validated against the ten-year bound.

## Finance synchronization — 2026-11-19

- Finance domain reads obtain version and ordered relational records in one PostgreSQL statement. A version from one snapshot cannot be paired with records from a later snapshot.
- A finance edit refreshes its collection, preserves unrelated records, and retries one `DOMAIN_VERSION_CONFLICT` only when the edited record itself is unchanged. A changed target record requires reopening; access, validation and incomplete-snapshot errors are not retried. A successful result must contain the saved ID. A previously confirmed identical record is reused without another mutation.
- Finance record tabs load independently of summary reports and distinguish loading, failed load with Retry, and a confirmed empty list.
- The outgoing ledger displays an expense description, vendor or invoice number as its reference, retaining the stable expense ID for record identity. This changes presentation only, not accounting totals.
- Staff push may renew a known expired/key-changed/session-ended subscription after sign-in with existing browser permission. Explicit opt-out is retained as a UI preference and prevents automatic renewal. Permission is requested only by Enable; renewal remains session/version checked by the API. No historical events or test broadcasts are sent by deployment.

## Confirmed accounting and additional staff events — 2026-11-19

- Brand reconciliation revised on 2026-11-20: `totalInflow` is customer payments (`min(amount_paid_minor, final_minor)`) on delivered orders in the period, plus all Received income on its received date. Paid orders need no separate courier-settlement row to appear. Third Party orders enter only through their linked received Income, so delivery and collection cannot count a gift twice. `orderInflow` identifies the delivered-order contribution, separately from `orderCashIn` (courier transfers). `totalOutflow` is the immutable cost of every physical inventory item acquired in the period, including unsold/archived stock, plus recorded Paid expenses/payments, completed refunds and confirmed fees. Inventory Acquisition payments do not add the item cost a second time. Pending income and Unpaid/Void/archived expenses stay excluded. COGS and good-return cost reversals remain separate sales metrics; returning or damaging an already acquired piece does not charge or reverse its acquisition again.
- `netProfit = totalInflow - totalOutflow`, calculated in integer piastres before formatting, for the same period and snapshot. `totalCost`/`brandTotalCost` alias Total Outflow and `brandNetProfit` aliases Net Profit. `cashOut`/`netCashFlow` retain actual cash payments, including inventory payments; they are not the Brand cost card. Physical item acquisition cost is also included in the Cost section for reconciling Total Outflow; damage values remain separate inventory metrics. Brand drilldown rows sum to their card totals, across all pages.
- Summary projection: Total Inflow belongs to Cash Flow; Total Outflow belongs to Cost; Net Profit belongs to Profit. The Brand `sales` drilldown requires Cash Flow; `cost` requires Cost plus Cash Flow; profit contributors require Profit, Revenue, Cost and Cash Flow (or full Finance read). All three ledgers reconcile to their displayed card amounts. P&L and its export require all four sections and use the same inflow/outflow equation.
- `GET /api/v1/admin/finance/net-profit-series?year=YYYY` requires Staff/MFA and Profit or full Finance read. It returns only twelve calendar-month net profits and uses one snapshot, correct month ends/leap years, no-store, and 1970–9998 year bounds. The annual chart shows net profit. Net Profit Analysis retains three server-calculated datasets: Total Inflow, Total Outflow and Net Profit; it requires all three relevant grants and does not hide break-even periods with nonzero flows. The browser coalesces annual reads and clears stale/old-session results.
- Migrations `0098` (additive metadata/type expansion) and `0099` (triggers) add `ORDER_STATUS_CHANGED`, `CONTACT_CREATED`, and `CUSTOMER_CREATED`. Apply 0098 before the API release; enable 0099 after it is Ready. No backfill occurs. A status event is created only for an actual OLD/NEW status difference, with one immutable event identity per transition and server-only target/from/to metadata. A new customer is emitted only on INSERT of its relational customer row. Contact creation queues the event in its existing transaction.
- All staff events require `notifications.read` plus their resource read permission (`orders.read`, `contacts.read`, `customers.read` respectively). Lock-screen payloads carry only notification identity/type; protected inbox/deep links resolve the target. Rollbacks leave no inbox/outbox event, and repeated unchanged status/profile updates emit nothing.

## Shopping progress and optional purchase milestone — 2026-11-21

- Campaigns additionally accept `discountKind=freeShipping|gift`, `discountPercent=0`, `automatic=true`, and `minQuantity>=2`. `giftQuantity` defaults to 1 and must be smaller than the threshold. The customer selects/reserves all pieces; the cheapest eligible pieces become free once per order. Existing scope, audience, usage caps, model-discount priority and distinct-model options remain authoritative.
- Shipping campaigns zero actual `shippingMinor` while retaining per-piece pricing. Gifts follow campaign priority and never stack a second price discount on the same piece. Gift refunds use the immutable policy and cumulative retained pieces. Earned free shipping is not charged again after delivery. Used campaigns stay used after delivery/return.
- Campaign `smartBar={enabled,showWithin,message}` controls visibility. Zero means show only achieved thresholds. Placeholders: `{remaining}`, `{target}`, `{reward}`. Inactive, expired, exhausted, distant, unrelated and displaced campaigns produce no message. Achieved messages require that campaign in the computed quote.
- Owned guest/customer cart quotes add `incentives` and `shippingOfferCode`, using actual reserved physical pieces and current eligibility. Browser-supplied counts/eligibility are not accepted. `GET /api/v1/me/promotions/card-progress` is customer-only, no-store, and derives identity exclusively from the session.
- Site settings accept `shoppingBar={enabled,durationSeconds,cardGoal:{enabled,targetPieces,showWithin,message}}`. Duration is 4–30 seconds (default 6). Offer progress remains until dismissal/cart/session change. Card goals default to disabled and require the Dart Card switch. They count paid delivered retained pieces across the customer's history, excluding zero-price gifts, undelivered orders and completed returns.
- The optional goal awards one card per customer during delivery, independent of monthly draws. An active card blocks another award. Earned goal cards retain their entitlement; returns do not issue a second goal card. The shared cards-domain lock, existing active-card DB guard, stable unique record ID and audit log protect issuance. Terms: ten pieces or one year, using the configured percentage. This release performs no production backfill or campaign activation.
- Configuration uses existing PostgreSQL JSON records, permissions, version checks and audit logs. No migration is required. The browser stores no durable business data.

## Related models and quantity campaigns

See `PRODUCT_MERCHANDISING.md`. Catalogue model writes accept an ordered `relatedModelIds` list (up to 12 unique existing model codes, excluding self); the public projection returns those codes without private model data. Quantity campaigns use `distinctModels=true`, `minQuantity>=2`, automatic application, and `discountKind=percent|fixed` with an integer `discountAmountMinor` for fixed savings. Existing quantity campaigns retain piece-count semantics unless explicitly opted in.

The two no-store quantity-offer GET routes are advisory public/customer projections. Checkout counts different matching non-Set models without item discounts under the campaign lock and snapshots the rule. Refunds use original order line prices and the snapshotted rule to calculate the cumulative amount due after repricing retained eligible pieces; completed archived returns still count as returned. Neither current campaign edits nor browser-supplied refund values can rewrite that rule. Detailed operation, acceptance tests and rollback constraints are documented in `PRODUCT_MERCHANDISING.md`.


## Public catalog HTTP revalidation

As of 29 November 2026, `GET /api/v1/catalog` returns only public display data with browser revalidation (`public, max-age=0, must-revalidate`) and Vercel CDN TTL 15 seconds. Requests with `v=<expectedVersion>` receive a 60-second CDN TTL only if the snapshot version matches; mismatches return no-store 409 `CATALOG_SNAPSHOT_CHANGED` with `error.details.currentVersion`. Clients restart bounded pagination against that version. This is not a year-long immutable cache.

`GET /api/v1/catalog/version` returns `{version,reservationsDue}` with a 15-second CDN TTL and a single read-only SQL statement. A true expiry flag refreshes the full snapshot even if the stored counter has not changed yet; the snapshot/operational paths retain reservation cleanup. Public pages poll every 30 seconds and retain last confirmed data on a failed read. `/catalog/changes` now closes immediately with an `unavailable` SSE frame, including for old clients. Staff SSE remains authorized and selective. Cache/poll intervals can add freshness delay; checkout and reservations always validate current database state. Customer, cart, checkout and admin response bodies remain private/no-store; no business data is persisted in LocalStorage or IndexedDB.

`GET /api/v1/me/tracking/orders/:orderRef/route` requires a customer session and an owned, active delivery. The server derives coordinates from the order and fresh accurate representative GPS; clients cannot supply coordinates or access another customer's trip. Missing/terminal/archived trips and invalid GPS return 404; provider failure returns 503. Authorization runs before every bounded per-instance geometry cache hit (60 seconds, off-route invalidation). Customer keys include customer, order and representative IDs; Staff keys are account-scoped and cannot reuse customer origin geometry. Routes are private/no-store.

## Permanent discount code deletion — migration 0080

`DELETE /api/v1/admin/discount-codes/:id` with `{ "expectedVersion": n }` permanently removes the coupon definition (real SQL DELETE), not a soft delete. Staff session, MFA, CSRF and `promotions.manage` are mandatory; Dart Eye prompts for confirmation. Checkout and deletion lock the same discount_codes row. Stale versions return 409; repeat deletes return 404.

Run `0080_discount_code_permanent_delete.sql` on Neon **before using the delete endpoint**. It adds `code_snapshot` to discount_code_usages and changes its FK to `ON DELETE SET NULL`. The delete transaction snapshots the original redeemed code text before deleting the definition; existing order amounts, refunds, Reserved/Used status changes and audit records remain intact. Applying the migration does not delete any of the currently defined codes.
