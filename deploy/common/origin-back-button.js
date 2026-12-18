import { setupSmartBackButton } from "/common/navigation-back.js?v=1";

const button = document.getElementById("origin-back-btn");
if (button) {
  setupSmartBackButton({ elementId: button.id, fallbackPath: button.dataset.fallback || "/" });
}
