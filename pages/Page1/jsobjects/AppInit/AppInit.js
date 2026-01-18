export default {
  async init() {
    // 1) get business for logged-in user
    const res = await DB_GetMyBusiness.run();
    const business = (Array.isArray(res) && res[0] && res[0].business) ? String(res[0].business) : "";

    // 2) store it for filtering dropdowns
    await storeValue("business", business);

    // 3) refresh ad accounts list (so ddAdAccount options populate)
    await DB_GetMyAdAccounts.run();

    // optional: helpful debug
    console.log("Initialized business:", business);

    return { business };
  }
};