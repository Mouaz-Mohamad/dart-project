# Browser source ownership

Edit the sources here. Browser URLs continue to use `Js/` and `Eye/`.

| Source | Responsibility | Delivery file |
| --- | --- | --- |
| `dashboard/core/birthdays.js` + `dashboard/traffic-analytics.js` | Brand-only birthday widget and visitor analytics, loaded together | `Eye/dart-traffic-analytics.js` |
| `dashboard/core/` | Existing dashboard state, renderers, workflows, editors and startup | `Eye/dart.js` |
| `storefront/platform/` | Customer identity, analytics, cart, checkout, profile, rewards and startup | `Js/dart-platform.js` |
| `dashboard/catalog-admin.js` | Versioned catalog record writes | `Eye/dart-catalog-admin.js` |
| `dashboard/order-address.js` | Google Maps/Places picker for manual order delivery addresses | `Eye/dart-order-address.js` |
| `dashboard/item-batch.js` | Dashboard-only code fields and transactional batch save | `Eye/dart-item-batch.js` |
| `dashboard/inventory.js` | Inventory, model and item editor UI | `Eye/dart-inventory.js` |
| `dashboard/shipping-ui.js` | Shipping Companies tabs and editor presentation | `Eye/dart-shipping-ui.js` |
| `dashboard/infrastructure.js` | Lazy database/hosting settings, scheduler controls and usage estimates | `Eye/dart-infrastructure.js` |
| `dashboard/settings.js` | Settings forms and data reset UI | `Eye/dart-settings.js` |
| `storefront/checkout-regions.js` | Checkout and return pickup region selectors | `Js/dart-checkout-regions.js` |
| `dashboard/staff-admin.js` | Staff editor | `Eye/dart-staff.js` |
| `dashboard/staff-permissions.js` | Dashboard permission adapter | `Eye/dart-permissions.js` |
| `dashboard/dashboard-ui.js` | Dashboard record summaries, dialogs and status colors | `Eye/dart-dashboard-ui.js` |
| `dashboard/customer-details.js` | Lazy customer history and Owner manual discounts | `Eye/dart-customer-details.js` |
| `dashboard/brand-details.js` | Lazy Brand financial ledgers, inventory and demand drilldowns | `Eye/dart-brand-details.js` |
| `dashboard/display-preferences.js` | Dashboard display preferences | `Eye/dart-display-preferences.js` |
| `dashboard/news-admin.js` | News management and authorized prefetch | `Eye/dart-news-admin.js` |
| `dashboard/sets-admin.js` | Set editor and authorized prefetch | `Eye/dart-sets-admin.js` |
| `storefront/storefront.js` | Shared product modal, variants and lazy merchandising loader | `Js/dart-storefront.js` |
| `storefront/product-links.js` | Product deep links and safe selection restoration | `Js/dart-product-links.js` |
| `dashboard/coverage-picker.js` | Structured carrier coverage selector | `Eye/dart-coverage-picker.js` |
| `dashboard/shipping-admin.js` | Shipping companies and governorate block policy | `Eye/dart-shipping.js` |
| `storefront/merchandising.js` | Lazy related-model suggestions and quantity-offer messaging | `Js/dart-merchandising.js` |
| `storefront/catalog.js` | Catalog hydration, version recovery and projections | `Js/dart-catalog.js` |
| `storefront/address.js` | Delivery pin verification, address state and lookup concurrency | `Js/dart-address.js` |
| `storefront/profile-records.js` | Profile order, return and waiting summaries | `Js/dart-profile-records.js` |
| `storefront/home-ui.js` | Curated Home UI | `Js/dart-ui.home.min.js` |
| `storefront/shopping-bar.js` | Deferred scroll-aware header, cart feedback and server-validated incentive progress | `Js/dart-shopping-bar.js` |

`runtime-layout.json` is the ordered source list for the two large readable runtimes.
Its source units contain complete statements. They intentionally share the existing
scope: dashboard globals stay global, and the customer platform stays inside its
original private closure. Moving declarations or listener registration across this
list changes execution order and must be treated as a functional change.

Build with `npm run build:js`. The existing Home build command invokes this source
composition before minification, so CI and Vercel need no separate preparation step.
No extra browser requests, script tags, global application objects or runtime loaders
are introduced by this source split.

Page scripts such as `Js/dart-rep.js`, `Js/dart-tracking.js`, and the independently
loaded dashboard features remain maintained in their current locations. Shared CSS
continues to use `CSS/base.css`, `CSS/main.css`, and `CSS/responsive.css`.

Run `npm run check` to verify source ownership, syntax, formatting, generated output
freshness and all maintained frontend static checks. The source-layout check fails
when a new source file is not wired into a build. Check generated files into the
same commit as their source changes.

`Js/dart-customer-notifications.js` is a maintained profile-only entry point. It
keeps customer notifications in memory and uses authenticated API ownership.
`push-sw.js` is a push-only worker registered under `/push/`; it does not control
storefront requests or restore the retired offline/static caches.

The live dashboard filter adapter is a **dashboard-only** readable file at
`Eye/dart-dynamic-filters.js`. It runs after `Eye/dart.js` and is not part of the
shared 260 KiB core bundle. Its separate size limit is checked by
`tests/performance-budget.cjs`.
