export default {
  async initBusiness() {
    const email = (appsmith.user.email || "").toLowerCase();

    // Default mapping (your current behavior)
    let business = "Doc";
    if (email === "umang.g@frontstory.com") business = "Liron";
    if (email === "eitan@kodigital.io") business = "Doc";
    if (email.includes("ana")) business = "Ana";
    if (email.includes("liron")) business = "Liron";

    // Deterministic: wait for store to be set, then return the value
    await storeValue("business", business);
    return business;
  }
};