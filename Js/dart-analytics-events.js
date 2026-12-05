/* DART WEBSITE ANALYTICS EVENTS
 * Records real page views and confirmed storefront interactions.
 * Loaded after the shared platform and product-modal runtimes on every public page.
 */
(function installDartAnalyticsEvents(root) {
  "use strict";

  const analytics = root.DartAnalytics;
  if (!analytics || typeof analytics.track !== "function") return;
  if (root.__dartAnalyticsEventsInstalled) return;
  root.__dartAnalyticsEventsInstalled = true;

  const track = (eventType, detail = {}) => {
    try {
      const result = analytics.track(eventType, detail);
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
    } catch {
      // Analytics must never interrupt navigation or shopping.
    }
  };

  // A page_view is recorded on every actual page load. The separate visit event
  // remains session-deduplicated by the backend.
  track("page_view");

  // Count product detail views only after the product modal successfully opens.
  // A product-card click that fails to open the modal is not a product view.
  const storefront = root.DartStorefront;
  if (storefront && typeof storefront.open === "function" && !storefront.open.__dartAnalyticsWrapped) {
    const originalOpen = storefront.open;
    const trackedOpen = async function (product, options) {
      const opened = await originalOpen.call(this, product, options);
      if (opened) {
        const modelId = product?.code || product?.modelId || product?.id;
        const modal = document.getElementById("SectionModel");
        if (modal && modelId) modal.dataset.analyticsModelId = String(modelId);
        track("product_detail_view", { modelId });
      }
      return opened;
    };
    trackedOpen.__dartAnalyticsWrapped = true;
    storefront.open = trackedOpen;
  }

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    // The product-modal handler is registered before this script, so the panel
    // state here reflects whether the Size Chart really opened.
    if (target.closest("#productSizeChartBtn")) {
      const panel = document.getElementById("productSizeChartPanel");
      if (panel && !panel.hidden) {
        const modal = document.getElementById("SectionModel");
        track("size_chart_open", {
          modelId: modal?.dataset.analyticsModelId || undefined,
        });
      }
    }

    // Ignore the hidden template; count only a real rendered review card.
    const reviewCard = target.closest(".review-card:not(#reviewTemplate)");
    if (reviewCard && reviewCard.isConnected && reviewCard.getClientRects().length) {
      track("review_card_click");
    }
  }, { passive: true });
})(window);
